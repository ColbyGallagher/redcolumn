// A desktop app that never got the answer to a refresh sends the same token again. That is answered
// for a short while, as long as nothing the lost answer held has been used; otherwise a token sent
// twice still ends the device.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { revokeAccountSession, revokeAllAccountSessions } from './accountSessions.ts';
import { createLocalUser, lookupSession, resetLocalUserPassword, revokeSession, type UserProfile } from './auth.ts';
import { createDb, type DbHandle } from './db.ts';
import {
  exchangeDesktopAuthCode,
  issueDesktopAuthCode,
  rotateDesktopRefreshToken,
  type DesktopTokenPair,
} from './desktopAuth.ts';
import { runMigrations } from './migrate.ts';
import { blockedOrDone, createPausableDb, type PausableDb } from './testSupport.ts';

const DATABASE_URL = process.env.DATABASE_URL?.trim();
if (!DATABASE_URL && process.env.REQUIRE_POSTGRES_TESTS === '1') {
  throw new Error('REQUIRE_POSTGRES_TESTS=1 is set but DATABASE_URL is not configured');
}

const EMAIL = 'ada@northbridge.example';
const PASSWORD = 'fictional-password-123';
const REDIRECT_URI = 'http://127.0.0.1:54321/';
const VERIFIER = randomBytes(32).toString('base64url');
const PKCE = createHash('sha256').update(VERIFIER, 'ascii').digest('base64url');

describe('sending a desktop refresh token again after the answer was lost', { skip: !DATABASE_URL, timeout: 300_000 }, () => {
  let admin: DbHandle;
  let paused: PausableDb;
  let user: UserProfile;

  before(async () => {
    admin = createDb(DATABASE_URL!);
    await runMigrations(admin.pool);
    paused = createPausableDb(DATABASE_URL!);
  });

  after(async () => {
    await paused?.close();
    await admin?.close();
  });

  afterEach(() => paused?.releaseAll());

  beforeEach(async () => {
    await admin.pool.query('TRUNCATE desktop_auth_codes, desktop_refresh_tokens, sessions, users CASCADE');
    user = await createLocalUser(admin.db, { email: EMAIL, name: 'Ada Reviewer', password: PASSWORD });
  });

  async function signInDevice(): Promise<DesktopTokenPair> {
    const { code } = await issueDesktopAuthCode(admin.db, { userId: user.id, redirectUri: REDIRECT_URI, codeChallenge: PKCE });
    const result = await exchangeDesktopAuthCode(admin.db, { code, codeVerifier: VERIFIER, redirectUri: REDIRECT_URI });
    assert.ok(result.ok);
    return result.tokens;
  }

  const rotate = (token: string) => rotateDesktopRefreshToken(admin.db, { refreshToken: token });

  async function rotated(token: string): Promise<DesktopTokenPair> {
    const result = await rotate(token);
    assert.ok(result.ok, result.ok ? '' : result.error);
    return result.tokens;
  }

  const works = async (accessToken: string) => (await lookupSession(admin.db, accessToken)) !== null;

  async function refused(token: string, error: 'invalid_grant' | 'token_reused' = 'token_reused') {
    assert.deepEqual(await rotate(token), { ok: false, error });
  }

  async function usable(familyId: string): Promise<number> {
    const { rows } = await admin.pool.query(
      `SELECT ((SELECT count(*) FROM desktop_refresh_tokens WHERE family_id = $1 AND rotated_at IS NULL AND revoked_at IS NULL)
        + (SELECT count(*) FROM sessions WHERE refresh_family_id = $1 AND revoked_at IS NULL))::int AS n`,
      [familyId],
    );
    return rows[0].n as number;
  }

  /** As if the refresh had happened this long ago (negative: the clock has since been set back). */
  async function age(familyId: string, interval: string) {
    await admin.pool.query(
      `UPDATE desktop_refresh_tokens SET created_at = created_at - $2::interval, rotated_at = rotated_at - $2::interval,
         last_used_at = last_used_at - $2::interval
       WHERE family_id = $1`,
      [familyId, interval],
    );
    await admin.pool.query('UPDATE sessions SET created_at = created_at - $2::interval WHERE refresh_family_id = $1', [familyId, interval]);
  }

  /** A device whose refresh was answered, the answer never arriving. */
  async function lostAnswer() {
    const device = await signInDevice();
    const lost = await rotated(device.refreshToken);
    return { device, lost };
  }

  it('answers with new tokens, and what the lost answer held stops working', async () => {
    const { device, lost } = await lostAnswer();
    const again = await rotated(device.refreshToken);
    assert.equal(again.familyId, device.familyId);
    assert.notEqual(again.refreshToken, lost.refreshToken);
    assert.equal(await works(lost.accessToken), false);
    assert.equal(await works(again.accessToken), true);
    await rotated(again.refreshToken);
  });

  it('answers when the answer is lost more than once', async () => {
    const { device } = await lostAnswer();
    await rotated(device.refreshToken);
    const third = await rotated(device.refreshToken);
    await rotated(third.refreshToken);
  });

  it('answers just inside ten minutes of the first refresh', async () => {
    const { device } = await lostAnswer();
    await age(device.familyId, '9 minutes');
    await rotated(device.refreshToken);
  });

  it('ends the device after ten minutes, however recently the token was last sent again', async () => {
    const { device } = await lostAnswer();
    await age(device.familyId, '6 minutes');
    await rotated(device.refreshToken);
    await age(device.familyId, '5 minutes');
    await refused(device.refreshToken);
    assert.equal(await usable(device.familyId), 0);
  });

  it('answers when the clock has been set back by less than a minute', async () => {
    const { device } = await lostAnswer();
    await age(device.familyId, '-50 seconds');
    await rotated(device.refreshToken);
  });

  it('ends the device when the clock reads more than a minute earlier than the refresh', async () => {
    const { device } = await lostAnswer();
    await age(device.familyId, '-2 minutes');
    await refused(device.refreshToken);
    assert.equal(await usable(device.familyId), 0);
  });

  it('ends the device once the new access token has been used', async () => {
    const { device, lost } = await lostAnswer();
    assert.equal(await works(lost.accessToken), true);
    await refused(device.refreshToken);
    assert.equal(await works(lost.accessToken), false);
    assert.equal(await usable(device.familyId), 0);
  });

  it('ends the device once the new refresh token has been used', async () => {
    const { device, lost } = await lostAnswer();
    await rotated(lost.refreshToken);
    await refused(device.refreshToken);
    assert.equal(await usable(device.familyId), 0);
  });

  it('ends the device once the new access token has been signed out', async () => {
    const { device, lost } = await lostAnswer();
    await revokeSession(admin.db, lost.accessToken);
    await refused(device.refreshToken);
    assert.equal(await usable(device.familyId), 0);
  });

  it('ends the device when a token that was replaced is sent', async () => {
    const { device, lost } = await lostAnswer();
    const again = await rotated(device.refreshToken);
    await refused(lost.refreshToken);
    assert.equal(await works(again.accessToken), false);
    assert.equal(await usable(device.familyId), 0);
  });

  it('leaves one usable pair when the same token is sent twice at once', async () => {
    const device = await signInDevice();
    const pause = paused.pause(/^insert into "sessions"/);
    const first = rotateDesktopRefreshToken(paused.db, { refreshToken: device.refreshToken });
    const holder = await pause.reached;
    const second = rotate(device.refreshToken);
    await blockedOrDone(admin.pool, holder, second);
    pause.release();
    const [one, two] = await Promise.all([first, second]);
    assert.ok(one.ok && two.ok);
    assert.equal(await works(one.tokens.accessToken), false);
    assert.equal(await works(two.tokens.accessToken), true);
    // The new pair, and the access token of the sign-in, which lasts its own time.
    assert.equal(await usable(device.familyId), 3);
  });

  /** A request that has arrived and waits, while another with the same token is answered. */
  async function overtaken(token: string) {
    const pause = paused.pause(/^select "user_id" from "desktop_refresh_tokens"/);
    const older = rotateDesktopRefreshToken(paused.db, { refreshToken: token });
    await pause.reached;
    await new Promise((resolve) => setTimeout(resolve, 20));
    const newer = await rotated(token);
    pause.release();
    return { older: await older, newer };
  }

  it('issues and ends nothing for a request answered after a later one made the first use', async () => {
    const device = await signInDevice();
    const { older, newer } = await overtaken(device.refreshToken);
    assert.deepEqual(older, { ok: false, error: 'try_again' });
    // The new pair, and the access token of the sign-in.
    assert.equal(await usable(device.familyId), 3);
    await rotated(newer.refreshToken);
  });

  it('issues and ends nothing for a retry answered after a later retry', async () => {
    const { device } = await lostAnswer();
    const { older, newer } = await overtaken(device.refreshToken);
    assert.deepEqual(older, { ok: false, error: 'try_again' });
    assert.equal(await works(newer.accessToken), true);
    await rotated(newer.refreshToken);
  });

  it('answers a retry of a token issued and used in the same millisecond', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const device = await signInDevice();
    const second = await rotated(device.refreshToken);
    await rotated(second.refreshToken);
    await rotated(second.refreshToken);
  });

  it('reports a sign-in ended because its token was used again, once', async () => {
    const reused: string[] = [];
    const send = (token: string) =>
      rotateDesktopRefreshToken(admin.db, { refreshToken: token, onTokenReused: (userId) => reused.push(userId) });
    const { device, lost } = await lostAnswer();
    assert.equal(await works(lost.accessToken), true);
    await send(device.refreshToken);
    assert.deepEqual(reused, [user.id]);
    // Already ended.
    await send(device.refreshToken);
    await send(lost.refreshToken);
    assert.deepEqual(reused, [user.id]);
  });

  it('does not report a sign-in that ends for another reason', async () => {
    const reused: string[] = [];
    const device = await signInDevice();
    await admin.pool.query('UPDATE users SET disabled_at = now() WHERE id = $1', [user.id]);
    await rotateDesktopRefreshToken(admin.db, { refreshToken: device.refreshToken, onTokenReused: (userId) => reused.push(userId) });
    assert.deepEqual(reused, []);
  });

  it('refuses a first use of an access token that is replaced while it is being checked', async () => {
    const { device, lost } = await lostAnswer();
    const pause = paused.pause(/^select .* from "sessions" inner join "users"/);
    const using = lookupSession(paused.db, lost.accessToken);
    await pause.reached;
    await rotated(device.refreshToken);
    pause.release();
    assert.equal(await using, null);
  });

  it('accepts two first uses of an access token at once', async () => {
    const { lost } = await lostAnswer();
    const pause = paused.pause(/^select .* from "sessions" inner join "users"/);
    const first = lookupSession(paused.db, lost.accessToken);
    await pause.reached;
    assert.equal(await works(lost.accessToken), true);
    pause.release();
    assert.notEqual(await first, null);
  });

  const ENDINGS: Record<string, { end: (familyId: string) => Promise<unknown>; error: 'invalid_grant' | 'token_reused' }> = {
    'the device was removed': { end: (familyId) => revokeAccountSession(admin.db, user.id, familyId), error: 'token_reused' },
    'every session was ended': { end: () => revokeAllAccountSessions(admin.db, user.id), error: 'token_reused' },
    'the password was reset': { end: () => resetLocalUserPassword(admin.db, EMAIL, PASSWORD), error: 'token_reused' },
    'the account is disabled': {
      end: () => admin.pool.query('UPDATE users SET disabled_at = now() WHERE id = $1', [user.id]),
      error: 'invalid_grant',
    },
    'the token has expired': {
      end: (familyId) =>
        admin.pool.query(
          "UPDATE desktop_refresh_tokens SET expires_at = now() - interval '1 minute' WHERE family_id = $1 AND rotated_at IS NOT NULL",
          [familyId],
        ),
      error: 'invalid_grant',
    },
  };

  for (const [name, { end, error }] of Object.entries(ENDINGS)) {
    it(`does not answer when ${name}`, async () => {
      const { device, lost } = await lostAnswer();
      await end(device.familyId);
      await refused(device.refreshToken, error);
      assert.equal(await works(lost.accessToken), false);
      await refused(lost.refreshToken);
    });
  }
});
