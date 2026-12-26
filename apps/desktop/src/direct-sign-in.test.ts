import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { HostAddress } from './pins';
import type { probeAnswering, ProbeResult } from './probe';
import { makeTempDir } from './safe';
import { DesktopServers, type DesktopServersOptions, type TokenCipher } from './servers';

const A = 'A'.repeat(43);
const KEY_A = `host:${A}`;
const PASSWORD = 'correct horse battery staple';
const ORIGIN = 'https://office-pc:47321';
const user = { id: 'u1', email: 'alex@example.test', name: 'Alex', role: 'user', isAdmin: false };
const tokens = (n = 1) => ({ access_token: `access-${n}`, refresh_token: `refresh-${n}`, expires_in: 900, user });

const cipher: TokenCipher = {
  isEncryptionAvailable: () => true,
  encryptString: (plain) => Buffer.from(plain, 'utf8'),
  decryptString: (encrypted) => encrypted.toString('utf8'),
};

/** Which key answers at each `host:port`. */
function network(keys: Record<string, string>) {
  const probe: typeof probeAnswering = async (addresses, hostId) => {
    const text = (a: HostAddress) => `${a.host}:${a.port}`;
    const answering = addresses.filter((a) => keys[text(a)] === hostId);
    if (answering.length) return { result: 'match', addresses: answering };
    const result: Exclude<ProbeResult, 'match'> = addresses.some((a) => keys[text(a)]) ? 'wrong-key' : 'unreachable';
    return { result };
  };
  return probe;
}

type Answer = [number, unknown] | (() => Promise<[number, unknown]>);

/** A fetch that gives the answers in order (then 200 for anything else) and records what it was sent. */
function server(...answers: Answer[]) {
  const calls: { url: string; init: RequestInit; body: Record<string, string> }[] = [];
  const fetch_: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), init: init!, body: JSON.parse(String(init!.body)) as Record<string, string> });
    const next = answers.shift() ?? [200, {}];
    const [status, body] = typeof next === 'function' ? await next() : next;
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  };
  return { calls, fetch: fetch_ };
}

const hostedEntry = (...addresses: string[]) => ({ hostId: A, address: addresses[0], addresses });

async function open(t: TestContext, options: Partial<DesktopServersOptions> = {}, addresses = ['office-pc:47321']) {
  const dir = makeTempDir('rc-direct-');
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(
    path.join(dir, 'servers.json'),
    JSON.stringify({ servers: ['https://review.example.com'], selectedOrigin: null, hosted: [hostedEntry(...addresses)] }),
  );
  const node = server();
  const servers = new DesktopServers({
    dir,
    policy: { presetServers: [], allowedServers: null },
    cipher,
    openExternal: async () => assert.fail('the browser was opened'),
    probe: network({ 'office-pc:47321': A }),
    fetchImpl: node.fetch,
    deviceName: 'TEST-PC',
    ...options,
  });
  await servers.load();
  const storedTokens = () => fs.readFile(path.join(dir, 'server-tokens.bin'), 'utf8').catch(() => '');
  const allFiles = async () => (await Promise.all((await fs.readdir(dir)).map((f) => fs.readFile(path.join(dir, f), 'utf8')))).join('\n');
  const signedIn = () => servers.list().servers.find((s) => s.hostId === A)!.signedIn;
  return { servers, node, storedTokens, allFiles, signedIn };
}

test('password then code: sent to the pinned server, tokens kept here under its key', async (t) => {
  const host = server([200, { mfa_required: true, challenge_token: 'challenge', expires_at: 'x' }], [200, { ...tokens(), user: { ...user, secret: 'no' } }]);
  const { servers, node, storedTokens, allFiles } = await open(t, { hostedFetch: host.fetch });
  assert.deepEqual(await servers.signInDirect(KEY_A, 'alex@example.test', PASSWORD), { mfaRequired: true, challengeToken: 'challenge' });
  assert.equal(await storedTokens(), '');
  // Exactly these fields: no token, and nothing extra the server put in the user.
  assert.deepEqual(await servers.signInCode(KEY_A, 'challenge', '123456'), { user });
  assert.deepEqual(
    host.calls.map((c) => [c.url, c.body]),
    [
      [`${ORIGIN}/api/auth/desktop/password`, { email: 'alex@example.test', password: PASSWORD, device_name: 'TEST-PC' }],
      [`${ORIGIN}/api/auth/desktop/mfa`, { challenge_token: 'challenge', code: '123456', device_name: 'TEST-PC' }],
    ],
  );
  assert.deepEqual([host.calls[0]!.init.redirect, host.calls[0]!.init.credentials, node.calls.length], ['error', 'omit', 0]);
  assert.ok((await storedTokens()).startsWith(`enc:{"host:${A}"`));
  assert.ok(!(await allFiles()).includes(PASSWORD));
  assert.equal((await servers.getAccessToken(KEY_A))!.accessToken, 'access-1');
});

test('only a hosted server is sent a password, whatever it or the page claims', async (t) => {
  const host = server();
  const { servers, node } = await open(t, { hostedFetch: host.fetch, probe: async () => assert.fail('probed') });
  assert.deepEqual(await servers.signInDirect('https://review.example.com', 'alex@example.test', PASSWORD), { error: 'off' });
  assert.deepEqual(await servers.signInCode('https://review.example.com', 'challenge', '123456'), { error: 'off' });
  // A hosted server's address does not name it, and an unknown key is not one in use.
  assert.deepEqual(await servers.signInDirect(ORIGIN, 'alex@example.test', PASSWORD), { error: 'off' });
  await assert.rejects(servers.signInDirect(`host:${'B'.repeat(43)}`, 'alex@example.test', PASSWORD), /Add this server/);
  assert.deepEqual([host.calls, node.calls], [[], []]);
});

test('nothing is sent unless the key answers; another address that has it is used', async (t) => {
  for (const [keys, error] of [
    [{ 'office-pc:47321': 'B'.repeat(43) }, 'wrong-computer'],
    [{}, 'unreachable'],
  ] as const) {
    const host = server();
    const { servers } = await open(t, { hostedFetch: host.fetch, probe: network(keys) });
    assert.deepEqual(await servers.signInDirect(KEY_A, 'alex@example.test', PASSWORD), { error });
    assert.deepEqual(host.calls, []);
  }
  const host = server([200, tokens()]);
  const moved = await open(t, { hostedFetch: host.fetch, probe: network({ '192.168.20.5:47321': A }) }, ['office-pc:47321', '192.168.20.5:47321']);
  assert.deepEqual(await moved.servers.signInDirect(KEY_A, 'alex@example.test', PASSWORD), { user });
  assert.equal(host.calls[0]!.url, 'https://192.168.20.5:47321/api/auth/desktop/password');
});

test('each refusal has its own answer, and nothing is stored', async (t) => {
  const cases: [Answer, string][] = [
    [[401, { error: 'invalid_credentials' }], 'credentials'],
    [[401, { error: 'invalid_code' }], 'code'],
    [[401, { error: 'invalid_challenge' }], 'expired'],
    [[429, { statusCode: 429 }], 'too-many'],
    [[404, 'Not found'], 'off'],
    [[503, { error: 'totp_unavailable' }], 'two-factor-unavailable'],
    [[502, '<html>'], 'failed'],
    [[401, { error: '__proto__' }], 'failed'],
    [[401, { error: 'toString' }], 'failed'],
    [[200, 'not json'], 'failed'],
    [[200, { mfa_required: true }], 'failed'],
    [[200, { ...tokens(), refresh_token: 7 }], 'failed'],
    [[200, { ...tokens(), user: { id: 'u1' } }], 'failed'],
    [() => Promise.reject(new TypeError(`refused ${PASSWORD}`)), 'unreachable'],
  ];
  for (const [answer, error] of cases) {
    const host = server(answer);
    const { servers, storedTokens, signedIn } = await open(t, { hostedFetch: host.fetch });
    assert.deepEqual(await servers.signInDirect(KEY_A, 'alex@example.test', PASSWORD), { error });
    assert.deepEqual([await storedTokens(), signedIn()], ['', false]);
  }
});

test('arguments too long or empty are refused without being sent', async (t) => {
  const host = server();
  const { servers } = await open(t, { hostedFetch: host.fetch });
  const long = 'x'.repeat(20_000);
  for (const [email, password] of [['', PASSWORD], [long, PASSWORD], ['a@example.test', ''], ['a@example.test', long]]) {
    assert.deepEqual(await servers.signInDirect(KEY_A, email!, password!), { error: 'credentials' });
  }
  assert.deepEqual(await servers.signInCode(KEY_A, '', '123456'), { error: 'expired' });
  assert.deepEqual(await servers.signInCode(KEY_A, long, '123456'), { error: 'expired' });
  assert.deepEqual(await servers.signInCode(KEY_A, 'challenge', long), { error: 'code' });
  for (const name of ['', 'host:', 'file:///x', 'https://office-pc:47321/path', '__proto__']) {
    await assert.rejects(servers.signInDirect(name, 'a@example.test', PASSWORD), (err: Error) => !err.message.includes(PASSWORD));
  }
  assert.deepEqual(host.calls, []);
});

/** An answer that waits for `release`. */
function held(answer: [number, unknown]) {
  let release = () => {};
  let started = () => {};
  const sent = new Promise<void>((done) => (started = done));
  const wait = new Promise<void>((done) => (release = done));
  const give = async () => {
    started();
    await wait;
    return answer;
  };
  return { give, sent, release: () => release() };
}

test('signing out or removing the server while signing in keeps nothing and ends the session there', async (t) => {
  for (const act of ['signOut', 'remove'] as const) {
    const slow = held([200, tokens()]);
    const host = server(slow.give);
    const { servers, storedTokens } = await open(t, { hostedFetch: host.fetch });
    const signing = servers.signInDirect(KEY_A, 'alex@example.test', PASSWORD);
    await slow.sent;
    await servers[act](KEY_A);
    slow.release();
    assert.deepEqual(await signing, { error: 'interrupted' });
    assert.ok(!(await storedTokens()).includes('refresh-1'));
    const logout = host.calls.at(-1)!;
    assert.deepEqual([logout.url, logout.body], [`${ORIGIN}/api/auth/desktop/logout`, { refresh_token: 'refresh-1' }]);
  }
});

test('of two sign-ins under way, as from two windows, one is kept and the other ended', async (t) => {
  const slow = held([200, tokens(1)]);
  const host = server(slow.give, [200, tokens(2)]);
  const { servers, storedTokens } = await open(t, { hostedFetch: host.fetch });
  const first = servers.signInDirect(KEY_A, 'alex@example.test', PASSWORD);
  await slow.sent;
  assert.deepEqual(await servers.signInDirect(KEY_A, 'alex@example.test', PASSWORD), { user });
  slow.release();
  assert.deepEqual(await first, { error: 'interrupted' });
  assert.ok((await storedTokens()).includes('refresh-2'));
  assert.ok(!(await storedTokens()).includes('refresh-1'));
  assert.deepEqual(host.calls.at(-1)!.body, { refresh_token: 'refresh-1' });
});

const LOGOUT = `${ORIGIN}/api/auth/desktop/logout`;
/** An answer that never comes. */
const never: Answer = () => new Promise(() => {});

test('ending a session that is not kept does not hold up the answer', { timeout: 5000 }, async (t) => {
  const slow = held([200, tokens()]);
  const host = server(slow.give, never);
  const { servers } = await open(t, { hostedFetch: host.fetch });
  const signing = servers.signInDirect(KEY_A, 'alex@example.test', PASSWORD);
  await slow.sent;
  await servers.signOut(KEY_A);
  slow.release();
  assert.deepEqual(await signing, { error: 'interrupted' });
  const logout = host.calls.at(-1)!;
  assert.equal(logout.url, LOGOUT);
  // And it is given up on in the end.
  assert.ok(logout.init.signal);
});

test('an answer far longer than any sign-in’s is not read in', async (t) => {
  const host = server([200, { ...tokens(), padding: 'x'.repeat(1_000_000) }]);
  const { servers, signedIn } = await open(t, { hostedFetch: host.fetch });
  assert.deepEqual(await servers.signInDirect(KEY_A, 'alex@example.test', PASSWORD), { error: 'failed' });
  assert.equal(signedIn(), false);
});

test('tokens that come with no usable user are ended on the server', async (t) => {
  const host = server([200, { ...tokens(), user: { id: 'u1' } }]);
  const { servers, signedIn } = await open(t, { hostedFetch: host.fetch });
  assert.deepEqual(await servers.signInDirect(KEY_A, 'alex@example.test', PASSWORD), { error: 'failed' });
  assert.deepEqual([host.calls.at(-1)!.url, host.calls.at(-1)!.body], [LOGOUT, { refresh_token: 'refresh-1' }]);
  assert.equal(signedIn(), false);
});

test('a sign-in that cannot be saved is not kept in memory either, and is ended on the server', async (t) => {
  const host = server([200, tokens()]);
  const { servers, signedIn, storedTokens } = await open(t, { hostedFetch: host.fetch });
  t.mock.method(fs, 'rename', async () => Promise.reject(new Error('disk full')), { times: 1 });
  assert.deepEqual(await servers.signInDirect(KEY_A, 'alex@example.test', PASSWORD), { error: 'failed' });
  assert.equal(signedIn(), false);
  assert.equal(await storedTokens(), '');
  assert.equal(await servers.getAccessToken(KEY_A), null);
  assert.deepEqual([host.calls.at(-1)!.url, host.calls.at(-1)!.body], [LOGOUT, { refresh_token: 'refresh-1' }]);
});

/** Holds the first write of the token file at its rename, until released or failed. */
function holdFirstSave(t: TestContext) {
  const real = fs.rename.bind(fs);
  let settle = (_err?: Error) => {};
  let asked = () => {};
  const started = new Promise<void>((resolve) => (asked = resolve));
  const gate = new Promise<void>((resolve, reject) => (settle = (err) => (err ? reject(err) : resolve())));
  let held = false;
  t.mock.method(fs, 'rename', async (from: string, to: string) => {
    if (!held && to.endsWith('server-tokens.bin')) {
      held = true;
      asked();
      await gate;
    }
    return real(from, to);
  });
  return { started, release: () => settle(), fail: () => settle(new Error('disk full')) };
}

/** Lets everything that does not wait on a held call run. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 100));

test('a sign-out during a save is not undone by the older write landing after it', async (t) => {
  const host = server([200, tokens()]);
  const { servers, storedTokens, signedIn } = await open(t, { hostedFetch: host.fetch });
  const save = holdFirstSave(t);
  const signing = servers.signInDirect(KEY_A, 'alex@example.test', PASSWORD);
  await save.started;
  const out = servers.signOut(KEY_A);
  await settled();
  save.release();
  assert.deepEqual(await signing, { error: 'interrupted' });
  await out;
  assert.ok(!(await storedTokens()).includes('refresh-1'), await storedTokens());
  assert.equal(signedIn(), false);
  assert.ok(host.calls.some((c) => c.url === LOGOUT && c.body.refresh_token === 'refresh-1'));
});

test('a save that fails holds up none after it, and puts nothing back that was signed out meanwhile', async (t) => {
  const host = server([200, tokens()], [200, tokens(2)], [200, {}], [200, {}], [200, tokens(3)]);
  const { servers, storedTokens, signedIn } = await open(t, { hostedFetch: host.fetch });
  assert.ok('user' in (await servers.signInDirect(KEY_A, 'alex@example.test', PASSWORD)));
  const save = holdFirstSave(t);
  const signing = servers.signInDirect(KEY_A, 'alex@example.test', PASSWORD);
  await save.started;
  const out = servers.signOut(KEY_A);
  await settled();
  save.fail();
  assert.deepEqual(await signing, { error: 'failed' });
  await out;
  assert.equal(signedIn(), false);
  assert.ok(!(await storedTokens()).includes('refresh-'), await storedTokens());
  assert.ok('user' in (await servers.signInDirect(KEY_A, 'alex@example.test', PASSWORD)));
  assert.ok((await storedTokens()).includes('refresh-3'));
});

test('a sign-in made while removal waits for the server is not kept for the removed one', async (t) => {
  const logout = held([200, {}]);
  const host = server([200, tokens()], logout.give, [200, tokens(2)]);
  const { servers, storedTokens } = await open(t, { hostedFetch: host.fetch });
  await servers.signInDirect(KEY_A, 'alex@example.test', PASSWORD);
  const removing = servers.remove(KEY_A);
  await logout.sent;
  assert.ok('user' in (await servers.signInDirect(KEY_A, 'alex@example.test', PASSWORD)));
  logout.release();
  await removing;
  assert.ok(!(await storedTokens()).includes('refresh-'), await storedTokens());
  assert.ok(host.calls.some((c) => c.url === LOGOUT && c.body.refresh_token === 'refresh-2'));
});
