import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { computerInLink, JoinFlow, pick, type JoinView } from './join';
import { PinStore } from './pins';
import type { probeAnswering, ProbeResult } from './probe';
import { makeTempDir } from './safe';
import { DesktopServers, type TokenCipher } from './servers';

const HOST = 'A'.repeat(43);
const TOKEN = 'invite-token-0123456789';
const PASSWORD = 'correct horse battery staple';
const LINK = `redcolumn://join/?v=1&k=${HOST}&a=studio-pc:47321,192.168.20.5:47321&t=${TOKEN}`;

const cipher: TokenCipher = {
  isEncryptionAvailable: () => true,
  encryptString: (plain) => Buffer.from(plain, 'utf8'),
  decryptString: (encrypted) => encrypted.toString('utf8'),
};

const person = (email: string, name = 'Sam Example') => ({ id: email, email, name, role: 'user' as const, isAdmin: false });

type Reply = [number, unknown] | Response;

/** A hosted server's routes, as the app sees them. `replies` stands in for any of them. */
function host(replies: Record<string, Reply | (() => Promise<Reply>)> = {}, dead: readonly string[] = []) {
  const sent: { route: string; body: Record<string, unknown> | null; authorization: string | undefined; host: string; timed: boolean }[] = [];
  let accepted = false;
  const tokens = (email: string): Reply => [200, { access_token: `access-${email}`, refresh_token: `refresh-${email}`, expires_in: 900, user: person(email) }];
  const fetch_: typeof fetch = async (input, init) => {
    const { pathname: route, hostname } = new URL(String(input));
    if (dead.includes(hostname)) throw new TypeError('no answer');
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null;
    const authorization = (init?.headers as Record<string, string> | undefined)?.authorization;
    sent.push({ route, body, authorization, host: hostname, timed: init?.signal instanceof AbortSignal });
    const given = replies[route];
    let reply: Reply;
    if (given) reply = typeof given === 'function' ? await given() : given;
    else if (route === '/config.json') {
      reply = [200, { mode: 'server', version: '1', auth: { local: true, desktopDirect: true }, host: { id: HOST, name: 'Studio PC', addresses: [] } }];
    } else if (route === `/api/invites/${TOKEN}`) reply = [200, { invite: { email: null, projectName: 'Kestrel Road', hasAccount: false } }];
    else if (route === '/api/auth/desktop/invite') {
      accepted = true;
      reply = tokens(String(body?.email));
    }
    else if (route === '/api/auth/desktop/password') reply = body?.password === PASSWORD ? tokens(String(body.email)) : [401, { error: 'invalid_credentials' }];
    else if (route === '/api/sessions') reply = [200, { projects: accepted || replies.member ? [{ id: 'p1', name: 'Kestrel Road' }] : [] }];
    else if (route === `/api/invites/${TOKEN}/accept`) {
      accepted = true;
      reply = [200, { ok: true }];
    } else if (route === '/api/auth/desktop/logout') reply = [200, {}];
    else reply = [404, { error: 'not_found' }];
    return reply instanceof Response ? reply : new Response(JSON.stringify(reply[1]), { status: reply[0] });
  };
  return { sent, fetch: fetch_, routes: () => sent.map((s) => s.route) };
}

async function setUp(t: TestContext, server = host(), keys: ProbeResult | readonly string[] = 'match', dir?: string, over: { cipher?: TokenCipher } = {}) {
  if (!dir) {
    dir = makeTempDir('rc-join-');
    const made = dir;
    t.after(() => fs.rm(made, { recursive: true, force: true }));
  }
  const tried: string[] = [];
  const probe: typeof probeAnswering = async (addresses) => {
    tried.push(...addresses.map((a) => `${a.host}:${a.port}`));
    if (typeof keys !== 'string') return { result: 'match', addresses: addresses.filter((a) => keys.includes(a.host)) };
    return keys === 'match' ? { result: 'match', addresses: [...addresses] } : { result: keys };
  };
  const pins = new PinStore();
  const servers = new DesktopServers({ dir, policy: { presetServers: [], allowedServers: null }, cipher: over.cipher ?? cipher, openExternal: async () => undefined, probe, hostedFetch: server.fetch, pins });
  await servers.load();
  const flow = new JoinFlow(servers, 'test-laptop');
  const stored = () => fs.readFile(path.join(dir!, 'servers.json'), 'utf8').catch(() => '');
  return { flow, servers, server, tried, pins, dir, stored };
}

const step = (view: JoinView) => [view.step, 'problem' in view ? view.problem : undefined];
const newPerson = { name: 'Sam Example', email: 'sam@example.test', password: PASSWORD };

test('the computer is named from the link: its first name, else its address', () => {
  assert.equal(computerInLink(['192.168.20.5:47321', 'studio-pc.local:47321']), 'studio-pc');
  assert.equal(computerInLink(['192.168.20.5:47321']), '192.168.20.5');
});

test('nothing contacts the host until the person says so', async (t) => {
  const { flow, server, tried, pins } = await setUp(t);
  assert.deepEqual(flow.read(`  ${LINK}\n`), { step: 'confirm', computer: 'studio-pc' });
  assert.deepEqual([tried, server.sent, pins.pinsFor('studio-pc')], [[], [], null]);
});

test('a new person: preview, account, project, and only then is anything stored', async (t) => {
  const { flow, server, stored, servers } = await setUp(t);
  flow.read(LINK);
  assert.deepEqual(await flow.connect(), {
    step: 'invite',
    computer: 'Studio PC',
    project: 'Kestrel Road',
    email: null,
    hasAccount: false,
    current: null,
  });
  assert.equal(await stored(), '');
  const done = await flow.create(newPerson);
  assert.deepEqual(done, { step: 'done', computer: 'Studio PC', project: 'Kestrel Road', projectId: 'p1', server: `host:${HOST}`, reload: true });
  assert.deepEqual(server.sent.find((s) => s.route === '/api/auth/desktop/invite')?.body, {
    invite_token: TOKEN,
    name: 'Sam Example',
    email: 'sam@example.test',
    password: PASSWORD,
    device_name: 'test-laptop',
  });
  const state = servers.list();
  assert.equal(state.selectedOrigin, 'https://studio-pc:47321');
  assert.deepEqual(state.servers.map((s) => [s.name, s.user?.email]), [['Studio PC', 'sam@example.test']]);
  // Neither secret is on disk in servers.json or anywhere in what the page is told.
  for (const secret of [TOKEN, PASSWORD, 'access-', 'refresh-']) {
    assert.ok(!(await stored()).includes(secret), secret);
    assert.ok(!JSON.stringify(done).includes(secret), secret);
  }
  // The pages may connect once loaded again.
  servers.pagesReloading();
  servers.allowedOrigins();
  assert.equal((flow.state() as { reload: boolean }).reload, false);
});

test('an existing account signs in and accepts with its token', async (t) => {
  const { flow, server, servers } = await setUp(t);
  flow.read(LINK);
  await flow.connect();
  assert.deepEqual(step(await flow.signIn({ email: 'sam@example.test', password: 'wrong password' })), ['invite', 'credentials']);
  const done = await flow.signIn({ email: 'sam@example.test', password: PASSWORD });
  assert.equal(done.step, 'done');
  assert.equal((done as { projectId: string }).projectId, 'p1');
  assert.equal(server.sent.find((s) => s.route.endsWith('/accept'))?.authorization, 'Bearer access-sam@example.test');
  assert.equal(servers.list().servers[0]!.signedIn, true);
});

test('two-factor: the code step, a wrong code, an expired step, then signed in', async (t) => {
  let answer: Reply = [401, { error: 'invalid_code' }];
  const { flow } = await setUp(
    t,
    host({
      '/api/auth/desktop/password': [200, { mfa_required: true, challenge_token: 'challenge-1', expires_at: '2026-12-26T00:00:00Z' }],
      '/api/auth/desktop/mfa': async () => answer,
    }),
  );
  flow.read(LINK);
  await flow.connect();
  assert.deepEqual(step(await flow.signIn({ email: 'sam@example.test', password: PASSWORD })), ['code', undefined]);
  assert.deepEqual(step(await flow.code('000000')), ['code', 'code']);
  assert.deepEqual(step(flow.restart()), ['invite', undefined]);
  await flow.signIn({ email: 'sam@example.test', password: PASSWORD });
  answer = [401, { error: 'invalid_challenge' }];
  assert.deepEqual(step(await flow.code('000000')), ['invite', 'code-expired']);
  await flow.signIn({ email: 'sam@example.test', password: PASSWORD });
  answer = [200, { access_token: 'a', refresh_token: 'r', expires_in: 900, user: person('sam@example.test') }];
  assert.equal((await flow.code('123456')).step, 'done');
});

test('a wrong key ends the join: nothing is sent, pinned or stored', async (t) => {
  for (const [probe, problem] of [['wrong-key', 'wrong-computer'], ['not-tls', 'wrong-computer']] as const) {
    const { flow, server, pins, stored } = await setUp(t, host(), probe);
    flow.read(LINK);
    assert.deepEqual(step(await flow.connect()), ['failed', problem]);
    assert.deepEqual([server.sent, pins.pinsFor('studio-pc'), await stored()], [[], null, '']);
    assert.deepEqual(step(await flow.create(newPerson)), ['failed', problem]);
  }
});

test('a computer that does not answer can be tried again', async (t) => {
  const { flow } = await setUp(t, host(), 'unreachable');
  flow.read(LINK);
  assert.deepEqual(step(await flow.connect()), ['confirm', 'unreachable']);
  assert.deepEqual(step(await flow.connect()), ['confirm', 'unreachable']);
});

test('a link that is expired, turned off or unknown says so, and leaves nothing', async (t) => {
  const cases: [Reply, string][] = [
    [[410, { error: 'invite_expired' }], 'expired'],
    [[410, { error: 'invite_revoked' }], 'turned-off'],
    [[404, { error: 'invite_not_found' }], 'not-found'],
  ];
  for (const [reply, problem] of cases) {
    const { flow, pins, stored } = await setUp(t, host({ [`/api/invites/${TOKEN}`]: reply }));
    flow.read(LINK);
    assert.deepEqual(step(await flow.connect()), ['failed', problem]);
    assert.deepEqual([pins.pinsFor('studio-pc'), await stored()], [null, '']);
  }
});

test('a host that does not take sign-in from the app says to update it, before the invite is read', async (t) => {
  const server = host({ '/config.json': [200, { mode: 'server', auth: { local: true } }] });
  const { flow } = await setUp(t, server);
  flow.read(LINK);
  assert.deepEqual(step(await flow.connect()), ['failed', 'update-host']);
  assert.deepEqual(server.routes(), ['/config.json']);
});

test('a host block about another key gives no name', async (t) => {
  const { flow } = await setUp(
    t,
    host({ '/config.json': [200, { auth: { desktopDirect: true }, host: { id: 'B'.repeat(43), name: 'Head Office', addresses: [] } }] }),
  );
  flow.read(LINK);
  assert.equal((await flow.connect() as { computer: string }).computer, 'studio-pc');
});

test('refusals on making the account stay on the form, and keep nothing', async (t) => {
  const cases: [Reply, string][] = [
    [[403, { error: 'email_mismatch' }], 'email-mismatch'],
    [[409, { error: 'account_exists' }], 'account-exists'],
    [[400, { error: 'invalid_password' }], 'password-short'],
    [[429, {}], 'too-many'],
  ];
  for (const [reply, problem] of cases) {
    const { flow, stored } = await setUp(t, host({ '/api/auth/desktop/invite': reply }));
    flow.read(LINK);
    await flow.connect();
    const view = await flow.create(newPerson);
    assert.deepEqual(step(view), ['invite', problem]);
    assert.equal((view as { hasAccount: boolean }).hasAccount, problem === 'account-exists');
    assert.equal(await stored(), '');
  }
});

test('what is typed is checked before it is sent', async (t) => {
  const { flow, server } = await setUp(t, host({ [`/api/invites/${TOKEN}`]: [200, { invite: { email: 'pat@example.test', projectName: 'K' } }] }));
  flow.read(LINK);
  await flow.connect();
  const before = server.sent.length;
  assert.deepEqual(step(await flow.create({ ...newPerson, password: 'short' })), ['invite', 'password-short']);
  assert.deepEqual(step(await flow.create({ ...newPerson, name: '  ' })), ['invite', 'invalid-name']);
  assert.deepEqual(step(await flow.signIn({ email: 'sam@example.test', password: PASSWORD })), ['invite', 'email-mismatch']);
  assert.equal(server.sent.length, before);
  // The invite's address is used whatever was typed.
  await flow.create(newPerson);
  assert.equal(server.sent.find((s) => s.route === '/api/auth/desktop/invite')?.body?.email, 'pat@example.test');
});

test('a sign-in whose invite is refused is ended and not kept', async (t) => {
  const server = host({ [`/api/invites/${TOKEN}/accept`]: [403, { error: 'email_mismatch' }] });
  const { flow, stored } = await setUp(t, server);
  flow.read(LINK);
  await flow.connect();
  assert.deepEqual(step(await flow.signIn({ email: 'sam@example.test', password: PASSWORD })), ['invite', 'email-mismatch']);
  const { route, body } = server.sent.at(-1)!;
  assert.deepEqual([route, body], ['/api/auth/desktop/logout', { refresh_token: 'refresh-sam@example.test' }]);
  assert.equal(await stored(), '');
});

test('someone already on the project is let in', async (t) => {
  const { flow } = await setUp(t, host({ member: [200, {}], [`/api/invites/${TOKEN}/accept`]: [409, { error: 'already_member' }] }));
  flow.read(LINK);
  await flow.connect();
  const done = await flow.signIn({ email: 'sam@example.test', password: PASSWORD });
  assert.equal(done.step, 'done');
  assert.equal((done as { projectId: string }).projectId, 'p1');
});

test('a workspace already added: who is signed in is shown, and can accept', async (t) => {
  const first = await setUp(t);
  first.flow.read(LINK);
  await first.flow.connect();
  await first.flow.create(newPerson);

  const again = await setUp(
    t,
    host({
      '/api/auth/desktop/refresh': [200, { access_token: 'fresh', refresh_token: 'next', expires_in: 900, user: person('sam@example.test') }],
    }),
    'match',
    first.dir,
  );
  again.flow.read(LINK);
  const view = await again.flow.connect();
  assert.deepEqual((view as { current: unknown }).current, { name: 'Sam Example', email: 'sam@example.test' });
  const done = await again.flow.accept();
  assert.equal(done.step, 'done');
  assert.equal(again.server.sent.find((s) => s.route.endsWith('/accept'))?.authorization, 'Bearer fresh');

  // Cancelling leaves what was there before.
  const before = await again.stored();
  again.flow.cancel();
  again.flow.read(LINK);
  await again.flow.connect();
  again.flow.cancel();
  assert.equal(await again.stored(), before);
});

test('cancel at each step leaves nothing half-added', async (t) => {
  const { flow, pins, stored } = await setUp(t);
  flow.read(LINK);
  assert.deepEqual(flow.cancel(), { step: 'none' });
  flow.read(LINK);
  await flow.connect();
  assert.deepEqual(flow.cancel(), { step: 'none' });
  assert.deepEqual([pins.pinsFor('studio-pc'), await stored()], [null, '']);
});

test('cancel while the host is being asked drops the answer', async (t) => {
  let answer!: (reply: Reply) => void;
  const { flow, pins, stored } = await setUp(t, host({ '/config.json': () => new Promise<Reply>((done) => (answer = done)) }));
  flow.read(LINK);
  const connecting = flow.connect();
  while (!answer) await new Promise((done) => setImmediate(done));
  assert.deepEqual(flow.cancel(), { step: 'none' });
  answer([200, { auth: { desktopDirect: true } }]);
  assert.deepEqual(await connecting, { step: 'none' });
  assert.deepEqual([pins.pinsFor('studio-pc'), await stored()], [null, '']);
});

test('cancel during sign-in ends the session it made', async (t) => {
  let answer!: (reply: Reply) => void;
  const server = host({ '/api/auth/desktop/password': () => new Promise<Reply>((done) => (answer = done)) });
  const { flow, stored } = await setUp(t, server);
  flow.read(LINK);
  await flow.connect();
  const signingIn = flow.signIn({ email: 'sam@example.test', password: PASSWORD });
  while (!answer) await new Promise((done) => setImmediate(done));
  flow.cancel();
  answer([200, { access_token: 'a', refresh_token: 'r', expires_in: 900, user: person('sam@example.test') }]);
  assert.deepEqual(await signingIn, { step: 'none' });
  assert.equal(server.routes().at(-1), '/api/auth/desktop/logout');
  assert.ok(!server.routes().some((r) => r.endsWith('/accept')));
  assert.equal(await stored(), '');
});

test('once the account is being made, cancel does not lose it', async (t) => {
  let answer!: (reply: Reply) => void;
  const { flow } = await setUp(t, host({ '/api/auth/desktop/invite': () => new Promise<Reply>((done) => (answer = done)) }));
  flow.read(LINK);
  await flow.connect();
  const creating = flow.create(newPerson);
  while (!answer) await new Promise((done) => setImmediate(done));
  assert.equal(flow.cancel().step, 'invite');
  answer([200, { access_token: 'a', refresh_token: 'r', expires_in: 900, user: person('sam@example.test') }]);
  assert.equal((await creating).step, 'done');
});

test('another link never takes the place of the one being asked about', async (t) => {
  const { flow } = await setUp(t);
  const other = LINK.replace('studio-pc', 'other-pc');
  assert.equal(flow.receive({ ok: true, link: { hostId: HOST, addresses: ['studio-pc:47321'], token: TOKEN } }), true);
  assert.equal(flow.receive({ ok: true, link: { hostId: HOST, addresses: ['other-pc:47321'], token: TOKEN } }), false);
  assert.equal((flow.read(other) as { computer: string }).computer, 'studio-pc');
  await flow.connect();
  assert.equal(flow.receive({ ok: false, reason: 'form' }), false);
  assert.equal(flow.state().step, 'invite');
});

test('a finished join waiting for its reload is kept, and returned to after the next link', async (t) => {
  const { flow, servers } = await setUp(t);
  servers.allowedOrigins();
  flow.read(LINK);
  await flow.connect();
  const done = await flow.create(newPerson);
  assert.equal(done.step, 'done');
  assert.equal(servers.list().servers[0]!.needsReload, true);
  assert.equal(flow.read(LINK).step, 'confirm');
  assert.deepEqual(flow.cancel(), done);
  // Also after a link that cannot be used.
  assert.equal(flow.read('nonsense').step, 'failed');
  assert.deepEqual(flow.cancel(), done);
  assert.deepEqual(flow.cancel(), { step: 'none' }, 'dismissing the finished join ends it');
  assert.deepEqual(flow.state(), { step: 'none' });
  servers.pagesReloading();
  servers.allowedOrigins();
  assert.equal(servers.list().servers[0]!.needsReload, false);
});

test('a new link reaches a known workspace whose stored address no longer answers', async (t) => {
  const first = await setUp(t);
  first.flow.read(LINK);
  await first.flow.connect();
  await first.flow.create(newPerson);

  const server = host(
    { '/api/auth/desktop/refresh': [200, { access_token: 'fresh', refresh_token: 'next', expires_in: 900, user: person('sam@example.test') }] },
    ['studio-pc', '192.168.20.5'],
  );
  const again = await setUp(t, server, ['10.0.0.7'], first.dir);
  again.flow.read(LINK.replace('a=studio-pc:47321,192.168.20.5:47321', 'a=10.0.0.7:47321'));
  const view = await again.flow.connect();
  assert.equal((view as { current: { email: string } | null }).current?.email, 'sam@example.test');
  assert.equal((await again.flow.accept()).step, 'done');
  assert.ok(server.sent.every((s) => s.host === '10.0.0.7'));
  const [entry] = (JSON.parse(await again.stored()) as { hosted: { address: string; addresses: string[] }[] }).hosted;
  assert.equal(entry!.address, '10.0.0.7:47321');
  assert.deepEqual([...entry!.addresses].sort(), ['10.0.0.7:47321', '192.168.20.5:47321', 'studio-pc:47321']);
});

test('a new link keeps its address for a known workspace that is signed in to afresh', async (t) => {
  const first = await setUp(t);
  first.flow.read(LINK);
  await first.flow.connect();
  await first.flow.create(newPerson);

  // Nobody is signed in any more: the refresh is refused.
  const server = host({ '/api/auth/desktop/refresh': [401, {}], member: [200, {}] }, ['studio-pc', '192.168.20.5']);
  const again = await setUp(t, server, ['10.0.0.7'], first.dir);
  again.flow.read(LINK.replace('a=studio-pc:47321,192.168.20.5:47321', 'a=10.0.0.7:47321'));
  await again.flow.connect();
  assert.equal((await again.flow.signIn({ email: 'sam@example.test', password: PASSWORD })).step, 'done');
  assert.equal(again.servers.list().selectedOrigin, 'https://10.0.0.7:47321');
});

test('when the sign-in cannot be saved, only the saving is tried again', async (t) => {
  let broken = true;
  const failing: TokenCipher = {
    ...cipher,
    encryptString: (plain) => {
      if (broken) throw new Error('disk');
      return cipher.encryptString(plain);
    },
  };
  const { flow, servers, server, stored } = await setUp(t, host(), 'match', undefined, { cipher: failing });
  flow.read(LINK);
  await flow.connect();
  assert.deepEqual(step(await flow.create(newPerson)), ['save', 'not-saved']);
  assert.deepEqual(servers.list().servers, []);
  assert.ok(!(await stored()).includes('studio-pc'));
  assert.deepEqual(step(await flow.save()), ['save', 'not-saved']);
  broken = false;
  assert.equal((await flow.save()).step, 'done');
  assert.equal(servers.list().servers[0]!.signedIn, true);
  assert.equal(server.routes().filter((r) => r === '/api/auth/desktop/invite').length, 1);
});

test('giving up on saving ends the session', async (t) => {
  const failing: TokenCipher = { ...cipher, encryptString: () => { throw new Error('disk'); } };
  const { flow, server, stored } = await setUp(t, host(), 'match', undefined, { cipher: failing });
  flow.read(LINK);
  await flow.connect();
  await flow.create(newPerson);
  assert.deepEqual(flow.cancel(), { step: 'none' });
  await until(() => server.routes().includes('/api/auth/desktop/logout'));
  assert.equal(server.sent.at(-1)!.body?.refresh_token, 'refresh-sam@example.test');
  assert.ok(!(await stored()).includes('studio-pc'));
});

test('a lost reply when making the account leads to signing in', async (t) => {
  let asked = 0;
  const server = host({
    member: [200, {}],
    '/api/auth/desktop/invite': async () => {
      if (asked++ === 0) throw new TypeError('connection reset');
      return [409, { error: 'invite_already_accepted' }];
    },
  });
  const { flow } = await setUp(t, server);
  flow.read(LINK);
  await flow.connect();
  assert.deepEqual(step(await flow.create(newPerson)), ['invite', 'unreachable']);
  assert.deepEqual(step(await flow.create(newPerson)), ['used', undefined]);
  assert.deepEqual(step(await flow.signIn({ email: 'sam@example.test', password: 'wrong password' })), ['used', 'credentials']);
  const done = await flow.signIn({ email: 'sam@example.test', password: PASSWORD });
  assert.equal(done.step, 'done');
  assert.equal((done as { projectId: string }).projectId, 'p1');
});

/** Waits for something sent without anyone waiting for it, and gives up in time. */
async function until(done: () => unknown): Promise<void> {
  for (let i = 0; i < 2000 && !done(); i++) await new Promise((next) => setImmediate(next));
  assert.ok(done(), 'it never happened');
}

const USED: Reply = [409, { error: 'invite_already_accepted' }];

test('a used link can be signed in with: with a project there it counts as joined', async (t) => {
  const server = host({ member: [200, {}], [`/api/invites/${TOKEN}`]: USED });
  const { flow, servers } = await setUp(t, server);
  flow.read(LINK);
  assert.deepEqual(step(await flow.connect()), ['used', undefined]);
  assert.equal((await flow.signIn({ email: 'sam@example.test', password: PASSWORD })).step, 'done');
  assert.equal(servers.list().servers[0]!.signedIn, true);
  assert.ok(!server.routes().some((r) => r.endsWith('/accept')));
});

test('a used link with no project there keeps nothing', async (t) => {
  const server = host({ [`/api/invites/${TOKEN}`]: USED });
  const { flow, stored } = await setUp(t, server);
  flow.read(LINK);
  await flow.connect();
  assert.deepEqual(step(await flow.signIn({ email: 'sam@example.test', password: PASSWORD })), ['failed', 'no-project']);
  assert.equal(server.routes().at(-1), '/api/auth/desktop/logout');
  assert.equal(await stored(), '');
});

test('accept asks again when someone else has signed in since they were shown', async (t) => {
  const first = await setUp(t);
  first.flow.read(LINK);
  await first.flow.connect();
  await first.flow.create(newPerson);
  const server = host({ '/api/auth/desktop/refresh': [200, { access_token: 'fresh', refresh_token: 'next', expires_in: 900, user: person('sam@example.test') }] });
  const again = await setUp(t, server, 'match', first.dir);
  again.flow.read(LINK);
  await again.flow.connect();
  // Another window signs in as someone else.
  await again.servers.signInDirect(`host:${HOST}`, 'kim@example.test', PASSWORD);
  const view = await again.flow.accept();
  assert.deepEqual(step(view), ['invite', 'account-changed']);
  assert.equal((view as { current: { email: string } }).current.email, 'kim@example.test');
  assert.ok(!server.routes().some((r) => r.endsWith('/accept')));
});

test('an answer that is too long is not read', async (t) => {
  const long = (body: object) => new Response(JSON.stringify({ ...body, padding: ' '.repeat(300 * 1024) }));
  const config = await setUp(t, host({ '/config.json': long({ auth: { desktopDirect: true } }) }));
  config.flow.read(LINK);
  assert.deepEqual(step(await config.flow.connect()), ['confirm', 'unreachable']);

  const password = await setUp(t, host({ '/api/auth/desktop/password': long({ access_token: 'a', refresh_token: 'r', user: person('sam@example.test') }) }));
  password.flow.read(LINK);
  await password.flow.connect();
  assert.deepEqual(step(await password.flow.signIn({ email: 'sam@example.test', password: PASSWORD })), ['invite', 'failed']);
});

// Each of these failed no test when taken out.

test('cancel does not lose an invite that is being accepted', async (t) => {
  let answer!: (reply: Reply) => void;
  const { flow } = await setUp(t, host({ [`/api/invites/${TOKEN}/accept`]: () => new Promise<Reply>((done) => (answer = done)) }));
  flow.read(LINK);
  await flow.connect();
  const signingIn = flow.signIn({ email: 'sam@example.test', password: PASSWORD });
  await until(() => answer);
  assert.notEqual(flow.cancel().step, 'none');
  answer([200, { ok: true }]);
  assert.equal((await signingIn).step, 'done');
});

test('the person signed in already cannot accept an invite made for another address', async (t) => {
  const first = await setUp(t);
  first.flow.read(LINK);
  await first.flow.connect();
  await first.flow.create(newPerson);
  const server = host({
    '/api/auth/desktop/refresh': [200, { access_token: 'fresh', refresh_token: 'next', expires_in: 900, user: person('sam@example.test') }],
    [`/api/invites/${TOKEN}`]: [200, { invite: { email: 'kim@example.test', projectName: 'Kestrel Road', hasAccount: true } }],
  });
  const again = await setUp(t, server, 'match', first.dir);
  again.flow.read(LINK);
  await again.flow.connect();
  assert.deepEqual(step(await again.flow.accept()), ['invite', 'email-mismatch']);
  assert.ok(!server.routes().some((r) => r.endsWith('/accept')));
});

test('a project name with characters that are not seen is not shown', async (t) => {
  const { flow } = await setUp(t, host({ [`/api/invites/${TOKEN}`]: [200, { invite: { projectName: 'Kestrel\u202eRoad', email: null } }] }));
  flow.read(LINK);
  assert.equal((await flow.connect() as { project: string | null }).project, null);
});

test('every request has a time limit', async (t) => {
  const { flow, server } = await setUp(t);
  flow.read(LINK);
  await flow.connect();
  await flow.signIn({ email: 'sam@example.test', password: PASSWORD });
  assert.ok(server.sent.length >= 5);
  assert.deepEqual(server.sent.filter((s) => !s.timed).map((s) => s.route), []);
});

test('a session that a new one replaces is ended', async (t) => {
  const first = await setUp(t);
  first.flow.read(LINK);
  await first.flow.connect();
  await first.flow.create(newPerson);
  const server = host({ '/api/auth/desktop/refresh': [200, { access_token: 'fresh', refresh_token: 'next', expires_in: 900, user: person('sam@example.test') }] });
  const again = await setUp(t, server, 'match', first.dir);
  again.flow.read(LINK);
  await again.flow.connect();
  await again.flow.signIn({ email: 'kim@example.test', password: PASSWORD });
  await until(() => server.routes().includes('/api/auth/desktop/logout'));
  assert.equal(server.sent.find((s) => s.route === '/api/auth/desktop/logout')!.body?.refresh_token, 'next');
});

test('a step pressed twice is sent once', async (t) => {
  const { flow, server } = await setUp(t);
  flow.read(LINK);
  await Promise.all([flow.connect(), flow.connect()]);
  await Promise.all([flow.create(newPerson), flow.create(newPerson)]);
  assert.equal(server.routes().filter((r) => r === '/config.json').length, 1);
  assert.equal(server.routes().filter((r) => r === '/api/auth/desktop/invite').length, 1);
});

test('links that cannot be used say which side is at fault, without quoting them', async (t) => {
  const { flow } = await setUp(t);
  assert.deepEqual(flow.read('https://example.com/x'), { step: 'failed', computer: null, problem: 'bad-link' });
  assert.deepEqual(flow.read(LINK.replace('v=1', 'v=2')), { step: 'failed', computer: null, problem: 'newer-link' });
  assert.deepEqual(flow.read(LINK.replace('studio-pc:47321', 'example.com:443')), { step: 'failed', computer: null, problem: 'bad-link' });
  assert.deepEqual(flow.read(`${'x'.repeat(100_000)}`), { step: 'failed', computer: null, problem: 'bad-link' });
});

test('the project joined is the new one, else the only one of that name', () => {
  const all = [
    { id: 'a', name: 'Kestrel Road' },
    { id: 'b', name: 'Quay Offices' },
  ];
  assert.equal(pick(all, [{ id: 'a' }], 'Kestrel Road'), 'b');
  assert.equal(pick(all, all, 'Kestrel Road'), 'a');
  assert.equal(pick([...all, { id: 'c', name: 'Kestrel Road' }], all.concat({ id: 'c', name: '' }), 'Kestrel Road'), null);
  assert.equal(pick([], [], null), null);
});

/** A workspace joined before, on disk, and a flow over it with the refresh answering as Sam. */
async function joinedBefore(t: TestContext, replies: Record<string, Reply | (() => Promise<Reply>)> = {}, keys: readonly string[] | 'match' = 'match', over: { cipher?: TokenCipher } = {}) {
  const first = await setUp(t);
  first.flow.read(LINK);
  await first.flow.connect();
  await first.flow.create(newPerson);
  const refresh: Reply = [200, { access_token: 'fresh', refresh_token: 'next', expires_in: 900, user: person('sam@example.test') }];
  const server = host({ '/api/auth/desktop/refresh': refresh, ...replies });
  return { ...(await setUp(t, server, keys, first.dir, over)), first };
}

const storedHost = (text: string) => (JSON.parse(text) as { hosted: { address: string; addresses: string[] }[] }).hosted[0]!;

test('a link full of other addresses cannot push out the stored ones, even when cancelled', async (t) => {
  const forwarded = Array.from({ length: 8 }, (_, i) => `10.1.0.${i + 1}:47321`);
  const { flow, stored } = await joinedBefore(t);
  flow.read(LINK.replace('a=studio-pc:47321,192.168.20.5:47321', `a=${forwarded.join()}`));
  await flow.connect();
  flow.cancel();
  const entry = storedHost(await stored());
  assert.equal(entry.address, 'studio-pc:47321');
  assert.equal(entry.addresses.length, 8);
  assert.ok(entry.addresses.includes('studio-pc:47321') && entry.addresses.includes('192.168.20.5:47321'));
});

test('a used link whose project list does not come can be tried again', async (t) => {
  const bad: [string, () => Promise<Reply>][] = [
    ['503', async () => [503, { projects: [] }]],
    ['dropped', async () => { throw new TypeError('connection reset'); }],
    ['no list', async () => [200, {}]],
    ['too long', async () => new Response(' '.repeat(5 * 1024 * 1024))],
  ];
  for (const [what, reply] of bad) {
    let answer = reply;
    const server = host({ [`/api/invites/${TOKEN}`]: USED, '/api/sessions': () => answer() });
    const { flow, stored } = await setUp(t, server);
    flow.read(LINK);
    await flow.connect();
    assert.deepEqual(step(await flow.signIn({ email: 'sam@example.test', password: PASSWORD })), ['used', 'unreachable'], what);
    assert.equal(server.routes().at(-1), '/api/auth/desktop/logout', what);
    assert.equal(await stored(), '', what);
    answer = async () => [200, { projects: [{ id: 'p1', name: 'Kestrel Road' }] }];
    assert.equal((await flow.signIn({ email: 'sam@example.test', password: PASSWORD })).step, 'done', what);
  }
});

test('a config answer that is an error or cut off says the computer was not reached', async (t) => {
  for (const reply of [new Response(JSON.stringify({ error: 'busy' }), { status: 503 }), new Response('{"mode":"ser')]) {
    const { flow } = await setUp(t, host({ '/config.json': reply }));
    flow.read(LINK);
    assert.deepEqual(step(await flow.connect()), ['confirm', 'unreachable']);
  }
});

test('the access-token refresh has a time limit', async (t) => {
  const { flow, server } = await joinedBefore(t);
  flow.read(LINK);
  await flow.connect();
  const refresh = server.sent.filter((s) => s.route === '/api/auth/desktop/refresh');
  assert.equal(refresh.length, 1);
  assert.equal(refresh[0]!.timed, true);
});

test('with as many hosted workspaces as are kept, another is refused before anything is accepted', async (t) => {
  const dir = makeTempDir('rc-join-');
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const hosted = Array.from({ length: 32 }, (_, i) => {
    const address = `other-${i}:47321`;
    return { hostId: String(i).padStart(43, 'B'), address, addresses: [address] };
  });
  await fs.writeFile(path.join(dir, 'servers.json'), JSON.stringify({ servers: [], hosted }));
  const { flow, server, servers } = await setUp(t, host(), 'match', dir);
  assert.equal(servers.list().servers.length, 32);
  flow.read(LINK);
  assert.deepEqual(step(await flow.connect()), ['failed', 'full']);
  assert.deepEqual(server.sent, []);
});

test('a used link names and opens the invite project only for someone on it', async (t) => {
  const projects = [{ id: 'p9', name: 'Quay Offices' }];
  const server = host({ [`/api/invites/${TOKEN}/accept`]: USED, '/api/sessions': [200, { projects }] });
  // A Response can be read once, and the list is asked for once after the refusal.
  const { flow } = await setUp(t, server);
  flow.read(LINK);
  await flow.connect();
  const done = await flow.signIn({ email: 'sam@example.test', password: PASSWORD });
  assert.deepEqual([done.step, (done as { project: unknown }).project, (done as { projectId: unknown }).projectId], ['done', null, null]);
});

test('the two-factor step of a used link does not name the invite project', async (t) => {
  const server = host({
    '/api/auth/desktop/invite': [409, { error: 'invite_already_accepted' }],
    '/api/auth/desktop/password': [200, { mfa_required: true, challenge_token: 'c', expires_at: '2026-12-26T00:00:00Z' }],
  });
  const { flow } = await setUp(t, server);
  flow.read(LINK);
  await flow.connect();
  await flow.create(newPerson);
  const view = await flow.signIn({ email: 'sam@example.test', password: PASSWORD });
  assert.deepEqual([view.step, (view as { project: unknown }).project], ['code', null]);
});

// The rest failed no test when taken out.

test('cancel does not lose an accepted invite while it is being saved again', async (t) => {
  let broken = true;
  const failing: TokenCipher = { ...cipher, encryptString: (plain) => { if (broken) throw new Error('disk'); return cipher.encryptString(plain); } };
  const { flow } = await setUp(t, host(), 'match', undefined, { cipher: failing });
  flow.read(LINK);
  await flow.connect();
  await flow.create(newPerson);
  broken = false;
  const saving = flow.save();
  assert.equal(flow.cancel().step, 'save');
  assert.equal((await saving).step, 'done');
});

test('an invite address with characters that are not seen is not shown', async (t) => {
  const { flow } = await setUp(t, host({ [`/api/invites/${TOKEN}`]: [200, { invite: { projectName: 'K', email: 'sam‮@example.test' } }] }));
  flow.read(LINK);
  assert.equal((await flow.connect() as { email: string | null }).email, null);
});

test('a save that fails puts back the sign-in and the selection there were', async (t) => {
  const again = await joinedBefore(t);
  const { flow, servers, stored } = again;
  await servers.add('https://office.example.test');
  await servers.select('https://office.example.test');
  // The second write of servers.json in keep() is the one that records the selection.
  const inner = servers as unknown as { saveConfig(): Promise<void> };
  const save = inner.saveConfig.bind(servers);
  flow.read(LINK);
  await flow.connect();
  let writes = 0;
  inner.saveConfig = async () => {
    if (++writes === 2) throw new Error('disk');
    await save();
  };
  assert.deepEqual(step(await flow.signIn({ email: 'kim@example.test', password: PASSWORD })), ['save', 'not-saved']);
  assert.equal(servers.list().selectedOrigin, 'https://office.example.test');
  const reloaded = await setUp(t, host(), 'match', again.first.dir);
  assert.equal(reloaded.servers.list().selectedOrigin, 'https://office.example.test');
  assert.equal(reloaded.servers.list().servers.find((s) => s.hostId)!.user?.email, 'sam@example.test');
  assert.ok((await stored()).includes('studio-pc'));
});

test('a long list of projects is still read', async (t) => {
  const projects = [{ id: 'p1', name: 'Kestrel Road', note: ' '.repeat(300 * 1024) }];
  let asked = 0;
  const { flow } = await setUp(t, host({ '/api/sessions': async () => [200, { projects: asked++ ? projects : [] }] }));
  flow.read(LINK);
  await flow.connect();
  assert.equal(((await flow.signIn({ email: 'sam@example.test', password: PASSWORD })) as { projectId: string }).projectId, 'p1');
});
