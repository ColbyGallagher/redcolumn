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

export interface AttemptReservation {
  userId: string;
  lockedByThisAttempt: boolean;
  lockUntil: Date | null;
  prevAttempts: number;
  prevLastFailedAt: Date | null;
}

export type ReserveAttemptResult =
  | { status: 'not_found' }
  | { status: 'locked' }
  | {
      status: 'allowed';
      user: {
        id: string;
        email: string;
        name: string;
        password_hash: string;
        role: 'user' | 'admin';
        is_admin: boolean;
      };
      reservation: AttemptReservation;
    };

/**
 * Atomically checks lockout and reserves one failure slot on `users` BEFORE running Argon2, so
 * parallel requests with wrong passwords cannot exceed `policy.maxAttempts` before the account
 * locks. If the password turns out to be right, the caller calls `refundLoginAttempt`.
 */
export async function reserveLoginAttempt(
  db: Kysely<Database>,
  lookup: { emailLower: string } | { userId: string },
  policy: LockoutPolicy,
  now: Date = new Date(),
): Promise<ReserveAttemptResult> {
  return db.transaction().execute(async (trx): Promise<ReserveAttemptResult> => {
    const query = trx
      .selectFrom('users')
      .select([
        'id',
        'email',
        'name',
        'password_hash',
        'role',
        'is_admin',
        'disabled_at',
        'failed_login_attempts',
        'last_failed_login_at',
        'locked_until',
      ]);
    const row = await (
      'emailLower' in lookup
        ? query.where('email_lower', '=', lookup.emailLower)
        : query.where('id', '=', lookup.userId)
    )
      .forUpdate()
      .executeTakeFirst();

    if (!row || row.disabled_at !== null) return { status: 'not_found' };
    if (isLockedNow(row.locked_until, now)) return { status: 'locked' };

    const fresh =
      row.last_failed_login_at === null || now.getTime() - row.last_failed_login_at.getTime() >= policy.durationMs;
    const prevAttempts = fresh ? 0 : row.failed_login_attempts;
    const attempts = prevAttempts + 1;
    const locks = attempts >= policy.maxAttempts;
    const lockUntil = locks ? new Date(now.getTime() + policy.durationMs) : null;

    await trx
      .updateTable('users')
      .set({
        failed_login_attempts: locks ? 0 : attempts,
        last_failed_login_at: now,
        locked_until: lockUntil,
      })
      .where('id', '=', row.id)
      .execute();

    return {
      status: 'allowed',
      user: {
        id: row.id,
        email: row.email,
        name: row.name,
        password_hash: row.password_hash,
        role: row.role,
        is_admin: row.is_admin,
      },
      reservation: {
        userId: row.id,
        lockedByThisAttempt: locks,
        lockUntil,
        prevAttempts,
        prevLastFailedAt: fresh ? null : row.last_failed_login_at,
      },
    };
  });
}

/**
 * Gives back the slot reserved by `reserveLoginAttempt` once the password proved right. Leaving
 * earlier failures intact matters for two-factor accounts, where a right password followed by a
 * wrong code must still count towards lockout.
 */
export async function refundLoginAttempt(db: Kysely<Database>, reservation: AttemptReservation): Promise<void> {
  await db.transaction().execute(async (trx) => {
    const row = await trx
      .selectFrom('users')
      .select(['failed_login_attempts', 'last_failed_login_at', 'locked_until'])
      .where('id', '=', reservation.userId)
      .forUpdate()
      .executeTakeFirst();
    if (!row) return;

    if (reservation.lockedByThisAttempt && reservation.lockUntil) {
      if (row.locked_until && row.locked_until.getTime() === reservation.lockUntil.getTime()) {
        await trx
          .updateTable('users')
          .set({
            failed_login_attempts: reservation.prevAttempts,
            last_failed_login_at: reservation.prevLastFailedAt,
            locked_until: null,
          })
          .where('id', '=', reservation.userId)
          .execute();
      }
      return;
    }

    if (row.locked_until === null && row.failed_login_attempts > 0) {
      const next = row.failed_login_attempts - 1;
      await trx
        .updateTable('users')
        .set({
          failed_login_attempts: next,
          last_failed_login_at: next === 0 ? null : row.last_failed_login_at,
        })
        .where('id', '=', reservation.userId)
        .execute();
    }
  });
}
