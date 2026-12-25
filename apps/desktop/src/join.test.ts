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

type Reply = [number, unknown];

/** A hosted server's routes, as the app sees them. `replies` stands in for any of them. */
function host(replies: Record<string, Reply | (() => Promise<Reply>)> = {}) {
  const sent: { route: string; body: Record<string, unknown> | null; authorization: string | undefined }[] = [];
  let accepted = false;
  const tokens = (email: string): Reply => [200, { access_token: `access-${email}`, refresh_token: `refresh-${email}`, expires_in: 900, user: person(email) }];
  const fetch_: typeof fetch = async (input, init) => {
    const route = new URL(String(input)).pathname;
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null;
    const authorization = (init?.headers as Record<string, string> | undefined)?.authorization;
    sent.push({ route, body, authorization });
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
    return new Response(JSON.stringify(reply[1]), { status: reply[0] });
  };
  return { sent, fetch: fetch_, routes: () => sent.map((s) => s.route) };
}

async function setUp(t: TestContext, server = host(), keys: ProbeResult = 'match', dir?: string) {
  if (!dir) {
    dir = makeTempDir('rc-join-');
    const made = dir;
    t.after(() => fs.rm(made, { recursive: true, force: true }));
  }
  const tried: string[] = [];
  const probe: typeof probeAnswering = async (addresses) => {
    tried.push(...addresses.map((a) => `${a.host}:${a.port}`));
    return keys === 'match' ? { result: 'match', addresses: [...addresses] } : { result: keys };
  };
  const pins = new PinStore();
  const servers = new DesktopServers({ dir, policy: { presetServers: [], allowedServers: null }, cipher, openExternal: async () => undefined, probe, hostedFetch: server.fetch, pins });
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

test('a link that is used, expired, turned off or unknown says so, and leaves nothing', async (t) => {
  const cases: [Reply, string][] = [
    [[409, { error: 'invite_already_accepted' }], 'used'],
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
  assert.deepEqual(server.sent.at(-1), { route: '/api/auth/desktop/logout', body: { refresh_token: 'refresh-sam@example.test' }, authorization: undefined });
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

test('a finished join waiting for a reload does not hold back the next link', async (t) => {
  const { flow } = await setUp(t);
  flow.read(LINK);
  await flow.connect();
  assert.equal((await flow.create(newPerson)).step, 'done');
  assert.equal(flow.read(LINK).step, 'confirm');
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
