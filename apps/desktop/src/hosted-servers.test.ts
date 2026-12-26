import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { SignInClosed } from './loopback';
import { PinStore, type HostAddress } from './pins';
import { normalizePolicyServerOrigin } from './policy';
import type { probeAnswering, ProbeResult } from './probe';
import { makeTempDir } from './safe';
import { DesktopServers, parseHostedServers, type DesktopServersOptions, type TokenCipher } from './servers';

const A = 'A'.repeat(43);
const B = 'B'.repeat(43);
const KEY_A = `host:${A}`;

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
    const entries = Object.fromEntries(Object.entries(tokens).map(([key, refreshToken]) => [key, { refreshToken, user }]));
    await fs.writeFile(path.join(dir, 'server-tokens.bin'), `enc:${JSON.stringify(entries)}`);
  }
  return { dir, configFile, stored: async () => JSON.parse(await fs.readFile(configFile, 'utf8')) as { hosted?: unknown[] } };
}

/** Which key answers at each `host:port`. Records the addresses tried. */
function network(keys: Record<string, string>) {
  const tried: string[] = [];
  const text = (a: HostAddress) => `${a.host}:${a.port}`;
  const probe: typeof probeAnswering = async (addresses, hostId) => {
    tried.push(...addresses.map(text));
    const answering = addresses.filter((a) => keys[text(a)] === hostId);
    if (answering.length) return { result: 'match', addresses: answering };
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
    // Its name on another port.
    { hostId: B, address: 'office-pc:47322', addresses: ['office-pc:47322'] },
  ];
  const officePc = { host: 'office-pc', port: 47321 };
  assert.deepEqual(parseHostedServers([good, ...bad]), [
    { hostId: A, address: officePc, addresses: [officePc, { host: '192.168.20.5', port: 47321 }] },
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
    { [`host:${A}`]: 'hosted-refresh', 'https://review.example.com': 'ordinary-refresh' },
  );
  const node = recorder();
  const chromium = recorder();
  const { servers, pinned } = await open(p.dir, { fetchImpl: node.fetch, hostedFetch: chromium.fetch });
  assert.deepEqual([pinned('office-pc'), pinned('192.168.20.5'), pinned('review.example.com')], [[A], [A], []]);
  assert.deepEqual(origins(servers), ['https://review.example.com', 'https://office-pc:47321']);
  assert.deepEqual(servers.allowedOrigins(), ['https://review.example.com', 'https://office-pc:47321', 'https://192.168.20.5:47321']);
  assert.equal(servers.list().selectedOrigin, 'https://office-pc:47321');

  await servers.getAccessToken(KEY_A);
  await servers.getAccessToken('https://review.example.com');
  await servers.signOut(KEY_A);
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
  const p = await profile(t, { servers: [], hosted: [hostedEntry(A, 'office-pc:47321')] }, { [`host:${A}`]: 'hosted-refresh' });
  const node = recorder();
  const { servers } = await open(p.dir, { fetchImpl: node.fetch });
  // Not null, which would say the person is signed out.
  await assert.rejects(servers.getAccessToken(KEY_A), /cannot be reached/);
  await servers.signOut(KEY_A);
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
  // office-pc did not answer, so it is neither stored nor pinned.
  assert.deepEqual([pins.pinsFor('office-pc'), [...pins.pinsFor('192.168.20.5')!]], [null, [A]]);
  assert.deepEqual(origins(servers), ['https://192.168.20.5:47321']);
  assert.deepEqual(servers.allowedOrigins(), ['https://192.168.20.5:47321']);
  assert.deepEqual((await p.stored()).hosted, [hostedEntry(A, '192.168.20.5:47321')]);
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

test('an address that never answered is not pinned and is in nobody\'s way', async (t) => {
  const p = await profile(t);
  const keys: Record<string, string> = { '192.168.20.9:47321': B };
  const { servers, pinned } = await open(p.dir, { probe: network(keys).probe });
  await servers.addHostedServer({ hostId: B, addresses: ['b-pc:50000', '192.168.20.9:47321'] });
  assert.deepEqual([pinned('b-pc'), pinned('192.168.20.9')], [[], [B]]);
  keys['b-pc:50000'] = A;
  assert.equal((await servers.addHostedServer({ hostId: A, addresses: ['b-pc:50000'] })).result, 'added');
  assert.deepEqual(pinned('b-pc'), [A]);
});

test('a hosted server never gets a name another one has, on any port', async (t) => {
  const p = await profile(t);
  // Both answer, as they would for someone relaying the first server's port.
  const net = network({ 'office-pc:47321': A, 'office-pc:47322': B, '192.168.20.9:47322': B });
  const { servers, pinned } = await open(p.dir, { probe: net.probe });
  await servers.addHostedServer({ hostId: A, addresses: ['office-pc:47321'] });
  net.tried.length = 0;
  for (const address of ['office-pc:47321', 'office-pc:47322']) {
    assert.deepEqual(await servers.addHostedServer({ hostId: B, addresses: [address] }), { result: 'address-in-use' });
  }
  assert.deepEqual(net.tried, []);

  // It can still be reached at an address of its own.
  assert.equal((await servers.addHostedServer({ hostId: B, addresses: ['office-pc:47322', '192.168.20.9:47322'] })).result, 'added');
  assert.deepEqual([pinned('office-pc'), pinned('192.168.20.9')], [[A], [B]]);
});

test('two servers added at once cannot both take a name', async (t) => {
  const p = await profile(t);
  const net = network({ 'office-pc:47321': A, 'office-pc:47322': B });
  const { servers, pinned } = await open(p.dir, { probe: net.probe });
  const results = await Promise.all([
    servers.addHostedServer({ hostId: A, addresses: ['office-pc:47321'] }),
    servers.addHostedServer({ hostId: B, addresses: ['office-pc:47322'] }),
  ]);
  assert.deepEqual(results.map((r) => r.result).sort(), ['added', 'address-in-use']);
  assert.equal(pinned('office-pc').length, 1);
});

test('a stored ordinary server or preset leaves a hosted entry with its name unpinned and unlisted', async (t) => {
  const hosted = [hostedEntry(A, 'office-pc:47321'), hostedEntry(B, 'preset-pc:47321', '192.168.20.5:47321')];
  const p = await profile(t, { servers: ['https://office-pc:8443'], selectedOrigin: 'https://office-pc:47321', hosted });
  const { servers, pinned } = await open(p.dir, { policy: { presetServers: ['https://preset-pc'], allowedServers: null } });
  assert.deepEqual([pinned('office-pc'), pinned('preset-pc'), pinned('192.168.20.5')], [[], [], [B]]);
  assert.deepEqual(servers.allowedOrigins(), ['https://preset-pc', 'https://office-pc:8443', 'https://192.168.20.5:47321']);
  assert.equal(servers.list().selectedOrigin, null);
});

test('when a server moves, the selection moves with it and is saved', async (t) => {
  const hosted = [hostedEntry(A, 'office-pc:47321')];
  const p = await profile(t, { servers: ['https://review.example.com'], selectedOrigin: null, hosted }, { [`host:${A}`]: 'own-refresh' });
  const keys: Record<string, string> = { 'office-pc:47321': A };
  const { servers } = await open(p.dir, { probe: network(keys).probe });
  const addresses = ['office-pc:47321', '192.168.20.5:47321'];
  await servers.addHostedServer({ hostId: A, addresses });
  await servers.select(KEY_A);
  delete keys['office-pc:47321'];
  keys['192.168.20.5:47321'] = A;
  await servers.addHostedServer({ hostId: A, addresses });
  // The sign-in is the server's, so it goes with it.
  assert.equal(servers.list().servers.find((s) => s.hostId === A)!.signedIn, true);
  assert.equal(servers.list().selectedOrigin, 'https://192.168.20.5:47321');
  assert.equal((await open(p.dir)).servers.list().selectedOrigin, 'https://192.168.20.5:47321');

  // Another server's selection stays.
  await servers.select('https://review.example.com');
  await servers.addHostedServer({ hostId: A, addresses });
  assert.equal(servers.list().selectedOrigin, 'https://review.example.com');
});

test('a failed save puts back only that server, with its address and selection', async (t) => {
  /** Makes the next save of a file fail. */
  const failOnce = () =>
    t.mock.method(fs, 'rename', async () => Promise.reject(new Error('disk full')), { times: 1 });
  const p = await profile(t);
  const net = network({ 'office-pc:47321': A, '192.168.20.5:47321': A, 'b-pc:47321': B, 'c-pc:47321': 'C'.repeat(43) });
  const { servers, pinned } = await open(p.dir, { probe: net.probe });
  await servers.addHostedServer({ hostId: A, addresses: ['office-pc:47321'] });
  await servers.select(KEY_A);

  failOnce();
  await assert.rejects(servers.addHostedServer({ hostId: A, addresses: ['192.168.20.5:47321'] }), /disk full/);
  assert.deepEqual([pinned('office-pc'), pinned('192.168.20.5')], [[A], []]);
  assert.equal(servers.list().selectedOrigin, 'https://office-pc:47321');

  // One of two servers added at once fails to save; the other stays.
  failOnce();
  const names = ['b-pc', 'c-pc'];
  const results = await Promise.allSettled(
    [B, 'C'.repeat(43)].map((hostId, i) => servers.addHostedServer({ hostId, addresses: [`${names[i]}:47321`] })),
  );
  assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
  const kept = names.filter((_, i) => results[i]!.status === 'fulfilled');
  assert.deepEqual(origins(servers).sort(), [...kept, 'office-pc'].map((n) => `https://${n}:47321`).sort());
  assert.deepEqual(names.filter((n) => pinned(n).length), kept);
});

test('a server added again keeps its address in use and its own sign-in', async (t) => {
  const p = await profile(t, { servers: [], hosted: [hostedEntry(A, 'office-pc:47321')] }, { [`host:${A}`]: 'own-refresh' });
  const net = network({ 'office-pc:47321': A, '192.168.20.5:47321': A });
  const { servers } = await open(p.dir, { probe: net.probe });
  const added = await servers.addHostedServer({ hostId: A, addresses: ['192.168.20.5:47321', 'office-pc:47321'] });
  assert.equal(added.result === 'added' && added.origin, 'https://office-pc:47321');
  assert.equal(added.result === 'added' && added.state.servers[0]!.signedIn, true);
  assert.match(await fs.readFile(path.join(p.dir, 'server-tokens.bin'), 'utf8'), /own-refresh/);
});

test('at most 32 hosted servers, though a known one can still be added again', async (t) => {
  const hosted = Array.from({ length: 32 }, (_, i) => hostedEntry(String(i).padStart(43, 'x'), `pc-${i}:47321`));
  const p = await profile(t, { servers: [], hosted });
  const net = network({ 'office-pc:47321': A, 'pc-0:47321': hosted[0]!.hostId });
  const { servers, pinned } = await open(p.dir, { probe: net.probe });
  assert.deepEqual(await servers.addHostedServer({ hostId: A, addresses: ['office-pc:47321'] }), { result: 'full' });
  assert.deepEqual([pinned('office-pc'), (await p.stored()).hosted?.length], [[], 32]);
  assert.equal((await servers.addHostedServer({ hostId: hosted[0]!.hostId, addresses: ['pc-0:47321'] })).result, 'added');
});

test('a new hosted server never gets a sign-in stored for its address, and removing one forgets it', async (t) => {
  const p = await profile(t, { servers: [] }, { 'https://office-pc:47321': 'someone-elses', 'https://192.168.20.5:47321': 'another' });
  const net = network({ 'office-pc:47321': A, '192.168.20.5:47321': A });
  const chromium = recorder();
  const { servers, pinned } = await open(p.dir, { probe: net.probe, hostedFetch: chromium.fetch });
  await servers.addHostedServer({ hostId: A, addresses: ['office-pc:47321', '192.168.20.5:47321'] });
  assert.equal(await servers.getAccessToken(KEY_A), null);
  // What an address had stored is not this server's, and is not sent to it.
  assert.deepEqual(chromium.calls, []);
  assert.equal(servers.list().servers[0]!.signedIn, false);

  await servers.select(KEY_A);
  await servers.remove(KEY_A);
  assert.deepEqual([origins(servers), servers.allowedOrigins(), pinned('office-pc'), pinned('192.168.20.5')], [[], [], [], []]);
  assert.equal(servers.list().selectedOrigin, null);
  assert.equal((await p.stored()).hosted, undefined);
});

const TWO = ['office-pc:47321', '192.168.20.5:47321'];
const moveTo = (keys: Record<string, string>, address: string) => {
  for (const known of Object.keys(keys)) delete keys[known];
  keys[address] = A;
};
const ordinary = 'https://review.example.com';

async function moving(t: TestContext, options: Partial<DesktopServersOptions> = {}) {
  const p = await profile(
    t,
    { servers: [ordinary], selectedOrigin: 'https://office-pc:47321', hosted: [hostedEntry(A, ...TWO)] },
    { [`host:${A}`]: 'hosted-refresh', [ordinary]: 'ordinary-refresh' },
  );
  const keys: Record<string, string> = { 'office-pc:47321': A };
  const net = network(keys);
  const chromium = recorder();
  const clock = { now: 1_000_000 };
  const opened = await open(p.dir, { probe: net.probe, hostedFetch: chromium.fetch, now: () => clock.now, ...options });
  return { ...opened, p, keys, net, chromium, clock };
}

test('a hosted server is found at another address, with its sign-in and selection', async (t) => {
  const { servers, p, keys, chromium } = await moving(t);
  moveTo(keys, '192.168.20.5:47321');

  assert.deepEqual(await servers.locate(KEY_A), { origin: 'https://192.168.20.5:47321' });
  const listed = servers.list();
  assert.equal(listed.selectedOrigin, 'https://192.168.20.5:47321');
  assert.deepEqual(listed.servers.map((s) => [s.origin, s.hostId, s.signedIn]), [
    [ordinary, null, true],
    ['https://192.168.20.5:47321', A, true],
  ]);
  // The same sign-in, sent to the new address only.
  assert.equal((await servers.getAccessToken(KEY_A))?.accessToken, 'access');
  assert.deepEqual(chromium.calls.map((c) => c.url), ['https://192.168.20.5:47321/api/auth/desktop/refresh']);
  assert.match(String(chromium.calls[0]!.init?.body), /hosted-refresh/);

  // servers.json holds origins as before, and the next start has the new one.
  assert.equal((await p.stored() as { selectedOrigin?: string }).selectedOrigin, 'https://192.168.20.5:47321');
  const tokens = JSON.parse((await fs.readFile(path.join(p.dir, 'server-tokens.bin'), 'utf8')).slice(4)) as object;
  assert.deepEqual(Object.keys(tokens).sort(), [`host:${A}`, ordinary]);
  // An older version reads each name as an origin: it leaves this one out and keeps the others.
  assert.equal(normalizePolicyServerOrigin(`host:${A}`), null);
  const again = (await open(p.dir)).servers.list();
  assert.equal(again.selectedOrigin, 'https://192.168.20.5:47321');
  assert.equal(again.servers[1]!.signedIn, true);
});

test('a wrong key or no answer moves nothing and sends nothing', async (t) => {
  const { servers, keys, chromium, clock } = await moving(t);
  for (const answering of [{ '192.168.20.5:47321': B }, {}] as Record<string, string>[]) {
    for (const known of Object.keys(keys)) delete keys[known];
    Object.assign(keys, answering);
    clock.now += 60_000;
    assert.deepEqual(await servers.locate(KEY_A), { origin: 'https://office-pc:47321' });
    assert.equal(servers.list().selectedOrigin, 'https://office-pc:47321');
  }
  assert.deepEqual(chromium.calls, []);
});

test('the address in use is kept while it answers, and only hosted servers are searched for', async (t) => {
  const { servers, keys, net, clock } = await moving(t);
  moveTo(keys, '192.168.20.5:47321');
  await servers.locate(KEY_A);
  // The first listed answers again, and the one in use still does.
  keys['office-pc:47321'] = A;
  clock.now += 60_000;
  assert.deepEqual(await servers.locate(KEY_A), { origin: 'https://192.168.20.5:47321' });
  net.tried.length = 0;
  assert.equal(await servers.locate(ordinary), null);
  assert.equal(await servers.locate('https://elsewhere.example.com'), null);
  assert.deepEqual(net.tried, []);
});

test('searches are shared, and not repeated at once', async (t) => {
  const { servers, net, clock } = await moving(t);
  await Promise.all([servers.locate(KEY_A), servers.locate(KEY_A)]);
  assert.equal(net.tried.length, TWO.length);
  clock.now += 9_000;
  await servers.locate(KEY_A);
  assert.equal(net.tried.length, TWO.length);
  clock.now += 1_000;
  await servers.locate(KEY_A);
  assert.equal(net.tried.length, 2 * TWO.length);
  // A clock set back.
  clock.now -= 3_600_000;
  await servers.locate(KEY_A);
  assert.equal(net.tried.length, 3 * TWO.length);
});

test('a server removed while it is searched for stays removed', async (t) => {
  let answer = () => {};
  const held: typeof probeAnswering = (addresses) =>
    new Promise((resolve) => (answer = () => resolve({ result: 'match', addresses: [addresses[1]!] })));
  const { servers, p } = await moving(t, { probe: held });
  const search = servers.locate(KEY_A);
  await servers.remove(KEY_A);
  answer();
  assert.equal(await search, null);
  assert.equal((await p.stored()).hosted, undefined);
  assert.equal(servers.list().selectedOrigin, null);
});

test('two windows asking at once share one refresh', async (t) => {
  const chromium = recorder();
  const { servers } = await moving(t, { hostedFetch: chromium.fetch });
  await Promise.all(TWO.map(() => servers.getAccessToken(KEY_A, { forceRefresh: true })));
  assert.equal(chromium.calls.length, 1);
});

test('a server that cannot be asked is not a sign-out, hosted or not', async (t) => {
  const down: typeof fetch = async () => {
    throw new TypeError('fetch failed');
  };
  const busy: typeof fetch = async () => new Response('', { status: 503 });
  for (const hostedFetch of [down, busy]) {
    const { servers } = await moving(t, { hostedFetch, fetchImpl: hostedFetch });
    await assert.rejects(servers.getAccessToken(KEY_A), /cannot be reached/);
    await assert.rejects(servers.getAccessToken(ordinary), /cannot be reached/);
    assert.equal(servers.list().servers.every((s) => s.signedIn), true);
  }
});

test('a managed policy keeps a hosted sign-in while one of its addresses is allowed', async (t) => {
  const allowedServers = ['https://192.168.20.5:47321'];
  const { servers } = await moving(t, { policy: { presetServers: [], allowedServers } });
  assert.deepEqual(servers.list().servers.map((s) => [s.hostId, s.signedIn]), [[A, true]]);
});

/**
 * A is at office-pc. It moves and is added again with its new address only; then B, another computer,
 * is added at the address A left. A window opened before all that still has `OLD`.
 */
const OLD = 'https://office-pc:47321';
const NEW = 'https://192.168.20.5:47321';
const KEY_B = `host:${B}`;

/** A fetch that also answers a sign-in, and keeps the tokens each computer is sent. */
function signInFetch(calls: string[]): typeof fetch {
  return async (input, init) => {
    const body = JSON.parse(String(init?.body)) as { refresh_token?: string };
    calls.push([String(input), body.refresh_token].filter(Boolean).join(' '));
    return new Response(JSON.stringify({ access_token: 'access', refresh_token: 'next', expires_in: 900, user }), { status: 200 });
  };
}

const listen: NonNullable<DesktopServersOptions['listen']> = async () => ({
  redirectUri: 'http://127.0.0.1:1/callback',
  code: Promise.resolve('code'),
  close: () => undefined,
});

async function replaced(t: TestContext) {
  const p = await profile(t, { servers: [], hosted: [hostedEntry(A, 'office-pc:47321')] }, { [KEY_A]: 'a-refresh', [KEY_B]: 'b-refresh' });
  const keys: Record<string, string> = { '192.168.20.5:47321': A };
  const sent: string[] = [];
  const browser: string[] = [];
  const opened = await open(p.dir, {
    probe: network(keys).probe,
    hostedFetch: signInFetch(sent),
    listen,
    openExternal: async (url) => void browser.push(new URL(url).origin),
  });
  await opened.servers.addHostedServer({ hostId: A, addresses: ['192.168.20.5:47321'] });
  const addB = async () => {
    keys['office-pc:47321'] = B;
    await opened.servers.addHostedServer({ hostId: B, addresses: ['office-pc:47321'] });
  };
  const signedIn = () => Object.fromEntries(opened.servers.list().servers.map((s) => [s.hostId === A ? 'A' : 'B', s.signedIn]));
  return { ...opened, p, sent, browser, addB, signedIn };
}

test('between moving and another computer taking its address, a server is not signed out', async (t) => {
  const { servers, sent } = await replaced(t);
  assert.equal((await servers.getAccessToken(KEY_A))?.accessToken, 'access');
  assert.deepEqual(sent, [`${NEW}/api/auth/desktop/refresh a-refresh`]);
});

test('every call naming a server by its key reaches that server, not the one now at its old address', async (t) => {
  const { servers, sent, browser, addB, signedIn } = await replaced(t);
  await addB();

  assert.equal((await servers.getAccessToken(KEY_A))?.accessToken, 'access');
  assert.deepEqual(await servers.locate(KEY_A), { origin: NEW });
  assert.equal((await servers.select(KEY_A)).selectedOrigin, NEW);
  assert.equal((await servers.signIn(KEY_A)).origin, NEW);
  assert.deepEqual(browser, [NEW]);
  await servers.signOut(KEY_A);
  assert.deepEqual(signedIn(), { A: false, B: true });
  await servers.remove(KEY_A);
  assert.deepEqual(signedIn(), { B: true });
  assert.ok(sent.every((call) => call.startsWith(NEW)), sent.join('\n'));
  assert.ok(sent.every((call) => !call.includes('b-refresh')), sent.join('\n'));
});

test('the address a hosted server was at names no server: nothing is sent, signed out or removed', async (t) => {
  const { servers, sent, browser, addB, signedIn } = await replaced(t);
  await addB();
  await servers.select(KEY_A);

  await assert.rejects(servers.getAccessToken(OLD), /named by its key/);
  await assert.rejects(servers.signOut(OLD), /named by its key/);
  await assert.rejects(servers.remove(OLD), /named by its key/);
  await assert.rejects(servers.signIn(OLD), /Add this server/);
  await assert.rejects(servers.select(OLD), /Add this server/);
  assert.equal(await servers.locate(OLD), null);
  assert.deepEqual([sent, browser, signedIn()], [[], [], { A: true, B: true }]);
  assert.equal(servers.list().selectedOrigin, NEW);
  // A key that is not one.
  for (const name of ['host:short', `host:${A}x`, A]) await assert.rejects(servers.getAccessToken(name), /valid https/);
});

test('a sign-in is finished where the server is when the browser answers', async (t) => {
  let answer = (_code: string) => {};
  const code = new Promise<string>((resolve) => (answer = resolve));
  const sent: string[] = [];
  const { servers, keys } = await moving(t, {
    hostedFetch: signInFetch(sent),
    listen: async () => ({ redirectUri: 'http://127.0.0.1:1/callback', code, close: () => undefined }),
  });
  const signing = servers.signIn(KEY_A);
  moveTo(keys, '192.168.20.5:47321');
  await servers.locate(KEY_A);
  answer('code');
  assert.equal((await signing).origin, NEW);
  assert.deepEqual(sent, [`${NEW}/api/auth/desktop/token`]);
});

test('signing out or removing while the browser is open ends the session it would have made', async (t) => {
  for (const name of [KEY_A, ordinary]) {
    for (const undo of ['signOut', 'remove'] as const) {
      // Removal before the token request leaves nothing to ask with, so that one is made while it is out.
      const calls: string[] = [];
      let release = () => {};
      let asked = () => {};
      const sent = new Promise<void>((resolve) => (asked = resolve));
      const gate = new Promise<void>((resolve) => (release = resolve));
      const answer: typeof fetch = async (input, init) => {
        if (String(input).endsWith('/token')) {
          asked();
          await gate;
        }
        return signInFetch(calls)(input, init);
      };
      const { servers } = await moving(t, { hostedFetch: answer, fetchImpl: answer, listen });
      const signing = servers.signIn(name);
      await sent;
      await servers[undo](name);
      release();
      await assert.rejects(signing, `${name} ${undo}`);
      const logout = calls.filter((call) => call.endsWith('/api/auth/desktop/logout next'));
      assert.equal(logout.length, 1, `${name} ${undo}: ${calls.join(', ')}`);
      assert.ok(servers.list().servers.every((s) => !s.signedIn || (s.hostId ? KEY_A : s.origin) !== name), `${name} ${undo}`);
    }
  }
});

test('a browser sign-in that cannot be saved is ended, and says so without a path', async (t) => {
  for (const name of [KEY_A, ordinary]) {
    const calls: string[] = [];
    const answer = signInFetch(calls);
    const { servers, p } = await moving(t, { hostedFetch: answer, fetchImpl: answer, listen });
    // Nothing to go back to.
    await servers.signOut(name);
    const rename = t.mock.method(fs, 'rename', async () => Promise.reject(new Error(`EACCES: ${p.dir}`)), { times: 1 });
    await assert.rejects(servers.signIn(name), { message: 'sign-in-not-saved' });
    rename.mock.restore();
    assert.ok(calls.some((call) => call.endsWith('/api/auth/desktop/logout next')), calls.join(', '));
    assert.equal(servers.list().servers.find((s) => (s.hostId ? KEY_A : s.origin) === name)!.user?.email ?? null, null);
    assert.equal(await servers.getAccessToken(name), null);
  }
});

test('an answer far longer than any sign-in’s is not read in, at the token exchange or a refresh', async (t) => {
  // Good tokens, padded out: what is refused is the size.
  const long = () => new Response(JSON.stringify({ access_token: 'access', refresh_token: 'next', expires_in: 900, user, padding: 'x'.repeat(1_000_000) }), { status: 200 });
  for (const name of [KEY_A, ordinary]) {
    const { servers } = await moving(t, { hostedFetch: async () => long(), fetchImpl: async () => long(), listen });
    await assert.rejects(servers.getAccessToken(name), /cannot be reached/, name);
    assert.ok(servers.list().servers.every((s) => s.signedIn), name);
    await assert.rejects(servers.signIn(name), /Sign-in failed/, name);
  }
});

test('signing in and out after a move use the address in use', async (t) => {
  const sent: string[] = [];
  const browser: string[] = [];
  const { servers, keys } = await moving(t, {
    hostedFetch: signInFetch(sent),
    listen,
    openExternal: async (url) => void browser.push(new URL(url).origin),
  });
  moveTo(keys, '192.168.20.5:47321');
  await servers.locate(KEY_A);
  await servers.signIn(KEY_A);
  await servers.signOut(KEY_A);
  assert.deepEqual(browser, [NEW]);
  assert.deepEqual(sent, [`${NEW}/api/auth/desktop/token`, `${NEW}/api/auth/desktop/logout next`]);
});

test('a refresh answered with a cut-off or wrong body is not a sign-out', async (t) => {
  for (const body of ['{"access_token":"ac', '', 'null', '{}', '{"access_token":"a"}']) {
    const answer: typeof fetch = async () => new Response(body, { status: 200 });
    const { servers } = await moving(t, { hostedFetch: answer, fetchImpl: answer });
    await assert.rejects(servers.getAccessToken(KEY_A), /cannot be reached/, body);
    await assert.rejects(servers.getAccessToken(ordinary), /cannot be reached/, body);
    assert.equal(servers.list().servers.every((s) => s.signedIn), true);
  }
});

test('only the addresses policy allows are searched, or moved to', async (t) => {
  const hosted = [hostedEntry(A, 'office-pc:47321', '192.168.20.5:47321', '192.168.20.6:47321')];
  const p = await profile(t, { servers: [], hosted });
  const net = network({ '192.168.20.5:47321': A, '192.168.20.6:47321': A });
  const policy = { presetServers: [], allowedServers: ['https://office-pc:47321', 'https://192.168.20.6:47321'] };
  const { servers } = await open(p.dir, { policy, probe: net.probe });
  assert.deepEqual(await servers.locate(KEY_A), { origin: 'https://192.168.20.6:47321' });
  assert.deepEqual(net.tried, ['office-pc:47321', '192.168.20.6:47321']);
});

test('a hosted sign-in the policy no longer allows is dropped', async (t) => {
  const p = await profile(
    t,
    { servers: [ordinary], hosted: [hostedEntry(A, ...TWO)] },
    { [KEY_A]: 'hosted-refresh', [ordinary]: 'ordinary-refresh' },
  );
  const { servers } = await open(p.dir, { policy: { presetServers: [], allowedServers: [ordinary] }, fetchImpl: recorder().fetch });
  // Writes the sign-ins that are still kept.
  await servers.getAccessToken(ordinary);
  const kept = JSON.parse((await fs.readFile(path.join(p.dir, 'server-tokens.bin'), 'utf8')).slice(4)) as object;
  assert.deepEqual(Object.keys(kept), [ordinary]);
});

test('a server listed as ordinary at a hosted address is the ordinary one', async (t) => {
  const p = await profile(t, { servers: [OLD], hosted: [hostedEntry(A, 'office-pc:47321')] }, { [OLD]: 'ordinary-refresh', [KEY_A]: 'a-refresh' });
  const node = recorder();
  const { servers } = await open(p.dir, { fetchImpl: node.fetch });
  assert.deepEqual(servers.list().servers.map((s) => [s.origin, s.hostId]), [[OLD, null]]);
  await servers.getAccessToken(OLD);
  assert.match(String(node.calls[0]!.init?.body), /ordinary-refresh/);
  // And the hosted one, with no address of its own, is not in use.
  assert.equal(await servers.getAccessToken(KEY_A), null);
  await servers.signOut(KEY_A);
  assert.equal(node.calls.length, 1);
});

test('asking where a server not in use is starts no search, then or later', async (t) => {
  const p = await profile(t);
  const net = network({ 'office-pc:47321': A });
  const { servers } = await open(p.dir, { probe: net.probe, now: () => 1_000_000 });
  assert.equal(await servers.locate(KEY_A), null);
  assert.deepEqual(net.tried, []);
  await servers.addHostedServer({ hostId: A, addresses: ['office-pc:47321'] });
  net.tried.length = 0;
  await servers.locate(KEY_A);
  assert.deepEqual(net.tried, ['office-pc:47321']);
});

/** A hosted fetch whose /config.json has this `host` block. */
function saying(host: unknown) {
  const asked: string[] = [];
  const fetch_: typeof fetch = async (input) => {
    asked.push(String(input));
    return new Response(JSON.stringify({ mode: 'server', host }), { status: 200 });
  };
  return { asked, fetch: fetch_ };
}

test('identify keeps the name, and only the listed addresses where the key answers', async (t) => {
  const p = await profile(t, { servers: [], selectedOrigin: null, hosted: [hostedEntry(A, 'office-pc:47321')] });
  const net = network({ 'office-pc:47321': A, '192.168.20.5:47321': A, 'b-pc:47321': B });
  const server = saying({ id: A, name: 'Studio PC', addresses: ['192.168.20.5:47321', 'b-pc:47321', 'gone-pc:47321', 'example.com:443'] });
  const { servers, pinned } = await open(p.dir, { probe: net.probe, hostedFetch: server.fetch });
  const state = await servers.identify(KEY_A);
  assert.deepEqual(server.asked, ['https://office-pc:47321/config.json']);
  assert.equal(state.servers[0]!.name, 'Studio PC');
  assert.deepEqual(await p.stored().then((s) => s.hosted), [
    { hostId: A, address: 'office-pc:47321', addresses: ['office-pc:47321', '192.168.20.5:47321'], name: 'Studio PC' },
  ]);
  assert.deepEqual(pinned('192.168.20.5'), [A]);
  assert.deepEqual(pinned('b-pc'), []);
  assert.deepEqual(pinned('gone-pc'), []);
  assert.equal((await open(p.dir)).servers.list().servers[0]!.name, 'Studio PC');
});

test('identify ignores a block about another key, and a name that cannot be shown', async (t) => {
  const p = await profile(t, { servers: [], selectedOrigin: null, hosted: [hostedEntry(A, 'office-pc:47321')] });
  const net = network({ 'office-pc:47321': A, '192.168.20.5:47321': A });
  const other = saying({ id: B, name: 'Other PC', addresses: ['192.168.20.5:47321'] });
  const { servers } = await open(p.dir, { probe: net.probe, hostedFetch: other.fetch });
  await servers.identify(KEY_A);
  assert.deepEqual(net.tried, []);
  assert.equal(servers.list().servers[0]!.name, null);

  const hostile = saying({ id: A, name: 'a‮b', addresses: [] });
  const again = (await open(p.dir, { probe: net.probe, hostedFetch: hostile.fetch })).servers;
  await again.identify(KEY_A);
  assert.equal(again.list().servers[0]!.name, null);
});

test('identify stops reading an answer that is too long, and keeps nothing from it', async (t) => {
  const p = await profile(t, { servers: [], selectedOrigin: null, hosted: [hostedEntry(A, 'office-pc:47321')] });
  const block = JSON.stringify({ host: { id: A, name: 'Studio PC', addresses: [] } });
  let sent = 0;
  let cancelled = false;
  // A good block, then 16 MiB of spaces.
  const endless: typeof fetch = async () =>
    new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent === 0) controller.enqueue(new TextEncoder().encode(block));
          else if (sent > 256) return controller.close();
          else controller.enqueue(new Uint8Array(64 * 1024).fill(32));
          sent++;
        },
        cancel() {
          cancelled = true;
        },
      }),
    );
  const { servers } = await open(p.dir, { probe: network({ 'office-pc:47321': A }).probe, hostedFetch: endless });
  await servers.identify(KEY_A);
  assert.equal(servers.list().servers[0]!.name, null);
  assert.equal(cancelled, true);
  assert.ok(sent < 16, `read ${sent} pieces`);
});

test('identify adds no address that managed policy does not allow', async (t) => {
  const p = await profile(t, { servers: [], selectedOrigin: null, hosted: [hostedEntry(A, 'office-pc:47321')] });
  const net = network({ 'office-pc:47321': A, '192.168.20.5:47321': A });
  const server = saying({ id: A, name: 'PC', addresses: ['192.168.20.5:47321'] });
  const policy = { presetServers: [], allowedServers: ['https://office-pc:47321'] };
  const { servers, pinned } = await open(p.dir, { probe: net.probe, hostedFetch: server.fetch, policy });
  await servers.identify(KEY_A);
  assert.equal(servers.list().servers[0]!.name, 'PC');
  assert.deepEqual(((await p.stored()).hosted as { addresses: string[] }[])[0]!.addresses, ['office-pc:47321']);
  assert.deepEqual(pinned('192.168.20.5'), []);
});

test('identify asks nothing of an ordinary server', async (t) => {
  const p = await profile(t, { servers: ['https://review.example.com'], selectedOrigin: null });
  const server = saying({ id: A, name: 'x', addresses: [] });
  const { servers } = await open(p.dir, { fetchImpl: server.fetch, hostedFetch: server.fetch });
  await servers.identify('https://review.example.com');
  assert.deepEqual(server.asked, []);
});

test('at eight addresses, a new one takes the place of one that no longer answers, never of the one in use', async (t) => {
  const stored = Array.from({ length: 8 }, (_, i) => `10.0.0.${i + 1}:47321`);
  const p = await profile(t, { servers: [], selectedOrigin: null, hosted: [hostedEntry(A, ...stored)] });
  const net = network({ '10.0.0.2:47321': A, '10.0.0.9:47321': A });
  const { servers } = await open(p.dir, { probe: net.probe, hostedFetch: saying({ id: A, name: 'PC', addresses: ['10.0.0.9:47321'] }).fetch });
  await servers.identify(KEY_A);
  const [entry] = (await p.stored()).hosted as { address: string; addresses: string[] }[];
  assert.equal(entry!.address, stored[0]);
  assert.deepEqual(entry!.addresses, [stored[0], stored[1], ...stored.slice(3), '10.0.0.9:47321']);
});

test('adding a server again keeps an address that still answers', async (t) => {
  const p = await profile(t, { servers: [], selectedOrigin: null, hosted: [hostedEntry(A, '192.168.20.5:47321')] });
  const net = network({ '192.168.20.5:47321': A, 'office-pc:47321': A });
  const { servers } = await open(p.dir, { probe: net.probe });
  await servers.addHostedServer({ hostId: A, addresses: ['office-pc:47321'] });
  const [entry] = (await p.stored()).hosted as { address: string; addresses: string[] }[];
  assert.equal(entry!.address, '192.168.20.5:47321');
  // Stored ones are asked, and listed, first.
  assert.deepEqual(entry!.addresses, ['192.168.20.5:47321', 'office-pc:47321']);
});

test('a moving server goes to an address the loaded pages may connect to', async (t) => {
  const p = await profile(t, { servers: [], selectedOrigin: null, hosted: [hostedEntry(A, 'office-pc:47321', '192.168.20.5:47321')] });
  const net = network({ 'office-pc:47321': A });
  const config = saying({ id: A, name: 'PC', addresses: ['10.0.0.9:47321'] });
  const { servers } = await open(p.dir, { probe: net.probe, hostedFetch: config.fetch });
  servers.allowedOrigins();
  const keys: Record<string, string> = { 'office-pc:47321': A, '10.0.0.9:47321': A };
  const later = network(keys);
  const moving = (await open(p.dir, { probe: later.probe, hostedFetch: config.fetch })).servers;
  moving.allowedOrigins();
  await moving.identify(KEY_A);
  delete keys['office-pc:47321'];
  keys['192.168.20.5:47321'] = A;
  assert.deepEqual(await moving.locate(KEY_A), { origin: 'https://192.168.20.5:47321' });
});

test('a trial is pinned but stored only when kept, and discarding leaves nothing', async (t) => {
  const p = await profile(t, { servers: [], selectedOrigin: null });
  const net = network({ 'office-pc:47321': A });
  const sent = recorder();
  const { servers, pinned } = await open(p.dir, { probe: net.probe, hostedFetch: sent.fetch });
  const tried = await servers.tryHosted({ hostId: A, addresses: ['office-pc:47321'] });
  assert.ok('trial' in tried);
  assert.deepEqual(pinned('office-pc'), [A]);
  assert.deepEqual(servers.list().servers, []);
  assert.deepEqual(servers.allowedOrigins(), []);
  await tried.trial.send('/config.json');
  assert.equal(sent.calls[0]!.url, 'https://office-pc:47321/config.json');
  assert.equal(sent.calls[0]!.init?.credentials, 'omit');
  tried.trial.discard();
  assert.deepEqual(pinned('office-pc'), []);
  assert.equal((await p.stored()).hosted, undefined);

  const again = await servers.tryHosted({ hostId: A, addresses: ['office-pc:47321'] });
  assert.ok('trial' in again);
  const kept = await again.trial.keep({
    name: 'Studio PC',
    tokens: { accessToken: 'a', refreshToken: 'r', expiresIn: 900, user: { ...user, role: 'user' } },
  });
  assert.deepEqual(kept, { origin: 'https://office-pc:47321' });
  // The page loaded before may not connect to it until it is loaded again.
  assert.equal(servers.mayConnect(kept.origin), false);
  servers.pagesReloading();
  servers.allowedOrigins();
  assert.equal(servers.mayConnect(kept.origin), true);
  const state = servers.list();
  assert.equal(state.selectedOrigin, 'https://office-pc:47321');
  assert.deepEqual(state.servers.map((s) => [s.name, s.signedIn]), [['Studio PC', true]]);
  assert.deepEqual(pinned('office-pc'), [A]);
});

test('a trial does not take a name another server has', async (t) => {
  const p = await profile(t, { servers: [], selectedOrigin: null, hosted: [hostedEntry(B, 'office-pc:47321')] });
  const net = network({ 'office-pc:47321': A });
  const { servers } = await open(p.dir, { probe: net.probe });
  assert.deepEqual(await servers.tryHosted({ hostId: A, addresses: ['office-pc:47321'] }), { result: 'address-in-use' });
});

/** An ordinary server signed in to, whose refresh is answered by `answer`. */
async function refreshing(t: TestContext, answer: typeof fetch, options: Partial<DesktopServersOptions> = {}) {
  const p = await profile(t, { servers: [ordinary] }, { [ordinary]: 'kept-refresh' });
  const sent: string[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    sent.push((JSON.parse(String(init?.body)) as { refresh_token: string }).refresh_token);
    return answer(input, init);
  };
  const { servers } = await open(p.dir, { fetchImpl, ...options });
  const signedIn = () => servers.list().servers[0]!.signedIn;
  return { servers, sent, signedIn };
}

const reply = (status: number, body: string): typeof fetch => async () => new Response(body, { status });

test('only the server refusing the token signs out; anything else is no answer, and the same token is sent again', async (t) => {
  const none: [string, typeof fetch][] = [
    ['no connection', async () => Promise.reject(new TypeError('fetch failed'))],
    ['server error', reply(500, '{"error":"internal_error"}')],
    ['gateway error', reply(502, '<html>Bad gateway</html>')],
    ['unavailable', reply(503, '')],
    ['too many requests', reply(429, '{"error":"rate_limited"}')],
    ['a sign-in page in the way', reply(401, '<html>Sign in to the network</html>')],
    ['a refusal by something else', reply(403, '{"error":"blocked"}')],
    ['a cut-off body', reply(200, '{"access_token":"ac')],
    ['a wrong body', reply(200, '{}')],
  ];
  for (const [name, answer] of none) {
    const { servers, sent, signedIn } = await refreshing(t, answer);
    for (let i = 0; i < 2; i++) await assert.rejects(servers.getAccessToken(ordinary), /cannot be reached/, name);
    assert.deepEqual([sent, signedIn()], [['kept-refresh', 'kept-refresh'], true], name);
  }
  for (const [status, error] of [[401, 'invalid_grant'], [401, 'token_reused'], [400, 'invalid_grant']] as const) {
    const { servers, signedIn } = await refreshing(t, reply(status, JSON.stringify({ error })));
    assert.equal(await servers.getAccessToken(ordinary), null, error);
    assert.equal(signedIn(), false, error);
  }
});

test('a refresh that gets no answer in time is given up, and can be tried again', async (t) => {
  let asked = 0;
  const silent: typeof fetch = async (_input, init) => {
    asked += 1;
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal!.reason as Error));
    });
  };
  const { servers, signedIn } = await refreshing(t, silent, { refreshTimeoutMs: 20 });
  // Node does not wait for an AbortSignal's own timer.
  const awake = setInterval(() => undefined, 1000);
  t.after(() => clearInterval(awake));
  for (let i = 0; i < 2; i++) await assert.rejects(servers.getAccessToken(ordinary), /cannot be reached/);
  assert.deepEqual([asked, signedIn()], [2, true]);
});

test('a sign-out that gets no answer in time is given up, with the device signed out here', async (t) => {
  let aborted = false;
  const silent: typeof fetch = async (_input, init) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        aborted = true;
        reject(init.signal!.reason as Error);
      });
    });
  const { servers, signedIn } = await refreshing(t, silent, { refreshTimeoutMs: 20 });
  const gaveUp = new Promise((_resolve, reject) => setTimeout(() => reject(new Error('still waiting')), 5_000).unref());
  // Node does not wait for an AbortSignal's own timer.
  const awake = setInterval(() => undefined, 1000);
  t.after(() => clearInterval(awake));
  await Promise.race([servers.signOut(ordinary), gaveUp]);
  assert.deepEqual([aborted, signedIn()], [true, false]);
});

const newTokens = { accessToken: 'a', refreshToken: 'new-refresh', expiresIn: 900, user: { ...user, role: 'user' as const } };

test('a trial whose sign-in cannot be saved ends no session and selects nothing, so it can be tried again', async (t) => {
  const p = await profile(t, { servers: [], selectedOrigin: null, hosted: [hostedEntry(A, 'office-pc:47321')] }, { [KEY_A]: 'old-refresh' });
  const sent = recorder();
  let broken = true;
  const full: TokenCipher = {
    ...cipher,
    encryptString: (plain) => {
      if (broken && plain.includes('new-refresh')) throw new Error('disk full');
      return cipher.encryptString(plain);
    },
  };
  const { servers } = await open(p.dir, { probe: network({ 'office-pc:47321': A }).probe, hostedFetch: sent.fetch, cipher: full });
  const tried = await servers.tryHosted({ hostId: A, addresses: ['office-pc:47321'] });
  assert.ok('trial' in tried);
  await assert.rejects(tried.trial.keep({ name: null, tokens: newTokens }), { message: 'sign-in-not-saved' });
  assert.deepEqual(sent.calls, []);
  assert.equal(servers.list().selectedOrigin, null);
  assert.equal(servers.list().servers[0]!.signedIn, true);

  broken = false;
  await tried.trial.keep({ name: null, tokens: newTokens });
  assert.equal(servers.list().selectedOrigin, 'https://office-pc:47321');
  assert.deepEqual(sent.calls.map((c) => String(c.init?.body)), ['{"refresh_token":"old-refresh"}']);
});

test('a server removed while a trial is being kept is not selected, and keeps no sign-in', async (t) => {
  const p = await profile(t, { servers: [], selectedOrigin: null, hosted: [hostedEntry(A, 'office-pc:47321')] });
  const sent = recorder();
  const { servers } = await open(p.dir, { probe: network({ 'office-pc:47321': A }).probe, hostedFetch: sent.fetch });
  const tried = await servers.tryHosted({ hostId: A, addresses: ['office-pc:47321'] });
  assert.ok('trial' in tried);
  const kept = assert.rejects(tried.trial.keep({ name: null, tokens: newTokens }), SignInClosed);
  await servers.remove(KEY_A);
  await kept;
  assert.deepEqual(sent.calls.map((c) => String(c.init?.body)), ['{"refresh_token":"new-refresh"}']);
  assert.deepEqual(servers.list(), { ...servers.list(), servers: [], selectedOrigin: null });
  assert.equal((await open(p.dir)).servers.list().selectedOrigin, null);
});

/** A hosted server signed in to as `old-refresh`, whose refreshes wait until `answer` is called. */
async function heldRefresh(t: TestContext, options: Partial<DesktopServersOptions> = {}) {
  const p = await profile(t, { servers: [], selectedOrigin: null, hosted: [hostedEntry(A, 'office-pc:47321')] }, { [KEY_A]: 'old-refresh' });
  const sent: string[] = [];
  let answer = () => {};
  const gate = new Promise<void>((done) => (answer = done));
  const hostedFetch: typeof fetch = async (input, init) => {
    if (!String(input).endsWith('/refresh')) return new Response('{}', { status: 200 });
    sent.push((JSON.parse(String(init?.body)) as { refresh_token: string }).refresh_token);
    await gate;
    return new Response(JSON.stringify({ access_token: 'rotated-access', refresh_token: 'rotated-refresh', expires_in: 900, user }), { status: 200 });
  };
  const { servers } = await open(p.dir, { probe: network({ 'office-pc:47321': A }).probe, hostedFetch, ...options });
  const tried = await servers.tryHosted({ hostId: A, addresses: ['office-pc:47321'] });
  assert.ok('trial' in tried);
  return { p, servers, sent, answer, trial: tried.trial };
}

test('a refresh in flight while a new sign-in is saved answers with that sign-in, not as signed out', async (t) => {
  const { servers, answer, trial } = await heldRefresh(t);
  const refreshed = servers.getAccessToken(KEY_A);
  await trial.keep({ name: null, tokens: newTokens });
  answer();
  assert.equal((await refreshed)?.accessToken, 'a');
});

test('a save that fails puts back the session with the token a refresh made of it meanwhile', async (t) => {
  const full: TokenCipher = {
    ...cipher,
    encryptString: (plain) => {
      if (plain.includes('new-refresh')) throw new Error('disk full');
      return cipher.encryptString(plain);
    },
  };
  const { p, servers, sent, answer, trial } = await heldRefresh(t, { cipher: full });
  const refreshed = servers.getAccessToken(KEY_A);
  // The refresh is answered while the new sign-in is being written.
  const mkdir = fs.mkdir;
  let writes = 0;
  t.mock.method(fs, 'mkdir', async (...args: Parameters<typeof fs.mkdir>) => {
    // The first folder made is for the configuration, the second for the tokens.
    if (++writes === 2) {
      answer();
      await new Promise((done) => setTimeout(done, 100));
    }
    return mkdir(...args);
  });
  await assert.rejects(trial.keep({ name: null, tokens: newTokens }), { message: 'sign-in-not-saved' });
  assert.equal((await refreshed)?.accessToken, 'rotated-access');
  // What the next start sends.
  const after: string[] = [];
  const again = await open(p.dir, {
    probe: network({ 'office-pc:47321': A }).probe,
    hostedFetch: async (_input, init) => {
      after.push((JSON.parse(String(init?.body)) as { refresh_token: string }).refresh_token);
      return new Response('{}', { status: 500 });
    },
  });
  await assert.rejects(again.servers.getAccessToken(KEY_A), /cannot be reached/);
  assert.deepEqual([sent, after], [['old-refresh'], ['rotated-refresh']]);
});
