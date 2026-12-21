import assert from 'node:assert/strict';
import http from 'node:http';
import { isIP, type AddressInfo } from 'node:net';
import { test } from 'node:test';
import { DEFAULT_NETWORK, isBlockedAddress, isInternalHost, nodeTransport, parsePkiNetwork, pkiRequest, proxyConfig, routedTransport, safeLookup, type Answer, type Transport } from './pki.ts';

async function* chunks(...parts: (string | Uint8Array)[]) {
  for (const p of parts) yield typeof p === 'string' ? new TextEncoder().encode(p) : p;
}

/** A fake transport answering from `answer`; records what was asked. */
function fake(answer: (url: URL, init: Parameters<Transport>[1]) => Partial<Answer> = () => ({})) {
  const calls: { url: string; method: string; body?: Uint8Array; type?: string }[] = [];
  const cancelled: string[] = [];
  const transport: Transport = async (url, init) => {
    calls.push({ url: url.href, method: init.method, body: init.body, type: init.type });
    const a = answer(url, init);
    return { status: 200, location: null, length: null, body: chunks('\x01\x02\x03'), cancel: () => cancelled.push(url.href), ...a };
  };
  return { transport, calls, cancelled };
}

test('posts a time stamp request and returns the answer', async () => {
  const { transport, calls } = fake();
  const bytes = await pkiRequest('http://timestamp.digicert.com', new Uint8Array([9]), 'application/timestamp-query', transport);
  assert.deepEqual([...bytes], [1, 2, 3]);
  assert.equal(calls[0]!.method, 'POST');
  assert.equal(calls[0]!.type, 'application/timestamp-query');
});

test('gets a revocation list without a body', async () => {
  const { transport, calls } = fake();
  await pkiRequest('https://crl.example.com/ca.crl', undefined, undefined, transport);
  assert.equal(calls[0]!.method, 'GET');
  assert.equal(calls[0]!.body, undefined);
});

test('refuses other schemes, literal local addresses, and other kinds of POST', async () => {
  const { transport, calls } = fake();
  for (const url of ['file:///etc/passwd', 'ftp://ca.example.com/x', 'http://127.1/', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'http://0.0.0.0/', 'http://169.254.169.254/latest', 'http://192.168.1.1/admin', 'http://10.0.0.5/', 'http://[fe80::1]/', 'http://[fd00::1]/', 'https://user:pw@ca.example.com/']) {
    await assert.rejects(pkiRequest(url, undefined, undefined, transport), undefined, url);
  }
  await assert.rejects(pkiRequest('https://ca.example.com/', new Uint8Array([1]), 'application/json', transport));
  await assert.rejects(pkiRequest('https://ca.example.com/', 'text', 'application/ocsp-request', transport));
  await assert.rejects(pkiRequest(42, undefined, undefined, transport));
  assert.equal(calls.length, 0);
});

test('the blocked ranges: loopback, private, link-local, shared, multicast; public addresses pass', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.0.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '::1', '::', 'fe80::1', 'fc00::1', 'fd12:3456::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:a00:1', 'not an ip']) {
    assert.equal(isBlockedAddress(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '172.32.0.1', '100.128.0.1', '192.169.0.1', '2606:4700::1111', '::ffff:808:808']) {
    assert.equal(isBlockedAddress(ip), false, ip);
  }
});

test('an IPv4 address carried in IPv6 (IPv4-compatible, NAT64) is checked as that IPv4 address', () => {
  // ::7f00:1 is how URL writes [::127.0.0.1]; 64:ff9b::/96 is NAT64's, which reaches the embedded address.
  for (const ip of ['::127.0.0.1', '::7f00:1', '::a9fe:a9fe', '64:ff9b::127.0.0.1', '64:ff9b::7f00:1', '64:ff9b::a9fe:a9fe', '64:ff9b::c0a8:1', '[::7f00:1]']) {
    assert.equal(isBlockedAddress(ip), true, ip);
  }
  // A public server through NAT64 (an IPv6-only network) is still reached.
  for (const ip of ['64:ff9b::808:808', '64:ff9b::8.8.8.8']) assert.equal(isBlockedAddress(ip), false, ip);
  // A company server's private address through NAT64 is allowed when it is listed, as its plain address is.
  assert.equal(isBlockedAddress('64:ff9b::a00:1', true), false);
  assert.equal(isBlockedAddress('64:ff9b::7f00:1', true), true);
});

test('a name is refused when any address it resolves to is local, as in DNS rebinding', async () => {
  const resolveTo = (addresses: string[]) => safeLookup(async () => addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })));
  const ask = (lookup: ReturnType<typeof safeLookup>, all = false) =>
    new Promise<unknown>((resolve, reject) => lookup('ca.example.com', { all }, (err, address) => (err ? reject(err) : resolve(address))));
  assert.equal(await ask(resolveTo(['93.184.216.34'])), '93.184.216.34');
  assert.deepEqual(await ask(resolveTo(['93.184.216.34', '2606:2800::1']), true), [
    { address: '93.184.216.34', family: 4 },
    { address: '2606:2800::1', family: 6 },
  ]);
  await assert.rejects(ask(resolveTo(['127.0.0.1'])), /local network/);
  await assert.rejects(ask(resolveTo(['93.184.216.34', '10.0.0.1'])), /local network/);
  await assert.rejects(ask(resolveTo([])), /no address/);
});

test('the real transport will not connect to this computer, by name or by address', async () => {
  let reached = false;
  const server = http.createServer((_req, res) => {
    reached = true;
    res.end('secret');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  try {
    await assert.rejects(pkiRequest(`http://localhost:${port}/`, undefined, undefined, nodeTransport()), /local network/);
    await assert.rejects(pkiRequest(`http://127.0.0.1:${port}/`, undefined, undefined, nodeTransport()), /local network/);
    assert.equal(reached, false);
  } finally {
    server.close();
  }
});

test('an answer without a length is stopped once it passes the cap, not read to the end', async () => {
  let produced = 0;
  async function* endless() {
    for (;;) {
      produced++;
      yield new Uint8Array(1024 * 1024);
    }
  }
  const { transport, cancelled } = fake(() => ({ body: endless() }));
  await assert.rejects(pkiRequest('https://crl.example.com/huge.crl', undefined, undefined, transport), /sent too much/);
  assert.ok(produced <= 17, `read ${produced} MB`);
  assert.equal(cancelled.length, 1);
  // A stated length over the cap is refused before reading.
  const stated = fake(() => ({ length: 100 * 1024 * 1024 }));
  await assert.rejects(pkiRequest('https://crl.example.com/', undefined, undefined, stated.transport), /sent too much/);
});

test('redirects: 301, 302 and 303 continue as a GET without the body, 307 keeps the POST', async () => {
  for (const status of [301, 302, 303, 307]) {
    const { transport, calls } = fake((url) => (url.pathname === '/old' ? { status, location: '/new' } : {}));
    await pkiRequest('https://tsa.example.com/old', new Uint8Array([7]), 'application/timestamp-query', transport);
    assert.equal(calls[1]!.url, 'https://tsa.example.com/new');
    assert.equal(calls[1]!.method, status === 307 ? 'POST' : 'GET', String(status));
    assert.equal(calls[1]!.body?.length, status === 307 ? 1 : undefined);
  }
});

test('redirects never go to the local network, from https to http, or round in circles', async () => {
  const local = fake(() => ({ status: 302, location: 'http://127.0.0.1:9000/' }));
  await assert.rejects(pkiRequest('https://ca.example.com/', undefined, undefined, local.transport), /local network/);
  assert.equal(local.calls.length, 1);
  const downgrade = fake(() => ({ status: 301, location: 'http://ca.example.com/' }));
  await assert.rejects(pkiRequest('https://ca.example.com/', undefined, undefined, downgrade.transport), /https to http/);
  // http to https is fine.
  const upgrade = fake((url) => (url.protocol === 'http:' ? { status: 301, location: 'https://ca.example.com/' } : {}));
  assert.equal((await pkiRequest('http://ca.example.com/', undefined, undefined, upgrade.transport)).length, 3);
  const loop = fake(() => ({ status: 302, location: '/again' }));
  await assert.rejects(pkiRequest('https://ca.example.com/', undefined, undefined, loop.transport), /too many/);
});

test('a failed answer is reported by its status; a slow body as a time-out with its host', async () => {
  const { transport } = fake(() => ({ status: 503 }));
  await assert.rejects(pkiRequest('https://tsa.example.com/', new Uint8Array([1]), 'application/timestamp-query', transport), /tsa\.example\.com answered 503/);
  const slow: Transport = async (_url, _init, signal) => ({
    status: 200,
    location: null,
    length: null,
    cancel() {},
    body: (async function* () {
      // Stands in for the deadline passing while the body arrives.
      Object.defineProperty(signal, 'aborted', { value: true });
      throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
    })(),
  });
  await assert.rejects(pkiRequest('https://crl.example.com/', undefined, undefined, slow), /^Error: crl\.example\.com did not answer in time$/);
});

test('the real transport posts, follows a redirect as GET and reads the answer (lookup pinned to a test server)', async () => {
  const seen: { method: string; url: string; type?: string; body: string }[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ method: req.method!, url: req.url!, type: req.headers['content-type'], body });
      if (req.url === '/tsa') return res.writeHead(303, { location: '/token' }).end();
      res.end('token bytes');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  // Stands in for public DNS: the test name resolves to the test server. Only this test skips the check.
  const lookup = ((_host: string, options: { all?: boolean }, cb: (...a: unknown[]) => void) =>
    options.all ? cb(null, [{ address: '127.0.0.1', family: 4 }]) : cb(null, '127.0.0.1', 4)) as unknown as Parameters<typeof nodeTransport>[0];
  try {
    const bytes = await pkiRequest(`http://tsa.test:${port}/tsa`, new Uint8Array([1, 2, 3]), 'application/timestamp-query', nodeTransport(lookup));
    assert.equal(new TextDecoder().decode(bytes), 'token bytes');
    assert.deepEqual(seen, [
      { method: 'POST', url: '/tsa', type: 'application/timestamp-query', body: '\x01\x02\x03' },
      { method: 'GET', url: '/token', type: undefined, body: '' },
    ]);
  } finally {
    server.close();
  }
});

// --- Company networks (Preferences › Signature) ---------------------------------------------------

test('a company server the person listed may be on a private address, never on this computer or link-local', () => {
  for (const ip of ['10.1.2.3', '172.16.0.1', '192.168.0.1', '100.64.0.1', 'fd12:3456::1', '::ffff:a00:1']) {
    assert.equal(isBlockedAddress(ip, true), false, ip);
  }
  for (const ip of ['127.0.0.1', '169.254.169.254', '0.0.0.0', '::1', 'fe80::1', '224.0.0.1', '::ffff:7f00:1']) {
    assert.equal(isBlockedAddress(ip, true), true, ip);
  }
});

test('isInternalHost: exact names, and *.domain for its subdomains only', () => {
  const list = ['tsa.corp.example', '*.pki.example', '10.0.0.5'];
  assert.equal(isInternalHost('TSA.corp.example', list), true);
  assert.equal(isInternalHost('tsa.corp.example.', list), true);
  assert.equal(isInternalHost('ocsp.pki.example', list), true);
  assert.equal(isInternalHost('a.b.pki.example', list), true);
  assert.equal(isInternalHost('pki.example', list), false);
  assert.equal(isInternalHost('evilpki.example', list), false);
  assert.equal(isInternalHost('corp.example', list), false);
  assert.equal(isInternalHost('10.0.0.5', list), true);
  assert.equal(isInternalHost('10.0.0.6', list), false);
});

test('parsePkiNetwork keeps valid settings, drops what the mode does not use, and explains the rest', () => {
  assert.deepEqual(parsePkiNetwork({ proxy: 'system', server: 'ignored:1', pac: '', internal: [' TSA.Corp.Example ', '', 'tsa.corp.example', '*.pki.example', '10.0.0.5'] }), {
    proxy: 'system',
    server: '',
    pac: '',
    internal: ['tsa.corp.example', '*.pki.example', '10.0.0.5'],
  });
  assert.deepEqual(parsePkiNetwork({ proxy: 'fixed', server: ' proxy.corp.example:8080 ' }), { proxy: 'fixed', server: 'proxy.corp.example:8080', pac: '', internal: [] });
  assert.equal(parsePkiNetwork({ proxy: 'fixed', server: 'socks5://[fd00::2]:1080' }).server, 'socks5://[fd00::2]:1080');
  assert.equal(parsePkiNetwork({ proxy: 'pac', pac: 'http://wpad.corp.example/wpad.dat' }).pac, 'http://wpad.corp.example/wpad.dat');
  assert.throws(() => parsePkiNetwork({ proxy: 'other' }), /Choose how/);
  assert.throws(() => parsePkiNetwork(null), /Choose how/);
  // Proxy rules are one server: no lists, bypass rules or anything Chromium would read as more.
  for (const server of ['', 'proxy.corp.example:8080;direct://', 'http=a:1', 'proxy corp:80', 'ftp://proxy:21', 'proxy:123456']) {
    assert.throws(() => parsePkiNetwork({ proxy: 'fixed', server }), /proxy server/, server);
  }
  for (const pac of ['', 'file:///etc/wpad.dat', 'javascript:alert(1)', 'http://user:pw@wpad/x']) {
    assert.throws(() => parsePkiNetwork({ proxy: 'pac', pac }), /configuration script/, pac);
  }
  for (const host of ['localhost', 'a.localhost', 'http://tsa.corp.example', 'tsa.corp.example/path', '*', '*.']) {
    assert.throws(() => parsePkiNetwork({ proxy: 'system', internal: [host] }), /not a server name/, host);
  }
  for (const host of ['127.0.0.1', '169.254.169.254', '::1']) {
    assert.throws(() => parsePkiNetwork({ proxy: 'system', internal: [host] }), /on this computer/, host);
  }
  assert.throws(() => parsePkiNetwork({ proxy: 'system', internal: Array.from({ length: 51 }, (_, k) => `h${k}.example`) }), /at most 50/);
});

test('proxyConfig turns the settings into Electron’s', () => {
  assert.deepEqual(proxyConfig(DEFAULT_NETWORK), { mode: 'system' });
  assert.deepEqual(proxyConfig({ ...DEFAULT_NETWORK, proxy: 'direct' }), { mode: 'direct' });
  assert.deepEqual(proxyConfig({ ...DEFAULT_NETWORK, proxy: 'fixed', server: 'proxy:8080' }), { mode: 'fixed_servers', proxyRules: 'proxy:8080' });
  assert.deepEqual(proxyConfig({ ...DEFAULT_NETWORK, proxy: 'pac', pac: 'http://wpad/wpad.dat' }), { mode: 'pac_script', pacScript: 'http://wpad/wpad.dat' });
});

/** routedTransport with a fake proxy resolver, DNS and transports; records which way each request went. */
function routed(proxyFor: (url: string) => string, dns: Record<string, string[]>, internal: string[] = []) {
  const ways: string[] = [];
  // The list in force: what pkiRequest and the transport are both given, as main.ts does.
  let current = internal;
  const answer = (): Answer => ({ status: 200, location: null, length: null, body: chunks('ok'), cancel: () => {} });
  const transport = routedTransport({
    internal: () => current,
    resolveProxy: async (url) => proxyFor(url),
    resolve: async (host) => {
      if (!dns[host]) throw Object.assign(new Error('not found'), { code: 'ENOTFOUND' });
      return dns[host]!.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
    },
    // The direct way connects through the lookup it is given, as nodeTransport does (not for a literal address).
    direct: (lookup) => async (url) => {
      const address = isIP(url.hostname) ? url.hostname : await new Promise<string>((resolve, reject) => lookup(url.hostname, {}, (err, a) => (err ? reject(err) : resolve(a as string))));
      ways.push(`direct ${url.hostname} ${address}`);
      return answer();
    },
    proxied: async (url) => {
      ways.push(`proxy ${url.hostname}`);
      return answer();
    },
  });
  const fetch = (url: string, list: string[] = internal) => {
    current = list;
    return pkiRequest(url, undefined, undefined, transport, list);
  };
  return { ways, fetch };
}

test('requests go through the proxy the system names, and directly (with the checked lookup) where it names none', async () => {
  const { ways, fetch } = routed((url) => (url.includes('public') ? 'PROXY proxy.corp.example:8080; DIRECT' : 'DIRECT'), { 'tsa.public.example': ['203.0.113.7'], 'ocsp.example': ['198.51.100.9'] });
  await fetch('http://tsa.public.example/');
  await fetch('http://ocsp.example/');
  assert.deepEqual(ways, ['proxy tsa.public.example', 'direct ocsp.example 198.51.100.9']);
});

test('through a proxy, a name this computer resolves to a local address is refused unless listed; one it cannot resolve is left to the proxy', async () => {
  const dns = { 'intranet.example': ['10.0.0.8'], 'meta.example': ['169.254.169.254'] };
  const { ways, fetch } = routed(() => 'PROXY proxy:3128', dns);
  await assert.rejects(fetch('http://intranet.example/'), /on this computer or the local network/);
  await assert.rejects(fetch('http://meta.example/', ['meta.example']), /on this computer or the local network/);
  await fetch('http://intranet.example/', ['intranet.example']);
  await fetch('http://only-the-proxy-knows.example/');
  assert.deepEqual(ways, ['proxy intranet.example', 'proxy only-the-proxy-knows.example']);
});

test('directly, a listed company server may resolve to a private address; others may not', async () => {
  const { ways, fetch } = routed(() => 'DIRECT', { 'tsa.corp.example': ['10.0.0.8'], 'ocsp.corp.example': ['10.0.0.9'] }, ['tsa.corp.example']);
  await fetch('http://tsa.corp.example/');
  await assert.rejects(fetch('http://ocsp.corp.example/'), /on this computer or the local network/);
  assert.deepEqual(ways, ['direct tsa.corp.example 10.0.0.8']);
});

test('a literal private address is allowed only when it is listed itself', async () => {
  const { ways, fetch } = routed(() => 'DIRECT', {}, ['10.0.0.5']);
  await assert.rejects(fetch('http://10.0.0.6/'), /not allowed/);
  await assert.rejects(fetch('http://127.0.0.1/', ['127.0.0.1']), /not allowed/);
  await fetch('http://10.0.0.5/');
  assert.deepEqual(ways, ['direct 10.0.0.5 10.0.0.5']);
});

test('through a proxy, a redirect to another scheme, to credentials, or to the local network is refused', async () => {
  const seen: string[] = [];
  const hop = (location: string): Answer => ({ status: 302, location, length: null, body: chunks(), cancel: () => {} });
  for (const location of ['file:///etc/passwd', 'ftp://ca.example.com/x', 'https://user:pw@ca.example.com/', 'http://169.254.169.254/latest', 'http://[::ffff:7f00:1]/']) {
    const transport = routedTransport({
      internal: () => [],
      resolveProxy: async () => 'PROXY proxy:3128',
      resolve: async () => [{ address: '203.0.113.7', family: 4 }],
      proxied: async (url) => {
        seen.push(url.href);
        return hop(location);
      },
    });
    await assert.rejects(pkiRequest('https://ca.example.com/', undefined, undefined, transport), /not allowed|http or https|local network/, location);
  }
  assert.deepEqual(seen, Array(5).fill('https://ca.example.com/'));
});

test('hostile settings from the page: oversized, odd types and long names fail with a sentence, never an uncontrolled error', () => {
  const bad: unknown[] = [undefined, 42, 'text', [], { proxy: { toString: () => 'system' } }, { proxy: 'fixed', server: 'a'.repeat(100_000) }, { proxy: 'fixed', server: `${'a.'.repeat(5000)}b:80` }, { proxy: 'pac', pac: `http://${'a'.repeat(100_000)}/` + '\0' }];
  for (const raw of bad) assert.throws(() => parsePkiNetwork(raw), Error, String(raw).slice(0, 20));
  // A name's labels are at most 63 characters, and a long list is refused before it is read.
  assert.throws(() => parsePkiNetwork({ proxy: 'system', internal: [`${'a'.repeat(64)}.example`] }), /not a server name/);
  assert.throws(() => parsePkiNetwork({ proxy: 'system', internal: new Array(1_000_000).fill('a.example') }), /at most 50/);
  // Items that are not strings are skipped, not trusted.
  assert.deepEqual(parsePkiNetwork({ proxy: 'system', internal: [1, null, {}, 'ok.example'] }).internal, ['ok.example']);
});
