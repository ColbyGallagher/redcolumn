// A person's own sign-ins: the list shown on their account page, and ending one or all of them.
import type { Kysely, Transaction } from 'kysely';
import type { Database } from './db.ts';
import { revokeRefreshFamily } from './desktopAuth.ts';

export interface AccountSession {
  /** A web session's id, or for a desktop device the id of its refresh-token family. */
  id: string;
  kind: 'web' | 'desktop';
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
  /** The browser's user agent for the web; the device name for desktop. */
  userAgent: string | null;
  isCurrent: boolean;
}

export async function listAccountSessions(
  db: Kysely<Database>,
  userId: string,
  currentSessionId: string,
  now: Date = new Date(),
): Promise<AccountSession[]> {
  const [webRows, deviceRows, current] = await Promise.all([
    db
      .selectFrom('sessions')
      .select(['id', 'created_at', 'last_seen_at', 'expires_at', 'user_agent'])
      .where('user_id', '=', userId)
      .where('refresh_family_id', 'is', null)
      .where('revoked_at', 'is', null)
      .where('expires_at', '>', now)
      .execute(),
    // One refresh token per device is live at a time; its access sessions last minutes, so the
    // device is listed from the refresh token, which is what keeps it signed in.
    db
      .selectFrom('desktop_refresh_tokens')
      .select(['family_id', 'device_name', 'expires_at', 'last_used_at', 'created_at'])
      .where('user_id', '=', userId)
      .where('rotated_at', 'is', null)
      .where('revoked_at', 'is', null)
      .where('expires_at', '>', now)
      .execute(),
    db.selectFrom('sessions').select('refresh_family_id').where('id', '=', currentSessionId).executeTakeFirst(),
  ]);

  const familyIds = deviceRows.map((row) => row.family_id);
  const firstSeen = new Map<string, Date>();
  if (familyIds.length > 0) {
    const rows = await db
      .selectFrom('desktop_refresh_tokens')
      .select(['family_id', (eb) => eb.fn.min('created_at').as('first_created_at')])
      .where('family_id', 'in', familyIds)
      .groupBy('family_id')
      .execute();
    for (const row of rows) firstSeen.set(row.family_id, row.first_created_at);
  }

  const sessions: AccountSession[] = [
    ...webRows.map((row): AccountSession => ({
      id: row.id,
      kind: 'web',
      createdAt: row.created_at.toISOString(),
      lastSeenAt: row.last_seen_at.toISOString(),
      expiresAt: row.expires_at.toISOString(),
      userAgent: row.user_agent,
      isCurrent: row.id === currentSessionId,
    })),
    ...deviceRows.map((row): AccountSession => ({
      id: row.family_id,
      kind: 'desktop',
      createdAt: (firstSeen.get(row.family_id) ?? row.created_at).toISOString(),
      lastSeenAt: (row.last_used_at ?? row.created_at).toISOString(),
      expiresAt: row.expires_at.toISOString(),
      userAgent: row.device_name,
      isCurrent: current?.refresh_family_id === row.family_id,
    })),
  ];
  return sessions.sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt));
}

/**
 * Ends one of the user's own sessions. Returns the ids of the sessions that ended, or null when
 * the id is not an active session or device of this user (another user's included).
 */
export async function revokeAccountSession(
  db: Kysely<Database>,
  userId: string,
  id: string,
): Promise<string[] | null> {
  const now = new Date();
  const web = await db
    .updateTable('sessions')
    .set({ revoked_at: now })
    .where('id', '=', id)
    .where('user_id', '=', userId)
    .where('refresh_family_id', 'is', null)
    .where('revoked_at', 'is', null)
    .returning('id')
    .executeTakeFirst();
  if (web) return [web.id];

  const device = await db
    .selectFrom('desktop_refresh_tokens')
    .select('family_id')
    .where('family_id', '=', id)
    .where('user_id', '=', userId)
    .where('revoked_at', 'is', null)
    .executeTakeFirst();
  if (!device) return null;
  return revokeRefreshFamily(db, device.family_id, now);
}

/** Ends every session and every desktop device of the user. Returns the sessions that ended. */
export async function revokeAllAccountSessions(db: Kysely<Database>, userId: string): Promise<string[]> {
  const now = new Date();
  return db.transaction().execute(async (trx) => {
    // Serialize against concurrent desktop token rotation / auth-code exchange (which lock FOR SHARE).
    await trx.selectFrom('users').select('id').where('id', '=', userId).forNoKeyUpdate().executeTakeFirst();
    const revoked = await trx
      .updateTable('sessions')
      .set({ revoked_at: now })
      .where('user_id', '=', userId)
      .where('revoked_at', 'is', null)
      .returning('id')
      .execute();
    await trx
      .updateTable('desktop_refresh_tokens')
      .set({ revoked_at: now })
      .where('user_id', '=', userId)
      .where('revoked_at', 'is', null)
      .execute();
    await trx
      .updateTable('desktop_auth_codes')
      .set({ consumed_at: now })
      .where('user_id', '=', userId)
      .where('consumed_at', 'is', null)
      .execute();
    // A sign-in waiting on its second factor, or past it and not yet written, is refused.
    await trx.deleteFrom('totp_challenges').where('user_id', '=', userId).execute();
    return revoked.map((row) => row.id);
  });
}

/**
 * Ends every other session and desktop device of the user while keeping `currentSessionId` active.
 * Used when two-factor authentication is turned on or off, in the transaction that does so.
 */
export async function revokeOtherSessionsIn(
  trx: Transaction<Database>,
  userId: string,
  currentSessionId: string,
): Promise<string[]> {
  const now = new Date();
  await trx.selectFrom('users').select('id').where('id', '=', userId).forNoKeyUpdate().executeTakeFirst();
  const current = await trx
    .selectFrom('sessions')
    .select('refresh_family_id')
    .where('id', '=', currentSessionId)
    .where('user_id', '=', userId)
    .executeTakeFirst();
  const revoked = await trx
    .updateTable('sessions')
    .set({ revoked_at: now })
    .where('user_id', '=', userId)
    .where('id', '<>', currentSessionId)
    .where('revoked_at', 'is', null)
    .returning('id')
    .execute();
  let refreshQuery = trx
    .updateTable('desktop_refresh_tokens')
    .set({ revoked_at: now })
    .where('user_id', '=', userId)
    .where('revoked_at', 'is', null);
  if (current?.refresh_family_id) {
    refreshQuery = refreshQuery.where('family_id', '<>', current.refresh_family_id);
  }
  await refreshQuery.execute();
  await trx
    .updateTable('desktop_auth_codes')
    .set({ consumed_at: now })
    .where('user_id', '=', userId)
    .where('consumed_at', 'is', null)
    .execute();
  return revoked.map((row) => row.id);
}

/** `revokeOtherSessionsIn`, in a transaction of its own. */
export function revokeOtherAccountSessions(db: Kysely<Database>, userId: string, currentSessionId: string): Promise<string[]> {
  return db.transaction().execute((trx) => revokeOtherSessionsIn(trx, userId, currentSessionId));
}
