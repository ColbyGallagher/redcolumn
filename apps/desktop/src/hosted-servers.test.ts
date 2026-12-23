import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { PinStore, type HostAddress } from './pins';
import type { probeCandidates, ProbeResult } from './probe';
import { makeTempDir } from './safe';
import { DesktopServers, parseHostedServers, type DesktopServersOptions, type TokenCipher } from './servers';

const A = 'A'.repeat(43);
const B = 'B'.repeat(43);

const cipher: TokenCipher = {
  isEncryptionAvailable: () => true,
  encryptString: (plain) => Buffer.from(plain, 'utf8'),
  decryptString: (encrypted) => encrypted.toString('utf8'),
};

const user = { id: 'u1', email: 'alex@example.test', name: 'Alex', role: 'user', isAdmin: false };

/** A profile folder, with these files already in it. */
async function profile(t: TestContext, config?: unknown, tokens?: Record<string, string>) {
  const dir = makeTempDir('rc-hosted-');
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const configFile = path.join(dir, 'servers.json');
  if (config !== undefined) await fs.writeFile(configFile, typeof config === 'string' ? config : JSON.stringify(config));
  if (tokens) {
    const entries = Object.fromEntries(Object.entries(tokens).map(([origin, refreshToken]) => [origin, { refreshToken, user }]));
    await fs.writeFile(path.join(dir, 'server-tokens.bin'), `enc:${JSON.stringify(entries)}`);
  }
  return { dir, configFile, stored: async () => JSON.parse(await fs.readFile(configFile, 'utf8')) as { hosted?: unknown[] } };
}

/** Which key answers at each `host:port`. Records the addresses tried. */
function network(keys: Record<string, string>) {
  const tried: string[] = [];
  const text = (a: HostAddress) => `${a.host}:${a.port}`;
  const probe: typeof probeCandidates = async (addresses, hostId) => {
    for (const address of addresses) {
      tried.push(text(address));
      if (keys[text(address)] === hostId) return { result: 'match', address };
    }
    const result: Exclude<ProbeResult, 'match'> = addresses.some((a) => keys[text(a)]) ? 'wrong-key' : 'unreachable';
    return { result };
  };
  return { probe, tried };
}

/** A fetch that records where it was sent. */
function recorder() {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const fetch_: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), init });
    return new Response(JSON.stringify({ access_token: 'access', refresh_token: 'next', expires_in: 900, user }), { status: 200 });
  };
  return { calls, fetch: fetch_ };
}

async function open(dir: string, options: Partial<DesktopServersOptions> = {}) {
  const pins = options.pins ?? new PinStore();
  const servers = new DesktopServers({
    dir,
    policy: { presetServers: [], allowedServers: null },
    cipher,
    openExternal: async () => undefined,
    ...options,
    pins,
  });
  await servers.load();
  const pinned = (host: string) => [...(pins.pinsFor(host) ?? [])];
  return { servers, pinned };
}

const origins = (servers: DesktopServers) => servers.list().servers.map((s) => s.origin);
const hostedEntry = (hostId: string, ...addresses: string[]) => ({ hostId, address: addresses[0], addresses });

test('parseHostedServers leaves out every entry with something wrong in it', () => {
  const good = { hostId: A, address: 'office-pc:47321', addresses: ['Office-PC:47321', 'office-pc:47321', '192.168.20.5:47321'] };
  const bad: unknown[] = [
    null,
    'office-pc:47321',
    [],
    { ...good, hostId: 'short' },
    { ...good, hostId: `${B}=` },
    { ...good, hostId: B, addresses: [] },
    { ...good, hostId: B, addresses: 'office-pc:47321' },
    { hostId: B, address: 'b-pc:47321', addresses: ['b-pc:47321', 'example.com:47321'] },
    { hostId: B, address: 'b-pc:47321', addresses: ['b-pc:47321', 'b-pc:80'] },
    { hostId: B, address: 'b-pc:47321', addresses: ['other-pc:47321'] },
    { hostId: B, addresses: ['b-pc:47321'] },
    { hostId: B, address: 'b-pc:47321', addresses: Array.from({ length: 9 }, (_, i) => `b-pc:${47321 + i}`) },
    // Repeats the first entry's key, then its address.
    { hostId: A, address: 'b-pc:47321', addresses: ['b-pc:47321'] },
    { hostId: B, address: 'b-pc:47321', addresses: ['b-pc:47321', '192.168.20.5:47321'] },
  ];
  assert.deepEqual(parseHostedServers([good, ...bad]), [
    { hostId: A, address: 'office-pc:47321', addresses: ['office-pc:47321', '192.168.20.5:47321'] },
  ]);
  for (const value of [undefined, null, {}, 'x', 7]) assert.deepEqual(parseHostedServers(value), []);
  const many = Array.from({ length: 40 }, (_, i) => hostedEntry(String(i).padStart(43, 'x'), `pc-${i}:47321`));
  assert.equal(parseHostedServers(many).length, 32);
});

test('a hostile servers.json pins nothing and lists nothing from its hosted part', async (t) => {
  for (const hosted of [
    '{"__proto__":{"hostId":"x"}}',
    JSON.stringify([hostedEntry(A, 'login.example.com:47321')]),
    `[{"__proto__":{"hostId":"${A}","address":"office-pc:47321","addresses":["office-pc:47321"]}}]`,
  ]) {
    const p = await profile(t, `{"servers":["https://review.example.com"],"selectedOrigin":null,"hosted":${hosted}}`);
    const { servers, pinned } = await open(p.dir);
    assert.deepEqual(servers.allowedOrigins(), ['https://review.example.com']);
    assert.deepEqual([pinned('office-pc'), pinned('login.example.com'), pinned('review.example.com')], [[], [], []]);
  }
});

test('a file from before hosted servers is read and written as before', async (t) => {
  const old = { servers: ['https://review.example.com'], selectedOrigin: 'https://review.example.com' };
  const p = await profile(t, old);
  const { servers } = await open(p.dir);
  assert.deepEqual(origins(servers), ['https://review.example.com']);
  assert.equal(servers.list().selectedOrigin, 'https://review.example.com');
  await servers.select('https://review.example.com');
  assert.equal(await fs.readFile(p.configFile, 'utf8'), JSON.stringify(old, null, 2));
});

test('load() pins the stored hosts, and only their requests use the hosted fetch', async (t) => {
  const p = await profile(
    t,
    {
      servers: ['https://review.example.com'],
      selectedOrigin: 'https://office-pc:47321',
      hosted: [hostedEntry(A, 'office-pc:47321', '192.168.20.5:47321')],
    },
    { 'https://office-pc:47321': 'hosted-refresh', 'https://review.example.com': 'ordinary-refresh' },
  );
  const node = recorder();
  const chromium = recorder();
  const { servers, pinned } = await open(p.dir, { fetchImpl: node.fetch, hostedFetch: chromium.fetch });
  assert.deepEqual([pinned('office-pc'), pinned('192.168.20.5'), pinned('review.example.com')], [[A], [A], []]);
  assert.deepEqual(origins(servers), ['https://review.example.com', 'https://office-pc:47321']);
  assert.deepEqual(servers.allowedOrigins(), ['https://review.example.com', 'https://office-pc:47321', 'https://192.168.20.5:47321']);
  assert.equal(servers.list().selectedOrigin, 'https://office-pc:47321');

  await servers.getAccessToken('https://office-pc:47321');
  await servers.getAccessToken('https://review.example.com');
  await servers.signOut('https://office-pc:47321');
  assert.deepEqual(chromium.calls.map((c) => c.url), [
    'https://office-pc:47321/api/auth/desktop/refresh',
    'https://office-pc:47321/api/auth/desktop/logout',
  ]);
  assert.deepEqual(node.calls.map((c) => c.url), ['https://review.example.com/api/auth/desktop/refresh']);
  assert.equal(chromium.calls[0]!.init?.credentials, 'omit');
  assert.equal(chromium.calls[0]!.init?.redirect, 'error');
  assert.equal(node.calls[0]!.init?.redirect, undefined);
});

test('without a hosted fetch nothing is sent to a hosted server', async (t) => {
  const p = await profile(t, { servers: [], hosted: [hostedEntry(A, 'office-pc:47321')] }, { 'https://office-pc:47321': 'hosted-refresh' });
  const node = recorder();
  const { servers } = await open(p.dir, { fetchImpl: node.fetch });
  assert.equal(await servers.getAccessToken('https://office-pc:47321'), null);
  await servers.signOut('https://office-pc:47321');
  assert.deepEqual(node.calls, []);
});

test('addHostedServer probes, then pins, then lists; a failed probe changes nothing', async (t) => {
  const p = await profile(t);
  const pins = new PinStore();
  const net = network({ '192.168.20.5:47321': A, 'b-pc:47321': B });
  let pinnedDuringProbe: unknown;
  const { servers } = await open(p.dir, {
    pins,
    probe: (...args) => {
      pinnedDuringProbe = pins.pinsFor('office-pc');
      return net.probe(...args);
    },
  });
  assert.deepEqual(await servers.addHostedServer({ hostId: A, addresses: ['b-pc:47321'] }), { result: 'wrong-key' });
  assert.deepEqual(await servers.addHostedServer({ hostId: A, addresses: ['c-pc:47321'] }), { result: 'unreachable' });
  assert.deepEqual([pins.pinsFor('b-pc'), pins.pinsFor('c-pc'), origins(servers)], [null, null, []]);
  await assert.rejects(fs.stat(p.configFile));

  const added = await servers.addHostedServer({ hostId: A, addresses: ['office-pc:47321', '192.168.20.5:47321'] });
  assert.equal(added.result, 'added');
  assert.equal(added.result === 'added' && added.origin, 'https://192.168.20.5:47321');
  assert.equal(pinnedDuringProbe, null);
  assert.deepEqual([...pins.pinsFor('office-pc')!], [A]);
  assert.deepEqual(origins(servers), ['https://192.168.20.5:47321']);
  assert.deepEqual((await p.stored()).hosted, [
    { hostId: A, address: '192.168.20.5:47321', addresses: ['office-pc:47321', '192.168.20.5:47321'] },
  ]);
  // Read back by the next start.
  assert.deepEqual(origins((await open(p.dir)).servers), ['https://192.168.20.5:47321']);

  for (const bad of [
    { hostId: 'x', addresses: ['office-pc:47321'] },
    { hostId: B, addresses: ['example.com:47321'] },
    { hostId: B, addresses: [] },
  ]) {
    await assert.rejects(servers.addHostedServer(bad), /not a hosted server/);
  }
});

test('a managed policy limits hosted servers, when adding and when loading', async (t) => {
  const p = await profile(t);
  const net = network({ 'office-pc:47321': A, '192.168.20.5:47321': A });
  const policy = { presetServers: [], allowedServers: ['https://192.168.20.5:47321'] };
  const { servers, pinned } = await open(p.dir, { policy, probe: net.probe });
  assert.deepEqual(await servers.addHostedServer({ hostId: A, addresses: ['office-pc:47321'] }), { result: 'not-allowed' });
  assert.deepEqual(net.tried, []);
  assert.equal((await servers.addHostedServer({ hostId: A, addresses: ['office-pc:47321', '192.168.20.5:47321'] })).result, 'added');
  assert.deepEqual(net.tried, ['192.168.20.5:47321']);
  assert.deepEqual([pinned('office-pc'), pinned('192.168.20.5')], [[], [A]]);

  const locked = await open(p.dir, { policy: { presetServers: [], allowedServers: [] } });
  assert.deepEqual(locked.servers.allowedOrigins(), []);
  assert.deepEqual(locked.pinned('192.168.20.5'), []);
});

test('an ordinary server keeps its certificate check: a hosted one cannot take its name', async (t) => {
  const p = await profile(t, { servers: ['https://intranet:8443'], selectedOrigin: null });
  const net = network({ 'intranet:47321': A, 'preset-pc:47321': A, 'office-pc:47321': A });
  const policy = { presetServers: ['https://preset-pc'], allowedServers: null };
  const { servers, pinned } = await open(p.dir, { policy, probe: net.probe });
  assert.deepEqual(await servers.addHostedServer({ hostId: A, addresses: ['intranet:47321', 'preset-pc:47321'] }), { result: 'address-in-use' });
  assert.equal((await servers.addHostedServer({ hostId: A, addresses: ['intranet:47321', 'office-pc:47321'] })).result, 'added');
  assert.deepEqual([pinned('intranet'), pinned('preset-pc'), pinned('office-pc')], [[], [], [A]]);
  // And an ordinary server cannot be added over a pinned name.
  await assert.rejects(servers.add('https://office-pc'), /hosted on another computer/);
  await assert.rejects(servers.add('https://OFFICE-PC.:47321'), /hosted on another computer/);
  await servers.add('https://office-pc:47321');
  assert.deepEqual(pinned('office-pc'), [A]);
  assert.equal((await p.stored()).hosted?.length, 1);
});

test('a second server shares a name only where its own key answers, and never an address', async (t) => {
  const p = await profile(t);
  const keys: Record<string, string> = { 'office-pc:47321': A };
  const net = network(keys);
  const { servers, pinned } = await open(p.dir, { probe: net.probe });
  await servers.addHostedServer({ hostId: A, addresses: ['office-pc:47321'] });

  assert.deepEqual(await servers.addHostedServer({ hostId: B, addresses: ['office-pc:47321'] }), { result: 'address-in-use' });
  // B's link names A's computer, where B's key does not answer.
  keys['b-pc:47322'] = B;
  assert.equal((await servers.addHostedServer({ hostId: B, addresses: ['b-pc:47322', 'office-pc:47322'] })).result, 'added');
  assert.deepEqual(pinned('office-pc'), [A]);
  // Two workspaces on one computer.
  keys['office-pc:47322'] = B;
  assert.equal((await servers.addHostedServer({ hostId: B, addresses: ['b-pc:47322', 'office-pc:47322'] })).result, 'added');
  assert.deepEqual(pinned('office-pc').sort(), [A, B]);
});

test('a new hosted server never gets a sign-in stored for its address, and removing one forgets it', async (t) => {
  const p = await profile(t, { servers: [] }, { 'https://office-pc:47321': 'someone-elses', 'https://192.168.20.5:47321': 'another' });
  const net = network({ 'office-pc:47321': A });
  const chromium = recorder();
  const { servers, pinned } = await open(p.dir, { probe: net.probe, hostedFetch: chromium.fetch });
  await servers.addHostedServer({ hostId: A, addresses: ['office-pc:47321', '192.168.20.5:47321'] });
  assert.equal(await servers.getAccessToken('https://office-pc:47321'), null);
  assert.equal(await fs.readFile(path.join(p.dir, 'server-tokens.bin'), 'utf8'), 'enc:{}');
  assert.deepEqual(chromium.calls, []);

  await servers.select('https://office-pc:47321');
  await servers.remove('https://office-pc:47321');
  assert.deepEqual([origins(servers), servers.allowedOrigins(), pinned('office-pc'), pinned('192.168.20.5')], [[], [], [], []]);
  assert.equal(servers.list().selectedOrigin, null);
  assert.equal((await p.stored()).hosted, undefined);
});
