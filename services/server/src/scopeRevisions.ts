import { randomUUID } from 'node:crypto';
import type { AnyOperation } from '@nb/ops';
import { sql, type Kysely, type Transaction } from 'kysely';
import type { Broadcaster, StreamEvent } from './broadcaster.ts';
import type { Database } from './db.ts';
import {
  dispatchNotificationChannels,
  insertUserNotificationsInTx,
  loadActiveProjectRecipients,
  runNotificationInSavepoint,
  type NotificationDispatchDeps,
  type NotificationRecipient,
  type RecordNotificationInput,
} from './notificationStore.ts';
import { callerOf } from './processStore.ts';
import { lockProject } from './projectLock.ts';
import { buildScopeRevisionAddedNotification } from './projectNotifications.ts';
import type { ProjectRole } from './schema.ts';
import { planAddRevision, scopeDocumentRevisions, type AddBlocker, type ScopeCandidateRevision } from './scopeRevisionRules.ts';
import { retryTransient } from './txRetry.ts';

/*
 * The revisions a review or session includes, and adding a newer one to it.
 *
 * Whoever is on one of the scope's sides may read them, as may a project admin; for anyone else the
 * scope is not found. Only a project admin may add one, while a session is open. Adding writes
 * `scope_revisions` rows and an audit event, and nothing else: no markup, placement or access row
 * changes. There is no way to take a revision out again, because comments and status changes may
 * already refer to it.
 */

type Db = Kysely<Database> | Transaction<Database>;

/** The project roles that may change which revisions a review or session includes. */
export const REVISION_MANAGER_ROLES: ReadonlySet<ProjectRole> = new Set<ProjectRole>(['project_admin']);

export interface ScopeRevisionsView {
  scopeId: string;
  kind: 'review' | 'session';
  /** Whether the reader may add a revision now. */
  canAdd: boolean;
  documents: {
    id: string;
    number: string;
    title: string;
    included: { id: string; label: string }[];
    newer: { id: string; label: string; blocker: AddBlocker | null }[];
  }[];
}

export interface ScopeRevisionError {
  ok: false;
  status: 403 | 404 | 409;
  code: 'not_found' | 'forbidden' | 'session_not_open' | 'revision_not_found' | AddBlocker | 'revision_not_newer';
}

const NOT_FOUND: ScopeRevisionError = { ok: false, status: 404, code: 'not_found' };

interface Reader {
  scope: { id: string; kind: 'review' | 'session'; open: boolean; documentSetId: string | null; createdAt: number };
  manages: boolean;
}

/** The scope as `userId` may use it, or null when it is not theirs to know about. */
async function scopeReader(db: Transaction<Database>, projectId: string, scopeId: string, userId: string): Promise<Reader | null> {
  const caller = await callerOf(db, projectId, userId);
  if (!caller) return null;
  const scope = await db
    .selectFrom('scopes')
    .select(['id', 'kind', 'session_state', 'document_set_id', 'created_at'])
    .where('id', '=', scopeId)
    .where('project_id', '=', projectId)
    .executeTakeFirst();
  if (!scope) return null;
  const manages = REVISION_MANAGER_ROLES.has(caller.role);
  if (!manages) {
    // The same function row-level security uses to say which sides a person is on.
    await sql`SELECT set_config('app.user_id', ${userId}, true)`.execute(db);
    const side = await sql`SELECT 1 FROM app_user_lanes() m JOIN lanes l ON l.id = m.lane_id WHERE l.scope_id = ${scopeId} LIMIT 1`.execute(db);
    if (!side.rows.length) return null;
  }
  return {
    scope: {
      id: scope.id,
      kind: scope.kind,
      open: scope.session_state === null || scope.session_state === 'open',
      documentSetId: scope.document_set_id,
      createdAt: scope.created_at.getTime(),
    },
    manages,
  };
}

/** The project's documents that are the scope's: all of them, unless it is limited to a document set. */
function scopeDocuments(db: Db, projectId: string, documentSetId: string | null) {
  let query = db.selectFrom('documents').where('documents.project_id', '=', projectId);
  if (documentSetId !== null) {
    query = query.where((eb) =>
      eb(
        'documents.id',
        'in',
        eb.selectFrom('document_set_documents').select('document_id').where('document_set_id', '=', documentSetId),
      ),
    );
  }
  return query;
}

async function candidateRevisions(db: Db, documentIds: readonly string[]): Promise<Map<string, ScopeCandidateRevision[]>> {
  const out = new Map<string, ScopeCandidateRevision[]>();
  if (!documentIds.length) return out;
  const rows = await db
    .selectFrom('revisions')
    .leftJoin('revision_sheet_matches', 'revision_sheet_matches.revision_id', 'revisions.id')
    .select([
      'revisions.id as id',
      'revisions.document_id as document_id',
      'revisions.label as label',
      'revisions.created_at as created_at',
      'revisions.processing_status as processing_status',
      'revision_sheet_matches.state as sheet_match',
      'revision_sheet_matches.confirmed_at as sheets_confirmed_at',
    ])
    .where('revisions.document_id', 'in', [...documentIds])
    .execute();
  for (const row of rows) {
    const list = out.get(row.document_id) ?? [];
    list.push({
      id: row.id,
      label: row.label,
      createdAt: row.created_at.getTime(),
      processingStatus: row.processing_status,
      sheetMatch: row.sheet_match ?? null,
      sheetsConfirmedAt: row.sheets_confirmed_at?.getTime() ?? null,
    });
    out.set(row.document_id, list);
  }
  return out;
}

async function namedRevisions(db: Db, scopeId: string): Promise<Set<string>> {
  const rows = await db.selectFrom('scope_revisions').select('revision_id').where('scope_id', '=', scopeId).execute();
  return new Set(rows.map((r) => r.revision_id));
}

export async function readScopeRevisions(
  db: Kysely<Database>,
  projectId: string,
  scopeId: string,
  userId: string,
): Promise<{ ok: true; view: ScopeRevisionsView } | ScopeRevisionError> {
  return db
    .transaction()
    .setIsolationLevel('repeatable read')
    .execute(async (trx) => {
      const reader = await scopeReader(trx, projectId, scopeId, userId);
      if (!reader) return NOT_FOUND;
      const documents = await scopeDocuments(trx, projectId, reader.scope.documentSetId)
        .select(['documents.id as id', 'documents.number as number', 'documents.title as title'])
        .orderBy('documents.number', 'asc')
        .orderBy('documents.id', 'asc')
        .execute();
      const revisions = await candidateRevisions(trx, documents.map((d) => d.id));
      const named = await namedRevisions(trx, scopeId);
      const short = (r: ScopeCandidateRevision) => ({ id: r.id, label: r.label });
      return {
        ok: true as const,
        view: {
          scopeId,
          kind: reader.scope.kind,
          canAdd: reader.manages && reader.scope.open,
          documents: documents.map((d) => {
            const found = scopeDocumentRevisions(revisions.get(d.id) ?? [], named, reader.scope.createdAt);
            return {
              ...d,
              included: found.included.map(short),
              newer: found.newer.map((n) => ({ ...short(n.revision), blocker: n.blocker })),
            };
          }),
        },
      };
    });
}

export interface AddScopeRevisionRequest {
  projectId: string;
  scopeId: string;
  revisionId: string;
  actorId: string;
  /** Woken once the change is committed. */
  broadcaster?: Broadcaster;
  notifications?: NotificationDispatchDeps;
}

/** Adds a newer revision to a review or session. Adding one it already includes changes nothing. */
export async function addScopeRevision(
  db: Kysely<Database>,
  request: AddScopeRevisionRequest,
): Promise<{ ok: true; added: boolean } | ScopeRevisionError> {
  const { projectId, scopeId, revisionId, actorId } = request;
  let appended: StreamEvent | null = null;
  let pendingNotif: { recipients: NotificationRecipient[]; input: RecordNotificationInput } | null = null;
  const now = new Date();
  const result = await retryTransient(() =>
    db.transaction().execute(async (trx): Promise<{ ok: true; added: boolean } | ScopeRevisionError> => {
      appended = null;
      pendingNotif = null;
      // One change at a time, by someone whose role cannot change under it.
      const project = await lockProject(trx, projectId);
      if (!project || project.archived_at !== null) return NOT_FOUND;
      const reader = await scopeReader(trx, projectId, scopeId, actorId);
      if (!reader) return NOT_FOUND;
      if (!reader.manages) return { ok: false, status: 403, code: 'forbidden' };
      if (!reader.scope.open) return { ok: false, status: 409, code: 'session_not_open' };

      // A revision of another project is answered as one that does not exist.
      const found = await scopeDocuments(trx, projectId, reader.scope.documentSetId)
        .innerJoin('revisions', 'revisions.document_id', 'documents.id')
        .select(['documents.id as document_id', 'documents.number as number', 'documents.title as title', 'revisions.label as label'])
        .where('revisions.id', '=', revisionId)
        .executeTakeFirst();
      if (!found) return { ok: false, status: 404, code: 'revision_not_found' };

      const revisions = (await candidateRevisions(trx, [found.document_id])).get(found.document_id) ?? [];
      const plan = planAddRevision(revisions, await namedRevisions(trx, scopeId), reader.scope.createdAt, revisionId);
      if (plan.kind === 'already_included') return { ok: true, added: false };
      if (plan.kind === 'refused') return { ok: false, status: 409, code: plan.code };

      await trx
        .insertInto('scope_revisions')
        .values(plan.revisionIds.map((id) => ({ scope_id: scopeId, revision_id: id })))
        .execute();
      appended = await recordRevisionAdded(trx, {
        projectId,
        scopeId,
        documentId: found.document_id,
        revisionId,
        label: found.label,
        recorded: plan.revisionIds,
        actorId,
      });

      pendingNotif = await runNotificationInSavepoint(trx, request.notifications?.logger, async () => {
        const recipients = await loadActiveProjectRecipients(trx, projectId, {
          excludeUserIds: [actorId],
          documentId: found.document_id,
          scopeId,
        });
        if (recipients.length === 0) return null;
        const [projectRow, scopeRow, actorRow] = await Promise.all([
          trx.selectFrom('projects').select('name').where('id', '=', projectId).executeTakeFirst(),
          trx.selectFrom('scopes').select('name').where('id', '=', scopeId).executeTakeFirst(),
          trx.selectFrom('users').select('name').where('id', '=', actorId).executeTakeFirst(),
        ]);
        const input = buildScopeRevisionAddedNotification({
          projectId,
          projectName: projectRow?.name ?? '',
          scopeId,
          scopeName: scopeRow?.name ?? '',
          actorUserId: actorId,
          actorName: actorRow?.name ?? '',
          documentId: found.document_id,
          documentNumber: found.number,
          documentTitle: found.title,
          revisionId,
          revisionLabel: found.label,
        });
        const written = await insertUserNotificationsInTx(trx, recipients, input, now);
        return written.length > 0 ? { recipients: written, input } : null;
      });

      return { ok: true, added: true };
    }),
  );
  if (result.ok && appended) request.broadcaster?.publish(appended);
  if (result.ok && pendingNotif) {
    const { recipients, input } = pendingNotif as { recipients: NotificationRecipient[]; input: RecordNotificationInput };
    await dispatchNotificationChannels(recipients, input, request.notifications, now);
  }
  return result;
}

/**
 * Notes the addition in the project's stream. As with a process change, the event names no item, so
 * it reaches no member's sync feed; what is returned for the broadcaster only says the stream moved.
 */
async function recordRevisionAdded(
  trx: Transaction<Database>,
  added: {
    projectId: string;
    scopeId: string;
    documentId: string;
    revisionId: string;
    label: string;
    /** Every revision id this wrote to `scope_revisions`. */
    recorded: string[];
    actorId: string;
  },
): Promise<StreamEvent> {
  const { projectId, scopeId, actorId } = added;
  const now = new Date();
  await trx
    .insertInto('streams')
    .values({ id: projectId, kind: 'project', seq: '0', project_id: projectId })
    .onConflict((oc) => oc.column('id').doNothing())
    .execute();
  const stream = await trx
    .updateTable('streams')
    .set({ seq: sql`seq + 1`, updated_at: now })
    .where('id', '=', projectId)
    .returning('seq')
    .executeTakeFirstOrThrow();
  const type = 'scope.revision_added';
  const payload = {
    type,
    scopeId,
    documentId: added.documentId,
    revisionId: added.revisionId,
    label: added.label,
    recordedRevisionIds: added.recorded,
  };
  const opId = `${type}:${randomUUID()}`;
  await trx
    .insertInto('events')
    .values({
      stream_id: projectId,
      seq: stream.seq,
      op_id: opId,
      actor_id: actorId,
      op_type: type,
      entity_id: scopeId,
      payload_json: sql`${JSON.stringify(payload)}::jsonb`,
      received_at: now,
      client_time: null,
      item_kind: null,
      version_rev: null,
      lane_id: null,
    })
    .execute();
  // Not an operation any client applies, so it is not one of `AnyOperation`'s types.
  const wake = { opId, streamId: projectId, type, entityId: scopeId, payload: {} } as unknown as AnyOperation;
  return {
    streamId: projectId,
    seq: Number(stream.seq),
    opId,
    actorId,
    opType: wake.type,
    entityId: scopeId,
    op: wake,
    receivedAt: now.toISOString(),
  };
}
