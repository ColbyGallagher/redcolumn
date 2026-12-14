import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { appCsp, CHAT_DEFAULT_HOSTS, helpCsp, redirectCsp, relayConnectSources, securityHeaders, timestampConnectSources } from './csp';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const directives = (csp: string) => new Map(csp.split(/;\s*/).map((d) => [d.split(' ')[0]!, d.split(' ').slice(1)]));

test('vercel.json sends exactly the headers csp.ts lists', () => {
  const vercel = JSON.parse(read('../../vercel.json')) as { headers: { source: string; headers: { key: string; value: string }[] }[] };
  assert.deepEqual(vercel.headers, [{ source: '/(.*)', headers: securityHeaders() }]);
});

test('the help page carries the help policy', () => {
  const html = read('../../public/help/index.html');
  const meta = /<meta http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)?.[1];
  assert.equal(meta, helpCsp());
});

test('the app policy lists cloud hosts only for the providers that are configured', () => {
  const none = appCsp({ microsoft: false });
  assert.ok(!/microsoft|sharepoint/.test(none), none);
  assert.deepEqual(directives(none).get('frame-src'), ["'none'"]);
  const ms = directives(appCsp({ microsoft: true }));
  assert.ok(ms.get('connect-src')!.some((h) => h === 'https://graph.microsoft.com'));
  assert.deepEqual(ms.get('frame-src'), ["'none'"]);
});

test('Dropbox hosts are allowed only when Dropbox is configured, and only its API and content hosts', () => {
  const without = directives(appCsp({ microsoft: true })).get('connect-src')!;
  assert.ok(!without.some((h) => /dropbox/.test(h)), without.join(' '));
  assert.equal(appCsp({ microsoft: false, dropbox: false }), appCsp({ microsoft: false }));
  const connect = directives(appCsp({ microsoft: false, dropbox: true })).get('connect-src')!;
  assert.deepEqual(connect.filter((h) => /dropbox/.test(h)), ['https://api.dropboxapi.com', 'https://content.dropboxapi.com']);
  assert.deepEqual(directives(appCsp({ microsoft: false, dropbox: true })).get('frame-src'), ["'none'"]);
});

test('the app may reach the community library host and no other GitHub host', () => {
  const connect = directives(appCsp({ microsoft: false })).get('connect-src')!;
  assert.deepEqual(connect, ["'self'", 'https://raw.githubusercontent.com']);
});

test('no policy allows inline script or eval', () => {
  for (const csp of [appCsp({ microsoft: true }), redirectCsp(), helpCsp()]) {
    const script = directives(csp).get('script-src')!;
    assert.ok(!script.includes("'unsafe-inline'") && !script.includes("'unsafe-eval'"), csp);
    assert.deepEqual(directives(csp).get('object-src'), ["'none'"]);
    assert.deepEqual(directives(csp).get('base-uri'), ["'none'"]);
  }
});

test('appCsp adds validated server http(s) and ws(s) origins to connect-src', () => {
  const csp = appCsp({
    microsoft: false,
    servers: ['https://review.example.com/', 'http://127.0.0.1:3000', 'http://insecure.example.com'],
  });
  const connect = directives(csp).get('connect-src')!;
  assert.deepEqual(connect, [
    "'self'",
    'https://raw.githubusercontent.com',
    'https://review.example.com',
    'wss://review.example.com',
    'http://127.0.0.1:3000',
    'ws://127.0.0.1:3000',
  ]);
});

test('time stamp servers for the browser build are added to connect-src as https origins only', () => {
  assert.deepEqual(timestampConnectSources(['https://tsa.example/stamp', 'https://tsa.example/other', 'http://plain.example/', 'https://u:p@x.example/', 'nonsense']), ['https://tsa.example']);
  const connect = directives(appCsp({ microsoft: false, timestampServers: ['https://tsa.example/stamp'] })).get('connect-src')!;
  assert.ok(connect.some((h) => h === 'https://tsa.example'));
  // None configured: the policy is as before.
  assert.equal(appCsp({ microsoft: false, timestampServers: [] }), appCsp({ microsoft: false }));
});

test('configured addresses cannot widen the policy or write into it', () => {
  // Each of these parses as a URL, and its origin would carry the `*`, `;` or quote into the policy.
  const hostile = ['https://*', 'https://*.example', "https://a.example;script-src", "https://a'b.example", 'https://a"b.example', 'https://$x.example'];
  assert.deepEqual(timestampConnectSources(hostile), []);
  assert.deepEqual(relayConnectSources(hostile), []);
  const policy = appCsp({ microsoft: false, servers: hostile, timestampServers: hostile, relays: hostile });
  assert.equal(policy, appCsp({ microsoft: false }));
  // Ordinary names, punycode and IP addresses still pass.
  assert.deepEqual(relayConnectSources(['https://relay-1.example.org:8443', 'https://bücher.example', 'https://10.0.0.5', 'http://[::1]:8787']), ['https://relay-1.example.org:8443', 'https://xn--bcher-kva.example', 'https://10.0.0.5', 'http://[::1]:8787']);
});

test('relays on another origin are added to connect-src: https, or http on this computer only', () => {
  assert.deepEqual(relayConnectSources(['https://relay.example:8443/x', 'http://192.168.1.20:8787', 'http://localhost:8787', 'https://u:p@relay.example', 'nonsense']), ['https://relay.example:8443', 'http://localhost:8787']);
  const connect = directives(appCsp({ microsoft: false, relays: ['https://relay.example'] })).get('connect-src')!;
  assert.ok(connect.some((h) => h === 'https://relay.example'));
  assert.ok(!connect.includes('wss://relay.example'), 'the relay is reached over https only');
  assert.equal(appCsp({ microsoft: false, relays: [] }), appCsp({ microsoft: false }));
});

test('chat hosts the build passes are added to connect-src: https, or http on this computer only', () => {
  const connect = directives(appCsp({ microsoft: false, chatHosts: [...CHAT_DEFAULT_HOSTS, 'https://llm.example/v1', 'http://llm.example'] })).get('connect-src')!;
  assert.deepEqual(connect.slice(2), [...CHAT_DEFAULT_HOSTS, 'https://llm.example']);
  // Without chat hosts the policy is as before.
  assert.equal(appCsp({ microsoft: false, chatHosts: [] }), appCsp({ microsoft: false }));
});
