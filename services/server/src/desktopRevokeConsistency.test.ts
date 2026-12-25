// Ending a device and refreshing it run one after the other. A device is ended by removing it, by
// signing out on it, or when a used refresh token is sent again. Most tests hold one request just
// after a chosen query, so the order is set rather than left to timing; others run many at once.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { WebSocket } from 'ws';
import { revokeAccountSession, revokeAllAccountSessions, revokeOtherAccountSessions } from './accountSessions.ts';
import { buildServer, type ServerInstance } from './app.ts';
import { createLocalUser, createSession, lookupSession, resetLocalUserPassword, type UserProfile } from './auth.ts';
import { loadConfig } from './config.ts';
import { createDb, type DbHandle } from './db.ts';
import {
  DESKTOP_APP_ORIGIN,
  exchangeDesktopAuthCode,
  issueDesktopAuthCode,
  revokeDesktopSession,
  rotateDesktopRefreshToken,
  type DesktopTokenPair,
} from './desktopAuth.ts';
import { reserveLoginAttempt } from './lockout.ts';
import { runMigrations } from './migrate.ts';
import { blockedOrDone, createPausableDb, type PausableDb } from './testSupport.ts';
import { WS_DESKTOP_SUBPROTOCOL } from './ws.ts';
import { makeTempDir } from '../../../scripts/lib/safe-node.mjs';

const DATABASE_URL = process.env.DATABASE_URL?.trim();
if (!DATABASE_URL && process.env.REQUIRE_POSTGRES_TESTS === '1') {
  throw new Error('REQUIRE_POSTGRES_TESTS=1 is set but DATABASE_URL is not configured');
}

const EMAIL = 'ada@northbridge.example';
const PASSWORD = 'fictional-password-123';
const REDIRECT_URI = 'http://127.0.0.1:54321/';
const VERIFIER = randomBytes(32).toString('base64url');
const PKCE = createHash('sha256').update(VERIFIER, 'ascii').digest('base64url');
const OVERLAPS = 100;

const REFRESH_WRITTEN = /^insert into "sessions"/;
const TOKENS_REVOKED = /^update "desktop_refresh_tokens" set "revoked_at"/;
const ACCOUNT_LOCKED = /^select "id" from "users" where "id" in/;

describe('ending a desktop sign-in while it refreshes', { skip: !DATABASE_URL, timeout: 300_000 }, () => {
  /** Used by the test itself: never held. */
  let admin: DbHandle;
  /** Used by the server. */
  let paused: PausableDb;
  let server: ServerInstance;
  let blobDir: string;
  let user: UserProfile;

  before(async () => {
    blobDir = makeTempDir('rc-desktop-revoke-');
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
      // Long enough that only ending a session closes its socket during a test.
      WS_HEARTBEAT_MS: '300000',
    });
    server = buildServer({ config, db: paused.db, pool: admin.pool });
    await server.app.listen({ host: config.host, port: 0 });
  });

  after(async () => {
    await server?.app.close();
    await paused?.close();
    await admin?.close();
    if (blobDir) await rm(blobDir, { recursive: true, force: true });
  });

  afterEach(() => paused?.releaseAll());

  beforeEach(async () => {
    await admin.pool.query('TRUNCATE desktop_auth_codes, desktop_refresh_tokens, sessions, users CASCADE');
    user = await createLocalUser(admin.db, { email: EMAIL, name: 'Ada Reviewer', password: PASSWORD });
  });

  async function newDevice() {
    const { code } = await issueDesktopAuthCode(admin.db, { userId: user.id, redirectUri: REDIRECT_URI, codeChallenge: PKCE });
    return exchangeDesktopAuthCode(admin.db, { code, codeVerifier: VERIFIER, redirectUri: REDIRECT_URI });
  }

  async function signInDevice(): Promise<DesktopTokenPair> {
    const result = await newDevice();
    assert.ok(result.ok);
    return result.tokens;
  }

  const rotate = (token: string) => rotateDesktopRefreshToken(admin.db, { refreshToken: token });

  async function rotated(token: string): Promise<DesktopTokenPair> {
    const result = await rotate(token);
    assert.ok(result.ok);
    return result.tokens;
  }

  /** How many refresh tokens and access sessions of a device could still be used. */
  async function usable(familyId: string): Promise<number> {
    const { rows } = await admin.pool.query(
      `SELECT ((SELECT count(*) FROM desktop_refresh_tokens WHERE family_id = $1 AND revoked_at IS NULL)
        + (SELECT count(*) FROM sessions WHERE refresh_family_id = $1 AND revoked_at IS NULL))::int AS n`,
      [familyId],
    );
    return rows[0].n as number;
  }

  const refreshRequest = (token: string) =>
    server.app.inject({ method: 'POST', url: '/api/auth/desktop/refresh', payload: { refresh_token: token } });

  interface Ending {
    /** The device with the refresh token it now holds and, for a replay, the one it used up. */
    request(device: DesktopTokenPair, used: string): Promise<{ statusCode: number; body: string }>;
    status: number;
    direct(device: DesktopTokenPair, used: string): Promise<unknown>;
  }

  const ENDINGS: Record<string, Ending> = {
    'the device is removed from the account': {
      async request(device) {
        const { token } = await createSession(admin.db, user.id, 60_000);
        return server.app.inject({
          method: 'DELETE',
          url: `/api/auth/sessions/${device.familyId}`,
          headers: { authorization: `Bearer ${token}` },
        });
      },
      status: 200,
      direct: (device) => revokeAccountSession(admin.db, user.id, device.familyId),
    },
    'the device signs out': {
      request: async (device) =>
        server.app.inject({ method: 'POST', url: '/api/auth/desktop/logout', payload: { refresh_token: device.refreshToken } }),
      status: 200,
      direct: (device) => revokeDesktopSession(admin.db, { refreshToken: device.refreshToken }),
    },
    'a used refresh token is replayed': {
      request: async (_device, used) => refreshRequest(used),
      status: 401,
      direct: (_device, used) => rotate(used),
    },
  };

  for (const [name, ending] of Object.entries(ENDINGS)) {
    describe(`when ${name}`, () => {
      async function setUp() {
        const first = await signInDevice();
        const device = await rotated(first.refreshToken);
        // Used, so that sending the first token again is a replay and not a lost answer.
        assert.ok(await lookupSession(admin.db, device.accessToken));
        return { device, used: first.refreshToken };
      }

      it('ends what a refresh already being written issues', async () => {
        const { device, used } = await setUp();
        const pause = paused.pause(REFRESH_WRITTEN);
        const refresh = Promise.resolve(refreshRequest(device.refreshToken));
        const holder = await pause.reached;
        const end = ending.request(device, used);
        await blockedOrDone(admin.pool, holder, end);
        pause.release();
        const [refreshed, ended] = await Promise.all([refresh, end]);
        assert.equal(ended.statusCode, ending.status, ended.body);
        assert.equal(await usable(device.familyId), 0);
        if (refreshed.statusCode === 200) {
          assert.equal(await lookupSession(admin.db, refreshed.json().access_token as string), null);
          assert.equal((await refreshRequest(refreshed.json().refresh_token as string)).statusCode, 401);
        }
      });

      it('lets no refresh issue anything while the device is being ended', async () => {
        const { device, used } = await setUp();
        const pause = paused.pause(TOKENS_REVOKED);
        const end = Promise.resolve(ending.request(device, used));
        const holder = await pause.reached;
        const refresh = Promise.resolve(refreshRequest(device.refreshToken));
        await blockedOrDone(admin.pool, holder, refresh);
        pause.release();
        const [ended, refreshed] = await Promise.all([end, refresh]);
        assert.equal(ended.statusCode, ending.status, ended.body);
        assert.equal(refreshed.statusCode, 401, refreshed.body);
        assert.equal(await usable(device.familyId), 0);
      });

      it('holds the account from before it revokes anything until it has finished', async () => {
        const { device, used } = await setUp();
        const pause = paused.pause(ACCOUNT_LOCKED);
        const end = Promise.resolve(ending.request(device, used));
        const holder = await pause.reached;
        const refresh = Promise.resolve(refreshRequest(device.refreshToken));
        assert.equal(await blockedOrDone(admin.pool, holder, refresh), 'blocked');
        pause.release();
        const [ended, refreshed] = await Promise.all([end, refresh]);
        assert.equal(ended.statusCode, ending.status, ended.body);
        assert.equal(refreshed.statusCode, 401, refreshed.body);
        assert.equal(await usable(device.familyId), 0);
      });

      it(`leaves nothing usable after ${OVERLAPS} overlaps`, async () => {
        let survivors = 0;
        let refreshedFirst = 0;
        for (let i = 0; i < OVERLAPS; i++) {
          const { device, used } = await setUp();
          const refresh = () => rotate(device.refreshToken);
          const end = () => ending.direct(device, used);
          // Each is started first half of the time; the delay moves where they meet.
          const later = <T>(run: () => Promise<T>) => new Promise<void>((resolve) => setTimeout(resolve, i % 5)).then(run);
          const [result] = await Promise.all(i % 2 ? [refresh(), later(end)] : [later(refresh), end()]).then((both) =>
            i % 2 ? both : [both[1], both[0]],
          );
          if ((result as Awaited<ReturnType<typeof rotate>>).ok) refreshedFirst += 1;
          if ((await usable(device.familyId)) > 0) survivors += 1;
        }
        assert.equal(survivors, 0, `expected every device to be signed out: ${survivors} of ${OVERLAPS} were not (${refreshedFirst} refreshed)`);
      });
    });
  }

  it('signs out a device that sends only its access token, during a refresh', async () => {
    const device = await signInDevice();
    const pause = paused.pause(REFRESH_WRITTEN);
    const refresh = Promise.resolve(refreshRequest(device.refreshToken));
    const holder = await pause.reached;
    const signOut = Promise.resolve(
      server.app.inject({
        method: 'POST',
        url: '/api/auth/desktop/logout',
        headers: { authorization: `Bearer ${device.accessToken}` },
      }),
    );
    await blockedOrDone(admin.pool, holder, signOut);
    pause.release();
    await Promise.all([refresh, signOut]);
    assert.equal(await usable(device.familyId), 0);
  });

  const signOutWith = (accessToken: string) =>
    server.app.inject({
      method: 'POST',
      url: '/api/auth/desktop/logout',
      headers: { authorization: `Bearer ${accessToken}` },
    });

  it('finishes signing out when a request with only the access token is repeated after a failure', async () => {
    const device = await signInDevice();
    // The device's refresh tokens cannot be revoked while this is in place.
    await admin.pool.query(`
      CREATE OR REPLACE FUNCTION test_refuse_write() RETURNS trigger LANGUAGE plpgsql
        AS $$ BEGIN RAISE EXCEPTION 'refused by a test'; END $$;
      CREATE TRIGGER test_refuse_write BEFORE UPDATE ON desktop_refresh_tokens
        FOR EACH ROW EXECUTE FUNCTION test_refuse_write();`);
    try {
      assert.equal((await signOutWith(device.accessToken)).statusCode, 500);
    } finally {
      await admin.pool.query('DROP TRIGGER test_refuse_write ON desktop_refresh_tokens; DROP FUNCTION test_refuse_write();');
    }
    assert.equal((await signOutWith(device.accessToken)).statusCode, 200);
    assert.equal(await usable(device.familyId), 0);
  });

  it("leaves a device signed in when sign-out is sent an unknown token or someone else's", async () => {
    const device = await signInDevice();
    await createLocalUser(admin.db, { email: 'grace@northbridge.example', name: 'Grace Checker', password: PASSWORD });
    const { rows } = await admin.pool.query("SELECT id FROM users WHERE email = 'grace@northbridge.example'");
    const stranger = await createSession(admin.db, rows[0].id as string, 60_000);
    for (const token of [randomBytes(32).toString('base64url'), stranger.token]) {
      assert.equal((await signOutWith(token)).statusCode, 200);
    }
    assert.equal(await usable(device.familyId), 2);
    assert.ok((await lookupSession(admin.db, device.accessToken)) !== null);
    assert.ok((await rotate(device.refreshToken)).ok);
  });

  it('replaces what was issued when one refresh token is used twice at once', async () => {
    const device = await signInDevice();
    const pause = paused.pause(REFRESH_WRITTEN);
    const first = Promise.resolve(refreshRequest(device.refreshToken));
    const holder = await pause.reached;
    const second = Promise.resolve(refreshRequest(device.refreshToken));
    await blockedOrDone(admin.pool, holder, second);
    pause.release();
    const [one, two] = await Promise.all([first, second]);
    assert.equal(one.statusCode, 200, one.body);
    assert.equal(two.statusCode, 200, two.body);
    assert.equal(await lookupSession(admin.db, one.json().access_token as string), null);
    // Whoever holds the replaced token and sends it ends the device for both.
    assert.equal((await refreshRequest(one.json().refresh_token as string)).statusCode, 401);
    assert.equal(await usable(device.familyId), 0);
  });

  it("ends the device when a disabled account's token is refreshed", async () => {
    const device = await signInDevice();
    await admin.pool.query('UPDATE users SET disabled_at = now() WHERE id = $1', [user.id]);
    const response = await refreshRequest(device.refreshToken);
    assert.equal(response.statusCode, 401, response.body);
    assert.deepEqual(response.json(), { error: 'invalid_grant' });
    assert.equal(await usable(device.familyId), 0);
  });

  it('ends the device when an expired token is refreshed', async () => {
    const device = await signInDevice();
    await admin.pool.query("UPDATE desktop_refresh_tokens SET expires_at = now() - interval '1 minute' WHERE family_id = $1", [
      device.familyId,
    ]);
    const response = await refreshRequest(device.refreshToken);
    assert.equal(response.statusCode, 401, response.body);
    assert.deepEqual(response.json(), { error: 'invalid_grant' });
    assert.equal(await usable(device.familyId), 0);
  });

  it('closes the sockets of a device whose refresh token is reused', async () => {
    const first = await signInDevice();
    const device = await rotated(first.refreshToken);
    const { port } = server.app.server.address() as AddressInfo;
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, [WS_DESKTOP_SUBPROTOCOL, `redcolumn-bearer.${device.accessToken}`], {
      headers: { origin: DESKTOP_APP_ORIGIN },
    });
    try {
      await once(socket, 'open');
      const closed = once(socket, 'close', { signal: AbortSignal.timeout(5_000) });
      assert.equal((await refreshRequest(first.refreshToken)).statusCode, 401);
      const [closeCode] = await closed;
      assert.equal(closeCode, 4401);
    } finally {
      socket.terminate();
    }
  });

  const ACCOUNT_ENDINGS: Record<string, (familyId: string, currentSessionId: string) => Promise<unknown>> = {
    'one device': (familyId) => revokeAccountSession(admin.db, user.id, familyId),
    'every other session': (_familyId, current) => revokeOtherAccountSessions(admin.db, user.id, current),
    'every session': () => revokeAllAccountSessions(admin.db, user.id),
  };

  for (const [name, end] of Object.entries(ACCOUNT_ENDINGS)) {
    it(`ends ${name} without waiting for an unfinished write that refers to the account`, async () => {
      const current = await createSession(admin.db, user.id, 60_000);
      const device = await signInDevice();
      const pause = paused.pause(REFRESH_WRITTEN);
      const writing = paused.db.transaction().execute((trx) => createSession(trx, user.id, 60_000));
      const holder = await pause.reached;
      const ended = end(device.familyId, current.sessionId);
      assert.equal(await blockedOrDone(admin.pool, holder, ended), 'done');
      pause.release();
      await Promise.all([writing, ended]);
      assert.equal(await usable(device.familyId), 0);
    });
  }

  it('lets one device refresh while another of the same person is refreshing, and keeps it after the other is removed', async () => {
    const office = await signInDevice();
    const site = await signInDevice();
    const pause = paused.pause(REFRESH_WRITTEN);
    const held = Promise.resolve(refreshRequest(office.refreshToken));
    const holder = await pause.reached;
    const other = rotate(site.refreshToken);
    assert.equal(await blockedOrDone(admin.pool, holder, other), 'done');
    pause.release();
    assert.equal((await held).statusCode, 200);
    const sited = await other;
    assert.ok(sited.ok);
    await revokeAccountSession(admin.db, user.id, office.familyId);
    assert.equal(await usable(office.familyId), 0);
    assert.ok((await lookupSession(admin.db, sited.tokens.accessToken)) !== null);
    assert.ok((await rotate(sited.tokens.refreshToken)).ok);
  });

  it('does not deadlock when refreshes, removals, sign-outs and account changes run together', async () => {
    const current = await createSession(admin.db, user.id, 600_000);
    for (let round = 0; round < 15; round++) {
      const devices = await Promise.all(
        Array.from({ length: 6 }, async () => {
          const first = await signInDevice();
          const next = await rotated(first.refreshToken);
          assert.ok(await lookupSession(admin.db, next.accessToken));
          return { ...next, used: first.refreshToken };
        }),
      );
      const [a, b, c, d, e] = devices;
      // Any of these failing, a deadlock included, rejects the whole round.
      await Promise.all([
        ...devices.map((device) => rotate(device.refreshToken)),
        ...devices.map((device) => rotate(device.refreshToken)),
        revokeAccountSession(admin.db, user.id, a!.familyId),
        revokeDesktopSession(admin.db, { refreshToken: b!.refreshToken, accessToken: c!.accessToken }),
        rotate(d!.used),
        rotate(d!.used),
        revokeAccountSession(admin.db, user.id, e!.familyId),
        reserveLoginAttempt(admin.db, { userId: user.id }, { maxAttempts: 1000, durationMs: 60_000 }),
        // Refused, rightly, if a reset or "sign out everywhere" takes its code first.
        newDevice(),
        ...(round % 3 === 1 ? [revokeOtherAccountSessions(admin.db, user.id, current.sessionId)] : []),
        ...(round % 3 === 2 ? [revokeAllAccountSessions(admin.db, user.id)] : []),
        ...(round % 5 === 4 ? [resetLocalUserPassword(admin.db, EMAIL, PASSWORD)] : []),
      ]);
      for (const gone of [a!, b!, c!, d!, e!]) assert.equal(await usable(gone.familyId), 0);
    }
  });
});
