import { randomUUID } from 'node:crypto';
import { sql, type Kysely, type Transaction } from 'kysely';
import type { UserProfile } from './auth.ts';
import type { Database, ProjectRole, ReviewSessionState } from './db.ts';
import {
  dispatchNotificationChannels,
  insertUserNotificationsInTx,
  loadActiveProjectRecipients,
  runNotificationInSavepoint,
  type NotificationDispatchDeps,
  type NotificationRecipient,
  type RecordNotificationInput,
} from './notificationStore.ts';
import { lockProject } from './projectLock.ts';
import {
  buildReviewSessionClosedNotification,
  buildReviewSessionCreatedNotification,
  buildReviewSessionReopenedNotification,
  buildReviewSessionReviewerFinishedNotification,
  buildReviewSessionUpdatedNotification,
  type ReviewSessionChangeKind,
} from './projectNotifications.ts';

export const MAX_REVIEW_SESSION_NAME_LENGTH = 120;
export const MAX_REVIEW_SESSION_NOTE_LENGTH = 2000;
export const MAX_REVIEW_SESSION_DOCUMENTS = 200;
export const MAX_REVIEW_SESSION_REVIEWERS = 100;
export const REVIEW_SESSION_CREATOR_ROLES: ReadonlySet<ProjectRole> = new Set(['project_admin', 'reviewer']);

const CALENDAR_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MIN_CALENDAR_YEAR = 1900;
const MAX_CALENDAR_YEAR = 2100;

export interface ReviewSessionActorRef {
  userId: string;
  name: string;
}

export interface ReviewSessionDocumentItem {
  documentId: string;
  revisionId: string;
  number: string;
  title: string | null;
  revisionLabel: string;
  processingStatus: 'pending' | 'processing' | 'ready' | 'failed';
}

export interface ReviewSessionReviewerItem {
  userId: string;
  name: string;
  email: string;
  role: ProjectRole | null;
  active: boolean;
  finishedAt: string | null;
}

export interface ReviewSessionRecord {
  id: string;
  projectId: string;
  name: string;
  note: string | null;
  dueDate: string | null;
  state: ReviewSessionState;
  version: number;
  createdBy: ReviewSessionActorRef | null;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  closedBy: ReviewSessionActorRef | null;
  documents: ReviewSessionDocumentItem[];
  reviewers: ReviewSessionReviewerItem[];
}

export interface ReviewSessionDocumentInput {
  documentId: string;
  revisionId?: string | null;
}

export interface CreateReviewSessionInput {
  name: unknown;
  note?: unknown;
  dueDate?: unknown;
  documents: unknown;
  reviewerIds: unknown;
}

export interface UpdateReviewSessionInput extends CreateReviewSessionInput {
  version: unknown;
}

export type ReviewSessionError = {
  ok: false;
  status: number;
  code: string;
  currentVersion?: number;
};

export type ListReviewSessionsResult =
  | { ok: true; role: ProjectRole; sessions: ReviewSessionRecord[] }
  | ReviewSessionError;

export type MutateReviewSessionResult =
  | { ok: true; session: ReviewSessionRecord }
  | ReviewSessionError;

type Db = Kysely<Database> | Transaction<Database>;

interface ActiveCaller {
  userId: string;
  role: ProjectRole;
}

/** Validates a plain calendar date string (`YYYY-MM-DD`) without timezone conversion. */
export function parseCalendarDate(input: unknown): { ok: true; value: string | null } | { ok: false } {
  if (input === undefined || input === null) return { ok: true, value: null };
  if (typeof input !== 'string') return { ok: false };
  const trimmed = input.trim();
  if (trimmed === '') return { ok: true, value: null };
  const match = CALENDAR_DATE_RE.exec(trimmed);
  if (!match) return { ok: false };
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < MIN_CALENDAR_YEAR || year > MAX_CALENDAR_YEAR || month < 1 || month > 12 || day < 1 || day > 31) {
    return { ok: false };
  }
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return { ok: false };
  }
  return { ok: true, value: trimmed };
}

function parseName(input: unknown): { ok: true; value: string } | ReviewSessionError {
  if (typeof input !== 'string') return { ok: false, status: 400, code: 'invalid_name' };
  const trimmed = input.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_REVIEW_SESSION_NAME_LENGTH) {
    return { ok: false, status: 400, code: 'invalid_name' };
  }
  return { ok: true, value: trimmed };
}

function parseNote(input: unknown): { ok: true; value: string | null } | ReviewSessionError {
  if (input === undefined || input === null) return { ok: true, value: null };
  if (typeof input !== 'string') return { ok: false, status: 400, code: 'invalid_note' };
  const trimmed = input.trim();
  if (trimmed.length > MAX_REVIEW_SESSION_NOTE_LENGTH) {
    return { ok: false, status: 400, code: 'invalid_note' };
  }
  return { ok: true, value: trimmed.length > 0 ? trimmed : null };
}

function parseDocumentsInput(
  input: unknown,
): { ok: true; value: Array<{ documentId: string; revisionId: string | null }> } | ReviewSessionError {
  if (!Array.isArray(input) || input.length === 0) {
    return { ok: false, status: 400, code: 'invalid_documents' };
  }
  if (input.length > MAX_REVIEW_SESSION_DOCUMENTS) {
    return { ok: false, status: 400, code: 'too_many_documents' };
  }
  const seen = new Set<string>();
  const parsed: Array<{ documentId: string; revisionId: string | null }> = [];
  for (const item of input) {
    if (!item || typeof item !== 'object') {
      return { ok: false, status: 400, code: 'invalid_documents' };
    }
    const raw = item as { documentId?: unknown; revisionId?: unknown };
    if (typeof raw.documentId !== 'string' || raw.documentId.trim().length === 0 || raw.documentId.length > 128) {
      return { ok: false, status: 400, code: 'invalid_documents' };
    }
    const documentId = raw.documentId.trim();
    if (seen.has(documentId)) continue;
    seen.add(documentId);
    let revisionId: string | null = null;
    if (raw.revisionId !== undefined && raw.revisionId !== null && raw.revisionId !== '') {
      if (typeof raw.revisionId !== 'string' || raw.revisionId.trim().length === 0 || raw.revisionId.length > 128) {
        return { ok: false, status: 400, code: 'invalid_revision' };
      }
      revisionId = raw.revisionId.trim();
    }
    parsed.push({ documentId, revisionId });
  }
  if (parsed.length === 0) return { ok: false, status: 400, code: 'invalid_documents' };
  return { ok: true, value: parsed };
}

function parseReviewerIds(input: unknown): { ok: true; value: string[] } | ReviewSessionError {
  if (!Array.isArray(input) || input.length === 0) {
    return { ok: false, status: 400, code: 'invalid_reviewers' };
  }
  if (input.length > MAX_REVIEW_SESSION_REVIEWERS) {
    return { ok: false, status: 400, code: 'too_many_reviewers' };
  }
  const seen = new Set<string>();
  const parsed: string[] = [];
  for (const item of input) {
    if (typeof item !== 'string' || item.trim().length === 0 || item.length > 128) {
      return { ok: false, status: 400, code: 'invalid_reviewers' };
    }
    const id = item.trim();
    if (seen.has(id)) continue;
    seen.add(id);
    parsed.push(id);
  }
  if (parsed.length === 0) return { ok: false, status: 400, code: 'invalid_reviewers' };
  return { ok: true, value: parsed };
}

function parseOptionalVersion(input: unknown): { ok: true; value: number | null } | ReviewSessionError {
  if (input === undefined || input === null) return { ok: true, value: null };
  if (typeof input !== 'number' || !Number.isInteger(input) || input < 1) {
    return { ok: false, status: 400, code: 'invalid_version' };
  }
  return { ok: true, value: input };
}

function parseRequiredVersion(input: unknown): { ok: true; value: number } | ReviewSessionError {
  if (typeof input !== 'number' || !Number.isInteger(input) || input < 1) {
    return { ok: false, status: 400, code: 'invalid_version' };
  }
  return { ok: true, value: input };
}

async function resolveActiveCaller(db: Db, projectId: string, userId: string): Promise<ActiveCaller | null> {
  const row = await db
    .selectFrom('project_members')
    .innerJoin('projects', 'projects.id', 'project_members.project_id')
    .innerJoin('users', 'users.id', 'project_members.user_id')
    .select(['project_members.user_id as user_id', 'project_members.role as role'])
    .where('project_members.project_id', '=', projectId)
    .where('project_members.user_id', '=', userId)
    .where('project_members.state', '=', 'active')
    .where('projects.archived_at', 'is', null)
    .where('users.disabled_at', 'is', null)
    .executeTakeFirst();
  if (!row) return null;
  return { userId: row.user_id, role: row.role };
}

function canManageSession(caller: ActiveCaller, createdBy: string | null): boolean {
  if (caller.role === 'project_admin') return true;
  if (caller.role === 'reviewer') return createdBy === caller.userId;
  return false;
}

async function resolveDocumentsAndRevisions(
  trx: Transaction<Database>,
  projectId: string,
  items: ReadonlyArray<{ documentId: string; revisionId: string | null }>,
): Promise<{ ok: true; resolved: Array<{ documentId: string; revisionId: string; position: number }> } | ReviewSessionError> {
  const docIds = items.map((item) => item.documentId);
  const existingDocs = await trx
    .selectFrom('documents')
    .select('id')
    .where('project_id', '=', projectId)
    .where('id', 'in', docIds)
    .execute();
  const validDocIds = new Set(existingDocs.map((d) => d.id));
  for (const item of items) {
    if (!validDocIds.has(item.documentId)) {
      return { ok: false, status: 400, code: 'invalid_document' };
    }
  }

  const allRevisions = await trx
    .selectFrom('revisions')
    .select(['id', 'document_id', 'processing_status', 'issued_at', 'created_at'])
    .where('document_id', 'in', docIds)
    .orderBy('issued_at', 'desc')
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .execute();

  const revByKey = new Map<string, string>();
  const latestReadyByDoc = new Map<string, string>();
  for (const rev of allRevisions) {
    revByKey.set(`${rev.document_id}:${rev.id}`, rev.id);
    if (rev.processing_status === 'ready' && !latestReadyByDoc.has(rev.document_id)) {
      latestReadyByDoc.set(rev.document_id, rev.id);
    }
  }

  const resolved: Array<{ documentId: string; revisionId: string; position: number }> = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    if (item.revisionId !== null) {
      if (!revByKey.has(`${item.documentId}:${item.revisionId}`)) {
        return { ok: false, status: 400, code: 'invalid_revision' };
      }
      resolved.push({ documentId: item.documentId, revisionId: item.revisionId, position: i });
    } else {
      const latest = latestReadyByDoc.get(item.documentId);
      if (!latest) {
        return { ok: false, status: 400, code: 'document_not_ready' };
      }
      resolved.push({ documentId: item.documentId, revisionId: latest, position: i });
    }
  }
  return { ok: true, resolved };
}

async function resolveReviewers(
  trx: Transaction<Database>,
  projectId: string,
  reviewerIds: readonly string[],
): Promise<{ ok: true; recipients: NotificationRecipient[] } | ReviewSessionError> {
  const rows = await trx
    .selectFrom('project_members')
    .innerJoin('users', 'users.id', 'project_members.user_id')
    .select([
      'users.id as user_id',
      'users.email as email',
      'project_members.role as role',
    ])
    .where('project_members.project_id', '=', projectId)
    .where('project_members.user_id', 'in', [...reviewerIds])
    .where('project_members.state', '=', 'active')
    .where('users.disabled_at', 'is', null)
    .execute();

  const byId = new Map(rows.map((row) => [row.user_id, row]));
  const recipients: NotificationRecipient[] = [];
  for (const id of reviewerIds) {
    const row = byId.get(id);
    if (!row) {
      return { ok: false, status: 400, code: 'invalid_reviewer' };
    }
    if (row.role === 'viewer') {
      return { ok: false, status: 400, code: 'reviewer_is_viewer' };
    }
    recipients.push({ userId: row.user_id, email: row.email });
  }
  return { ok: true, recipients };
}

async function loadReviewSessionsByProject(
  db: Db,
  projectId: string,
  onlySessionId?: string,
): Promise<ReviewSessionRecord[]> {
  let query = db
    .selectFrom('review_sessions')
    .leftJoin('users as creator', 'creator.id', 'review_sessions.created_by')
    .leftJoin('users as closer', 'closer.id', 'review_sessions.closed_by')
    .select([
      'review_sessions.id as id',
      'review_sessions.project_id as project_id',
      'review_sessions.name as name',
      'review_sessions.note as note',
      sql<string | null>`to_char(review_sessions.due_date, 'YYYY-MM-DD')`.as('due_date'),
      'review_sessions.state as state',
      'review_sessions.version as version',
      'review_sessions.created_by as created_by',
      'creator.name as created_by_name',
      'review_sessions.created_at as created_at',
      'review_sessions.updated_at as updated_at',
      'review_sessions.closed_at as closed_at',
      'review_sessions.closed_by as closed_by',
      'closer.name as closed_by_name',
    ])
    .where('review_sessions.project_id', '=', projectId);

  if (onlySessionId !== undefined) {
    query = query.where('review_sessions.id', '=', onlySessionId);
  }

  const sessionRows = await query
    .orderBy(sql`CASE WHEN review_sessions.state = 'open' THEN 0 ELSE 1 END`, 'asc')
    .orderBy('review_sessions.created_at', 'desc')
    .orderBy('review_sessions.id', 'asc')
    .execute();

  if (sessionRows.length === 0) return [];
  const sessionIds = sessionRows.map((row) => row.id);

  const [docRows, reviewerRows] = await Promise.all([
    db
      .selectFrom('review_session_documents')
      .innerJoin('documents', 'documents.id', 'review_session_documents.document_id')
      .innerJoin('revisions', 'revisions.id', 'review_session_documents.revision_id')
      .select([
        'review_session_documents.session_id as session_id',
        'review_session_documents.document_id as document_id',
        'review_session_documents.revision_id as revision_id',
        'review_session_documents.position as position',
        'documents.number as number',
        'documents.title as title',
        'revisions.label as revision_label',
        'revisions.processing_status as processing_status',
      ])
      .where('review_session_documents.session_id', 'in', sessionIds)
      .orderBy('review_session_documents.position', 'asc')
      .orderBy('review_session_documents.document_id', 'asc')
      .execute(),
    db
      .selectFrom('review_session_reviewers')
      .innerJoin('users', 'users.id', 'review_session_reviewers.user_id')
      .leftJoin('project_members', (join) =>
        join
          .on('project_members.project_id', '=', projectId)
          .onRef('project_members.user_id', '=', 'review_session_reviewers.user_id'),
      )
      .select([
        'review_session_reviewers.session_id as session_id',
        'review_session_reviewers.user_id as user_id',
        'review_session_reviewers.finished_at as finished_at',
        'users.name as name',
        'users.email as email',
        'users.disabled_at as disabled_at',
        'project_members.role as role',
        'project_members.state as member_state',
      ])
      .where('review_session_reviewers.session_id', 'in', sessionIds)
      .orderBy('review_session_reviewers.added_at', 'asc')
      .orderBy('users.name', 'asc')
      .orderBy('review_session_reviewers.user_id', 'asc')
      .execute(),
  ]);

  const docsBySession = new Map<string, ReviewSessionDocumentItem[]>();
  for (const row of docRows) {
    let list = docsBySession.get(row.session_id);
    if (!list) {
      list = [];
      docsBySession.set(row.session_id, list);
    }
    list.push({
      documentId: row.document_id,
      revisionId: row.revision_id,
      number: row.number,
      title: row.title,
      revisionLabel: row.revision_label,
      processingStatus: row.processing_status,
    });
  }

  const reviewersBySession = new Map<string, ReviewSessionReviewerItem[]>();
  for (const row of reviewerRows) {
    let list = reviewersBySession.get(row.session_id);
    if (!list) {
      list = [];
      reviewersBySession.set(row.session_id, list);
    }
    list.push({
      userId: row.user_id,
      name: row.name,
      email: row.email,
      role: row.role ?? null,
      active: row.member_state === 'active' && row.disabled_at === null,
      finishedAt: row.finished_at ? row.finished_at.toISOString() : null,
    });
  }

  return sessionRows.map((row) => ({
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    note: row.note,
    dueDate: row.due_date,
    state: row.state,
    version: row.version,
    createdBy:
      row.created_by && row.created_by_name
        ? { userId: row.created_by, name: row.created_by_name }
        : null,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    closedAt: row.closed_at ? row.closed_at.toISOString() : null,
    closedBy:
      row.closed_by && row.closed_by_name
        ? { userId: row.closed_by, name: row.closed_by_name }
        : null,
    documents: docsBySession.get(row.id) ?? [],
    reviewers: reviewersBySession.get(row.id) ?? [],
  }));
}

function assignedNotificationPayload(
  projectId: string,
  sessionId: string,
  sessionName: string,
  actorName: string,
  documentCount: number,
  dueDate: string | null,
): RecordNotificationInput {
  const docLabel = documentCount === 1 ? '1 document' : `${documentCount} documents`;
  const dueSuffix = dueDate ? `, due ${dueDate}` : '';
  return {
    projectId,
    scopeId: null,
    laneId: null,
    kind: 'review_session_assigned',
    itemKind: 'review_session',
    itemId: sessionId,
    title: `Review requested: ${sessionName}`,
    body: `${actorName} asked you to review "${sessionName}" (${docLabel}${dueSuffix}).`,
  };
}

function dueDateChangedNotificationPayload(
  projectId: string,
  sessionId: string,
  sessionName: string,
  actorName: string,
  nextDueDate: string | null,
): RecordNotificationInput {
  return {
    projectId,
    scopeId: null,
    laneId: null,
    kind: 'review_session_due_date_changed',
    itemKind: 'review_session',
    itemId: sessionId,
    title: `Due date updated: ${sessionName}`,
    body: nextDueDate
      ? `${actorName} changed the due date for "${sessionName}" to ${nextDueDate}.`
      : `${actorName} removed the due date for "${sessionName}".`,
  };
}

function documentsChangedNotificationPayload(
  projectId: string,
  sessionId: string,
  sessionName: string,
  actorName: string,
  dueDateChanged: boolean,
  nextDueDate: string | null,
): RecordNotificationInput {
  const duePart = dueDateChanged
    ? nextDueDate
      ? ` and changed the due date to ${nextDueDate}`
      : ' and removed the due date'
    : '';
  return {
    projectId,
    scopeId: null,
    laneId: null,
    kind: 'review_session_documents_changed',
    itemKind: 'review_session',
    itemId: sessionId,
    title: `Documents updated: ${sessionName}`,
    body: `${actorName} added or updated documents in "${sessionName}"${duePart}.`,
  };
}

export async function listReviewSessions(
  db: Kysely<Database>,
  projectId: string,
  userId: string,
): Promise<ListReviewSessionsResult> {
  const caller = await resolveActiveCaller(db, projectId, userId);
  if (!caller) return { ok: false, status: 404, code: 'not_found' };
  const sessions = await loadReviewSessionsByProject(db, projectId);
  return { ok: true, role: caller.role, sessions };
}

export async function createReviewSession(
  db: Kysely<Database>,
  projectId: string,
  actor: UserProfile,
  input: CreateReviewSessionInput,
  notifications?: NotificationDispatchDeps,
): Promise<MutateReviewSessionResult> {
  const parsedName = parseName(input.name);
  if (!parsedName.ok) return parsedName;
  const parsedNote = parseNote(input.note);
  if (!parsedNote.ok) return parsedNote;
  const parsedDueDate = parseCalendarDate(input.dueDate);
  if (!parsedDueDate.ok) return { ok: false, status: 400, code: 'invalid_due_date' };
  const parsedDocs = parseDocumentsInput(input.documents);
  if (!parsedDocs.ok) return parsedDocs;
  const parsedReviewers = parseReviewerIds(input.reviewerIds);
  if (!parsedReviewers.ok) return parsedReviewers;

  const now = new Date();
  const sessionId = randomUUID();

  const pendingDispatches: Array<{ recipients: NotificationRecipient[]; payload: RecordNotificationInput }> = [];

  const result = await db.transaction().execute(async (trx): Promise<MutateReviewSessionResult> => {
    const project = await lockProject(trx, projectId);
    if (!project || project.archived_at !== null) {
      return { ok: false, status: 404, code: 'not_found' };
    }
    const caller = await resolveActiveCaller(trx, projectId, actor.id);
    if (!caller) return { ok: false, status: 404, code: 'not_found' };
    if (caller.role === 'viewer') return { ok: false, status: 403, code: 'forbidden' };

    const docsResult = await resolveDocumentsAndRevisions(trx, projectId, parsedDocs.value);
    if (!docsResult.ok) return docsResult;

    const reviewersResult = await resolveReviewers(trx, projectId, parsedReviewers.value);
    if (!reviewersResult.ok) return reviewersResult;

    await trx
      .insertInto('review_sessions')
      .values({
        id: sessionId,
        project_id: projectId,
        name: parsedName.value,
        note: parsedNote.value,
        due_date: parsedDueDate.value,
        state: 'open',
        created_by: actor.id,
        created_at: now,
        updated_at: now,
        closed_at: null,
        closed_by: null,
        version: 1,
      })
      .execute();

    await trx
      .insertInto('review_session_documents')
      .values(
        docsResult.resolved.map((doc) => ({
          session_id: sessionId,
          document_id: doc.documentId,
          revision_id: doc.revisionId,
          position: doc.position,
          added_at: now,
        })),
      )
      .execute();

    await trx
      .insertInto('review_session_reviewers')
      .values(
        reviewersResult.recipients.map((r) => ({
          session_id: sessionId,
          user_id: r.userId,
          added_at: now,
          finished_at: null,
        })),
      )
      .execute();

    const alreadyNotified = new Set<string>([actor.id]);
    const toNotify = reviewersResult.recipients.filter((r) => r.userId !== actor.id);
    if (toNotify.length > 0) {
      const payload = assignedNotificationPayload(
        projectId,
        sessionId,
        parsedName.value,
        actor.name,
        docsResult.resolved.length,
        parsedDueDate.value,
      );
      const sent = await insertUserNotificationsInTx(trx, toNotify, payload, now);
      if (sent.length > 0) {
        pendingDispatches.push({ recipients: sent, payload });
        for (const r of sent) alreadyNotified.add(r.userId);
      }
    }

    const createdGeneral = await runNotificationInSavepoint(trx, notifications?.logger, async () => {
      const otherMembers = await loadActiveProjectRecipients(trx, projectId, {
        excludeUserIds: [...alreadyNotified],
      });
      if (otherMembers.length === 0) return null;
      const projectRow = await trx.selectFrom('projects').select('name').where('id', '=', projectId).executeTakeFirst();
      const payload = buildReviewSessionCreatedNotification({
        projectId,
        projectName: projectRow?.name ?? '',
        sessionId,
        sessionName: parsedName.value,
        actorUserId: actor.id,
        actorName: actor.name,
        documentCount: docsResult.resolved.length,
        dueDate: parsedDueDate.value,
      });
      const sent = await insertUserNotificationsInTx(trx, otherMembers, payload, now);
      return sent.length > 0 ? { recipients: sent, payload } : null;
    });
    if (createdGeneral) pendingDispatches.push(createdGeneral);

    const [session] = await loadReviewSessionsByProject(trx, projectId, sessionId);
    return { ok: true, session: session! };
  });

  if (result.ok) {
    for (const item of pendingDispatches) {
      await dispatchNotificationChannels(item.recipients, item.payload, notifications, now);
    }
  }
  return result;
}

export async function updateReviewSession(
  db: Kysely<Database>,
  projectId: string,
  sessionId: string,
  actor: UserProfile,
  input: UpdateReviewSessionInput,
  notifications?: NotificationDispatchDeps,
): Promise<MutateReviewSessionResult> {
  const parsedVersion = parseRequiredVersion(input.version);
  if (!parsedVersion.ok) return parsedVersion;
  const parsedName = parseName(input.name);
  if (!parsedName.ok) return parsedName;
  const parsedNote = parseNote(input.note);
  if (!parsedNote.ok) return parsedNote;
  const parsedDueDate = parseCalendarDate(input.dueDate);
  if (!parsedDueDate.ok) return { ok: false, status: 400, code: 'invalid_due_date' };
  const parsedDocs = parseDocumentsInput(input.documents);
  if (!parsedDocs.ok) return parsedDocs;
  const parsedReviewers = parseReviewerIds(input.reviewerIds);
  if (!parsedReviewers.ok) return parsedReviewers;

  const now = new Date();
  const pendingDispatches: Array<{ recipients: NotificationRecipient[]; payload: RecordNotificationInput }> = [];

  const result = await db.transaction().execute(async (trx): Promise<MutateReviewSessionResult> => {
    const project = await lockProject(trx, projectId);
    if (!project || project.archived_at !== null) {
      return { ok: false, status: 404, code: 'not_found' };
    }
    const caller = await resolveActiveCaller(trx, projectId, actor.id);
    if (!caller) return { ok: false, status: 404, code: 'not_found' };

    const existing = await trx
      .selectFrom('review_sessions')
      .select([
        'id',
        'state',
        'version',
        'created_by',
        sql<string | null>`to_char(due_date, 'YYYY-MM-DD')`.as('due_date'),
      ])
      .where('id', '=', sessionId)
      .where('project_id', '=', projectId)
      .forUpdate()
      .executeTakeFirst();

    if (!existing) return { ok: false, status: 404, code: 'not_found' };
    if (!canManageSession(caller, existing.created_by)) {
      return { ok: false, status: 403, code: 'forbidden' };
    }
    if (existing.state === 'closed') {
      return { ok: false, status: 409, code: 'session_closed' };
    }
    if (existing.version !== parsedVersion.value) {
      return { ok: false, status: 409, code: 'version_conflict', currentVersion: existing.version };
    }

    const docsResult = await resolveDocumentsAndRevisions(trx, projectId, parsedDocs.value);
    if (!docsResult.ok) return docsResult;

    const reviewersResult = await resolveReviewers(trx, projectId, parsedReviewers.value);
    if (!reviewersResult.ok) return reviewersResult;

    const [prevDocs, prevReviewers] = await Promise.all([
      trx
        .selectFrom('review_session_documents')
        .select(['document_id', 'revision_id'])
        .where('session_id', '=', sessionId)
        .execute(),
      trx
        .selectFrom('review_session_reviewers')
        .select(['user_id', 'added_at', 'finished_at'])
        .where('session_id', '=', sessionId)
        .execute(),
    ]);
    const prevDocMap = new Map(prevDocs.map((d) => [d.document_id, d.revision_id]));
    const prevReviewerMap = new Map(prevReviewers.map((r) => [r.user_id, r]));

    // Adding a document or changing a document's revision means finished reviewers have not reviewed it.
    // Removing a document or editing only name/note/dueDate does not reset anyone.
    const documentsAddedOrChanged = docsResult.resolved.some(
      (doc) => prevDocMap.get(doc.documentId) !== doc.revisionId,
    );
    const dueDateChanged = existing.due_date !== parsedDueDate.value;

    await trx
      .updateTable('review_sessions')
      .set({
        name: parsedName.value,
        note: parsedNote.value,
        due_date: parsedDueDate.value,
        updated_at: now,
        version: existing.version + 1,
      })
      .where('id', '=', sessionId)
      .execute();

    await trx.deleteFrom('review_session_documents').where('session_id', '=', sessionId).execute();
    await trx
      .insertInto('review_session_documents')
      .values(
        docsResult.resolved.map((doc) => ({
          session_id: sessionId,
          document_id: doc.documentId,
          revision_id: doc.revisionId,
          position: doc.position,
          added_at: now,
        })),
      )
      .execute();

    await trx.deleteFrom('review_session_reviewers').where('session_id', '=', sessionId).execute();
    await trx
      .insertInto('review_session_reviewers')
      .values(
        reviewersResult.recipients.map((r) => {
          const prev = prevReviewerMap.get(r.userId);
          return {
            session_id: sessionId,
            user_id: r.userId,
            added_at: prev ? prev.added_at : now,
            finished_at: prev && !documentsAddedOrChanged ? prev.finished_at : null,
          };
        }),
      )
      .execute();

    const alreadyNotified = new Set<string>([actor.id]);
    const nextReviewerIds = new Set(reviewersResult.recipients.map((r) => r.userId));
    const documentsRemoved = prevDocs.some((d) => !docsResult.resolved.some((next) => next.documentId === d.document_id));
    const reviewersAddedAny = reviewersResult.recipients.some((r) => !prevReviewerMap.has(r.userId));
    const reviewersRemovedAny = prevReviewers.some((r) => !nextReviewerIds.has(r.user_id));

    const newlyAdded = reviewersResult.recipients.filter(
      (r) => !prevReviewerMap.has(r.userId) && r.userId !== actor.id,
    );
    if (newlyAdded.length > 0) {
      const payload = assignedNotificationPayload(
        projectId,
        sessionId,
        parsedName.value,
        actor.name,
        docsResult.resolved.length,
        parsedDueDate.value,
      );
      const sent = await insertUserNotificationsInTx(trx, newlyAdded, payload, now);
      if (sent.length > 0) {
        pendingDispatches.push({ recipients: sent, payload });
        for (const r of sent) alreadyNotified.add(r.userId);
      }
    }

    if (documentsAddedOrChanged) {
      const existingRemaining = reviewersResult.recipients.filter(
        (r) => r.userId !== actor.id && prevReviewerMap.has(r.userId),
      );
      if (existingRemaining.length > 0) {
        const payload = documentsChangedNotificationPayload(
          projectId,
          sessionId,
          parsedName.value,
          actor.name,
          dueDateChanged,
          parsedDueDate.value,
        );
        const sent = await insertUserNotificationsInTx(trx, existingRemaining, payload, now);
        if (sent.length > 0) {
          pendingDispatches.push({ recipients: sent, payload });
          for (const r of sent) alreadyNotified.add(r.userId);
        }
      }
    } else if (dueDateChanged) {
      const unfinishedExisting = reviewersResult.recipients.filter((r) => {
        if (r.userId === actor.id) return false;
        const prev = prevReviewerMap.get(r.userId);
        return prev !== undefined && prev.finished_at === null;
      });
      if (unfinishedExisting.length > 0) {
        const payload = dueDateChangedNotificationPayload(
          projectId,
          sessionId,
          parsedName.value,
          actor.name,
          parsedDueDate.value,
        );
        const sent = await insertUserNotificationsInTx(trx, unfinishedExisting, payload, now);
        if (sent.length > 0) {
          pendingDispatches.push({ recipients: sent, payload });
          for (const r of sent) alreadyNotified.add(r.userId);
        }
      }
    }

    const changes: ReviewSessionChangeKind[] = [];
    if (documentsAddedOrChanged || documentsRemoved) changes.push('documents');
    if (reviewersAddedAny || reviewersRemovedAny) changes.push('reviewers');
    if (dueDateChanged) changes.push('due_date');

    if (changes.length > 0) {
      const updatedGeneral = await runNotificationInSavepoint(trx, notifications?.logger, async () => {
        const otherMembers = await loadActiveProjectRecipients(trx, projectId, {
          excludeUserIds: [...alreadyNotified],
        });
        if (otherMembers.length === 0) return null;
        const projectRow = await trx.selectFrom('projects').select('name').where('id', '=', projectId).executeTakeFirst();
        const payload = buildReviewSessionUpdatedNotification({
          projectId,
          projectName: projectRow?.name ?? '',
          sessionId,
          sessionName: parsedName.value,
          actorUserId: actor.id,
          actorName: actor.name,
          changes,
          dueDate: parsedDueDate.value,
        });
        const sent = await insertUserNotificationsInTx(trx, otherMembers, payload, now);
        return sent.length > 0 ? { recipients: sent, payload } : null;
      });
      if (updatedGeneral) pendingDispatches.push(updatedGeneral);
    }

    const [session] = await loadReviewSessionsByProject(trx, projectId, sessionId);
    return { ok: true, session: session! };
  });

  if (result.ok) {
    for (const item of pendingDispatches) {
      await dispatchNotificationChannels(item.recipients, item.payload, notifications, now);
    }
  }
  return result;
}

export async function closeReviewSession(
  db: Kysely<Database>,
  projectId: string,
  sessionId: string,
  actorId: string,
  versionInput?: unknown,
  notifications?: NotificationDispatchDeps,
): Promise<MutateReviewSessionResult> {
  const parsedVersion = parseOptionalVersion(versionInput);
  if (!parsedVersion.ok) return parsedVersion;
  const now = new Date();
  let pendingNotif: { recipients: NotificationRecipient[]; input: RecordNotificationInput } | null = null;

  const result = await db.transaction().execute(async (trx): Promise<MutateReviewSessionResult> => {
    pendingNotif = null;
    const project = await lockProject(trx, projectId);
    if (!project || project.archived_at !== null) {
      return { ok: false, status: 404, code: 'not_found' };
    }
    const caller = await resolveActiveCaller(trx, projectId, actorId);
    if (!caller) return { ok: false, status: 404, code: 'not_found' };

    const existing = await trx
      .selectFrom('review_sessions')
      .select(['id', 'name', 'state', 'version', 'created_by'])
      .where('id', '=', sessionId)
      .where('project_id', '=', projectId)
      .forUpdate()
      .executeTakeFirst();

    if (!existing) return { ok: false, status: 404, code: 'not_found' };
    if (!canManageSession(caller, existing.created_by)) {
      return { ok: false, status: 403, code: 'forbidden' };
    }
    if (parsedVersion.value !== null && existing.version !== parsedVersion.value) {
      return { ok: false, status: 409, code: 'version_conflict', currentVersion: existing.version };
    }

    if (existing.state !== 'closed') {
      await trx
        .updateTable('review_sessions')
        .set({
          state: 'closed',
          closed_at: now,
          closed_by: actorId,
          updated_at: now,
          version: existing.version + 1,
        })
        .where('id', '=', sessionId)
        .execute();

      pendingNotif = await runNotificationInSavepoint(trx, notifications?.logger, async () => {
        const recipients = await loadActiveProjectRecipients(trx, projectId, { excludeUserIds: [actorId] });
        if (recipients.length === 0) return null;
        const [projectRow, actorRow] = await Promise.all([
          trx.selectFrom('projects').select('name').where('id', '=', projectId).executeTakeFirst(),
          trx.selectFrom('users').select('name').where('id', '=', actorId).executeTakeFirst(),
        ]);
        const input = buildReviewSessionClosedNotification({
          projectId,
          projectName: projectRow?.name ?? '',
          sessionId,
          sessionName: existing.name,
          actorUserId: actorId,
          actorName: actorRow?.name ?? '',
        });
        const written = await insertUserNotificationsInTx(trx, recipients, input, now);
        return written.length > 0 ? { recipients: written, input } : null;
      });
    }

    const [session] = await loadReviewSessionsByProject(trx, projectId, sessionId);
    return { ok: true, session: session! };
  });

  if (result.ok && pendingNotif) {
    const { recipients, input } = pendingNotif as { recipients: NotificationRecipient[]; input: RecordNotificationInput };
    await dispatchNotificationChannels(recipients, input, notifications, now);
  }
  return result;
}

export async function reopenReviewSession(
  db: Kysely<Database>,
  projectId: string,
  sessionId: string,
  actorId: string,
  versionInput?: unknown,
  notifications?: NotificationDispatchDeps,
): Promise<MutateReviewSessionResult> {
  const parsedVersion = parseOptionalVersion(versionInput);
  if (!parsedVersion.ok) return parsedVersion;
  const now = new Date();
  let pendingNotif: { recipients: NotificationRecipient[]; input: RecordNotificationInput } | null = null;

  const result = await db.transaction().execute(async (trx): Promise<MutateReviewSessionResult> => {
    pendingNotif = null;
    const project = await lockProject(trx, projectId);
    if (!project || project.archived_at !== null) {
      return { ok: false, status: 404, code: 'not_found' };
    }
    const caller = await resolveActiveCaller(trx, projectId, actorId);
    if (!caller) return { ok: false, status: 404, code: 'not_found' };

    const existing = await trx
      .selectFrom('review_sessions')
      .select(['id', 'name', 'state', 'version', 'created_by'])
      .where('id', '=', sessionId)
      .where('project_id', '=', projectId)
      .forUpdate()
      .executeTakeFirst();

    if (!existing) return { ok: false, status: 404, code: 'not_found' };
    if (!canManageSession(caller, existing.created_by)) {
      return { ok: false, status: 403, code: 'forbidden' };
    }
    if (parsedVersion.value !== null && existing.version !== parsedVersion.value) {
      return { ok: false, status: 409, code: 'version_conflict', currentVersion: existing.version };
    }

    if (existing.state !== 'open') {
      // Drop anyone who left the project, became a viewer, or was disabled while the session was closed.
      await trx
        .deleteFrom('review_session_reviewers')
        .where('session_id', '=', sessionId)
        .where(
          sql<boolean>`NOT EXISTS (
            SELECT 1
            FROM project_members pm
            JOIN users u ON u.id = pm.user_id
            WHERE pm.project_id = ${projectId}
              AND pm.user_id = review_session_reviewers.user_id
              AND pm.state = 'active'
              AND pm.role IN ('project_admin', 'reviewer')
              AND u.disabled_at IS NULL
          )`,
        )
        .execute();

      await trx
        .updateTable('review_sessions')
        .set({
          state: 'open',
          closed_at: null,
          closed_by: null,
          updated_at: now,
          version: existing.version + 1,
        })
        .where('id', '=', sessionId)
        .execute();

      pendingNotif = await runNotificationInSavepoint(trx, notifications?.logger, async () => {
        const recipients = await loadActiveProjectRecipients(trx, projectId, { excludeUserIds: [actorId] });
        if (recipients.length === 0) return null;
        const [projectRow, actorRow] = await Promise.all([
          trx.selectFrom('projects').select('name').where('id', '=', projectId).executeTakeFirst(),
          trx.selectFrom('users').select('name').where('id', '=', actorId).executeTakeFirst(),
        ]);
        const input = buildReviewSessionReopenedNotification({
          projectId,
          projectName: projectRow?.name ?? '',
          sessionId,
          sessionName: existing.name,
          actorUserId: actorId,
          actorName: actorRow?.name ?? '',
        });
        const written = await insertUserNotificationsInTx(trx, recipients, input, now);
        return written.length > 0 ? { recipients: written, input } : null;
      });
    }

    const [session] = await loadReviewSessionsByProject(trx, projectId, sessionId);
    return { ok: true, session: session! };
  });

  if (result.ok && pendingNotif) {
    const { recipients, input } = pendingNotif as { recipients: NotificationRecipient[]; input: RecordNotificationInput };
    await dispatchNotificationChannels(recipients, input, notifications, now);
  }
  return result;
}

export async function setReviewerFinished(
  db: Kysely<Database>,
  projectId: string,
  sessionId: string,
  actorId: string,
  finished: boolean,
  notifications?: NotificationDispatchDeps,
): Promise<MutateReviewSessionResult> {
  const now = new Date();
  let pendingNotif: { recipients: NotificationRecipient[]; input: RecordNotificationInput } | null = null;

  const result = await db.transaction().execute(async (trx): Promise<MutateReviewSessionResult> => {
    pendingNotif = null;
    const project = await lockProject(trx, projectId);
    if (!project || project.archived_at !== null) {
      return { ok: false, status: 404, code: 'not_found' };
    }
    const caller = await resolveActiveCaller(trx, projectId, actorId);
    if (!caller) return { ok: false, status: 404, code: 'not_found' };

    const existing = await trx
      .selectFrom('review_sessions')
      .select(['id', 'name', 'state'])
      .where('id', '=', sessionId)
      .where('project_id', '=', projectId)
      .forUpdate()
      .executeTakeFirst();

    if (!existing) return { ok: false, status: 404, code: 'not_found' };
    if (caller.role === 'viewer') return { ok: false, status: 403, code: 'forbidden' };
    if (existing.state === 'closed') return { ok: false, status: 409, code: 'session_closed' };

    const prevReviewer = await trx
      .selectFrom('review_session_reviewers')
      .select(['user_id', 'finished_at'])
      .where('session_id', '=', sessionId)
      .where('user_id', '=', actorId)
      .forUpdate()
      .executeTakeFirst();

    if (!prevReviewer) return { ok: false, status: 403, code: 'not_a_reviewer' };

    await trx
      .updateTable('review_session_reviewers')
      .set({ finished_at: finished ? now : null })
      .where('session_id', '=', sessionId)
      .where('user_id', '=', actorId)
      .execute();

    if (finished && prevReviewer.finished_at === null) {
      pendingNotif = await runNotificationInSavepoint(trx, notifications?.logger, async () => {
        const recipients = await loadActiveProjectRecipients(trx, projectId, { excludeUserIds: [actorId] });
        if (recipients.length === 0) return null;
        const [projectRow, actorRow] = await Promise.all([
          trx.selectFrom('projects').select('name').where('id', '=', projectId).executeTakeFirst(),
          trx.selectFrom('users').select('name').where('id', '=', actorId).executeTakeFirst(),
        ]);
        const input = buildReviewSessionReviewerFinishedNotification({
          projectId,
          projectName: projectRow?.name ?? '',
          sessionId,
          sessionName: existing.name,
          actorUserId: actorId,
          actorName: actorRow?.name ?? '',
        });
        const written = await insertUserNotificationsInTx(trx, recipients, input, now);
        return written.length > 0 ? { recipients: written, input } : null;
      });
    }

    const [session] = await loadReviewSessionsByProject(trx, projectId, sessionId);
    return { ok: true, session: session! };
  });

  if (result.ok && pendingNotif) {
    const { recipients, input } = pendingNotif as { recipients: NotificationRecipient[]; input: RecordNotificationInput };
    await dispatchNotificationChannels(recipients, input, notifications, now);
  }
  return result;
}
