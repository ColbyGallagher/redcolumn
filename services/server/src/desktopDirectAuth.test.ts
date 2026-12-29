import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { Writable } from 'node:stream';
import { after, before, beforeEach, describe, it } from 'node:test';
import { buildServer, type ServerInstance } from './app.ts';
import { createHostIdentity, type HostIdentity } from './hostIdentity.ts';
import { createLocalUser, type UserProfile } from './auth.ts';
import { loadConfig } from './config.ts';
import { createDb, type DbHandle } from './db.ts';
import { exchangeDesktopAuthCode, issueDesktopAuthCode, issueDesktopTokens, lockDesktopUser } from './desktopAuth.ts';
import { createInvite } from './invites.ts';
import { createLogger } from './logger.ts';
import { runMigrations } from './migrate.ts';
import { InMemoryNotificationSink } from './notifications.ts';
import { createProject } from './projects.ts';
import { InMemoryEmailTransport } from './smtpMailer.ts';
import { base32Decode, deriveTotpKeys, totpCode, TOTP_STEP_SECONDS } from './totp.ts';
import { beginTotpEnrollment, confirmTotpEnrollment } from './totpStore.ts';
import { makeTempDir } from '../../../scripts/lib/safe-node.mjs';

const DATABASE_URL = process.env.DATABASE_URL?.trim();
if (!DATABASE_URL && process.env.REQUIRE_POSTGRES_TESTS === '1') {
  throw new Error('REQUIRE_POSTGRES_TESTS=1 is set but DATABASE_URL is not configured');
}

const PASSWORD = 'fictional-password-123';
const NEW_PASSWORD = 'fictional-password-456';
const TOTP_KEY = 'a-long-enough-server-secret-for-tests';
const PATHS = ['/api/auth/desktop/password', '/api/auth/desktop/mfa', '/api/auth/desktop/invite'] as const;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

interface Tokens {
  access_token: string;
  token_type: string;
  expires_in: number;
  expires_at: string;
  refresh_token: string;
  user: UserProfile;
}

/** Within a minute of `ms` from now. */
function assertAbout(actual: Date | string, ms: number): void {
  const off = new Date(actual).getTime() - (Date.now() + ms);
  assert.ok(Math.abs(off) < MINUTE, `expected about ${ms} ms from now, off by ${off}`);
}

describe('DESKTOP_DIRECT_AUTH setting', () => {
  const load = (value?: string) =>
    loadConfig({
      DATABASE_URL: 'postgres://nobody:nothing@127.0.0.1:1/none',
      ...(value === undefined ? {} : { DESKTOP_DIRECT_AUTH: value }),
    }).desktopDirectAuth;

  it('is off unless turned on, and stops the server on anything else', () => {
    assert.equal(load(), false);
    assert.equal(load(''), false);
    assert.equal(load('false'), false);
    assert.equal(load('true'), true);
    assert.throws(() => load('maybe'), /DESKTOP_DIRECT_AUTH/);
  });
});

describe('direct desktop sign-in on Postgres', { skip: !DATABASE_URL }, () => {
  let dbHandle: DbHandle;
  let blobDir: string;
  const servers: ServerInstance[] = [];

  before(async () => {
    blobDir = makeTempDir('rc-desktop-direct-');
    dbHandle = createDb(DATABASE_URL!);
    await runMigrations(dbHandle.pool);
  });

  after(async () => {
    for (const server of servers) await server.app.close();
    await dbHandle?.close();
    if (blobDir) await rm(blobDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await dbHandle.pool.query(
      'TRUNCATE invites, projects, totp_challenges, user_recovery_codes, user_totp, desktop_auth_codes, desktop_refresh_tokens, sessions, users CASCADE',
    );
  });

  const boot = (
    env: Record<string, string> = {},
    sinks: { notifications?: InMemoryNotificationSink; emailTransport?: InMemoryEmailTransport; hostIdentity?: () => HostIdentity | null } = {},
  ) => {
    const config = loadConfig({
      DATABASE_URL: DATABASE_URL!,
      HOST: '127.0.0.1',
      PORT: '0',
      COOKIE_SECURE: 'false',
      BLOB_DIR: blobDir,
      LOGIN_RATE_LIMIT_MAX: '1000',
      TOTP_ENCRYPTION_KEY: TOTP_KEY,
      DESKTOP_DIRECT_AUTH: 'true',
      ...env,
    });
    let log = '';
    const logger = createLogger(
      'trace',
      new Writable({
        write(chunk, _encoding, done) {
          log += String(chunk);
          done();
        },
      }),
    );
    const server = buildServer({ config, db: dbHandle.db, pool: dbHandle.pool, logger, ...sinks });
    servers.push(server);
    const app = server.app;
    return {
      app,
      log: () => log,
      post: (url: string, payload: unknown, headers: Record<string, string> = {}) =>
        app.inject({ method: 'POST', url, payload: payload as object, headers }),
      get: (url: string, headers: Record<string, string> = {}) => app.inject({ method: 'GET', url, headers }),
    };
  };
  type Env = ReturnType<typeof boot>;

  const makeUser = (email = 'ada@northbridge.example', name = 'Ada Tester') =>
    createLocalUser(dbHandle.db, { email, name, password: PASSWORD });

  const signIn = (env: Env, email: string, password = PASSWORD, extra: Record<string, unknown> = {}) =>
    env.post(PATHS[0], { email, password, device_name: 'site-laptop', ...extra });

  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
  const count = async (table: 'users' | 'sessions' | 'desktop_refresh_tokens') =>
    Number((await dbHandle.pool.query(`SELECT count(*) AS n FROM ${table}`)).rows[0].n);

  /** Turns two-factor on with the previous step's code, so the current one is still unspent. */
  async function enableTotp(user: UserProfile) {
    const keys = deriveTotpKeys(TOTP_KEY);
    const begun = await beginTotpEnrollment(dbHandle.db, keys, user);
    assert.ok(begun.ok);
    const secret = base32Decode(begun.secret)!;
    const codeAt = (stepsAway: number) => totpCode(secret, Date.now() + stepsAway * TOTP_STEP_SECONDS * 1000);
    const confirmed = await confirmTotpEnrollment(dbHandle.db, keys, user.id, codeAt(-1));
    assert.ok(confirmed.ok);
    return { codeAt, recoveryCodes: confirmed.recoveryCodes };
  }

  async function challengeFor(env: Env, email: string): Promise<string> {
    const res = await signIn(env, email);
    assert.equal(res.statusCode, 200);
    return (res.json() as { challenge_token: string }).challenge_token;
  }

  /** A project whose admin has made a link invite to it. */
  async function makeInvite(input: { email?: string } = {}) {
    const owner = await makeUser('owner@northbridge.example', 'Olive Owner');
    const project = await createProject(dbHandle.db, owner, { name: 'Harbour Street Depot' });
    assert.ok(project.ok);
    const invite = await createInvite(dbHandle.db, { projectId: project.project.id, createdBy: owner.id, ...input });
    return { ...invite, projectId: project.project.id, owner };
  }

  const accept = (env: Env, token: string, extra: Record<string, unknown> = {}) =>
    env.post(PATHS[2], {
      invite_token: token,
      name: 'Nia Newcomer',
      email: 'nia@northbridge.example',
      password: NEW_PASSWORD,
      device_name: 'nia-laptop',
      ...extra,
    });

  const inviteRow = async (id: string) =>
    (await dbHandle.pool.query('SELECT accepted_at, accepted_by FROM invites WHERE id = $1', [id])).rows[0] as {
      accepted_at: Date | null;
      accepted_by: string | null;
    };

  describe('what a hosted server says about itself', () => {
    it('is in /config.json only when the app that started it gave it, as it is now', async () => {
      const identity = createHostIdentity();
      const env = boot({}, { hostIdentity: identity.get });
      const plain = (await boot().get('/config.json')).body;
      // Nothing given yet: the answer is the same, byte for byte, as with no hosting at all.
      assert.equal((await env.get('/config.json')).body, plain);
      const given = { id: 'k'.repeat(43), name: 'Studio PC', addresses: ['studio-pc:47321'] };
      identity.set(given);
      assert.deepEqual((await env.get('/config.json')).json().host, given);
      identity.set({ ...given, addresses: ['192.168.1.20:47321'] });
      assert.deepEqual((await env.get('/config.json')).json().host.addresses, ['192.168.1.20:47321']);
    });
  });

  describe('when it is off', () => {
    it('has none of the routes, whatever is sent, and /config.json does not offer them', async () => {
      const env = boot({ DESKTOP_DIRECT_AUTH: 'false' });
      const ada = await makeUser();
      for (const url of PATHS) {
        const res = await env.post(url, { email: ada.email, password: PASSWORD });
        assert.equal(res.statusCode, 404, url);
      }
      assert.equal(await count('sessions'), 0);
      assert.deepEqual((await env.get('/config.json')).json().auth, { local: true });
      assert.deepEqual((await boot().get('/config.json')).json().auth, { local: true, desktopDirect: true });
    });
  });

  describe('password', () => {
    it('answers tokens shaped like the browser flow’s, with no web session or cookie', async () => {
      const env = boot();
      const ada = await makeUser();
      const res = await signIn(env, '  ADA@northbridge.example ');
      assert.equal(res.statusCode, 200);
      assert.equal(res.headers['cache-control'], 'no-store');
      assert.equal(res.headers['set-cookie'], undefined);
      const body = res.json() as Tokens;
      assert.deepEqual(Object.keys(body).sort(), [
        'access_token',
        'expires_at',
        'expires_in',
        'refresh_token',
        'token_type',
        'user',
      ]);
      assert.equal(body.token_type, 'Bearer');
      assert.equal(body.expires_in, 15 * 60);
      assertAbout(body.expires_at, 15 * MINUTE);
      assert.deepEqual(body.user, { id: ada.id, email: ada.email, name: 'Ada Tester', role: 'user', isAdmin: false });

      const me = await env.get('/auth/me', bearer(body.access_token));
      assert.equal(me.json().user.id, ada.id);
      const tokens = await dbHandle.pool.query('SELECT device_name, expires_at FROM desktop_refresh_tokens');
      assert.equal(tokens.rowCount, 1);
      assert.equal(tokens.rows[0].device_name, 'site-laptop');
      assertAbout(tokens.rows[0].expires_at, 30 * DAY);
      const webSessions = await dbHandle.pool.query('SELECT 1 FROM sessions WHERE refresh_family_id IS NULL');
      assert.equal(webSessions.rowCount, 0);
    });

    // A retried refresh is matched by these times, which all have to come from one clock.
    it('dates a new refresh token by the time it is issued at, not by the database', async () => {
      const user = await makeUser();
      const now = new Date(Date.now() - 5 * MINUTE);
      await dbHandle.db.transaction().execute(async (trx) => issueDesktopTokens(trx, (await lockDesktopUser(trx, user.id))!, { now }));
      const row = await dbHandle.db.selectFrom('desktop_refresh_tokens').select('created_at').executeTakeFirstOrThrow();
      assert.equal(row.created_at.toISOString(), now.toISOString());
    });

    it('gives tokens that rotate, and ends the family when a spent one comes back', async () => {
      const env = boot();
      const ada = await makeUser();
      const first = (await signIn(env, ada.email)).json() as Tokens;
      const rotated = await env.post('/api/auth/desktop/refresh', { refresh_token: first.refresh_token });
      assert.equal(rotated.statusCode, 200);
      const second = rotated.json() as Tokens;
      assert.notEqual(second.refresh_token, first.refresh_token);
      assert.equal((await env.get('/auth/me', bearer(second.access_token))).statusCode, 200);

      const replay = await env.post('/api/auth/desktop/refresh', { refresh_token: first.refresh_token });
      assert.equal(replay.statusCode, 401);
      assert.deepEqual(replay.json(), { error: 'token_reused' });
      assert.equal((await env.get('/auth/me', bearer(second.access_token))).statusCode, 401);
      assert.equal((await env.post('/api/auth/desktop/refresh', { refresh_token: second.refresh_token })).statusCode, 401);
    });

    it('gives tokens that "sign out everywhere" revokes', async () => {
      const env = boot();
      const ada = await makeUser();
      const tokens = (await signIn(env, ada.email)).json() as Tokens;
      const web = await env.post('/auth/login', { email: ada.email, password: PASSWORD });
      const cookie = String(web.headers['set-cookie']).split(';')[0]!;
      assert.equal((await env.post('/api/auth/sessions/revoke-all', {}, { cookie })).statusCode, 200);
      assert.equal((await env.get('/auth/me', bearer(tokens.access_token))).statusCode, 401);
      assert.equal((await env.post('/api/auth/desktop/refresh', { refresh_token: tokens.refresh_token })).statusCode, 401);
    });

    it('answers a wrong password, an unknown email, a locked and a disabled account alike', async () => {
      const env = boot({ AUTH_LOCKOUT_MAX_ATTEMPTS: '3' });
      const ada = await makeUser();
      const ben = await makeUser('ben@northbridge.example', 'Ben Tester');
      await dbHandle.pool.query('UPDATE users SET disabled_at = now() WHERE id = $1', [ben.id]);

      const wrong = await signIn(env, ada.email, 'not-the-password');
      const unknown = await signIn(env, 'nobody@northbridge.example');
      const disabled = await signIn(env, ben.email);
      await signIn(env, ada.email, 'not-the-password');
      assert.ok(!env.log().includes('login_locked'));
      await signIn(env, ada.email, 'not-the-password');
      const locked = await signIn(env, ada.email); // the right password, three wrong ones later

      for (const res of [wrong, unknown, disabled, locked]) {
        assert.equal(res.statusCode, 401);
        assert.deepEqual(res.json(), { error: 'invalid_credentials' });
      }
      assert.match(env.log(), /login_locked/);
      assert.equal(await count('desktop_refresh_tokens'), 0);

      await dbHandle.pool.query("UPDATE users SET locked_until = now() - interval '1 second' WHERE id = $1", [ada.id]);
      assert.equal((await signIn(env, ada.email)).statusCode, 200);
    });

    it('issues nothing to an account disabled while its password was being checked', async () => {
      const env = boot();
      const ada = await makeUser();
      // The first write of a sign-in is to the users row, after it was read as enabled.
      await dbHandle.pool.query(`
        CREATE FUNCTION disable_on_write() RETURNS trigger LANGUAGE plpgsql AS
          'BEGIN NEW.disabled_at := now(); RETURN NEW; END';
        CREATE TRIGGER disable_on_write BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION disable_on_write()`);
      try {
        const res = await signIn(env, ada.email);
        assert.deepEqual([res.statusCode, res.json()], [401, { error: 'invalid_credentials' }]);
      } finally {
        await dbHandle.pool.query('DROP FUNCTION disable_on_write() CASCADE');
      }
      assert.equal(await count('sessions'), 0);
      assert.equal(await count('desktop_refresh_tokens'), 0);
    });

    it('refuses missing, oversized and ill-typed fields before checking anything', async () => {
      const env = boot();
      const ada = await makeUser();
      const bad: unknown[] = [
        {},
        [],
        'ada',
        null,
        { email: ada.email },
        { password: PASSWORD },
        { email: [ada.email], password: PASSWORD },
        { email: ada.email, password: 12345678 },
        { email: 'a'.repeat(321), password: PASSWORD },
        { email: 'ada\u0000@northbridge.example', password: PASSWORD },
        { email: ada.email, password: PASSWORD, device_name: 7 },
        { email: ada.email, password: PASSWORD, device_name: 'd'.repeat(256) },
        { email: ada.email, password: PASSWORD, device_name: 'lap\ntop' },
      ];
      for (const payload of bad) {
        const res = await env.post(PATHS[0], JSON.stringify(payload), { 'content-type': 'application/json' });
        assert.equal(res.statusCode, 400, JSON.stringify(payload).slice(0, 80));
      }
      const huge = await env.post(PATHS[0], { email: ada.email, password: PASSWORD, padding: 'x'.repeat(16 * 1024) });
      assert.equal(huge.statusCode, 413);
      const row = await dbHandle.pool.query('SELECT failed_login_attempts FROM users WHERE id = $1', [ada.id]);
      assert.equal(row.rows[0].failed_login_attempts, 0);
      assert.equal(await count('sessions'), 0);
    });

    it('signs in with a password longer than a new one may be here', async () => {
      const env = boot();
      const password = 'p'.repeat(1025);
      await createLocalUser(dbHandle.db, { email: 'ada@northbridge.example', name: 'Ada Tester', password });
      assert.equal((await signIn(env, 'ada@northbridge.example', password)).statusCode, 200);
      assert.equal((await signIn(env, 'ada@northbridge.example', `${password}p`)).statusCode, 401);
    });

    it('keeps the first 128 characters of a long device name, and needs none', async () => {
      const env = boot();
      const ada = await makeUser();
      assert.equal((await signIn(env, ada.email, PASSWORD, { device_name: 'd'.repeat(200) })).statusCode, 200);
      assert.equal((await env.post(PATHS[0], { email: ada.email, password: PASSWORD })).statusCode, 200);
      const rows = await dbHandle.pool.query('SELECT device_name FROM desktop_refresh_tokens ORDER BY device_name');
      assert.deepEqual(rows.rows.map((r) => r.device_name), ['d'.repeat(128), null]);
    });
  });

  describe('two-factor', () => {
    it('asks for a code and issues nothing until it has one, and takes each code once', async () => {
      const env = boot();
      const ada = await makeUser();
      const { codeAt } = await enableTotp(ada);

      const step = await signIn(env, ada.email);
      assert.equal(step.statusCode, 200);
      const challenge = step.json() as { mfa_required: boolean; challenge_token: string; expires_at: string };
      assert.deepEqual(Object.keys(challenge).sort(), ['challenge_token', 'expires_at', 'mfa_required']);
      assert.equal(challenge.mfa_required, true);
      assertAbout(challenge.expires_at, 5 * MINUTE);
      assert.equal(await count('sessions'), 0);
      assert.equal(await count('desktop_refresh_tokens'), 0);

      // A code from three steps ago is past the one step of clock skew allowed.
      for (const code of [codeAt(-3), 'WRNG-WRNG']) {
        const refused = await env.post(PATHS[1], { challenge_token: challenge.challenge_token, code });
        assert.equal(refused.statusCode, 401);
        assert.deepEqual(refused.json(), { error: 'invalid_code' });
      }

      const code = codeAt(0);
      const done = await env.post(PATHS[1], { challenge_token: challenge.challenge_token, code, device_name: 'site-laptop' });
      assert.equal(done.statusCode, 200);
      assert.equal(done.headers['set-cookie'], undefined);
      const tokens = done.json() as Tokens;
      assert.equal(tokens.user.id, ada.id);
      assert.equal((await env.get('/auth/me', bearer(tokens.access_token))).statusCode, 200);

      const spent = await env.post(PATHS[1], { challenge_token: challenge.challenge_token, code: codeAt(1) });
      assert.deepEqual(spent.json(), { error: 'invalid_challenge' });
      const replay = await env.post(PATHS[1], { challenge_token: await challengeFor(env, ada.email), code });
      assert.equal(replay.statusCode, 401);
      assert.deepEqual(replay.json(), { error: 'invalid_code' });
      const devices = await dbHandle.pool.query('SELECT device_name FROM desktop_refresh_tokens');
      assert.deepEqual(devices.rows, [{ device_name: 'site-laptop' }]);
    });

    it('takes a recovery code once', async () => {
      const env = boot();
      const ada = await makeUser();
      const { recoveryCodes } = await enableTotp(ada);
      const use = async () =>
        env.post(PATHS[1], { challenge_token: await challengeFor(env, ada.email), code: recoveryCodes[0] });
      assert.equal((await use()).statusCode, 200);
      assert.equal((await use()).statusCode, 401);
    });

    it('refuses an expired or unknown challenge, and one for an account since disabled', async () => {
      const env = boot();
      const ada = await makeUser();
      const { codeAt } = await enableTotp(ada);

      const expired = await challengeFor(env, ada.email);
      await dbHandle.pool.query("UPDATE totp_challenges SET expires_at = now() - interval '1 second'");
      const disabled = await challengeFor(env, ada.email);
      for (const challenge_token of [expired, 'not-a-challenge']) {
        const res = await env.post(PATHS[1], { challenge_token, code: codeAt(0) });
        assert.equal(res.statusCode, 401);
        assert.deepEqual(res.json(), { error: 'invalid_challenge' });
      }
      await dbHandle.pool.query('UPDATE users SET disabled_at = now() WHERE id = $1', [ada.id]);
      const res = await env.post(PATHS[1], { challenge_token: disabled, code: codeAt(0) });
      assert.deepEqual(res.json(), { error: 'invalid_challenge' });
      assert.equal(await count('sessions'), 0);
    });

    it('counts wrong codes towards the account lockout', async () => {
      const env = boot({ AUTH_LOCKOUT_MAX_ATTEMPTS: '2' });
      const ada = await makeUser();
      const { codeAt } = await enableTotp(ada);
      const challenge_token = await challengeFor(env, ada.email);
      await env.post(PATHS[1], { challenge_token, code: codeAt(-3) });
      await env.post(PATHS[1], { challenge_token, code: codeAt(-3) });
      assert.equal((await env.post(PATHS[1], { challenge_token, code: codeAt(0) })).statusCode, 401);
      assert.deepEqual((await signIn(env, ada.email)).json(), { error: 'invalid_credentials' });
    });

    it('fails closed on a server that cannot check the code', async () => {
      const ada = await makeUser();
      await enableTotp(ada);
      const env = boot({ TOTP_ENCRYPTION_KEY: '' });
      const answers = [await signIn(env, ada.email), await env.post(PATHS[1], { challenge_token: 'x', code: '000000' })];
      for (const res of answers) {
        assert.equal(res.statusCode, 503);
        assert.deepEqual(res.json(), { error: 'totp_unavailable' });
      }
      assert.equal(await count('sessions'), 0);
    });
  });

  describe('invite', () => {
    it('creates the account, joins the project and signs in, with no web session', async () => {
      const env = boot();
      const invite = await makeInvite();
      const res = await accept(env, invite.token);
      assert.equal(res.statusCode, 200);
      assert.equal(res.headers['cache-control'], 'no-store');
      assert.equal(res.headers['set-cookie'], undefined);
      const tokens = res.json() as Tokens;
      assert.equal(tokens.token_type, 'Bearer');
      assert.equal(tokens.expires_in, 15 * 60);
      assert.equal(tokens.user.email, 'nia@northbridge.example');
      assert.equal(tokens.user.name, 'Nia Newcomer');
      assert.equal((await env.get('/auth/me', bearer(tokens.access_token))).statusCode, 200);

      assert.equal((await inviteRow(invite.id)).accepted_by, tokens.user.id);
      const member = await dbHandle.pool.query('SELECT state FROM project_members WHERE project_id = $1 AND user_id = $2', [
        invite.projectId,
        tokens.user.id,
      ]);
      assert.equal(member.rows[0].state, 'active');
      const devices = await dbHandle.pool.query('SELECT device_name FROM desktop_refresh_tokens');
      assert.deepEqual(devices.rows, [{ device_name: 'nia-laptop' }]);
      // One session, the desktop one: nothing is left signed in that nobody holds.
      const sessions = await dbHandle.pool.query('SELECT refresh_family_id FROM sessions');
      assert.equal(sessions.rowCount, 1);
      assert.notEqual(sessions.rows[0].refresh_family_id, null);
      assert.equal((await signIn(env, 'nia@northbridge.example', NEW_PASSWORD)).statusCode, 200);
    });

    it('tells the people already on that side, in the app and by email', async () => {
      const sinks = { notifications: new InMemoryNotificationSink(), emailTransport: new InMemoryEmailTransport() };
      const env = boot({}, sinks);
      const invite = await makeInvite();
      assert.equal((await accept(env, invite.token)).statusCode, 200);
      assert.deepEqual(sinks.notifications.all().map((n) => n.recipientUserId), [invite.owner.id]);
      assert.deepEqual(sinks.emailTransport.all().map((m) => m.to), [invite.owner.email]);
    });

    it('leaves the invite unused and no account if the tokens cannot be written, so it can be tried again', async () => {
      const env = boot();
      const invite = await makeInvite();
      await dbHandle.pool.query(`
        CREATE FUNCTION refuse_desktop_token() RETURNS trigger LANGUAGE plpgsql AS
          'BEGIN RAISE EXCEPTION ''no tokens today''; END';
        CREATE TRIGGER refuse_desktop_token BEFORE INSERT ON desktop_refresh_tokens
          FOR EACH ROW EXECUTE FUNCTION refuse_desktop_token()`);
      try {
        assert.equal((await accept(env, invite.token)).statusCode, 500);
      } finally {
        await dbHandle.pool.query('DROP FUNCTION refuse_desktop_token() CASCADE');
      }
      assert.equal((await inviteRow(invite.id)).accepted_at, null);
      assert.equal(await count('users'), 1); // the project's owner
      assert.ok(!env.log().includes(invite.token));
      assert.ok(!env.log().includes(NEW_PASSWORD));
      assert.equal((await accept(env, invite.token)).statusCode, 200);
    });

    it('lets one of two people using a link at once have it', async () => {
      const env = boot();
      const invite = await makeInvite();
      const results = await Promise.all([
        accept(env, invite.token),
        accept(env, invite.token, { email: 'noor@northbridge.example' }),
      ]);
      assert.deepEqual(results.map((r) => r.statusCode).sort(), [200, 409]);
      assert.deepEqual(results.find((r) => r.statusCode === 409)!.json(), { error: 'invite_already_accepted' });
      assert.equal(await count('users'), 2);
      assert.equal(await count('desktop_refresh_tokens'), 1);
    });

    it('does not take over or sign in to an account that already has the email', async () => {
      const env = boot();
      const invite = await makeInvite();
      const res = await accept(env, invite.token, { email: 'OWNER@northbridge.example' });
      assert.equal(res.statusCode, 409);
      assert.deepEqual(res.json(), { error: 'account_exists' });
      assert.equal((await inviteRow(invite.id)).accepted_at, null);
      assert.equal(await count('sessions'), 0);
      assert.equal((await signIn(env, 'owner@northbridge.example', NEW_PASSWORD)).statusCode, 401);
    });

    it('holds an invite for one address to that address', async () => {
      const env = boot();
      const invite = await makeInvite({ email: 'Nia@Northbridge.example' });
      const other = await accept(env, invite.token, { email: 'mallory@northbridge.example' });
      assert.equal(other.statusCode, 403);
      assert.deepEqual(other.json(), { error: 'email_mismatch' });
      assert.equal((await inviteRow(invite.id)).accepted_at, null);
      assert.equal(await count('users'), 1);

      const same = await accept(env, invite.token, { email: ' nia@northbridge.EXAMPLE ' });
      assert.equal(same.statusCode, 200);
      assert.equal((same.json() as Tokens).user.email, 'Nia@Northbridge.example');
    });

    it('refuses a used, expired, revoked or unknown invite, and a short password', async () => {
      const env = boot();
      const invite = await makeInvite();
      const another = () =>
        createInvite(dbHandle.db, { projectId: invite.projectId, createdBy: invite.owner.id });
      const expired = await another();
      const revoked = await another();
      await dbHandle.pool.query("UPDATE invites SET expires_at = now() - interval '1 second' WHERE id = $1", [expired.id]);
      await dbHandle.pool.query('UPDATE invites SET revoked_at = now() WHERE id = $1', [revoked.id]);

      const short = await accept(env, invite.token, { password: 'seven77' });
      assert.deepEqual([short.statusCode, short.json()], [400, { error: 'invalid_password' }]);
      assert.equal((await accept(env, invite.token)).statusCode, 200);

      const cases: [string, number, string][] = [
        [invite.token, 409, 'invite_already_accepted'],
        [expired.token, 410, 'invite_expired'],
        [revoked.token, 410, 'invite_revoked'],
        ['not-an-invite', 404, 'invite_not_found'],
      ];
      for (const [token, status, error] of cases) {
        const res = await accept(env, token, { email: 'noor@northbridge.example' });
        assert.deepEqual([res.statusCode, res.json()], [status, { error }]);
      }
      assert.equal(await count('users'), 2);
    });

    it('refuses missing and oversized fields', async () => {
      const env = boot();
      const invite = await makeInvite();
      const bad: Record<string, unknown>[] = [
        { invite_token: '' },
        { invite_token: 't'.repeat(129) },
        { email: '' },
        { password: '' },
        { password: 'p'.repeat(1025) },
        { name: 'n'.repeat(201) },
        { name: 'Nia\u0000' },
        { name: 'Nia\ud800' },
        { device_name: 'd'.repeat(256) },
      ];
      for (const extra of bad) {
        assert.equal((await accept(env, invite.token, extra)).statusCode, 400, JSON.stringify(extra).slice(0, 80));
      }
      assert.equal((await inviteRow(invite.id)).accepted_at, null);
    });
  });

  describe('an account being disabled at the same moment', () => {
    /**
     * Runs `signIn` while an uncommitted change disables the account, checks that it waits for that
     * change, runs `whileWaiting`, then commits and returns the answer.
     */
    async function duringDisable<T>(userId: string, signIn: () => Promise<T>, whileWaiting?: () => Promise<void>) {
      const admin = await dbHandle.pool.connect();
      let pending: Promise<T> | undefined;
      try {
        await admin.query('BEGIN');
        await admin.query('UPDATE users SET disabled_at = now() WHERE id = $1', [userId]);
        const { pid } = (await admin.query('SELECT pg_backend_pid() AS pid')).rows[0];
        pending = signIn();
        pending.catch(() => {}); // reported by the await below
        const deadline = Date.now() + 5_000;
        const waiting = async () =>
          (await dbHandle.pool.query('SELECT 1 FROM pg_stat_activity WHERE $1 = ANY (pg_blocking_pids(pid))', [pid]))
            .rowCount !== 0;
        while (!(await waiting())) {
          assert.ok(Date.now() < deadline, 'the sign-in did not wait for the change to the account');
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        await whileWaiting?.();
        await admin.query('COMMIT');
        return await pending;
      } finally {
        await admin.query('ROLLBACK');
        admin.release();
        await pending?.catch(() => {});
      }
    }

    it('is waited for before tokens are issued', async () => {
      const ada = await makeUser();
      const user = await duringDisable(ada.id, () =>
        dbHandle.db.transaction().execute((trx) => lockDesktopUser(trx, ada.id)),
      );
      assert.notEqual(user!.disabled_at, null);
    });

    it('is waited for by the browser flow too, before it spends the code', async () => {
      const ada = await makeUser();
      const redirectUri = 'http://127.0.0.1:54321';
      const codeVerifier = 'v'.repeat(64);
      const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
      const { code } = await issueDesktopAuthCode(dbHandle.db, { userId: ada.id, redirectUri, codeChallenge });
      const result = await duringDisable(
        ada.id,
        () => exchangeDesktopAuthCode(dbHandle.db, { code, codeVerifier, redirectUri }),
        async () => {
          // Fails if the waiting exchange already holds the code's row.
          await dbHandle.pool.query('SELECT 1 FROM desktop_auth_codes FOR UPDATE NOWAIT');
        },
      );
      assert.deepEqual(result, { ok: false, error: 'invalid_grant' });
      assert.equal(await count('sessions'), 0);
    });
  });

  describe('who may call it', () => {
    it('refuses every request that carries an Origin, or a foreign Referer, and does nothing', async () => {
      const env = boot();
      const ada = await makeUser();
      const invite = await makeInvite();
      const bodies = [
        { email: ada.email, password: PASSWORD },
        { challenge_token: 'x', code: '000000' },
        { invite_token: invite.token, email: 'nia@northbridge.example', password: NEW_PASSWORD },
      ];
      const headerSets: Record<string, string>[] = [
        { origin: 'https://evil.example' }, // a web page
        { origin: 'null' },
        { origin: 'app://redcolumn' }, // the app's own window
        { origin: 'app://redcolumn', authorization: 'Bearer anything' }, // passes the server-wide check
        { origin: 'http://localhost:80', host: 'localhost:80' }, // a page served by this server
        { referer: 'https://evil.example/form' },
      ];
      for (const [i, url] of PATHS.entries()) {
        for (const headers of headerSets) {
          const res = await env.post(url, bodies[i], headers);
          assert.equal(res.statusCode, 403, `${url} ${JSON.stringify(headers)}`);
          assert.deepEqual(res.json(), { error: 'origin_not_allowed' });
        }
      }
      assert.equal(await count('sessions'), 0);
      assert.equal((await inviteRow(invite.id)).accepted_at, null);
      // With neither header, as the main process sends it, the same request works.
      assert.equal((await env.post(PATHS[0], bodies[0])).statusCode, 200);
    });

    it('limits each route per address', async () => {
      const env = boot({ LOGIN_RATE_LIMIT_MAX: '3' });
      for (const url of PATHS) {
        for (let i = 0; i < 3; i += 1) assert.equal((await env.post(url, {})).statusCode, 400, url);
        assert.equal((await env.post(url, {})).statusCode, 429, url);
      }
    });
  });

  it('keeps passwords, codes and tokens out of the log and out of error answers', async () => {
    const env = boot();
    const ada = await makeUser();
    const { recoveryCodes } = await enableTotp(ada);
    const invite = await makeInvite();
    const challenge_token = await challengeFor(env, ada.email);
    const done = await env.post(PATHS[1], { challenge_token, code: recoveryCodes[0] });
    const joined = await accept(env, invite.token);
    await signIn(env, ada.email, 'a-wrong-password-789');
    for (const malformed of [`{"password":"${PASSWORD}`, `{"password":${PASSWORD}}`]) {
      const broken = await env.post(PATHS[0], malformed, { 'content-type': 'application/json' });
      assert.equal(broken.statusCode, 400);
      assert.ok(!broken.body.includes('fictional'), broken.body);
    }

    const secrets = [PASSWORD, NEW_PASSWORD, 'a-wrong-password-789', challenge_token, recoveryCodes[0]!, invite.token];
    for (const res of [done, joined]) {
      assert.equal(res.statusCode, 200);
      const tokens = res.json() as Tokens;
      secrets.push(tokens.access_token, tokens.refresh_token);
    }
    assert.match(env.log(), /\/api\/auth\/desktop\/invite/); // the log is being captured
    for (const secret of secrets) assert.ok(!env.log().includes(secret), `the log holds ${secret.slice(0, 6)}…`);
  });
});
