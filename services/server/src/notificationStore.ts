import { randomUUID } from 'node:crypto';
import { sql, type Kysely, type Transaction } from 'kysely';
import type { Logger } from 'pino';
import type { Database, UserNotificationKind } from './db.ts';
import { createNotification, type NotificationSink } from './notifications.ts';
import type { EmailTransport } from './smtpMailer.ts';

type Db = Kysely<Database> | Transaction<Database>;

/** Window in which rapid document uploads by the same actor in the same project coalesce into one notification. */
export const DOCUMENT_UPLOAD_GROUP_WINDOW_MS = 10 * 60 * 1000;

/** Default retention for read notifications before periodic pruning. */
export const READ_NOTIFICATION_RETENTION_DAYS = 90;

/**
 * Project-level activity kinds that are shown in-app only and must never trigger outbound emails
 * (to avoid flooding inboxes during batch uploads and routine project changes).
 */
export const PROJECT_ACTIVITY_NOTIFICATION_KINDS: ReadonlySet<UserNotificationKind> = new Set<UserNotificationKind>([
  'document_added',
  'revision_added',
  'derived_revision_issued',
  'sheet_match_confirmed',
  'scope_revision_added',
  'review_session_created',
  'review_session_updated',
  'review_session_closed',
  'review_session_reopened',
  'review_session_reviewer_finished',
  'member_joined',
  'member_removed',
  'member_role_changed',
  'process_updated',
]);

export interface NotificationRecipient {
  userId: string;
  email: string;
}

export interface NotificationDispatchDeps {
  sink?: NotificationSink;
  emailTransport?: EmailTransport;
  logger?: Logger;
}

export interface GroupedUpdateResult {
  payload: Record<string, unknown>;
  title: string;
  body: string;
  itemKind?: string | null;
  itemId?: string | null;
}

export interface RecordNotificationInput {
  projectId: string;
  scopeId?: string | null;
  laneId?: string | null;
  actorUserId?: string | null;
  kind: UserNotificationKind;
  itemKind?: string | null;
  itemId?: string | null;
  title: string;
  body: string;
  payload?: Record<string, unknown>;
  groupKey?: string | null;
  groupWindowMs?: number;
  mergeGrouped?: (existingPayload: Record<string, unknown>, nextCount: number) => GroupedUpdateResult;
}

export interface UserNotificationItem {
  id: string;
  projectId: string;
  projectName: string;
  scopeId: string | null;
  laneId: string | null;
  actorUserId: string | null;
  kind: UserNotificationKind;
  itemKind: string | null;
  itemId: string | null;
  title: string;
  body: string;
  payload: Record<string, unknown>;
  groupCount: number;
  readAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ListUserNotificationsResult {
  notifications: UserNotificationItem[];
  unreadCount: number;
  hasMore: boolean;
  nextCursor: string | null;
}

export interface NotificationCursor {
  createdAt: Date;
  id: string;
}

/** Encodes a keyset pagination cursor for `(created_at DESC, id DESC)`. */
export function encodeNotificationCursor(createdAt: Date, id: string): string {
  return `${createdAt.toISOString()}|${id}`;
}

/** Parses a cursor produced by `encodeNotificationCursor`, or returns `null` if invalid. */
export function parseNotificationCursor(raw: string): NotificationCursor | null {
  const sep = raw.indexOf('|');
  if (sep <= 0 || sep === raw.length - 1) return null;
  const iso = raw.slice(0, sep);
  const id = raw.slice(sep + 1);
  if (!id || id.length > 128 || id.includes('|')) return null;
  const createdAt = new Date(iso);
  if (Number.isNaN(createdAt.getTime())) return null;
  return { createdAt, id };
}

function dedupeRecipients(recipients: readonly NotificationRecipient[]): NotificationRecipient[] {
  const unique = new Map<string, NotificationRecipient>();
  for (const r of recipients) {
    if (!unique.has(r.userId)) {
      unique.set(r.userId, r);
    }
  }
  return [...unique.values()];
}

function normalizePayload(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  return {};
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
  const deduped = dedupeRecipients(recipients);
  const payload = options.payload ?? {};

  if (options.groupKey) {
    return upsertGroupedNotificationsInTx(trx, deduped, options, now);
  }

  await trx
    .insertInto('user_notifications')
    .values(
      deduped.map((recipient) => ({
        id: randomUUID(),
        recipient_user_id: recipient.userId,
        project_id: options.projectId,
        scope_id: options.scopeId ?? null,
        lane_id: options.laneId ?? null,
        actor_user_id: options.actorUserId ?? null,
        kind: options.kind,
        item_kind: options.itemKind ?? null,
        item_id: options.itemId ?? null,
        title: options.title,
        body: options.body,
        payload_json: sql`${JSON.stringify(payload)}::jsonb`,
        group_key: null,
        group_count: 1,
        read_at: null,
        created_at: now,
        updated_at: now,
      })),
    )
    .execute();

  return deduped;
}

/**
 * Coalesces grouped notifications (such as rapid uploads by the same person to the same project)
 * safely under concurrency using a transaction-scoped advisory lock.
 *
 * Only an existing UNREAD notification within `groupWindowMs` is updated; a notification the
 * recipient has already read is never silently modified (a new unread row is inserted instead).
 */
async function upsertGroupedNotificationsInTx(
  trx: Transaction<Database>,
  deduped: readonly NotificationRecipient[],
  options: RecordNotificationInput,
  now: Date,
): Promise<NotificationRecipient[]> {
  const groupKey = options.groupKey!;
  const windowMs = options.groupWindowMs ?? DOCUMENT_UPLOAD_GROUP_WINDOW_MS;
  const cutoff = new Date(now.getTime() - windowMs);
  const basePayload = options.payload ?? {};

  // Serialize concurrent completions for the same (project, groupKey) so two simultaneous uploads
  // never race to insert two separate grouped rows for the same recipient.
  await sql`SELECT pg_advisory_xact_lock(hashtext(${options.projectId}), hashtext(${groupKey}))`.execute(trx);

  for (const recipient of deduped) {
    const existing = await trx
      .selectFrom('user_notifications')
      .select(['id', 'group_count', 'payload_json'])
      .where('recipient_user_id', '=', recipient.userId)
      .where('project_id', '=', options.projectId)
      .where('group_key', '=', groupKey)
      .where('read_at', 'is', null)
      .where('updated_at', '>=', cutoff)
      .orderBy('updated_at', 'desc')
      .orderBy('id', 'desc')
      .limit(1)
      .forUpdate()
      .executeTakeFirst();

    if (existing) {
      const nextCount = existing.group_count + 1;
      const existingPayload = normalizePayload(existing.payload_json);
      const merged: GroupedUpdateResult = options.mergeGrouped
        ? options.mergeGrouped(existingPayload, nextCount)
        : {
            payload: { ...existingPayload, ...basePayload, count: nextCount },
            title: options.title,
            body: options.body,
            itemKind: options.itemKind ?? null,
            itemId: null,
          };

      await trx
        .updateTable('user_notifications')
        .set({
          group_count: nextCount,
          payload_json: sql`${JSON.stringify(merged.payload)}::jsonb`,
          title: merged.title,
          body: merged.body,
          item_kind: merged.itemKind === undefined ? (options.itemKind ?? null) : merged.itemKind,
          item_id: merged.itemId === undefined ? null : merged.itemId,
          created_at: now,
          updated_at: now,
        })
        .where('id', '=', existing.id)
        .execute();
    } else {
      await trx
        .insertInto('user_notifications')
        .values({
          id: randomUUID(),
          recipient_user_id: recipient.userId,
          project_id: options.projectId,
          scope_id: options.scopeId ?? null,
          lane_id: options.laneId ?? null,
          actor_user_id: options.actorUserId ?? null,
          kind: options.kind,
          item_kind: options.itemKind ?? null,
          item_id: options.itemId ?? null,
          title: options.title,
          body: options.body,
          payload_json: sql`${JSON.stringify(basePayload)}::jsonb`,
          group_key: groupKey,
          group_count: 1,
          read_at: null,
          created_at: now,
          updated_at: now,
        })
        .execute();
    }
  }

  return [...deduped];
}

/**
 * Runs a notification-only block (recipient lookup, name lookups, and insert/upsert) inside a
 * PostgreSQL SAVEPOINT:
 * - If the outer transaction fails and rolls back, the notification rows roll back with it.
 * - If anything inside the notification block fails, only the savepoint rolls back and the outer
 *   mutation (upload, session change, etc.) is never lost.
 */
export async function runNotificationInSavepoint<T>(
  trx: Transaction<Database>,
  logger: Logger | undefined,
  fn: () => Promise<T>,
): Promise<T | null> {
  const sp = `sp_notif_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  await sql.raw(`SAVEPOINT ${sp}`).execute(trx);
  try {
    const result = await fn();
    await sql.raw(`RELEASE SAVEPOINT ${sp}`).execute(trx);
    return result;
  } catch (err) {
    try {
      await sql.raw(`ROLLBACK TO SAVEPOINT ${sp}`).execute(trx);
      await sql.raw(`RELEASE SAVEPOINT ${sp}`).execute(trx);
    } catch {
      // If the transaction itself is already aborted (e.g. lost connection), let caller handle it.
    }
    logger?.warn({ err }, 'Failed to persist project notification');
    return null;
  }
}

/**
 * Persists notifications inside an existing transaction using a PostgreSQL SAVEPOINT.
 */
export async function insertUserNotificationsSafelyInTx(
  trx: Transaction<Database>,
  recipients: readonly NotificationRecipient[],
  options: RecordNotificationInput,
  now: Date = new Date(),
  logger?: Logger,
): Promise<NotificationRecipient[]> {
  if (recipients.length === 0) return [];
  const written = await runNotificationInSavepoint(trx, logger, () =>
    insertUserNotificationsInTx(trx, recipients, options, now),
  );
  return written ?? [];
}

/**
 * Forwards already-persisted notifications to optional `NotificationSink` and `EmailTransport`
 * channels. Strictly best-effort so external channel errors never fail the caller.
 * Project-level activity kinds never send email.
 */
export async function dispatchNotificationChannels(
  recipients: readonly NotificationRecipient[],
  options: RecordNotificationInput,
  deps: NotificationDispatchDeps = {},
  now: Date = new Date(),
): Promise<void> {
  const shouldEmail = Boolean(deps.emailTransport) && !PROJECT_ACTIVITY_NOTIFICATION_KINDS.has(options.kind);
  if (recipients.length === 0 || (!deps.sink && !shouldEmail)) return;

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

    if (shouldEmail && deps.emailTransport && recipient.email) {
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

  const deduped = dedupeRecipients(recipients);
  const payload = options.payload ?? {};

  for (const recipient of deduped) {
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
            actor_user_id: options.actorUserId ?? null,
            kind: options.kind,
            item_kind: options.itemKind ?? null,
            item_id: options.itemId ?? null,
            title: options.title,
            body: options.body,
            payload_json: sql`${JSON.stringify(payload)}::jsonb`,
            group_key: options.groupKey ?? null,
            group_count: 1,
            read_at: null,
            created_at: now,
            updated_at: now,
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
 * SQL predicate checking whether `project_members` may see a document given restricted `document_sets`.
 * If the document does not belong to any restricted document set in the project, all active members
 * can see it. Otherwise, the member must belong to at least one document set containing the document
 * (unrestricted, or restricted with a matching user/party/group/lane entry in `document_set_members`).
 */
function documentVisibleToMemberClause(docIdExpr: ReturnType<typeof sql>) {
  return sql<boolean>`(
    NOT EXISTS (
      SELECT 1
      FROM document_set_documents dsd
      JOIN document_sets ds ON ds.id = dsd.document_set_id
      WHERE dsd.document_id = ${docIdExpr}
        AND ds.project_id = project_members.project_id
        AND ds.members_restricted = TRUE
    )
    OR EXISTS (
      SELECT 1
      FROM document_set_documents dsd
      JOIN document_sets ds ON ds.id = dsd.document_set_id
      WHERE dsd.document_id = ${docIdExpr}
        AND ds.project_id = project_members.project_id
        AND (
          NOT ds.members_restricted
          OR EXISTS (
            SELECT 1
            FROM document_set_members dsm
            WHERE dsm.document_set_id = ds.id
              AND (
                (dsm.subject_kind = 'user' AND dsm.subject_id = project_members.user_id)
                OR (
                  dsm.subject_kind = 'party'
                  AND project_members.party_id IS NOT NULL
                  AND dsm.subject_id = project_members.party_id
                )
                OR (
                  dsm.subject_kind = 'group'
                  AND EXISTS (
                    SELECT 1
                    FROM group_members gm
                    JOIN groups g ON g.id = gm.group_id
                    WHERE gm.group_id = dsm.subject_id
                      AND gm.user_id = project_members.user_id
                      AND g.project_id = project_members.project_id
                  )
                )
                OR (
                  dsm.subject_kind = 'lane'
                  AND EXISTS (
                    SELECT 1
                    FROM lane_members lm
                    JOIN lanes l ON l.id = lm.lane_id
                    WHERE lm.lane_id = dsm.subject_id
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
                            FROM group_members gm2
                            JOIN groups g2 ON g2.id = gm2.group_id
                            WHERE gm2.group_id = lm.subject_id
                              AND gm2.user_id = project_members.user_id
                              AND g2.project_id = project_members.project_id
                          )
                        )
                      )
                  )
                )
              )
          )
        )
    )
  )`;
}

/**
 * SQL predicate checking whether `project_members` may see a scope given its optional `document_set_id`.
 */
function scopeDocumentSetVisibleToMemberClause(scopeIdExpr: ReturnType<typeof sql>) {
  return sql<boolean>`(
    NOT EXISTS (
      SELECT 1
      FROM scopes sc
      JOIN document_sets ds ON ds.id = sc.document_set_id
      WHERE sc.id = ${scopeIdExpr}
        AND sc.project_id = project_members.project_id
        AND ds.members_restricted = TRUE
    )
    OR EXISTS (
      SELECT 1
      FROM scopes sc
      JOIN document_sets ds ON ds.id = sc.document_set_id
      JOIN document_set_members dsm ON dsm.document_set_id = ds.id
      WHERE sc.id = ${scopeIdExpr}
        AND sc.project_id = project_members.project_id
        AND (
          (dsm.subject_kind = 'user' AND dsm.subject_id = project_members.user_id)
          OR (
            dsm.subject_kind = 'party'
            AND project_members.party_id IS NOT NULL
            AND dsm.subject_id = project_members.party_id
          )
          OR (
            dsm.subject_kind = 'group'
            AND EXISTS (
              SELECT 1
              FROM group_members gm
              JOIN groups g ON g.id = gm.group_id
              WHERE gm.group_id = dsm.subject_id
                AND gm.user_id = project_members.user_id
                AND g.project_id = project_members.project_id
            )
          )
          OR (
            dsm.subject_kind = 'lane'
            AND EXISTS (
              SELECT 1
              FROM lane_members lm
              JOIN lanes l ON l.id = lm.lane_id
              WHERE lm.lane_id = dsm.subject_id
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
                      FROM group_members gm2
                      JOIN groups g2 ON g2.id = gm2.group_id
                      WHERE gm2.group_id = lm.subject_id
                        AND gm2.user_id = project_members.user_id
                        AND g2.project_id = project_members.project_id
                    )
                  )
                )
            )
          )
        )
    )
  )`;
}

/**
 * SQL predicate checking whether `project_members` is on a side of a scope that is a session. A session
 * may have only some of the project's sides, and what happens in it is for the people on those. A scope
 * that is not a session passes.
 */
function sessionSidesIncludeMemberClause(scopeIdExpr: ReturnType<typeof sql>) {
  return sql<boolean>`(
    NOT EXISTS (
      SELECT 1
      FROM scopes sc
      WHERE sc.id = ${scopeIdExpr}
        AND sc.project_id = project_members.project_id
        AND sc.kind = 'session'
    )
    OR EXISTS (
      SELECT 1
      FROM lanes l
      JOIN lane_members lm ON lm.lane_id = l.id
      WHERE l.scope_id = ${scopeIdExpr}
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
    )
  )`;
}

/**
 * Loads all active, non-disabled members of `projectId` who are eligible to receive a
 * project-level notification, excluding specified users (such as the actor and anyone already
 * receiving a personal notification for the same event), respecting restricted `document_sets` and,
 * for something in a session, the sides that session has.
 */
export async function loadActiveProjectRecipients(
  db: Db,
  projectId: string,
  options: {
    excludeUserIds?: readonly string[];
    documentId?: string | null;
    scopeId?: string | null;
  } = {},
): Promise<NotificationRecipient[]> {
  const excluded = [...new Set((options.excludeUserIds ?? []).filter(Boolean))];
  let query = db
    .selectFrom('project_members')
    .innerJoin('users', 'users.id', 'project_members.user_id')
    .select(['users.id as user_id', 'users.email as email'])
    .where('project_members.project_id', '=', projectId)
    .where('project_members.state', '=', 'active')
    .where('users.disabled_at', 'is', null);

  if (excluded.length > 0) {
    query = query.where('project_members.user_id', 'not in', excluded);
  }
  if (options.documentId) {
    query = query.where(documentVisibleToMemberClause(sql`${options.documentId}`));
  }
  if (options.scopeId) {
    query = query.where(scopeDocumentSetVisibleToMemberClause(sql`${options.scopeId}`));
    query = query.where(sessionSidesIncludeMemberClause(sql`${options.scopeId}`));
  }

  const rows = await query.orderBy('users.id', 'asc').execute();
  return rows.map((row) => ({ userId: row.user_id, email: row.email }));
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
 * - When `user_notifications.item_kind = 'document'` and `item_id IS NOT NULL`, user must still
 *   be allowed to see that document under any restricted `document_sets`.
 * - When `user_notifications.scope_id IS NOT NULL`, user must still be allowed to see that scope's
 *   `document_set_id` if restricted, and be on one of its sides if it is a session.
 * - An archived project's notifications are left out.
 */
function activeNotificationVisibilityClause() {
  const laneClause = sql<boolean>`(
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

  const docClause = sql<boolean>`(
    user_notifications.item_kind IS DISTINCT FROM 'document'
    OR user_notifications.item_id IS NULL
    OR ${documentVisibleToMemberClause(sql`user_notifications.item_id`)}
  )`;

  const scopeClause = sql<boolean>`(
    user_notifications.scope_id IS NULL
    OR (
      ${scopeDocumentSetVisibleToMemberClause(sql`user_notifications.scope_id`)}
      AND ${sessionSidesIncludeMemberClause(sql`user_notifications.scope_id`)}
    )
  )`;

  const projectClause = sql<boolean>`EXISTS (
    SELECT 1 FROM projects p WHERE p.id = user_notifications.project_id AND p.archived_at IS NULL
  )`;

  return sql<boolean>`(${laneClause} AND ${docClause} AND ${scopeClause} AND ${projectClause})`;
}

/**
 * Lists notifications for `userId`, re-checking active project, lane, and document-set membership
 * on every read so removing someone from a project, lane or document set immediately hides
 * notifications from that scope.
 */
export async function listUserNotifications(
  db: Kysely<Database>,
  userId: string,
  options: { unreadOnly?: boolean; limit?: number; before?: NotificationCursor } = {},
): Promise<ListUserNotificationsResult> {
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 100);
  const visibilityClause = activeNotificationVisibilityClause();

  let listQuery = db
    .selectFrom('user_notifications')
    .innerJoin('users', 'users.id', 'user_notifications.recipient_user_id')
    .innerJoin('projects', 'projects.id', 'user_notifications.project_id')
    .innerJoin('project_members', (join) =>
      join
        .onRef('project_members.project_id', '=', 'user_notifications.project_id')
        .onRef('project_members.user_id', '=', 'user_notifications.recipient_user_id'),
    )
    .select([
      'user_notifications.id as id',
      'user_notifications.project_id as project_id',
      'projects.name as project_name',
      'user_notifications.scope_id as scope_id',
      'user_notifications.lane_id as lane_id',
      'user_notifications.actor_user_id as actor_user_id',
      'user_notifications.kind as kind',
      'user_notifications.item_kind as item_kind',
      'user_notifications.item_id as item_id',
      'user_notifications.title as title',
      'user_notifications.body as body',
      'user_notifications.payload_json as payload_json',
      'user_notifications.group_count as group_count',
      'user_notifications.read_at as read_at',
      'user_notifications.created_at as created_at',
      'user_notifications.updated_at as updated_at',
    ])
    .where('user_notifications.recipient_user_id', '=', userId)
    .where('users.disabled_at', 'is', null)
    .where('project_members.state', '=', 'active')
    .where(visibilityClause);

  if (options.unreadOnly) {
    listQuery = listQuery.where('user_notifications.read_at', 'is', null);
  }
  if (options.before) {
    listQuery = listQuery.where(
      sql<boolean>`(user_notifications.created_at, user_notifications.id) < (${options.before.createdAt}, ${options.before.id})`,
    );
  }

  const [rows, countRow] = await Promise.all([
    listQuery
      .orderBy('user_notifications.created_at', 'desc')
      .orderBy('user_notifications.id', 'desc')
      .limit(limit + 1)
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
      .where(visibilityClause)
      .executeTakeFirst(),
  ]);

  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const lastRow = pageRows[pageRows.length - 1];
  const nextCursor = hasMore && lastRow ? encodeNotificationCursor(lastRow.created_at, lastRow.id) : null;

  return {
    notifications: pageRows.map((row) => ({
      id: row.id,
      projectId: row.project_id,
      projectName: row.project_name,
      scopeId: row.scope_id,
      laneId: row.lane_id,
      actorUserId: row.actor_user_id,
      kind: row.kind,
      itemKind: row.item_kind,
      itemId: row.item_id,
      title: row.title,
      body: row.body,
      payload: normalizePayload(row.payload_json),
      groupCount: row.group_count,
      readAt: row.read_at ? row.read_at.toISOString() : null,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
    })),
    unreadCount: Number(countRow?.count ?? 0),
    hasMore,
    nextCursor,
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

/**
 * Deletes read notifications older than `retentionDays` so `user_notifications` does not grow
 * without bound. Unread notifications are never deleted by this rule.
 */
export async function pruneOldReadNotifications(
  db: Kysely<Database>,
  retentionDays: number = READ_NOTIFICATION_RETENTION_DAYS,
  now: Date = new Date(),
): Promise<number> {
  const days = Math.max(1, Math.trunc(retentionDays));
  const cutoff = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
  const deleted = await db
    .deleteFrom('user_notifications')
    .where('read_at', 'is not', null)
    .where('read_at', '<', cutoff)
    .executeTakeFirst();
  return Number(deleted.numDeletedRows ?? 0);
}
