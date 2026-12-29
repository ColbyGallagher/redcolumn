import { randomUUID } from 'node:crypto';
import { sql, type Kysely, type Transaction } from 'kysely';
import type { Logger } from 'pino';
import type { Database, UserNotificationKind } from './db.ts';
import { createNotification, type NotificationSink } from './notifications.ts';
import type { EmailTransport } from './smtpMailer.ts';

type Db = Kysely<Database> | Transaction<Database>;

export interface NotificationRecipient {
  userId: string;
  email: string;
}

export interface NotificationDispatchDeps {
  sink?: NotificationSink;
  emailTransport?: EmailTransport;
  logger?: Logger;
}

export interface RecordNotificationInput {
  projectId: string;
  scopeId?: string | null;
  laneId?: string | null;
  kind: UserNotificationKind;
  itemKind?: string | null;
  itemId?: string | null;
  title: string;
  body: string;
}

export interface UserNotificationItem {
  id: string;
  projectId: string;
  scopeId: string | null;
  laneId: string | null;
  kind: UserNotificationKind;
  itemKind: string | null;
  itemId: string | null;
  title: string;
  body: string;
  readAt: string | null;
  createdAt: string;
}

export interface ListUserNotificationsResult {
  notifications: UserNotificationItem[];
  unreadCount: number;
}

/**
 * Persists in-app notification rows inside an existing database transaction.
 * Errors propagate so the caller's transaction rolls back if any notification cannot be written.
 */
export async function insertUserNotificationsInTx(
  trx: Transaction<Database>,
  recipients: readonly NotificationRecipient[],
  options: RecordNotificationInput,
  now: Date = new Date(),
): Promise<NotificationRecipient[]> {
  if (recipients.length === 0) return [];

  const uniqueRecipients = new Map<string, NotificationRecipient>();
  for (const r of recipients) {
    if (!uniqueRecipients.has(r.userId)) {
      uniqueRecipients.set(r.userId, r);
    }
  }
  const deduped = [...uniqueRecipients.values()];

  await trx
    .insertInto('user_notifications')
    .values(
      deduped.map((recipient) => ({
        id: randomUUID(),
        recipient_user_id: recipient.userId,
        project_id: options.projectId,
        scope_id: options.scopeId ?? null,
        lane_id: options.laneId ?? null,
        kind: options.kind,
        item_kind: options.itemKind ?? null,
        item_id: options.itemId ?? null,
        title: options.title,
        body: options.body,
        read_at: null,
        created_at: now,
      })),
    )
    .execute();

  return deduped;
}

/**
 * Forwards already-persisted notifications to optional `NotificationSink` and `EmailTransport`
 * channels. Strictly best-effort so external channel errors never fail the caller.
 */
export async function dispatchNotificationChannels(
  recipients: readonly NotificationRecipient[],
  options: RecordNotificationInput,
  deps: NotificationDispatchDeps = {},
  now: Date = new Date(),
): Promise<void> {
  if (recipients.length === 0 || (!deps.sink && !deps.emailTransport)) return;

  for (const recipient of recipients) {
    if (deps.sink) {
      try {
        await deps.sink.send(
          createNotification(
            {
              kind: options.kind,
              projectId: options.projectId,
              scopeId: options.scopeId ?? '',
              recipientUserId: recipient.userId,
              recipientEmail: recipient.email,
              subject: options.title,
              body: options.body,
            },
            () => now.getTime(),
          ),
        );
      } catch (err) {
        deps.logger?.warn({ err, recipientUserId: recipient.userId, kind: options.kind }, 'Notification sink failed');
      }
    }

    if (deps.emailTransport && recipient.email) {
      try {
        await deps.emailTransport.send({
          to: recipient.email,
          subject: options.title,
          text: options.body,
        });
      } catch (err) {
        deps.logger?.warn({ err, recipientUserId: recipient.userId, kind: options.kind }, 'Email notification delivery failed');
      }
    }
  }
}

/**
 * Persists in-app notification rows and forwards them to optional `NotificationSink` and
 * `EmailTransport` channels.
 *
 * Strictly best-effort: every recipient and channel is isolated in try/catch so a notification or
 * SMTP failure can NEVER break the triggering workflow mutation.
 */
export async function recordAndDispatchNotifications(
  db: Kysely<Database> | undefined,
  recipients: readonly NotificationRecipient[],
  options: RecordNotificationInput,
  deps: NotificationDispatchDeps = {},
): Promise<void> {
  if (recipients.length === 0) return;

  const uniqueRecipients = new Map<string, NotificationRecipient>();
  for (const r of recipients) {
    if (!uniqueRecipients.has(r.userId)) {
      uniqueRecipients.set(r.userId, r);
    }
  }

  for (const recipient of uniqueRecipients.values()) {
    const id = randomUUID();
    const now = new Date();

    if (db) {
      try {
        await db
          .insertInto('user_notifications')
          .values({
            id,
            recipient_user_id: recipient.userId,
            project_id: options.projectId,
            scope_id: options.scopeId ?? null,
            lane_id: options.laneId ?? null,
            kind: options.kind,
            item_kind: options.itemKind ?? null,
            item_id: options.itemId ?? null,
            title: options.title,
            body: options.body,
            read_at: null,
            created_at: now,
          })
          .execute();
      } catch (err) {
        deps.logger?.warn({ err, recipientUserId: recipient.userId, kind: options.kind }, 'Failed to persist user notification');
      }
    }

    if (deps.sink) {
      try {
        await deps.sink.send(
          createNotification(
            {
              kind: options.kind,
              projectId: options.projectId,
              scopeId: options.scopeId ?? '',
              recipientUserId: recipient.userId,
              recipientEmail: recipient.email,
              subject: options.title,
              body: options.body,
            },
            () => now.getTime(),
          ),
        );
      } catch (err) {
        deps.logger?.warn({ err, recipientUserId: recipient.userId, kind: options.kind }, 'Notification sink failed');
      }
    }

    if (deps.emailTransport && recipient.email) {
      try {
        await deps.emailTransport.send({
          to: recipient.email,
          subject: options.title,
          text: options.body,
        });
      } catch (err) {
        deps.logger?.warn({ err, recipientUserId: recipient.userId, kind: options.kind }, 'Email notification delivery failed');
      }
    }
  }
}

/**
 * Loads one active, non-disabled project member who is STILL a member of `laneId`
 * (directly via `user`, via `party`, or via a project-scoped `group`).
 * Returns `null` if the user is removed from the lane or project, disabled, or the lane
 * does not belong to `projectId`.
 */
export async function loadActiveLaneRecipient(
  db: Db,
  projectId: string,
  laneId: string,
  userId: string,
): Promise<NotificationRecipient | null> {
  const row = await db
    .selectFrom('project_members')
    .innerJoin('users', 'users.id', 'project_members.user_id')
    .select(['users.id as user_id', 'users.email as email'])
    .where('project_members.project_id', '=', projectId)
    .where('project_members.user_id', '=', userId)
    .where('project_members.state', '=', 'active')
    .where('users.disabled_at', 'is', null)
    .where(sql<boolean>`EXISTS (
      SELECT 1
      FROM lane_members lm
      JOIN lanes l ON l.id = lm.lane_id
      WHERE lm.lane_id = ${laneId}
        AND l.project_id = project_members.project_id
        AND (
          (lm.subject_kind = 'user' AND lm.subject_id = project_members.user_id)
          OR (
            lm.subject_kind = 'party'
            AND project_members.party_id IS NOT NULL
            AND lm.subject_id = project_members.party_id
          )
          OR (
            lm.subject_kind = 'group'
            AND EXISTS (
              SELECT 1
              FROM group_members gm
              JOIN groups g ON g.id = gm.group_id
              WHERE gm.group_id = lm.subject_id
                AND gm.user_id = project_members.user_id
                AND g.project_id = project_members.project_id
            )
          )
        )
    )`)
    .executeTakeFirst();
  return row ? { userId: row.user_id, email: row.email } : null;
}

/**
 * SQL fragment enforcing immediate revocation on read:
 * - User must be enabled (`users.disabled_at IS NULL`)
 * - User must be an active member of `user_notifications.project_id`
 * - When `user_notifications.lane_id IS NOT NULL`, user must still belong to that lane via
 *   direct `user`, `party`, or project-scoped `group` membership.
 */
function activeLaneMembershipClause() {
  return sql<boolean>`(
    user_notifications.lane_id IS NULL
    OR EXISTS (
      SELECT 1
      FROM lane_members lm
      WHERE lm.lane_id = user_notifications.lane_id
        AND (
          (lm.subject_kind = 'user' AND lm.subject_id = project_members.user_id)
          OR (
            lm.subject_kind = 'party'
            AND project_members.party_id IS NOT NULL
            AND lm.subject_id = project_members.party_id
          )
          OR (
            lm.subject_kind = 'group'
            AND EXISTS (
              SELECT 1
              FROM group_members gm
              JOIN groups g ON g.id = gm.group_id
              WHERE gm.group_id = lm.subject_id
                AND gm.user_id = project_members.user_id
                AND g.project_id = project_members.project_id
            )
          )
        )
    )
  )`;
}

/**
 * Lists notifications for `userId`, re-checking active project and lane membership on every read
 * so removing someone from a project or lane immediately hides notifications from that scope.
 */
export async function listUserNotifications(
  db: Kysely<Database>,
  userId: string,
  options: { unreadOnly?: boolean; limit?: number } = {},
): Promise<ListUserNotificationsResult> {
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 100);
  const laneClause = activeLaneMembershipClause();

  let listQuery = db
    .selectFrom('user_notifications')
    .innerJoin('users', 'users.id', 'user_notifications.recipient_user_id')
    .innerJoin('project_members', (join) =>
      join
        .onRef('project_members.project_id', '=', 'user_notifications.project_id')
        .onRef('project_members.user_id', '=', 'user_notifications.recipient_user_id'),
    )
    .select([
      'user_notifications.id as id',
      'user_notifications.project_id as project_id',
      'user_notifications.scope_id as scope_id',
      'user_notifications.lane_id as lane_id',
      'user_notifications.kind as kind',
      'user_notifications.item_kind as item_kind',
      'user_notifications.item_id as item_id',
      'user_notifications.title as title',
      'user_notifications.body as body',
      'user_notifications.read_at as read_at',
      'user_notifications.created_at as created_at',
    ])
    .where('user_notifications.recipient_user_id', '=', userId)
    .where('users.disabled_at', 'is', null)
    .where('project_members.state', '=', 'active')
    .where(laneClause);

  if (options.unreadOnly) {
    listQuery = listQuery.where('user_notifications.read_at', 'is', null);
  }

  const [rows, countRow] = await Promise.all([
    listQuery
      .orderBy('user_notifications.created_at', 'desc')
      .orderBy('user_notifications.id', 'desc')
      .limit(limit)
      .execute(),
    db
      .selectFrom('user_notifications')
      .innerJoin('users', 'users.id', 'user_notifications.recipient_user_id')
      .innerJoin('project_members', (join) =>
        join
          .onRef('project_members.project_id', '=', 'user_notifications.project_id')
          .onRef('project_members.user_id', '=', 'user_notifications.recipient_user_id'),
      )
      .select(sql<number>`COUNT(*)::int`.as('count'))
      .where('user_notifications.recipient_user_id', '=', userId)
      .where('users.disabled_at', 'is', null)
      .where('project_members.state', '=', 'active')
      .where('user_notifications.read_at', 'is', null)
      .where(laneClause)
      .executeTakeFirst(),
  ]);

  return {
    notifications: rows.map((row) => ({
      id: row.id,
      projectId: row.project_id,
      scopeId: row.scope_id,
      laneId: row.lane_id,
      kind: row.kind,
      itemKind: row.item_kind,
      itemId: row.item_id,
      title: row.title,
      body: row.body,
      readAt: row.read_at ? row.read_at.toISOString() : null,
      createdAt: row.created_at.toISOString(),
    })),
    unreadCount: Number(countRow?.count ?? 0),
  };
}

/**
 * Marks one notification read, strictly scoped to `recipient_user_id = userId`.
 * Returns `false` if the notification does not exist or belongs to another user.
 */
export async function markNotificationRead(
  db: Kysely<Database>,
  userId: string,
  notificationId: string,
): Promise<boolean> {
  const now = new Date();
  const updated = await db
    .updateTable('user_notifications')
    .set({ read_at: sql`COALESCE(read_at, ${now})` })
    .where('id', '=', notificationId)
    .where('recipient_user_id', '=', userId)
    .returning('id')
    .executeTakeFirst();
  return updated !== undefined;
}

/** Marks all unread notifications for `userId` as read. */
export async function markAllNotificationsRead(db: Kysely<Database>, userId: string): Promise<number> {
  const now = new Date();
  const updated = await db
    .updateTable('user_notifications')
    .set({ read_at: now })
    .where('recipient_user_id', '=', userId)
    .where('read_at', 'is', null)
    .returning('id')
    .execute();
  return updated.length;
}
