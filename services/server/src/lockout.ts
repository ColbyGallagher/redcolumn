// Per-account lockout after repeated failed sign-ins, kept on the users row.
//
// While an account is locked every sign-in is answered exactly as a wrong password is: the
// password is not checked (a dummy hash is verified instead, so the time taken is the same), and
// the caller returns `401 invalid_credentials`. That keeps two things from leaking: whether an
// email has an account, and whether a guessed password was right while the lock was on. The cost
// is that the owner of a locked account is told "invalid email or password" until the lock ends;
// the server log says why (`login_locked`).
import type { Kysely } from 'kysely';
import type { Database } from './db.ts';

export interface LockoutPolicy {
  /** Consecutive failures that lock the account. */
  maxAttempts: number;
  /** How long a lock lasts. Failures older than this no longer count towards the next one. */
  durationMs: number;
}

export const DEFAULT_LOCKOUT_POLICY: LockoutPolicy = { maxAttempts: 5, durationMs: 15 * 60 * 1000 };

export function isLockedNow(lockedUntil: Date | null, now: Date = new Date()): boolean {
  return lockedUntil !== null && lockedUntil.getTime() > now.getTime();
}

/**
 * Counts one failure for the user, locking the account when it reaches the limit. The row is
 * locked while it is read and written, so concurrent guesses cannot slip past the count. A
 * failure while already locked changes nothing (the lock is not extended, so an attacker cannot
 * keep someone out indefinitely). A count starts again from one when the last failure is older
 * than the lock duration.
 */
export async function recordFailedLogin(
  db: Kysely<Database>,
  userId: string,
  policy: LockoutPolicy,
  now: Date = new Date(),
): Promise<{ locked: boolean }> {
  return db.transaction().execute(async (trx) => {
    const row = await trx
      .selectFrom('users')
      .select(['failed_login_attempts', 'last_failed_login_at', 'locked_until'])
      .where('id', '=', userId)
      .forUpdate()
      .executeTakeFirst();
    if (!row) return { locked: false };
    if (isLockedNow(row.locked_until, now)) return { locked: true };

    const fresh =
      row.last_failed_login_at === null || now.getTime() - row.last_failed_login_at.getTime() >= policy.durationMs;
    const attempts = (fresh ? 0 : row.failed_login_attempts) + 1;
    const locks = attempts >= policy.maxAttempts;
    await trx
      .updateTable('users')
      .set({
        failed_login_attempts: locks ? 0 : attempts,
        last_failed_login_at: now,
        locked_until: locks ? new Date(now.getTime() + policy.durationMs) : null,
      })
      .where('id', '=', userId)
      .execute();
    return { locked: locks };
  });
}

/** A completed sign-in clears the count and any lock that has run out. */
export async function clearFailedLogins(db: Kysely<Database>, userId: string): Promise<void> {
  await db
    .updateTable('users')
    .set({ failed_login_attempts: 0, last_failed_login_at: null, locked_until: null })
    .where('id', '=', userId)
    .where((eb) =>
      eb.or([
        eb('failed_login_attempts', '<>', 0),
        eb('locked_until', 'is not', null),
        eb('last_failed_login_at', 'is not', null),
      ]),
    )
    .execute();
}
