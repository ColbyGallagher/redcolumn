// The database side of two-factor sign-in: enrollment, second-factor checks, and the short-lived
// challenges that sit between a correct password and a session.
import { randomUUID } from 'node:crypto';
import type { Kysely, Transaction } from 'kysely';
import { revokeOtherSessionsIn } from './accountSessions.ts';
import { generateSessionToken, hashSessionToken, withSignInAccount, type SecondFactorProof } from './auth.ts';
import type { Database } from './db.ts';
import { clearFailedLogins, isLockedNow, recordFailedLogin, type LockoutPolicy } from './lockout.ts';
import {
  base32Encode,
  buildOtpauthUri,
  decryptTotpSecret,
  encryptTotpSecret,
  generateRecoveryCodes,
  generateTotpSecret,
  hashRecoveryCode,
  looksLikeTotpCode,
  verifyRecoveryCode,
  verifyTotp,
  type TotpKeys,
} from './totp.ts';

/** How long a correct password leaves the second step open. */
export const MFA_CHALLENGE_TTL_MS = 5 * 60 * 1000;
/** Wrong codes one challenge takes before it is burned and the password is needed again. */
export const MFA_CHALLENGE_MAX_ATTEMPTS = 5;

export const TOTP_ISSUER = 'redcolumn';

export interface TotpStatus {
  enabled: boolean;
  remainingRecoveryCodes: number;
}

export async function isTotpEnabled(db: Kysely<Database>, userId: string): Promise<boolean> {
  const row = await db
    .selectFrom('user_totp')
    .select('user_id')
    .where('user_id', '=', userId)
    .where('enabled_at', 'is not', null)
    .executeTakeFirst();
  return row !== undefined;
}

export async function getTotpStatus(db: Kysely<Database>, userId: string): Promise<TotpStatus> {
  if (!(await isTotpEnabled(db, userId))) return { enabled: false, remainingRecoveryCodes: 0 };
  const row = await db
    .selectFrom('user_recovery_codes')
    .select((eb) => eb.fn.countAll<string>().as('remaining'))
    .where('user_id', '=', userId)
    .where('used_at', 'is', null)
    .executeTakeFirst();
  return { enabled: true, remainingRecoveryCodes: Number(row?.remaining ?? 0) };
}

export type BeginEnrollmentResult =
  | { ok: true; secret: string; otpauthUri: string; issuer: string; account: string }
  | { ok: false; error: 'totp_already_enabled' };

/** Starts (or restarts) enrollment with a fresh secret. Two-factor is not on until it is confirmed. */
export async function beginTotpEnrollment(
  db: Kysely<Database>,
  keys: TotpKeys,
  user: { id: string; email: string },
): Promise<BeginEnrollmentResult> {
  const secret = generateTotpSecret();
  const ciphertext = encryptTotpSecret(keys, user.id, secret);
  const saved = await db
    .insertInto('user_totp')
    .values({ user_id: user.id, secret_ciphertext: ciphertext, enabled_at: null, last_used_step: 0 })
    .onConflict((oc) =>
      oc
        .column('user_id')
        .doUpdateSet({ secret_ciphertext: ciphertext, last_used_step: 0, created_at: new Date() })
        .where('user_totp.enabled_at', 'is', null),
    )
    .returning('user_id')
    .executeTakeFirst();
  if (!saved) return { ok: false, error: 'totp_already_enabled' };
  return {
    ok: true,
    secret: base32Encode(secret),
    otpauthUri: buildOtpauthUri({ issuer: TOTP_ISSUER, account: user.email, secret }),
    issuer: TOTP_ISSUER,
    account: user.email,
  };
}

export type ConfirmEnrollmentResult =
  /** `revoked` is the sessions that ended. */
  | { ok: true; recoveryCodes: string[]; revoked: string[] }
  | { ok: false; error: 'totp_not_started' | 'invalid_code' | 'unauthenticated' };

/**
 * Takes the account row FOR NO KEY UPDATE: a sign-in under way, which holds it FOR SHARE, has then
 * written what it is going to, or looks again afterwards (lock order in auth.ts).
 */
async function lockAccount(trx: Transaction<Database>, userId: string): Promise<void> {
  await trx.selectFrom('users').select('id').where('id', '=', userId).forNoKeyUpdate().executeTakeFirst();
}

/** Whether the session asking for a change has ended since. Looked at with the account locked. */
async function hasEnded(trx: Transaction<Database>, sessionId: string): Promise<boolean> {
  const live = await trx.selectFrom('sessions').select('id').where('id', '=', sessionId).where('revoked_at', 'is', null).executeTakeFirst();
  return !live;
}

/**
 * Turns two-factor on once the person has shown their app produces a valid code. With
 * `keepSessionId`, every other session and desktop device ends in the same transaction.
 */
export async function confirmTotpEnrollment(
  db: Kysely<Database>,
  keys: TotpKeys,
  userId: string,
  code: string,
  now: Date = new Date(),
  keepSessionId?: string,
): Promise<ConfirmEnrollmentResult> {
  return db.transaction().execute(async (trx): Promise<ConfirmEnrollmentResult> => {
    await lockAccount(trx, userId);
    if (keepSessionId && (await hasEnded(trx, keepSessionId))) return { ok: false, error: 'unauthenticated' };
    const row = await trx
      .selectFrom('user_totp')
      .select(['secret_ciphertext', 'enabled_at'])
      .where('user_id', '=', userId)
      .forUpdate()
      .executeTakeFirst();
    if (!row || row.enabled_at !== null) return { ok: false, error: 'totp_not_started' };
    const secret = decryptTotpSecret(keys, userId, row.secret_ciphertext);
    if (!secret) return { ok: false, error: 'totp_not_started' };
    const verified = verifyTotp(secret, code, now.getTime(), 0);
    if (!verified.ok) return { ok: false, error: 'invalid_code' };

    await trx
      .updateTable('user_totp')
      .set({ enabled_at: now, last_used_step: verified.step })
      .where('user_id', '=', userId)
      .execute();
    const recoveryCodes = generateRecoveryCodes();
    await trx.deleteFrom('user_recovery_codes').where('user_id', '=', userId).execute();
    await trx
      .insertInto('user_recovery_codes')
      .values(
        recoveryCodes.map((code) => ({
          id: randomUUID(),
          user_id: userId,
          code_hash: hashRecoveryCode(keys, code),
          used_at: null,
        })),
      )
      .execute();
    const revoked = keepSessionId ? await revokeOtherSessionsIn(trx, userId, keepSessionId) : [];
    return { ok: true, recoveryCodes, revoked };
  });
}

/**
 * Removes two-factor, its recovery codes and its challenges, so that a sign-in not yet finished is
 * refused. With `keepSessionId`, every other session and desktop device ends in the same
 * transaction; returns the sessions that ended, or null, changing nothing, if that session has
 * itself ended.
 */
export async function disableTotp(db: Kysely<Database>, userId: string, keepSessionId?: string): Promise<string[] | null> {
  return db.transaction().execute(async (trx) => {
    await lockAccount(trx, userId);
    if (keepSessionId && (await hasEnded(trx, keepSessionId))) return null;
    await trx.deleteFrom('user_totp').where('user_id', '=', userId).execute();
    await trx.deleteFrom('user_recovery_codes').where('user_id', '=', userId).execute();
    await trx.deleteFrom('totp_challenges').where('user_id', '=', userId).execute();
    return keepSessionId ? revokeOtherSessionsIn(trx, userId, keepSessionId) : [];
  });
}

/**
 * Accepts one authenticator code or one recovery code, spending it. Each is single-use even
 * when two requests carry it at once: the spend is a compare-and-set in the database.
 */
export async function redeemSecondFactor(
  db: Kysely<Database>,
  keys: TotpKeys,
  userId: string,
  code: string,
  now: Date = new Date(),
): Promise<boolean> {
  if (looksLikeTotpCode(code)) {
    const row = await db
      .selectFrom('user_totp')
      .select(['secret_ciphertext', 'last_used_step'])
      .where('user_id', '=', userId)
      .where('enabled_at', 'is not', null)
      .executeTakeFirst();
    if (!row) return false;
    const secret = decryptTotpSecret(keys, userId, row.secret_ciphertext);
    if (!secret) return false;
    const verified = verifyTotp(secret, code, now.getTime(), row.last_used_step);
    if (!verified.ok) return false;
    const spent = await db
      .updateTable('user_totp')
      .set({ last_used_step: verified.step })
      .where('user_id', '=', userId)
      .where('last_used_step', '<', verified.step)
      .returning('user_id')
      .executeTakeFirst();
    return spent !== undefined;
  }

  if (!(await isTotpEnabled(db, userId))) return false;
  const codes = await db
    .selectFrom('user_recovery_codes')
    .select(['id', 'code_hash'])
    .where('user_id', '=', userId)
    .where('used_at', 'is', null)
    .execute();
  // Every stored code is checked, so the time taken does not say which one matched.
  const matches = codes.filter((stored) => verifyRecoveryCode(keys, code, stored.code_hash));
  const match = matches[0];
  if (!match) return false;
  const spent = await db
    .updateTable('user_recovery_codes')
    .set({ used_at: now })
    .where('id', '=', match.id)
    .where('used_at', 'is', null)
    .returning('id')
    .executeTakeFirst();
  return spent !== undefined;
}

/**
 * Opens the second step for a password that matched `passwordHash`. Returns null, creating nothing,
 * if that is no longer the account's password or the account is disabled.
 */
export async function createMfaChallenge(
  db: Kysely<Database>,
  userId: string,
  passwordHash: string,
  now: Date = new Date(),
): Promise<{ token: string; expiresAt: Date } | null> {
  const token = generateSessionToken();
  const expiresAt = new Date(now.getTime() + MFA_CHALLENGE_TTL_MS);
  const created = await withSignInAccount(db, userId, passwordHash, (trx) =>
    trx
      .insertInto('totp_challenges')
      .values({ id: randomUUID(), token_hash: hashSessionToken(token), user_id: userId, expires_at: expiresAt })
      .execute(),
  );
  if (!created) return null;
  // Spent and expired challenges are of no use to anyone; a day later they are dropped. Not in the
  // transaction above: these are other accounts' rows too.
  await db
    .deleteFrom('totp_challenges')
    .where('expires_at', '<', new Date(now.getTime() - 24 * 60 * 60 * 1000))
    .execute();
  return { token, expiresAt };
}

export type MfaVerification =
  /** `proof` is for `withSignInAccount`. */
  | { ok: true; userId: string; proof: SecondFactorProof }
  | { ok: false; reason: 'invalid_challenge' | 'invalid_code' };

/**
 * Finishes the second step of a sign-in: the challenge must be open, the account not locked or
 * disabled, and the code right. A wrong code counts against the challenge (burned after
 * MFA_CHALLENGE_MAX_ATTEMPTS) and against the account's lockout. On success the challenge is spent
 * and the account's failure count cleared; the caller then creates the session through
 * `withSignInAccount` with `proof`, since the password can be reset, or two-factor turned off,
 * before it does.
 */
export async function verifyMfaChallenge(
  db: Kysely<Database>,
  keys: TotpKeys,
  policy: LockoutPolicy,
  token: string,
  code: string,
  now: Date = new Date(),
): Promise<MfaVerification> {
  if (!token || !code) return { ok: false, reason: 'invalid_challenge' };
  const challenge = await db
    .selectFrom('totp_challenges')
    .innerJoin('users', 'users.id', 'totp_challenges.user_id')
    .select([
      'totp_challenges.id as id',
      'totp_challenges.user_id as user_id',
      'totp_challenges.attempts as attempts',
      'users.disabled_at as disabled_at',
      'users.locked_until as locked_until',
      // Read in the same statement as the open challenge. A reset consumes the challenge as it
      // changes the hash, so this is the hash of the password that opened it.
      'users.password_hash as password_hash',
    ])
    .where('totp_challenges.token_hash', '=', hashSessionToken(token))
    .where('totp_challenges.consumed_at', 'is', null)
    .where('totp_challenges.expires_at', '>', now)
    .executeTakeFirst();
  if (!challenge || challenge.disabled_at !== null || challenge.attempts >= MFA_CHALLENGE_MAX_ATTEMPTS) {
    return { ok: false, reason: 'invalid_challenge' };
  }
  // A locked account answers as a wrong code does, without looking at the code.
  if (isLockedNow(challenge.locked_until, now)) return { ok: false, reason: 'invalid_code' };

  // Reserve one attempt atomically before checking the code so concurrent guesses cannot exceed
  // MFA_CHALLENGE_MAX_ATTEMPTS.
  const reserved = await db
    .updateTable('totp_challenges')
    .set((eb) => ({ attempts: eb('attempts', '+', 1) }))
    .where('id', '=', challenge.id)
    .where('consumed_at', 'is', null)
    .where('expires_at', '>', now)
    .where('attempts', '<', MFA_CHALLENGE_MAX_ATTEMPTS)
    .returning('attempts')
    .executeTakeFirst();
  if (!reserved) return { ok: false, reason: 'invalid_challenge' };

  const accepted = await redeemSecondFactor(db, keys, challenge.user_id, code, now);
  if (!accepted) {
    if (reserved.attempts >= MFA_CHALLENGE_MAX_ATTEMPTS) {
      await db
        .updateTable('totp_challenges')
        .set({ consumed_at: now })
        .where('id', '=', challenge.id)
        .where('consumed_at', 'is', null)
        .execute();
    }
    await recordFailedLogin(db, challenge.user_id, policy, now);
    return { ok: false, reason: 'invalid_code' };
  }

  const spent = await db
    .updateTable('totp_challenges')
    .set({ consumed_at: now })
    .where('id', '=', challenge.id)
    .where('consumed_at', 'is', null)
    .returning('id')
    .executeTakeFirst();
  if (!spent) return { ok: false, reason: 'invalid_challenge' };
  await clearFailedLogins(db, challenge.user_id);
  return { ok: true, userId: challenge.user_id, proof: { passwordHash: challenge.password_hash, challengeId: challenge.id } };
}

/**
 * For someone who has lost both their authenticator and their recovery codes: an administrator
 * (through `redcolumn-admin reset-mfa`) turns their two-factor off and lifts any lockout.
 * Returns null when no account has that email.
 */
export async function resetUserMfa(
  db: Kysely<Database>,
  email: string,
): Promise<{ userId: string; email: string; hadTotp: boolean } | null> {
  const user = await db
    .selectFrom('users')
    .select(['id', 'email'])
    .where('email_lower', '=', email.trim().toLowerCase())
    .executeTakeFirst();
  if (!user) return null;
  const hadTotp = await isTotpEnabled(db, user.id);
  await disableTotp(db, user.id);
  await clearFailedLogins(db, user.id);
  return { userId: user.id, email: user.email, hadTotp };
}
