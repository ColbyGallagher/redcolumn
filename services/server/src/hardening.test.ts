import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { buildServer, securityHeadersFor, type ServerInstance } from './app.ts';
import { createLocalUser, type UserProfile } from './auth.ts';
import { runCli } from './cli.ts';
import { loadConfig } from './config.ts';
import { createDb, type DbHandle } from './db.ts';
import { exchangeDesktopAuthCode, issueDesktopAuthCode } from './desktopAuth.ts';
import { runMigrations } from './migrate.ts';
import { base32Decode, decryptTotpSecret, deriveTotpKeys, hotp, totpStep } from './totp.ts';

const DATABASE_URL = process.env.DATABASE_URL?.trim();
if (!DATABASE_URL && process.env.REQUIRE_POSTGRES_TESTS === '1') {
  throw new Error('REQUIRE_POSTGRES_TESTS=1 is set but DATABASE_URL is not configured');
}

const PASSWORD = 'fictional-password-123';
const TOTP_KEY = 'a-long-enough-totp-key-used-only-in-tests';

/** An authenticator's code for the step `offset` steps from now. Offsets keep one test's codes distinct. */
const codeFor = (secretBase32: string, offset = 0): string =>
  hotp(base32Decode(secretBase32)!, totpStep(Date.now()) + offset);

const cookieOf = (res: { headers: Record<string, unknown> }): string => String(res.headers['set-cookie']).split(';')[0]!;

describe('security headers', () => {
  it('are decided from configuration and the forwarded protocol', () => {
    const plain = securityHeadersFor({ cookieSecure: false }, undefined);
    assert.equal(plain['X-Content-Type-Options'], 'nosniff');
    assert.equal(plain['Referrer-Policy'], 'no-referrer');
    assert.equal(plain['X-Frame-Options'], 'DENY');
    assert.equal(plain['Permissions-Policy'], 'camera=(), microphone=(), geolocation=()');
    assert.equal(plain['Strict-Transport-Security'], undefined);

    assert.equal(securityHeadersFor({ cookieSecure: false }, 'http')['Strict-Transport-Security'], undefined);
    assert.equal(securityHeadersFor({ cookieSecure: false }, 'https')['Strict-Transport-Security'], 'max-age=31536000; includeSubDomains');
    assert.equal(securityHeadersFor({ cookieSecure: false }, 'HTTPS, http')['Strict-Transport-Security'], 'max-age=31536000; includeSubDomains');
    assert.equal(securityHeadersFor({ cookieSecure: true }, undefined)['Strict-Transport-Security'], 'max-age=31536000; includeSubDomains');
  });

  describe('on responses', () => {
    // The pool connects lazily, and /healthz and /config.json never use it.
    const handles: { db: DbHandle; server: ServerInstance }[] = [];
    const boot = (env: Record<string, string>) => {
      const db = createDb('postgres://nobody:nothing@127.0.0.1:1/none');
      const config = loadConfig({ DATABASE_URL: 'postgres://nobody:nothing@127.0.0.1:1/none', LOG_LEVEL: 'silent', ...env });
      const server = buildServer({ config, db: db.db, pool: db.pool });
      handles.push({ db, server });
      return server.app;
    };
    after(async () => {
      for (const { db, server } of handles) {
        await server.app.close();
        await db.close();
      }
    });

    it('go on every response, and Strict-Transport-Security stays off plain-HTTP development', async () => {
      const app = boot({ COOKIE_SECURE: 'false' });
      for (const url of ['/healthz', '/config.json', '/nowhere']) {
        const res = await app.inject({ method: 'GET', url });
        assert.equal(res.headers['x-content-type-options'], 'nosniff', url);
        assert.equal(res.headers['referrer-policy'], 'no-referrer', url);
        assert.equal(res.headers['x-frame-options'], 'DENY', url);
        assert.equal(res.headers['permissions-policy'], 'camera=(), microphone=(), geolocation=()', url);
        assert.equal(res.headers['strict-transport-security'], undefined, url);
      }
    });

    it('add Strict-Transport-Security behind an HTTPS proxy, or when cookies are Secure-only', async () => {
      const dev = boot({ COOKIE_SECURE: 'false' });
      const proxied = await dev.inject({ method: 'GET', url: '/healthz', headers: { 'x-forwarded-proto': 'https' } });
      assert.equal(proxied.headers['strict-transport-security'], 'max-age=31536000; includeSubDomains');

      const secure = boot({ COOKIE_SECURE: 'true' });
      const res = await secure.inject({ method: 'GET', url: '/healthz' });
      assert.equal(res.headers['strict-transport-security'], 'max-age=31536000; includeSubDomains');
    });

    it('leave a route its own Referrer-Policy (the desktop sign-in page needs same-origin)', async () => {
      const app = boot({ COOKIE_SECURE: 'false' });
      const challenge = createHash('sha256').update('v').digest('base64url');
      const res = await app.inject({
        method: 'GET',
        url: `/auth/desktop/authorize?redirect_uri=${encodeURIComponent('http://127.0.0.1:54321')}&code_challenge=${challenge}&code_challenge_method=S256&state=s`,
      });
      assert.equal(res.statusCode, 200);
      assert.equal(res.headers['referrer-policy'], 'same-origin');
      assert.equal(res.headers['x-content-type-options'], 'nosniff');
    });
  });
});

describe('auth hardening on Postgres', { skip: !DATABASE_URL }, () => {
  let dbHandle: DbHandle;
  let blobDir: string;
  const servers: ServerInstance[] = [];

  before(async () => {
    blobDir = await mkdtemp(join(tmpdir(), 'rc-hardening-'));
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
      'TRUNCATE totp_challenges, user_recovery_codes, user_totp, desktop_auth_codes, desktop_refresh_tokens, sessions, users CASCADE',
    );
  });

  /** A server with its own rate limiter, so one test's requests never count against another's. */
  const boot = (env: Record<string, string> = {}) => {
    const config = loadConfig({
      DATABASE_URL: DATABASE_URL!,
      HOST: '127.0.0.1',
      PORT: '0',
      LOG_LEVEL: process.env.TEST_LOG_LEVEL ?? 'silent',
      COOKIE_SECURE: 'false',
      BLOB_DIR: blobDir,
      LOGIN_RATE_LIMIT_MAX: '1000',
      TOTP_ENCRYPTION_KEY: TOTP_KEY,
      ...env,
    });
    const server = buildServer({ config, db: dbHandle.db, pool: dbHandle.pool });
    servers.push(server);
    const app = server.app;
    return {
      app,
      config,
      post: (url: string, payload: unknown, headers: Record<string, string> = {}) =>
        app.inject({ method: 'POST', url, payload: payload as object, headers }),
      get: (url: string, headers: Record<string, string> = {}) => app.inject({ method: 'GET', url, headers }),
      del: (url: string, headers: Record<string, string> = {}) => app.inject({ method: 'DELETE', url, headers }),
      login: (email: string, password: string, headers: Record<string, string> = {}) =>
        app.inject({ method: 'POST', url: '/auth/login', payload: { email, password }, headers }),
    };
  };

  const makeUser = (email = 'ada@northbridge.example', name = 'Ada Tester'): Promise<UserProfile> =>
    createLocalUser(dbHandle.db, { email, name, password: PASSWORD });

  /** Signs in and turns two-factor on, returning the session cookie, secret and recovery codes. */
  async function enableTotp(env: ReturnType<typeof boot>, email: string) {
    const signedIn = await env.login(email, PASSWORD);
    assert.equal(signedIn.statusCode, 200);
    const cookie = cookieOf(signedIn);
    const setup = await env.post('/api/auth/totp/setup', {}, { cookie });
    assert.equal(setup.statusCode, 200);
    const { secret } = setup.json() as { secret: string };
    const confirm = await env.post('/api/auth/totp/confirm', { code: codeFor(secret, -1) }, { cookie });
    assert.equal(confirm.statusCode, 200);
    const { recoveryCodes } = confirm.json() as { recoveryCodes: string[] };
    return { cookie, secret, recoveryCodes };
  }

  describe('rate limits', () => {
    it('cover every sensitive auth endpoint, not just login', async () => {
      const env = boot({ LOGIN_RATE_LIMIT_MAX: '3' });
      const cases: { method: 'POST'; url: string; payload: unknown; limit: number; unlimitedStatus: number }[] = [
        { method: 'POST', url: '/auth/login', payload: {}, limit: 3, unlimitedStatus: 400 },
        { method: 'POST', url: '/api/auth/totp/verify', payload: {}, limit: 3, unlimitedStatus: 400 },
        { method: 'POST', url: '/api/auth/totp/setup', payload: {}, limit: 3, unlimitedStatus: 401 },
        { method: 'POST', url: '/api/auth/totp/confirm', payload: {}, limit: 3, unlimitedStatus: 401 },
        { method: 'POST', url: '/api/auth/totp/disable', payload: {}, limit: 3, unlimitedStatus: 401 },
        { method: 'POST', url: '/api/invites/not-a-token/accept', payload: {}, limit: 3, unlimitedStatus: 404 },
        { method: 'POST', url: '/auth/desktop/authorize', payload: {}, limit: 3, unlimitedStatus: 400 },
        { method: 'POST', url: '/api/auth/desktop/token', payload: {}, limit: 6, unlimitedStatus: 400 },
      ];
      for (const c of cases) {
        for (let i = 0; i < c.limit; i += 1) {
          const res = await env.app.inject({ method: c.method, url: c.url, payload: c.payload as object });
          assert.equal(res.statusCode, c.unlimitedStatus, `${c.url} request ${i + 1}`);
        }
        const limited = await env.app.inject({ method: c.method, url: c.url, payload: c.payload as object });
        assert.equal(limited.statusCode, 429, `${c.url} is limited after ${c.limit}`);
      }
    });

    it('follow LOGIN_RATE_LIMIT_MAX, so a raised limit lets many sign-ins through', async () => {
      const env = boot({ LOGIN_RATE_LIMIT_MAX: '10000' });
      for (let i = 0; i < 40; i += 1) {
        const res = await env.post('/api/auth/totp/verify', {});
        assert.equal(res.statusCode, 400);
      }
    });
  });

  describe('account lockout', () => {
    const wrong = (env: ReturnType<typeof boot>, email: string) => env.login(email, 'definitely-the-wrong-password');

    it('locks after the configured failures, then answers a correct password like a wrong one', async () => {
      const env = boot({ AUTH_LOCKOUT_MAX_ATTEMPTS: '3' });
      const user = await makeUser();
      for (let i = 0; i < 3; i += 1) assert.equal((await wrong(env, user.email)).statusCode, 401);

      const row = await dbHandle.pool.query('SELECT locked_until, failed_login_attempts FROM users WHERE id = $1', [user.id]);
      assert.ok(row.rows[0].locked_until, 'locked_until is set');

      const locked = await env.login(user.email, PASSWORD);
      assert.equal(locked.statusCode, 401);
      assert.deepEqual(locked.json(), { error: 'invalid_credentials' });
      assert.equal(locked.headers['set-cookie'], undefined, 'no session while locked');
    });

    it('answers a locked account, a wrong password and an unknown email identically (no enumeration)', async () => {
      const env = boot({ AUTH_LOCKOUT_MAX_ATTEMPTS: '2' });
      const user = await makeUser();
      await wrong(env, user.email);
      await wrong(env, user.email);

      const lockedRight = await env.login(user.email, PASSWORD);
      const lockedWrong = await wrong(env, user.email);
      const unknown = await wrong(env, 'nobody@northbridge.example');
      for (const res of [lockedRight, lockedWrong, unknown]) {
        assert.equal(res.statusCode, 401);
        assert.deepEqual(res.json(), { error: 'invalid_credentials' });
        assert.equal(res.headers['set-cookie'], undefined);
      }
    });

    it('does not extend the lock for guesses made while locked', async () => {
      const env = boot({ AUTH_LOCKOUT_MAX_ATTEMPTS: '2' });
      const user = await makeUser();
      await wrong(env, user.email);
      await wrong(env, user.email);
      const before = (await dbHandle.pool.query('SELECT locked_until FROM users WHERE id = $1', [user.id])).rows[0].locked_until as Date;
      for (let i = 0; i < 4; i += 1) await wrong(env, user.email);
      const after = (await dbHandle.pool.query('SELECT locked_until FROM users WHERE id = $1', [user.id])).rows[0].locked_until as Date;
      assert.equal(after.getTime(), before.getTime());
    });

    it('lets the right password in again once the lock has run out, and clears the count', async () => {
      const env = boot({ AUTH_LOCKOUT_MAX_ATTEMPTS: '2' });
      const user = await makeUser();
      await wrong(env, user.email);
      await wrong(env, user.email);
      assert.equal((await env.login(user.email, PASSWORD)).statusCode, 401);

      await dbHandle.pool.query("UPDATE users SET locked_until = NOW() - INTERVAL '1 second' WHERE id = $1", [user.id]);
      assert.equal((await env.login(user.email, PASSWORD)).statusCode, 200);
      const row = (await dbHandle.pool.query('SELECT failed_login_attempts, locked_until FROM users WHERE id = $1', [user.id])).rows[0];
      assert.equal(row.failed_login_attempts, 0);
      assert.equal(row.locked_until, null);
    });

    it('counts consecutive failures: a success in between starts the count again', async () => {
      const env = boot({ AUTH_LOCKOUT_MAX_ATTEMPTS: '3' });
      const user = await makeUser();
      await wrong(env, user.email);
      await wrong(env, user.email);
      assert.equal((await env.login(user.email, PASSWORD)).statusCode, 200);
      await wrong(env, user.email);
      await wrong(env, user.email);
      assert.equal((await env.login(user.email, PASSWORD)).statusCode, 200, 'two more failures do not lock');
    });

    it('forgets failures older than the lock duration', async () => {
      const env = boot({ AUTH_LOCKOUT_MAX_ATTEMPTS: '3' });
      const user = await makeUser();
      await wrong(env, user.email);
      await wrong(env, user.email);
      await dbHandle.pool.query("UPDATE users SET last_failed_login_at = NOW() - INTERVAL '1 day' WHERE id = $1", [user.id]);
      await wrong(env, user.email);
      assert.equal((await env.login(user.email, PASSWORD)).statusCode, 200, 'the old failures no longer count');
    });

    it('applies to the desktop sign-in page too', async () => {
      const env = boot({ AUTH_LOCKOUT_MAX_ATTEMPTS: '2' });
      const user = await makeUser();
      await wrong(env, user.email);
      await wrong(env, user.email);
      const challenge = createHash('sha256').update('v').digest('base64url');
      const res = await env.post(
        '/auth/desktop/authorize',
        new URLSearchParams({
          redirect_uri: 'http://127.0.0.1:54321',
          code_challenge: challenge,
          code_challenge_method: 'S256',
          state: 's',
          email: user.email,
          password: PASSWORD,
        }).toString(),
        { 'content-type': 'application/x-www-form-urlencoded' },
      );
      assert.equal(res.statusCode, 401);
      assert.match(res.body, /Invalid email or password/);
    });
  });

  describe('two-factor sign-in (TOTP)', () => {
    it('needs a session to enroll, and is off for a server without TOTP_ENCRYPTION_KEY', async () => {
      const env = boot();
      for (const url of ['/api/auth/totp/setup', '/api/auth/totp/confirm', '/api/auth/totp/disable']) {
        assert.equal((await env.post(url, {})).statusCode, 401, url);
      }
      assert.equal((await env.get('/api/auth/totp/status')).statusCode, 401);

      const off = boot({ TOTP_ENCRYPTION_KEY: '' });
      await makeUser();
      const cookie = cookieOf(await off.login('ada@northbridge.example', PASSWORD));
      assert.equal((await off.post('/api/auth/totp/setup', {}, { cookie })).statusCode, 503);
      const status = await off.get('/api/auth/totp/status', { cookie });
      assert.deepEqual(status.json(), { enabled: false, remainingRecoveryCodes: 0, available: false });
    });

    it('enrolls: setup does not enable it, a wrong code does not confirm, a right one does', async () => {
      const env = boot();
      const user = await makeUser();
      const cookie = cookieOf(await env.login(user.email, PASSWORD));

      assert.deepEqual((await env.get('/api/auth/totp/status', { cookie })).json(), {
        enabled: false,
        remainingRecoveryCodes: 0,
        available: true,
      });

      const setup = (await env.post('/api/auth/totp/setup', {}, { cookie })).json() as {
        secret: string;
        otpauthUri: string;
        issuer: string;
        account: string;
      };
      assert.match(setup.secret, /^[A-Z2-7]{32}$/);
      assert.equal(setup.account, user.email);
      assert.equal(setup.issuer, 'redcolumn');
      assert.match(setup.otpauthUri, /^otpauth:\/\/totp\//);
      assert.ok(setup.otpauthUri.includes(`secret=${setup.secret}`));
      assert.equal((await env.get('/api/auth/totp/status', { cookie })).json().enabled, false, 'not enabled until confirmed');
      // Still just a password sign-in.
      assert.equal((await env.login(user.email, PASSWORD)).statusCode, 200);

      const wrongCode = codeFor(setup.secret, -1) === '000000' ? '000001' : '000000';
      const bad = await env.post('/api/auth/totp/confirm', { code: wrongCode }, { cookie });
      assert.equal(bad.statusCode, 400);
      assert.deepEqual(bad.json(), { error: 'invalid_code' });

      const ok = await env.post('/api/auth/totp/confirm', { code: codeFor(setup.secret, -1) }, { cookie });
      assert.equal(ok.statusCode, 200);
      const { recoveryCodes, enabled } = ok.json() as { recoveryCodes: string[]; enabled: boolean };
      assert.equal(enabled, true);
      assert.equal(recoveryCodes.length, 10);
      for (const code of recoveryCodes) assert.match(code, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
      assert.deepEqual((await env.get('/api/auth/totp/status', { cookie })).json(), {
        enabled: true,
        remainingRecoveryCodes: 10,
        available: true,
      });

      // Enrolling again while it is on is refused, so a stolen session cannot swap the secret.
      assert.equal((await env.post('/api/auth/totp/setup', {}, { cookie })).statusCode, 409);
    });

    it('keeps the secret encrypted and the recovery codes hashed in the database', async () => {
      const env = boot();
      const user = await makeUser();
      const { secret, recoveryCodes } = await enableTotp(env, user.email);

      const stored = (await dbHandle.pool.query('SELECT secret_ciphertext FROM user_totp WHERE user_id = $1', [user.id])).rows[0]
        .secret_ciphertext as string;
      assert.ok(!stored.includes(secret));
      assert.deepEqual(decryptTotpSecret(deriveTotpKeys(TOTP_KEY), user.id, stored), base32Decode(secret));

      const hashes = (await dbHandle.pool.query('SELECT code_hash FROM user_recovery_codes WHERE user_id = $1', [user.id])).rows.map(
        (r) => r.code_hash as string,
      );
      assert.equal(hashes.length, 10);
      for (const code of recoveryCodes) {
        const bare = code.replace('-', '');
        assert.ok(hashes.every((h) => !h.includes(bare) && !h.includes(code)));
      }
    });

    it('signs in in two steps: no session cookie after the password, one after the code', async () => {
      const env = boot();
      const user = await makeUser();
      const { secret } = await enableTotp(env, user.email);

      const first = await env.login(user.email, PASSWORD);
      assert.equal(first.statusCode, 200);
      assert.equal(first.headers['set-cookie'], undefined);
      const body = first.json() as { mfaRequired?: boolean; challengeToken?: string; user?: unknown };
      assert.equal(body.mfaRequired, true);
      assert.ok(body.challengeToken && body.challengeToken.length > 20);
      assert.equal(body.user, undefined);
      // The challenge token is not a session.
      const withToken = await env.get('/auth/me', { authorization: `Bearer ${body.challengeToken}` });
      assert.equal(withToken.statusCode, 401);

      const second = await env.post('/api/auth/totp/verify', { challengeToken: body.challengeToken, code: codeFor(secret) });
      assert.equal(second.statusCode, 200);
      assert.equal((second.json() as { user: { id: string } }).user.id, user.id);
      const cookie = cookieOf(second);
      assert.equal((await env.get('/auth/me', { cookie })).statusCode, 200);

      // Single-use: the challenge cannot be spent twice.
      const again = await env.post('/api/auth/totp/verify', { challengeToken: body.challengeToken, code: codeFor(secret, 1) });
      assert.equal(again.statusCode, 401);
      assert.deepEqual(again.json(), { error: 'invalid_challenge' });
    });

    it('refuses a wrong code, then burns the challenge after five wrong ones', async () => {
      const env = boot({ AUTH_LOCKOUT_MAX_ATTEMPTS: '1000' });
      const user = await makeUser();
      const { secret } = await enableTotp(env, user.email);
      const challenge = ((await env.login(user.email, PASSWORD)).json() as { challengeToken: string }).challengeToken;
      const bad = codeFor(secret) === '123456' ? '654321' : '123456';

      for (let i = 0; i < 5; i += 1) {
        const res = await env.post('/api/auth/totp/verify', { challengeToken: challenge, code: bad });
        assert.equal(res.statusCode, 401);
        assert.deepEqual(res.json(), { error: 'invalid_code' });
        assert.equal(res.headers['set-cookie'], undefined);
      }
      // Even the right code is no use on a burned challenge: the password is needed again.
      const right = await env.post('/api/auth/totp/verify', { challengeToken: challenge, code: codeFor(secret) });
      assert.equal(right.statusCode, 401);
      assert.deepEqual(right.json(), { error: 'invalid_challenge' });
    });

    it('refuses an unknown, an expired and a missing challenge', async () => {
      const env = boot();
      const user = await makeUser();
      const { secret } = await enableTotp(env, user.email);
      const challenge = ((await env.login(user.email, PASSWORD)).json() as { challengeToken: string }).challengeToken;

      assert.equal((await env.post('/api/auth/totp/verify', { challengeToken: 'nope', code: codeFor(secret) })).statusCode, 401);
      assert.equal((await env.post('/api/auth/totp/verify', { code: codeFor(secret) })).statusCode, 400);
      assert.equal((await env.post('/api/auth/totp/verify', { challengeToken: challenge })).statusCode, 400);

      await dbHandle.pool.query("UPDATE totp_challenges SET expires_at = NOW() - INTERVAL '1 second'");
      const expired = await env.post('/api/auth/totp/verify', { challengeToken: challenge, code: codeFor(secret) });
      assert.equal(expired.statusCode, 401);
      assert.deepEqual(expired.json(), { error: 'invalid_challenge' });
    });

    it('refuses a code used before, even within its 30 seconds (replay)', async () => {
      const env = boot();
      const user = await makeUser();
      const { secret } = await enableTotp(env, user.email);

      const c1 = ((await env.login(user.email, PASSWORD)).json() as { challengeToken: string }).challengeToken;
      const used = codeFor(secret);
      assert.equal((await env.post('/api/auth/totp/verify', { challengeToken: c1, code: used })).statusCode, 200);

      const c2 = ((await env.login(user.email, PASSWORD)).json() as { challengeToken: string }).challengeToken;
      const replay = await env.post('/api/auth/totp/verify', { challengeToken: c2, code: used });
      assert.equal(replay.statusCode, 401);
      assert.deepEqual(replay.json(), { error: 'invalid_code' });
      // The confirmation code is spent too.
      const confirmCode = codeFor(secret, -1);
      assert.equal((await env.post('/api/auth/totp/verify', { challengeToken: c2, code: confirmCode })).statusCode, 401);
      // A later step's code works.
      assert.equal((await env.post('/api/auth/totp/verify', { challengeToken: c2, code: codeFor(secret, 1) })).statusCode, 200);
    });

    it('signs in with a recovery code once, and counts them down', async () => {
      const env = boot();
      const user = await makeUser();
      const { cookie, recoveryCodes } = await enableTotp(env, user.email);
      const spent = recoveryCodes[0]!;

      const c1 = ((await env.login(user.email, PASSWORD)).json() as { challengeToken: string }).challengeToken;
      const typed = spent.toLowerCase().replace('-', ' '); // however it was copied
      const ok = await env.post('/api/auth/totp/verify', { challengeToken: c1, code: typed });
      assert.equal(ok.statusCode, 200);
      assert.equal((await env.get('/api/auth/totp/status', { cookie })).json().remainingRecoveryCodes, 9);

      const c2 = ((await env.login(user.email, PASSWORD)).json() as { challengeToken: string }).challengeToken;
      const again = await env.post('/api/auth/totp/verify', { challengeToken: c2, code: spent });
      assert.equal(again.statusCode, 401);
      assert.deepEqual(again.json(), { error: 'invalid_code' });
      assert.equal((await env.post('/api/auth/totp/verify', { challengeToken: c2, code: recoveryCodes[1]! })).statusCode, 200);
      assert.equal((await env.get('/api/auth/totp/status', { cookie })).json().remainingRecoveryCodes, 8);
    });

    it('lets a wrong second factor count towards the account lockout', async () => {
      const env = boot({ AUTH_LOCKOUT_MAX_ATTEMPTS: '3' });
      const user = await makeUser();
      const { secret } = await enableTotp(env, user.email);
      const bad = codeFor(secret) === '123456' ? '654321' : '123456';
      // Three passwords-then-wrong-codes lock the account, even with a fresh challenge each time.
      for (let i = 0; i < 3; i += 1) {
        const login = await env.login(user.email, PASSWORD);
        const challenge = (login.json() as { challengeToken?: string }).challengeToken;
        if (!challenge) break;
        await env.post('/api/auth/totp/verify', { challengeToken: challenge, code: bad });
      }
      const locked = await env.login(user.email, PASSWORD);
      assert.equal(locked.statusCode, 401);
      assert.deepEqual(locked.json(), { error: 'invalid_credentials' });
    });

    it('disables only with the password and a valid code, and then signs in on a password again', async () => {
      const env = boot({ AUTH_LOCKOUT_MAX_ATTEMPTS: '1000' });
      const user = await makeUser();
      const { cookie, secret, recoveryCodes } = await enableTotp(env, user.email);

      assert.equal((await env.post('/api/auth/totp/disable', {}, { cookie })).statusCode, 400);
      const badPassword = await env.post('/api/auth/totp/disable', { password: 'nope-nope-nope', code: codeFor(secret) }, { cookie });
      assert.equal(badPassword.statusCode, 401);
      assert.deepEqual(badPassword.json(), { error: 'invalid_credentials' });
      const badCode = await env.post('/api/auth/totp/disable', { password: PASSWORD, code: '000000' }, { cookie });
      assert.equal(badCode.statusCode, 401);
      assert.deepEqual(badCode.json(), { error: 'invalid_code' });
      assert.equal((await env.get('/api/auth/totp/status', { cookie })).json().enabled, true);

      // A recovery code works for this too.
      const off = await env.post('/api/auth/totp/disable', { password: PASSWORD, code: recoveryCodes[2]! }, { cookie });
      assert.equal(off.statusCode, 200);
      assert.deepEqual(off.json(), { enabled: false });
      assert.deepEqual((await env.get('/api/auth/totp/status', { cookie })).json(), {
        enabled: false,
        remainingRecoveryCodes: 0,
        available: true,
      });
      const direct = await env.login(user.email, PASSWORD);
      assert.equal(direct.statusCode, 200);
      assert.ok(direct.headers['set-cookie']);
      const left = await dbHandle.pool.query('SELECT 1 FROM user_recovery_codes WHERE user_id = $1', [user.id]);
      assert.equal(left.rowCount, 0);
    });

    it('lets an administrator turn it off for someone who lost their authenticator and recovery codes', async () => {
      const env = boot({ AUTH_LOCKOUT_MAX_ATTEMPTS: '2' });
      const user = await makeUser();
      await enableTotp(env, user.email);
      await env.login(user.email, 'definitely-the-wrong-password');
      await env.login(user.email, 'definitely-the-wrong-password');
      assert.equal((await env.login(user.email, PASSWORD)).statusCode, 401, 'locked');

      const lines = { stdout: [] as string[], stderr: [] as string[] };
      const io = (env2: NodeJS.ProcessEnv) => ({
        stdout: (line: string) => lines.stdout.push(line),
        stderr: (line: string) => lines.stderr.push(line),
        readStdin: async () => '',
        env: env2,
      });
      assert.equal(await runCli(['reset-mfa'], io({ DATABASE_URL: DATABASE_URL! })), 1);
      assert.equal(await runCli(['reset-mfa', '--email', 'nobody@northbridge.example'], io({ DATABASE_URL: DATABASE_URL! })), 1);
      assert.equal(await runCli(['reset-mfa', '--email', user.email], io({ DATABASE_URL: DATABASE_URL! })), 0, lines.stderr.join(' | '));
      assert.match(lines.stdout.join(' | '), /Turned off two-factor sign-in/);

      const signedIn = await env.login(user.email, PASSWORD);
      assert.equal(signedIn.statusCode, 200);
      assert.ok(signedIn.headers['set-cookie'], 'a password alone signs in again');
      assert.equal((await dbHandle.pool.query('SELECT 1 FROM user_totp WHERE user_id = $1', [user.id])).rowCount, 0);
      assert.equal((await dbHandle.pool.query('SELECT 1 FROM user_recovery_codes WHERE user_id = $1', [user.id])).rowCount, 0);
    });

    it('turns the desktop sign-in page into two steps for an account with two-factor on', async () => {
      const env = boot();
      const user = await makeUser();
      const { secret } = await enableTotp(env, user.email);
      const verifier = randomBytes(32).toString('base64url');
      const form = (extra: Record<string, string>) =>
        new URLSearchParams({
          redirect_uri: 'http://127.0.0.1:54321',
          code_challenge: createHash('sha256').update(verifier, 'ascii').digest('base64url'),
          code_challenge_method: 'S256',
          state: 'state-1',
          ...extra,
        }).toString();
      const headers = { 'content-type': 'application/x-www-form-urlencoded' };

      const step1 = await env.post('/auth/desktop/authorize', form({ email: user.email, password: PASSWORD }), headers);
      assert.equal(step1.statusCode, 200);
      assert.equal(step1.headers['set-cookie'], undefined);
      assert.match(step1.body, /autocomplete="one-time-code"/);
      const token = /name="challenge_token" value="([^"]+)"/.exec(step1.body)?.[1];
      assert.ok(token);
      assert.doesNotMatch(step1.body, /type="password"/);

      const wrong = await env.post('/auth/desktop/authorize', form({ challenge_token: token, code: '000000' }), headers);
      assert.equal(wrong.statusCode, 401);
      assert.match(wrong.body, /not accepted/);
      assert.ok(wrong.body.includes(`value="${token}"`), 'the same challenge stays open for another try');

      const step2 = await env.post('/auth/desktop/authorize', form({ challenge_token: token, code: codeFor(secret) }), headers);
      assert.equal(step2.statusCode, 302);
      const location = new URL(String(step2.headers.location));
      assert.equal(location.origin, 'http://127.0.0.1:54321');
      assert.ok(location.searchParams.get('code'));
      assert.equal(location.searchParams.get('state'), 'state-1');
    });
  });

  describe('sessions', () => {
    it('records the user agent (cut short) and lists a person’s active sessions without secrets', async () => {
      const env = boot();
      const user = await makeUser();
      const a = await env.login(user.email, PASSWORD, { 'user-agent': 'Firefox/130 (Windows NT 10.0)' });
      const b = await env.login(user.email, PASSWORD, { 'user-agent': `LongBrowser/${'9'.repeat(1000)}` });
      const cookieA = cookieOf(a);
      const cookieB = cookieOf(b);

      const res = await env.get('/api/auth/sessions', { cookie: cookieA });
      assert.equal(res.statusCode, 200);
      const { sessions } = res.json() as {
        sessions: { id: string; kind: string; createdAt: string; lastSeenAt: string; expiresAt: string; userAgent: string | null; isCurrent: boolean }[];
      };
      assert.equal(sessions.length, 2);
      assert.equal(sessions.filter((s) => s.isCurrent).length, 1);
      const current = sessions.find((s) => s.isCurrent)!;
      assert.equal(current.id, (a.json() as { sessionId: string }).sessionId);
      assert.equal(current.userAgent, 'Firefox/130 (Windows NT 10.0)');
      const other = sessions.find((s) => !s.isCurrent)!;
      assert.equal(other.userAgent!.length, 256);
      for (const s of sessions) {
        assert.equal(s.kind, 'web');
        assert.deepEqual(Object.keys(s).sort(), ['createdAt', 'expiresAt', 'id', 'isCurrent', 'kind', 'lastSeenAt', 'userAgent']);
        assert.ok(!Number.isNaN(Date.parse(s.expiresAt)));
      }
      // No token or hash is in the response.
      assert.ok(!res.body.includes(cookieA.split('=')[1]!));
      assert.ok(!/token/i.test(res.body));
      assert.equal(cookieB === cookieA, false);

      assert.equal((await env.get('/api/auth/sessions')).statusCode, 401);
    });

    it('leaves out revoked and expired sessions', async () => {
      const env = boot();
      const user = await makeUser();
      const a = await env.login(user.email, PASSWORD);
      const b = await env.login(user.email, PASSWORD);
      const c = await env.login(user.email, PASSWORD);
      await dbHandle.pool.query('UPDATE sessions SET revoked_at = NOW() WHERE id = $1', [(b.json() as { sessionId: string }).sessionId]);
      await dbHandle.pool.query("UPDATE sessions SET expires_at = NOW() - INTERVAL '1 minute' WHERE id = $1", [
        (c.json() as { sessionId: string }).sessionId,
      ]);
      const { sessions } = (await env.get('/api/auth/sessions', { cookie: cookieOf(a) })).json() as { sessions: { id: string }[] };
      assert.deepEqual(
        sessions.map((s) => s.id),
        [(a.json() as { sessionId: string }).sessionId],
      );
    });

    it('revokes one session, never another person’s', async () => {
      const env = boot();
      const ada = await makeUser();
      const ben = await makeUser('ben@northbridge.example', 'Ben Tester');
      const adaA = await env.login(ada.email, PASSWORD);
      const adaB = await env.login(ada.email, PASSWORD);
      const benA = await env.login(ben.email, PASSWORD);
      const adaBId = (adaB.json() as { sessionId: string }).sessionId;

      // Ben cannot see or end Ada's session.
      const notHis = await env.del(`/api/auth/sessions/${adaBId}`, { cookie: cookieOf(benA) });
      assert.equal(notHis.statusCode, 404);
      assert.equal((await env.get('/auth/me', { cookie: cookieOf(adaB) })).statusCode, 200);
      assert.equal((await env.del('/api/auth/sessions/not-a-session', { cookie: cookieOf(adaA) })).statusCode, 404);
      assert.equal((await env.del(`/api/auth/sessions/${adaBId}`)).statusCode, 401);

      const ended = await env.del(`/api/auth/sessions/${adaBId}`, { cookie: cookieOf(adaA) });
      assert.equal(ended.statusCode, 200);
      assert.equal(ended.headers['set-cookie'], undefined, 'ending another session leaves this one signed in');
      assert.equal((await env.get('/auth/me', { cookie: cookieOf(adaB) })).statusCode, 401);
      assert.equal((await env.get('/auth/me', { cookie: cookieOf(adaA) })).statusCode, 200);
      // Gone from the list, and ending it again is a 404.
      assert.equal((await env.del(`/api/auth/sessions/${adaBId}`, { cookie: cookieOf(adaA) })).statusCode, 404);

      // Ending your own current session signs this browser out.
      const self = await env.del(`/api/auth/sessions/${(adaA.json() as { sessionId: string }).sessionId}`, { cookie: cookieOf(adaA) });
      assert.equal(self.statusCode, 200);
      assert.match(String(self.headers['set-cookie']), /Max-Age=0/);
      assert.equal((await env.get('/auth/me', { cookie: cookieOf(adaA) })).statusCode, 401);
    });

    /** A signed-in desktop app: an access token and refresh token from the PKCE exchange. */
    async function desktopSignIn(userId: string, deviceName: string) {
      const verifier = randomBytes(32).toString('base64url');
      const { code } = await issueDesktopAuthCode(dbHandle.db, {
        userId,
        redirectUri: 'http://127.0.0.1:54321/',
        codeChallenge: createHash('sha256').update(verifier, 'ascii').digest('base64url'),
      });
      const result = await exchangeDesktopAuthCode(dbHandle.db, {
        code,
        codeVerifier: verifier,
        redirectUri: 'http://127.0.0.1:54321/',
        deviceName,
      });
      assert.ok(result.ok);
      return result.tokens;
    }

    it('lists a desktop device once, however often its access token has rotated, and ends it by id', async () => {
      const env = boot();
      const user = await makeUser();
      const web = await env.login(user.email, PASSWORD);
      const device = await desktopSignIn(user.id, 'Site office laptop');
      // A rotation makes a second access session for the same device.
      const rotated = await env.post('/api/auth/desktop/refresh', { refresh_token: device.refreshToken });
      assert.equal(rotated.statusCode, 200);
      const rotatedBody = rotated.json() as { access_token: string };

      const { sessions } = (await env.get('/api/auth/sessions', { cookie: cookieOf(web) })).json() as {
        sessions: { id: string; kind: string; userAgent: string | null; isCurrent: boolean }[];
      };
      const desktop = sessions.filter((s) => s.kind === 'desktop');
      assert.equal(desktop.length, 1);
      assert.equal(desktop[0]!.userAgent, 'Site office laptop');
      assert.equal(desktop[0]!.isCurrent, false);
      assert.equal(sessions.filter((s) => s.kind === 'web').length, 1);

      // From the desktop app itself, its own device is the current one.
      const fromDesktop = (await env.get('/api/auth/sessions', { authorization: `Bearer ${rotatedBody.access_token}` })).json() as {
        sessions: { kind: string; isCurrent: boolean }[];
      };
      assert.deepEqual(
        fromDesktop.sessions.filter((s) => s.isCurrent).map((s) => s.kind),
        ['desktop'],
      );

      const ended = await env.del(`/api/auth/sessions/${desktop[0]!.id}`, { cookie: cookieOf(web) });
      assert.equal(ended.statusCode, 200);
      assert.equal((await env.get('/auth/me', { authorization: `Bearer ${rotatedBody.access_token}` })).statusCode, 401);
      assert.equal((await env.post('/api/auth/desktop/refresh', { refresh_token: device.refreshToken })).statusCode, 401);
      assert.equal((await env.get('/auth/me', { cookie: cookieOf(web) })).statusCode, 200);
    });

    it('signs out everywhere: every web session and desktop device, and clears this cookie', async () => {
      const env = boot();
      const ada = await makeUser();
      const ben = await makeUser('ben@northbridge.example', 'Ben Tester');
      const a = await env.login(ada.email, PASSWORD);
      const b = await env.login(ada.email, PASSWORD);
      const device = await desktopSignIn(ada.id, 'Site office laptop');
      const benSession = await env.login(ben.email, PASSWORD);
      const benDevice = await desktopSignIn(ben.id, 'Ben’s laptop');

      assert.equal((await env.post('/api/auth/sessions/revoke-all', {})).statusCode, 401);
      const res = await env.post('/api/auth/sessions/revoke-all', {}, { cookie: cookieOf(a) });
      assert.equal(res.statusCode, 200);
      assert.match(String(res.headers['set-cookie']), /Max-Age=0/);

      assert.equal((await env.get('/auth/me', { cookie: cookieOf(a) })).statusCode, 401);
      assert.equal((await env.get('/auth/me', { cookie: cookieOf(b) })).statusCode, 401);
      assert.equal((await env.get('/auth/me', { authorization: `Bearer ${device.accessToken}` })).statusCode, 401);
      assert.equal((await env.post('/api/auth/desktop/refresh', { refresh_token: device.refreshToken })).statusCode, 401);
      const open = await dbHandle.pool.query('SELECT 1 FROM sessions WHERE user_id = $1 AND revoked_at IS NULL', [ada.id]);
      assert.equal(open.rowCount, 0);
      const tokens = await dbHandle.pool.query('SELECT 1 FROM desktop_refresh_tokens WHERE user_id = $1 AND revoked_at IS NULL', [ada.id]);
      assert.equal(tokens.rowCount, 0);

      // Someone else's sessions are untouched.
      assert.equal((await env.get('/auth/me', { cookie: cookieOf(benSession) })).statusCode, 200);
      assert.equal((await env.get('/auth/me', { authorization: `Bearer ${benDevice.accessToken}` })).statusCode, 200);

      // And she can sign in again.
      assert.equal((await env.login(ada.email, PASSWORD)).statusCode, 200);
    });
  });
});
