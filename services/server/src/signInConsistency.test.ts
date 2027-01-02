// A sign-in that overlaps a password reset, or the account being disabled, must leave nothing that
// still works. Each test holds one query of the sign-in just after it runs, so the order in which
// the two happen is chosen rather than left to timing.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { revokeAllAccountSessions } from './accountSessions.ts';
import { buildServer, type ServerInstance } from './app.ts';
import { createLocalUser, resetLocalUserPassword, type UserProfile } from './auth.ts';
import { loadConfig } from './config.ts';
import { createDb, type DbHandle } from './db.ts';
import { createInvite } from './invites.ts';
import { runMigrations } from './migrate.ts';
import { blockedOrDone, createPausableDb, type PausableDb } from './testSupport.ts';
import { deriveTotpKeys, base32Decode, hotp, totpStep } from './totp.ts';
import { beginTotpEnrollment, confirmTotpEnrollment } from './totpStore.ts';
import { makeTempDir } from '../../../scripts/lib/safe-node.mjs';

const DATABASE_URL = process.env.DATABASE_URL?.trim();
if (!DATABASE_URL && process.env.REQUIRE_POSTGRES_TESTS === '1') {
  throw new Error('REQUIRE_POSTGRES_TESTS=1 is set but DATABASE_URL is not configured');
}

const EMAIL = 'ada@northbridge.example';
const OLD_PASSWORD = 'fictional-password-123';
const NEW_PASSWORD = 'fictional-password-456';
const TOTP_KEY = 'fictional-totp-key-for-tests-0123456789';
const REDIRECT_URI = 'http://127.0.0.1:54321/';
const VERIFIER = randomBytes(32).toString('base64url');
const PKCE = createHash('sha256').update(VERIFIER, 'ascii').digest('base64url');
const AUTHORIZE = { redirect_uri: REDIRECT_URI, code_challenge: PKCE, code_challenge_method: 'S256', state: 'state-1' };

// Where each request is held.
const AFTER_PASSWORD_CHECK = /from "user_totp"/;
const AFTER_CODE_CHECK = /^update "users"/;
const AFTER_SESSION_LOOKUP = /^update "sessions" set "last_seen_at"/;
const SESSION_WRITTEN = /^insert into "sessions"/;
const CHALLENGE_WRITTEN = /^insert into "totp_challenges"/;
const DESKTOP_CODE_WRITTEN = /^insert into "desktop_auth_codes"/;
const DEVICE_WRITTEN = /^insert into "desktop_refresh_tokens"/;

type Response = Awaited<ReturnType<ServerInstance['app']['inject']>>;

describe('sign-in against a password reset or a disabled account', { skip: !DATABASE_URL, timeout: 300_000 }, () => {
  /** Used by the test itself, and by the reset and the disabling: never held. */
  let admin: DbHandle;
  /** Used by the server. */
  let paused: PausableDb;
  let server: ServerInstance;
  let blobDir: string;
  let user: UserProfile;

  before(async () => {
    blobDir = makeTempDir('rc-sign-in-');
    admin = createDb(DATABASE_URL!);
    await runMigrations(admin.pool);
    paused = createPausableDb(DATABASE_URL!);
    const config = loadConfig({
      DATABASE_URL: DATABASE_URL!,
      HOST: '127.0.0.1',
      PORT: '0',
      LOG_LEVEL: 'silent',
      COOKIE_SECURE: 'false',
      BLOB_DIR: blobDir,
      LOGIN_RATE_LIMIT_MAX: '1000',
      TOTP_ENCRYPTION_KEY: TOTP_KEY,
      DESKTOP_DIRECT_AUTH: 'true',
    });
    server = buildServer({ config, db: paused.db, pool: admin.pool });
    await server.app.ready();
  });

  after(async () => {
    await server?.app.close();
    await paused?.close();
    await admin?.close();
    if (blobDir) await rm(blobDir, { recursive: true, force: true });
  });

  afterEach(() => paused?.releaseAll());

  beforeEach(async () => {
    await admin.pool.query('TRUNCATE invites, desktop_auth_codes, desktop_refresh_tokens, sessions, users CASCADE');
    user = await createLocalUser(admin.db, { email: EMAIL, name: 'Ada Reviewer', password: OLD_PASSWORD });
  });

  const login = (password = OLD_PASSWORD) =>
    server.app.inject({ method: 'POST', url: '/auth/login', payload: { email: EMAIL, password } });

  const form = (body: Record<string, string>, cookie?: string, url = '/auth/desktop/authorize') =>
    server.app.inject({
      method: 'POST',
      url,
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...(cookie ? { cookie } : {}) },
      payload: new URLSearchParams({ ...AUTHORIZE, ...body }).toString(),
    });

  const formMfa = (body: Record<string, string>, cookie?: string) => form(body, cookie, '/auth/desktop/authorize/mfa');

  const desktopSignIn = (password = OLD_PASSWORD) => form({ email: EMAIL, password });

  const authorizeWithSession = (cookie: string) =>
    server.app.inject({ method: 'GET', url: `/auth/desktop/authorize?${new URLSearchParams(AUTHORIZE)}`, headers: { cookie } });

  const exchange = (code: string) =>
    server.app.inject({
      method: 'POST',
      url: '/api/auth/desktop/token',
      payload: { code, code_verifier: VERIFIER, redirect_uri: REDIRECT_URI },
    });

  const refresh = (token: string) =>
    server.app.inject({ method: 'POST', url: '/api/auth/desktop/refresh', payload: { refresh_token: token } });

  const directSignIn = (password = OLD_PASSWORD) =>
    server.app.inject({ method: 'POST', url: '/api/auth/desktop/password', payload: { email: EMAIL, password } });

  const directVerify = (challengeToken: string, code: string) =>
    server.app.inject({ method: 'POST', url: '/api/auth/desktop/mfa', payload: { challenge_token: challengeToken, code } });

  async function directChallenge(): Promise<string> {
    const response = await directSignIn();
    assert.equal(response.statusCode, 200, response.body);
    return response.json().challenge_token as string;
  }

  const codeOf = (response: Response) => {
    assert.equal(response.statusCode, 302, response.body);
    return new URL(String(response.headers.location)).searchParams.get('code')!;
  };

  const cookieOf = (response: Response) => String(response.headers['set-cookie']).split(';')[0]!;

  /** Turns two-factor on and returns codes that each pass the second step once. */
  async function enableTotp(): Promise<string[]> {
    const keys = deriveTotpKeys(TOTP_KEY);
    const begun = await beginTotpEnrollment(admin.db, keys, user);
    assert.ok(begun.ok);
    const code = hotp(base32Decode(begun.secret)!, totpStep(Date.now()));
    const confirmed = await confirmTotpEnrollment(admin.db, keys, user.id, code);
    assert.ok(confirmed.ok);
    return confirmed.recoveryCodes;
  }

  async function webChallenge(): Promise<string> {
    const response = await login();
    assert.equal(response.statusCode, 200, response.body);
    return response.json().challengeToken as string;
  }

  async function desktopChallenge(): Promise<string> {
    const response = await desktopSignIn();
    const match = /name="challenge_token" value="([^"]+)"/.exec(response.body);
    assert.ok(match, response.body);
    return match[1]!;
  }

  const verify = (challengeToken: string, code: string) =>
    server.app.inject({ method: 'POST', url: '/api/auth/totp/verify', payload: { challengeToken, code } });

  /** How many of each thing a sign-in can grant exist, whether or not still usable. */
  async function granted() {
    const { rows } = await admin.pool.query(`SELECT
      (SELECT count(*) FROM sessions)::int AS sessions,
      (SELECT count(*) FROM desktop_auth_codes)::int AS codes,
      (SELECT count(*) FROM desktop_refresh_tokens)::int AS tokens,
      (SELECT count(*) FROM totp_challenges)::int AS challenges`);
    return rows[0] as Record<string, number>;
  }

  /** How many could still be used. */
  async function usable() {
    const { rows } = await admin.pool.query(`SELECT
      (SELECT count(*) FROM sessions WHERE revoked_at IS NULL)::int AS sessions,
      (SELECT count(*) FROM desktop_auth_codes WHERE consumed_at IS NULL)::int AS codes,
      (SELECT count(*) FROM desktop_refresh_tokens WHERE revoked_at IS NULL)::int AS tokens,
      (SELECT count(*) FROM totp_challenges WHERE consumed_at IS NULL)::int AS challenges`);
    return rows[0] as Record<string, number>;
  }
  const NOTHING = { sessions: 0, codes: 0, tokens: 0, challenges: 0 };

  const CHANGES = {
    'the password is reset': () => resetLocalUserPassword(admin.db, EMAIL, NEW_PASSWORD),
    'the account is disabled': () => admin.pool.query('UPDATE users SET disabled_at = now() WHERE id = $1', [user.id]),
  };

  /** Runs `change` while the request is held at `at`, then lets the request finish. */
  async function interrupted(at: RegExp, request: () => PromiseLike<Response>, change: () => Promise<unknown>) {
    const pause = paused.pause(at);
    const response = Promise.resolve(request());
    const early = await Promise.race([pause.reached.then(() => null), response]);
    assert.equal(early, null, `finished without reaching ${at}: ${early?.body}`);
    await change();
    pause.release();
    return response;
  }

  for (const [change, apply] of Object.entries(CHANGES)) {
    describe(`when ${change} after the old credential was checked`, () => {
      it('gives no web session, and answers as a wrong password does', async () => {
        const wrong = await login('not-the-password');
        const response = await interrupted(AFTER_PASSWORD_CHECK, () => login(), apply);
        assert.equal(response.statusCode, wrong.statusCode);
        assert.equal(response.body, wrong.body);
        assert.equal(response.headers['set-cookie'], undefined);
        assert.deepEqual(await granted(), NOTHING);
      });

      it('gives no two-factor challenge', async () => {
        await enableTotp();
        const wrong = await login('not-the-password');
        const response = await interrupted(AFTER_PASSWORD_CHECK, () => login(), apply);
        assert.equal(response.statusCode, wrong.statusCode);
        assert.equal(response.body, wrong.body);
        assert.deepEqual(await granted(), NOTHING);
      });

      it('gives no web session for a correct second-factor code', async () => {
        const [code] = await enableTotp();
        const challenge = await webChallenge();
        const before = await granted();
        const response = await interrupted(AFTER_CODE_CHECK, () => verify(challenge, code!), apply);
        assert.equal(response.statusCode, 401);
        assert.deepEqual(response.json(), { error: 'invalid_challenge' });
        assert.equal(response.headers['set-cookie'], undefined);
        assert.deepEqual(await granted(), before);
      });

      it('gives the desktop sign-in page no code, and answers as a wrong password does', async () => {
        const wrong = await desktopSignIn('not-the-password');
        const response = await interrupted(AFTER_PASSWORD_CHECK, () => desktopSignIn(), apply);
        assert.equal(response.statusCode, wrong.statusCode);
        assert.equal(response.body, wrong.body);
        assert.equal(response.headers['set-cookie'], undefined);
        assert.deepEqual(await granted(), NOTHING);
      });

      it('gives the desktop sign-in page no two-factor challenge', async () => {
        await enableTotp();
        const wrong = await desktopSignIn('not-the-password');
        const response = await interrupted(AFTER_PASSWORD_CHECK, () => desktopSignIn(), apply);
        assert.equal(response.statusCode, wrong.statusCode);
        assert.equal(response.body, wrong.body);
        assert.deepEqual(await granted(), NOTHING);
      });

      it('gives the desktop sign-in page no code for a correct second-factor code', async () => {
        const [code] = await enableTotp();
        const challenge = await desktopChallenge();
        const before = await granted();
        const response = await interrupted(AFTER_CODE_CHECK, () => formMfa({ challenge_token: challenge, code: code! }), apply);
        assert.equal(response.statusCode, 401);
        assert.match(response.body, /Your sign-in expired/);
        assert.equal(response.headers['set-cookie'], undefined);
        assert.deepEqual(await granted(), before);
      });

      it('gives a direct desktop sign-in no tokens, and answers as a wrong password does', async () => {
        const wrong = await directSignIn('not-the-password');
        const response = await interrupted(AFTER_PASSWORD_CHECK, () => directSignIn(), apply);
        assert.equal(response.statusCode, wrong.statusCode);
        assert.equal(response.body, wrong.body);
        assert.deepEqual(await granted(), NOTHING);
      });

      it('gives a direct desktop sign-in no two-factor challenge', async () => {
        await enableTotp();
        const wrong = await directSignIn('not-the-password');
        const response = await interrupted(AFTER_PASSWORD_CHECK, () => directSignIn(), apply);
        assert.equal(response.statusCode, wrong.statusCode);
        assert.equal(response.body, wrong.body);
        assert.deepEqual(await granted(), NOTHING);
      });

      it('gives a direct desktop sign-in no tokens for a correct second-factor code', async () => {
        const [code] = await enableTotp();
        const challenge = await directChallenge();
        const before = await granted();
        const response = await interrupted(AFTER_CODE_CHECK, () => directVerify(challenge, code!), apply);
        assert.equal(response.statusCode, 401);
        assert.deepEqual(response.json(), { error: 'invalid_challenge' });
        assert.deepEqual(await granted(), before);
      });

      it('gives no desktop code to a web session that was just looked up', async () => {
        const cookie = cookieOf(await login());
        const before = await granted();
        const response = await interrupted(AFTER_SESSION_LOOKUP, () => authorizeWithSession(cookie), apply);
        assert.equal(response.statusCode, 200);
        assert.match(response.body, /name="password"/);
        assert.deepEqual(await granted(), before);
      });

      it('gives no desktop code to a form posted with a web session that was just looked up', async () => {
        const cookie = cookieOf(await login());
        const before = await granted();
        const response = await interrupted(AFTER_SESSION_LOOKUP, () => form({}, cookie), apply);
        assert.equal(response.statusCode, 400);
        assert.deepEqual(await granted(), before);
      });

      it('gives no desktop tokens for a code about to be exchanged', async () => {
        const code = codeOf(await desktopSignIn());
        const before = await granted();
        const response = await interrupted(/from "desktop_auth_codes"/, () => exchange(code), apply);
        assert.equal(response.statusCode, 400);
        assert.deepEqual(response.json(), { error: 'invalid_grant' });
        assert.deepEqual(await granted(), before);
      });

      it('gives no desktop tokens for a refresh token about to be rotated', async () => {
        const tokens = (await exchange(codeOf(await desktopSignIn()))).json();
        const before = await granted();
        const response = await interrupted(
          /^select "user_id" from "desktop_refresh_tokens"/,
          () => refresh(tokens.refresh_token as string),
          apply,
        );
        assert.equal(response.statusCode, 401);
        assert.deepEqual(await granted(), before);
      });
    });
  }

  describe('when the password is reset while the sign-in is being written', () => {
    /**
     * The reset starts while the sign-in's transaction is still open. It has to wait for it, and
     * then revoke what it wrote.
     */
    async function overtaken(at: RegExp, request: () => PromiseLike<Response>) {
      const pause = paused.pause(at);
      const response = Promise.resolve(request());
      const holder = await pause.reached;
      const reset = resetLocalUserPassword(admin.db, EMAIL, NEW_PASSWORD);
      await blockedOrDone(admin.pool, holder, reset);
      pause.release();
      await Promise.all([reset, response]);
      assert.deepEqual(await usable(), NOTHING);
    }

    it('revokes a web session', async () => {
      await overtaken(SESSION_WRITTEN, () => login());
    });

    it('revokes a two-factor challenge', async () => {
      await enableTotp();
      await overtaken(CHALLENGE_WRITTEN, () => login());
    });

    it('revokes the session a second-factor code gave', async () => {
      const [code] = await enableTotp();
      const challenge = await webChallenge();
      await overtaken(SESSION_WRITTEN, () => verify(challenge, code!));
    });

    it('revokes the session and code of a desktop sign-in', async () => {
      await overtaken(DESKTOP_CODE_WRITTEN, () => desktopSignIn());
    });

    it('revokes a desktop code issued to a web session', async () => {
      const cookie = cookieOf(await login());
      await overtaken(DESKTOP_CODE_WRITTEN, () => authorizeWithSession(cookie));
    });

    it('revokes the tokens of a direct desktop sign-in', async () => {
      await overtaken(DEVICE_WRITTEN, () => directSignIn());
    });

    it('revokes the tokens a second-factor code gave a direct desktop sign-in', async () => {
      const [code] = await enableTotp();
      const challenge = await directChallenge();
      await overtaken(DEVICE_WRITTEN, () => directVerify(challenge, code!));
    });

    it('revokes exchanged desktop tokens', async () => {
      const code = codeOf(await desktopSignIn());
      await overtaken(SESSION_WRITTEN, () => exchange(code));
    });

    it('revokes rotated desktop tokens', async () => {
      const tokens = (await exchange(codeOf(await desktopSignIn()))).json();
      await overtaken(SESSION_WRITTEN, () => refresh(tokens.refresh_token as string));
    });
  });

  describe('authorizing a new desktop device with a session cookie', () => {
    /** The cookie of a web session, and the same cookie holding a desktop device's access token. */
    async function cookies() {
      const web = cookieOf(await login());
      const tokens = (await exchange(codeOf(await desktopSignIn()))).json();
      return { web, desktop: `${web.slice(0, web.indexOf('='))}=${tokens.access_token}` };
    }

    it('gives a web session a code, and a desktop session the sign-in page', async () => {
      const { web, desktop } = await cookies();
      const before = await granted();
      const refused = await authorizeWithSession(desktop);
      assert.equal(refused.statusCode, 200);
      assert.match(refused.body, /name="password"/);
      assert.deepEqual(await granted(), before);
      assert.ok(codeOf(await authorizeWithSession(web)));
    });

    it('gives no code to the token of a direct desktop sign-in sent as a cookie', async () => {
      const { web } = await cookies();
      const tokens = (await directSignIn()).json();
      const before = await granted();
      const refused = await authorizeWithSession(`${web.slice(0, web.indexOf('='))}=${tokens.access_token}`);
      assert.equal(refused.statusCode, 200);
      assert.match(refused.body, /name="password"/);
      assert.deepEqual(await granted(), before);
    });

    it('accepts a form posted with a web session, not with a desktop session', async () => {
      const { web, desktop } = await cookies();
      const before = await granted();
      assert.equal((await form({}, desktop)).statusCode, 400);
      assert.deepEqual(await granted(), before);
      assert.ok(codeOf(await form({}, web)));
    });
  });

  describe('when two-factor is turned on during a password-only sign-in', () => {
    /**
     * Signs in and starts enrollment from that session. The returned function confirms it through
     * the account page's route, which ends every other session. `kept` counts what then exists.
     */
    async function readyToTurnOn() {
      const cookie = cookieOf(await login());
      const headers = { authorization: `Bearer ${cookie.slice(cookie.indexOf('=') + 1)}` };
      const setup = await server.app.inject({
        method: 'POST',
        url: '/api/auth/totp/setup',
        headers,
        payload: { password: OLD_PASSWORD },
      });
      assert.equal(setup.statusCode, 200, setup.body);
      const secret = base32Decode(setup.json().secret as string)!;
      const kept = await granted();
      const turnOn = async () => {
        const confirmed = await server.app.inject({
          method: 'POST',
          url: '/api/auth/totp/confirm',
          headers,
          payload: { code: hotp(secret, totpStep(Date.now())) },
        });
        assert.equal(confirmed.statusCode, 200, confirmed.body);
      };
      return { turnOn, kept };
    }

    const ROUTES = {
      'the web app': { request: () => login(), wrong: () => login('not-the-password'), written: SESSION_WRITTEN },
      'the desktop sign-in page': {
        request: () => desktopSignIn(),
        wrong: () => desktopSignIn('not-the-password'),
        written: DESKTOP_CODE_WRITTEN,
      },
      'a direct desktop sign-in': {
        request: () => directSignIn(),
        wrong: () => directSignIn('not-the-password'),
        written: DEVICE_WRITTEN,
      },
    };

    for (const [name, route] of Object.entries(ROUTES)) {
      it(`gives ${name} nothing if it is on before the session is created`, async () => {
        const { turnOn, kept } = await readyToTurnOn();
        const wrong = await route.wrong();
        const response = await interrupted(AFTER_PASSWORD_CHECK, route.request, turnOn);
        assert.equal(response.statusCode, wrong.statusCode);
        assert.equal(response.body, wrong.body);
        assert.equal(response.headers['set-cookie'], undefined);
        assert.deepEqual(await granted(), kept);
      });

      it(`ends what ${name} was creating when it was turned on`, async () => {
        const { turnOn } = await readyToTurnOn();
        const pause = paused.pause(route.written);
        const response = Promise.resolve(route.request());
        const holder = await pause.reached;
        const turnedOn = turnOn();
        await blockedOrDone(admin.pool, holder, turnedOn);
        pause.release();
        await Promise.all([turnedOn, response]);
        // Only the session that turned it on.
        assert.deepEqual(await usable(), { ...NOTHING, sessions: 1 });
      });
    }
  });

  describe('when two-factor is turned off after a code was checked', () => {
    /**
     * Two-factor on and one session signed in. `turnOff` uses the account page's route from that
     * session, which ends every other one.
     */
    async function readyToTurnOff() {
      const cookie = cookieOf(await login());
      const [first, second] = await enableTotp();
      const turnOff = async () => {
        const off = await server.app.inject({
          method: 'POST',
          url: '/api/auth/totp/disable',
          headers: { authorization: `Bearer ${cookie.slice(cookie.indexOf('=') + 1)}` },
          payload: { password: OLD_PASSWORD, code: second },
        });
        assert.equal(off.statusCode, 200, off.body);
      };
      return { code: first!, turnOff };
    }

    const ROUTES = {
      'the web app': {
        challenge: () => webChallenge(),
        finish: (challenge: string, code: string) => verify(challenge, code),
        written: SESSION_WRITTEN,
      },
      'the desktop sign-in page': {
        challenge: () => desktopChallenge(),
        finish: (challenge: string, code: string) => formMfa({ challenge_token: challenge, code }),
        written: DESKTOP_CODE_WRITTEN,
      },
    };

    for (const [name, route] of Object.entries(ROUTES)) {
      it(`gives ${name} nothing if it is off before the session is created`, async () => {
        const { code, turnOff } = await readyToTurnOff();
        const challenge = await route.challenge();
        const response = await interrupted(AFTER_CODE_CHECK, () => route.finish(challenge, code), turnOff);
        assert.equal(response.statusCode, 401, response.body);
        assert.equal(response.headers['set-cookie'], undefined);
        // Only the session that turned it off.
        assert.deepEqual(await usable(), { ...NOTHING, sessions: 1 });
      });

      it(`ends what ${name} was creating when it was turned off`, async () => {
        const { code, turnOff } = await readyToTurnOff();
        const challenge = await route.challenge();
        const pause = paused.pause(route.written);
        const response = Promise.resolve(route.finish(challenge, code));
        const holder = await pause.reached;
        const turnedOff = turnOff();
        await blockedOrDone(admin.pool, holder, turnedOff);
        pause.release();
        await Promise.all([turnedOff, response]);
        assert.deepEqual(await usable(), { ...NOTHING, sessions: 1 });
      });
    }
  });

  describe('turning two-factor on or off and ending the other sessions', () => {
    /** What another connection sees of the account: whether two-factor is on, and the live sessions. */
    async function seen() {
      const { rows } = await admin.pool.query(`SELECT
        EXISTS (SELECT 1 FROM user_totp WHERE enabled_at IS NOT NULL) AS on,
        (SELECT count(*) FROM sessions WHERE revoked_at IS NULL)::int AS sessions`);
      return rows[0] as { on: boolean; sessions: number };
    }

    for (const turning of ['on', 'off'] as const) {
      it(`happens in one step when it is turned ${turning}`, async () => {
        const cookie = cookieOf(await login());
        await login();
        const headers = { authorization: `Bearer ${cookie.slice(cookie.indexOf('=') + 1)}` };
        const post = (url: string, payload: Record<string, string>) =>
          server.app.inject({ method: 'POST', url, headers, payload });
        let request: () => PromiseLike<Response>;
        if (turning === 'on') {
          const setup = await post('/api/auth/totp/setup', { password: OLD_PASSWORD });
          const secret = base32Decode(setup.json().secret as string)!;
          request = () => post('/api/auth/totp/confirm', { code: hotp(secret, totpStep(Date.now())) });
        } else {
          const [code] = await enableTotp();
          request = () => post('/api/auth/totp/disable', { password: OLD_PASSWORD, code: code! });
        }
        const response = await interrupted(/^update "sessions" set "revoked_at"/, request, async () => {
          // Held after the other sessions are ended and before that is committed.
          assert.deepEqual(await seen(), { on: turning === 'off', sessions: 2 });
        });
        assert.equal(response.statusCode, 200, response.body);
        assert.deepEqual(await seen(), { on: turning === 'on', sessions: 1 });
      });
    }
  });

  describe('signing out everywhere after a code was checked', () => {
    const ROUTES = {
      'the web app': {
        challenge: () => webChallenge(),
        finish: (challenge: string, code: string) => verify(challenge, code),
      },
      'the desktop sign-in page': {
        challenge: () => desktopChallenge(),
        finish: (challenge: string, code: string) => formMfa({ challenge_token: challenge, code }),
      },
    };

    for (const [name, route] of Object.entries(ROUTES)) {
      it(`gives ${name} nothing`, async () => {
        const cookie = cookieOf(await login());
        const [code] = await enableTotp();
        const challenge = await route.challenge();
        const response = await interrupted(AFTER_CODE_CHECK, () => route.finish(challenge, code!), async () => {
          const out = await server.app.inject({
            method: 'POST',
            url: '/api/auth/sessions/revoke-all',
            headers: { authorization: `Bearer ${cookie.slice(cookie.indexOf('=') + 1)}` },
          });
          assert.equal(out.statusCode, 200, out.body);
        });
        assert.equal(response.statusCode, 401, response.body);
        assert.equal(response.headers['set-cookie'], undefined);
        assert.deepEqual(await usable(), NOTHING);
      });
    }
  });

  describe('turning two-factor on or off from a session that has just ended', () => {
    for (const turning of ['on', 'off'] as const) {
      it(`is refused when turning it ${turning}, and changes nothing`, async () => {
        const cookie = cookieOf(await login());
        const headers = { authorization: `Bearer ${cookie.slice(cookie.indexOf('=') + 1)}` };
        const post = (url: string, payload: Record<string, string>) =>
          server.app.inject({ method: 'POST', url, headers, payload });
        let request: () => PromiseLike<Response>;
        if (turning === 'on') {
          const setup = await post('/api/auth/totp/setup', { password: OLD_PASSWORD });
          const secret = base32Decode(setup.json().secret as string)!;
          request = () => post('/api/auth/totp/confirm', { code: hotp(secret, totpStep(Date.now())) });
        } else {
          const [code] = await enableTotp();
          request = () => post('/api/auth/totp/disable', { password: OLD_PASSWORD, code: code! });
        }
        const response = await interrupted(AFTER_SESSION_LOOKUP, request, () =>
          revokeAllAccountSessions(admin.db, user.id),
        );
        assert.equal(response.statusCode, 401, response.body);
        assert.deepEqual(response.json(), { error: 'unauthenticated' });
        const { rows } = await admin.pool.query('SELECT 1 FROM user_totp WHERE enabled_at IS NOT NULL');
        assert.equal(rows.length, turning === 'off' ? 1 : 0);
      });
    }
  });

  describe('a new account from an invite', () => {
    const INVITED = 'grace@northbridge.example';
    const ACCEPTS = {
      'no session': (token: string) =>
        server.app.inject({
          method: 'POST',
          url: `/api/invites/${token}/accept`,
          payload: { name: 'Grace Checker', password: OLD_PASSWORD },
        }),
      'no desktop tokens from a direct sign-in': (token: string) =>
        server.app.inject({
          method: 'POST',
          url: '/api/auth/desktop/invite',
          payload: { invite_token: token, name: 'Grace Checker', email: INVITED, password: OLD_PASSWORD },
        }),
    };

    for (const [kept, accept] of Object.entries(ACCEPTS)) {
      it(`keeps ${kept} when its password is reset as it is created`, async () => {
        const invite = await createInvite(admin.db, { email: INVITED });
        // The first commit after the account is written: the one that makes it visible to a reset.
        const inserted = paused.pause(/^insert into "users"/);
        const response = Promise.resolve(accept(invite.token));
        await inserted.reached;
        const committed = paused.pause(/^commit$/);
        inserted.release();
        await committed.reached;
        await resetLocalUserPassword(admin.db, INVITED, NEW_PASSWORD);
        committed.release();
        assert.equal((await response).statusCode, 200);
        assert.deepEqual(await usable(), NOTHING);
      });
    }
  });

  describe('valid sign-ins', () => {
    it('two at once both succeed, neither waiting for the other to be written', async () => {
      await login('not-the-password');
      // Both are past the password check, which locks the account for itself, before either writes.
      const checked = [paused.pause(AFTER_PASSWORD_CHECK), paused.pause(AFTER_PASSWORD_CHECK)];
      const first = Promise.resolve(login());
      await checked[0]!.reached;
      const second = Promise.resolve(login());
      await checked[1]!.reached;
      const written = paused.pause(SESSION_WRITTEN);
      checked[0]!.release();
      const holder = await written.reached;
      checked[1]!.release();
      assert.equal(await blockedOrDone(admin.pool, holder, second), 'done');
      written.release();
      for (const response of await Promise.all([first, second])) assert.equal(response.statusCode, 200, response.body);
    });

    it('is not refused because the failure count changed under it', async () => {
      const response = await interrupted(AFTER_PASSWORD_CHECK, () => login(), () => Promise.resolve(login('not-the-password')));
      assert.equal(response.statusCode, 200, response.body);
    });

    it('works on every path with the new password', async () => {
      const [first, second] = await enableTotp();
      await resetLocalUserPassword(admin.db, EMAIL, NEW_PASSWORD);
      const challenge = (await login(NEW_PASSWORD)).json().challengeToken as string;
      const session = await verify(challenge, first!);
      assert.equal(session.statusCode, 200, session.body);
      assert.deepEqual(session.json().user, user);
      const page = await desktopSignIn(NEW_PASSWORD);
      const token = /name="challenge_token" value="([^"]+)"/.exec(page.body)![1]!;
      const tokens = await exchange(codeOf(await formMfa({ challenge_token: token, code: second! })));
      assert.equal(tokens.statusCode, 200, tokens.body);
      assert.equal((await refresh(tokens.json().refresh_token as string)).statusCode, 200);
      codeOf(await authorizeWithSession(cookieOf(session)));
    });

    it('works on the direct desktop routes with the new password', async () => {
      const [code] = await enableTotp();
      await resetLocalUserPassword(admin.db, EMAIL, NEW_PASSWORD);
      const challenge = (await directSignIn(NEW_PASSWORD)).json().challenge_token as string;
      const tokens = await directVerify(challenge, code!);
      assert.equal(tokens.statusCode, 200, tokens.body);
      assert.equal((await refresh(tokens.json().refresh_token as string)).statusCode, 200);
    });
  });
});
