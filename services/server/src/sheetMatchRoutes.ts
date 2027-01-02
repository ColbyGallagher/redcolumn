import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { sql, type Kysely, type Transaction } from 'kysely';
import { extractSessionToken, lookupSession, type SessionInfo } from './auth.ts';
import type { ServerConfig } from './config.ts';
import {
  dispatchNotificationChannels,
  insertUserNotificationsInTx,
  loadActiveProjectRecipients,
  runNotificationInSavepoint,
  type NotificationDispatchDeps,
  type NotificationRecipient,
  type RecordNotificationInput,
} from './notificationStore.ts';
import { MAX_SHEET_SUGGESTIONS } from './pdfJob.ts';
import { buildSheetMatchConfirmedNotification } from './projectNotifications.ts';
import type { Database, ProjectRole, RevisionSheetMatchState } from './schema.ts';
import {
  MAX_SHEET_NUMBER_LENGTH,
  MAX_SHEET_TITLE_LENGTH,
  parseConfirmation,
  proposeSheetMatches,
  type DetectedSheet,
  type ExistingSheet,
  type LatestSheetPage,
  type ProposedRow,
} from './sheetMatch.ts';

/**
 * Matching a later revision's pages to its document's sheets. Any project member may read the
 * proposal; only someone who manages the project's documents (a project admin)
 * may confirm it, and only once. Confirming writes the new revision's pages and may add sheets: no
 * earlier revision, page or sheet changes.
 */

export interface SheetMatchRoutesOptions {
  config: ServerConfig;
  db: Kysely<Database>;
  notifications?: NotificationDispatchDeps;
}

/** The project roles that may confirm which sheets a new revision's pages continue. */
export const DOCUMENT_CONTROL_ROLES: ReadonlySet<ProjectRole> = new Set<ProjectRole>(['project_admin']);

/**
 * The largest confirmation taken: a new sheet for each of 5,000 pages, with the longest number and
 * title. A character of those takes at most 6 bytes of JSON (a `\uXXXX` escape), and the rest of a
 * row (the page id, keys and punctuation) is under 128 bytes; about 10 MB in all.
 */
const CONFIRM_BODY_LIMIT = MAX_SHEET_SUGGESTIONS * ((MAX_SHEET_NUMBER_LENGTH + MAX_SHEET_TITLE_LENGTH) * 6 + 128) + 1024;

interface Params {
  projectId: string;
  documentId: string;
  revisionId: string;
}

interface Viewer {
  session: SessionInfo;
  /** Null for a server admin who is not a member. */
  role: ProjectRole | null;
}

/** The signed-in viewer, when they may see the project; otherwise the request is answered. */
async function projectViewer(
  db: Kysely<Database>,
  config: ServerConfig,
  request: FastifyRequest,
  reply: FastifyReply,
  projectId: string,
): Promise<Viewer | null> {
  const token = extractSessionToken(request.headers, config.sessionCookieName);
  const session = token ? await lookupSession(db, token) : null;
  if (!session) {
    reply.code(401).send({ error: 'unauthenticated' });
    return null;
  }
  const membership = await db
    .selectFrom('projects')
    .leftJoin('project_members', (join) =>
      join
        .onRef('project_members.project_id', '=', 'projects.id')
        .on('project_members.user_id', '=', session.user.id)
        .on('project_members.state', '=', 'active'),
    )
    .select(['projects.id as id', 'project_members.role as role'])
    .where('projects.id', '=', projectId)
    .where('projects.archived_at', 'is', null)
    .executeTakeFirst();
  if (!membership || (!membership.role && !session.user.isAdmin)) {
    reply.code(404).send({ error: 'project_not_found' });
    return null;
  }
  return { session, role: membership.role ?? null };
}

/** Whether the viewer may confirm a match right now. With a transaction, their role is held until it ends. */
async function mayConfirm(db: Kysely<Database> | Transaction<Database>, session: SessionInfo, projectId: string, lock = false): Promise<boolean> {
  let query = db
    .selectFrom('project_members')
    .select(['role', 'state'])
    .where('project_id', '=', projectId)
    .where('user_id', '=', session.user.id);
  if (lock) query = query.forShare();
  const member = await query.executeTakeFirst();
  return !!member && member.state === 'active' && DOCUMENT_CONTROL_ROLES.has(member.role);
}

/** The revision's match row, when the revision is of this document in this project. */
async function findMatch(db: Kysely<Database> | Transaction<Database>, params: Params, lock = false) {
  let query = db
    .selectFrom('revision_sheet_matches')
    .innerJoin('revisions', 'revisions.id', 'revision_sheet_matches.revision_id')
    .innerJoin('documents', 'documents.id', 'revisions.document_id')
    .select([
      'revision_sheet_matches.revision_id as revision_id',
      'revision_sheet_matches.detected_json as detected_json',
      'revision_sheet_matches.state as state',
      'revision_sheet_matches.confirmed_at as confirmed_at',
      'revisions.created_at as revision_created_at',
    ])
    .where('revision_sheet_matches.revision_id', '=', params.revisionId)
    .where('revisions.document_id', '=', params.documentId)
    .where('documents.project_id', '=', params.projectId);
  if (lock) query = query.forUpdate();
  return query.executeTakeFirst();
}

async function documentSheets(db: Kysely<Database> | Transaction<Database>, documentId: string): Promise<ExistingSheet[]> {
  const rows = await db
    .selectFrom('sheets')
    .select(['id', 'sheet_number', 'title'])
    .where('document_id', '=', documentId)
    .orderBy('sheet_number', 'asc')
    .orderBy('id', 'asc')
    .execute();
  return rows.map((r) => ({ id: r.id, sheetNumber: r.sheet_number, title: r.title }));
}

async function revisionPages(db: Kysely<Database> | Transaction<Database>, revisionId: string) {
  return db
    .selectFrom('pages')
    .select(['id', 'position', 'width', 'height', 'sheet_id'])
    .where('revision_id', '=', revisionId)
    .orderBy('position', 'asc')
    .execute();
}

/** Each sheet's page in the most recent revision made before this one that has a page of it. */
async function latestEarlierPages(db: Kysely<Database>, params: Params, before: Date): Promise<LatestSheetPage[]> {
  const rows = await db
    .selectFrom('pages')
    .innerJoin('revisions', 'revisions.id', 'pages.revision_id')
    .select(['pages.sheet_id as sheet_id', 'pages.position as position', 'pages.width as width', 'pages.height as height'])
    .where('revisions.document_id', '=', params.documentId)
    .where('revisions.id', '<>', params.revisionId)
    .where('revisions.created_at', '<=', before)
    .where('pages.sheet_id', 'is not', null)
    .orderBy('revisions.created_at', 'desc')
    .orderBy('revisions.id', 'desc')
    .execute();
  const seen = new Set<string>();
  const latest: LatestSheetPage[] = [];
  for (const row of rows) {
    if (seen.has(row.sheet_id!)) continue;
    seen.add(row.sheet_id!);
    latest.push({ sheetId: row.sheet_id!, position: row.position, width: row.width, height: row.height });
  }
  return latest;
}

function detectedFrom(raw: unknown): DetectedSheet[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((d) =>
    d && typeof d === 'object' && typeof d.pageIndex === 'number' && typeof d.sheetNumber === 'string'
      ? [{ pageIndex: d.pageIndex, sheetNumber: d.sheetNumber, title: typeof d.title === 'string' ? d.title : null }]
      : [],
  );
}

export interface SheetMatchView {
  revisionId: string;
  state: RevisionSheetMatchState;
  confirmedAt: string | null;
  canConfirm: boolean;
  sheets: ExistingSheet[];
  pages: { id: string; position: number; width: number; height: number; sheetId: string | null }[];
  /** While proposed: the server's suggestion for each page. Once confirmed: what was confirmed. */
  rows: (Omit<ProposedRow, 'reason' | 'confidence'> & {
    reason: ProposedRow['reason'] | null;
    confidence: ProposedRow['confidence'];
  })[];
  missingSheetIds: string[];
}

async function readView(db: Kysely<Database>, params: Params, viewer: Viewer): Promise<SheetMatchView | null> {
  const match = await findMatch(db, params);
  if (!match) return null;
  const [sheets, pages] = await Promise.all([documentSheets(db, params.documentId), revisionPages(db, params.revisionId)]);
  const detected = detectedFrom(match.detected_json);
  const latest = await latestEarlierPages(db, params, match.revision_created_at);
  const proposal = proposeSheetMatches({ pages, detected, sheets, latestPages: latest });
  const canConfirm = match.state === 'proposed' && (await mayConfirm(db, viewer.session, params.projectId));

  let rows: SheetMatchView['rows'] = proposal.rows;
  let missingSheetIds = proposal.missingSheetIds;
  if (match.state === 'confirmed') {
    const detectedByPage = new Map(detected.map((d) => [d.pageIndex, d]));
    rows = pages.map((p) => ({
      pageId: p.id,
      position: p.position,
      detectedNumber: detectedByPage.get(p.position)?.sheetNumber ?? null,
      detectedTitle: detectedByPage.get(p.position)?.title ?? null,
      choice: p.sheet_id ? { kind: 'sheet' as const, sheetId: p.sheet_id } : { kind: 'none' as const },
      confidence: null,
      reason: null,
    }));
    const continued = new Set(pages.map((p) => p.sheet_id));
    const earlier = new Set(latest.map((p) => p.sheetId));
    missingSheetIds = sheets.filter((s) => earlier.has(s.id) && !continued.has(s.id)).map((s) => s.id);
  }

  return {
    revisionId: params.revisionId,
    state: match.state,
    confirmedAt: match.confirmed_at ? match.confirmed_at.toISOString() : null,
    canConfirm,
    sheets,
    pages: pages.map((p) => ({ id: p.id, position: p.position, width: p.width, height: p.height, sheetId: p.sheet_id })),
    rows,
    missingSheetIds,
  };
}

class ConfirmRefused extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

const isUniqueViolation = (err: unknown) => !!err && typeof err === 'object' && (err as { code?: unknown }).code === '23505';

export function registerSheetMatchRoutes(app: FastifyInstance, options: SheetMatchRoutesOptions): void {
  const { config, db, notifications } = options;
  const path = '/api/projects/:projectId/documents/:documentId/revisions/:revisionId/sheet-match';

  app.get<{ Params: Params }>(path, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const viewer = await projectViewer(db, config, request, reply, request.params.projectId);
    if (!viewer) return;
    const view = await readView(db, request.params, viewer);
    if (!view) return reply.code(404).send({ error: 'sheet_match_not_found' });
    return reply.code(200).send(view);
  });

  app.post<{ Params: Params; Body: { rows?: unknown } }>(path, { bodyLimit: CONFIRM_BODY_LIMIT }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const params = request.params;
    const viewer = await projectViewer(db, config, request, reply, params.projectId);
    if (!viewer) return;
    // Only a server admin gets this far without a role, and may read but not confirm.
    if (viewer.role === null) return reply.code(404).send({ error: 'project_not_found' });
    if (!(await findMatch(db, params))) return reply.code(404).send({ error: 'sheet_match_not_found' });
    if (!(await mayConfirm(db, viewer.session, params.projectId))) return reply.code(403).send({ error: 'forbidden' });
    const raw = request.body && typeof request.body === 'object' ? (request.body as { rows?: unknown }).rows : undefined;

    const now = new Date();
    let pendingNotif: { recipients: NotificationRecipient[]; input: RecordNotificationInput } | null = null;

    try {
      await db.transaction().execute(async (trx) => {
        pendingNotif = null;
        // The project may have been archived since the request came in. Held so it stays as it is.
        const project = await trx
          .selectFrom('projects')
          .select(['id', 'name'])
          .where('id', '=', params.projectId)
          .where('archived_at', 'is', null)
          .forShare()
          .executeTakeFirst();
        if (!project) throw new ConfirmRefused(404, 'project_not_found');
        // One confirmation of a document at a time, by someone still allowed to.
        const docRow = await trx
          .selectFrom('documents')
          .select(['id', 'number', 'title'])
          .where('id', '=', params.documentId)
          .forUpdate()
          .executeTakeFirst();
        if (!(await mayConfirm(trx, viewer.session, params.projectId, true))) throw new ConfirmRefused(403, 'forbidden');
        const match = await findMatch(trx, params, true);
        if (!match) throw new ConfirmRefused(404, 'sheet_match_not_found');
        if (match.state !== 'proposed') throw new ConfirmRefused(409, 'already_confirmed');

        const [sheets, pages] = await Promise.all([documentSheets(trx, params.documentId), revisionPages(trx, params.revisionId)]);
        const parsed = parseConfirmation(
          raw,
          pages.map((p) => p.id),
          sheets,
        );
        if (!parsed.ok) throw new ConfirmRefused(400, parsed.error);

        for (const row of parsed.rows) {
          let sheetId: string | null = null;
          if (row.choice.kind === 'sheet') sheetId = row.choice.sheetId;
          else if (row.choice.kind === 'new') {
            sheetId = randomUUID();
            await trx
              .insertInto('sheets')
              .values({ id: sheetId, document_id: params.documentId, sheet_number: row.choice.sheetNumber, title: row.choice.title })
              .execute();
          }
          if (sheetId) {
            await trx
              .updateTable('pages')
              .set({ sheet_id: sheetId })
              .where('id', '=', row.pageId)
              .where('revision_id', '=', params.revisionId)
              .execute();
          }
        }

        await trx
          .updateTable('revision_sheet_matches')
          // The database's clock, which also dates the scopes this is compared with.
          .set({ state: 'confirmed', confirmed_by: viewer.session.user.id, confirmed_at: sql<Date>`clock_timestamp()` })
          .where('revision_id', '=', params.revisionId)
          .execute();

        pendingNotif = await runNotificationInSavepoint(trx, notifications?.logger, async () => {
          if (!docRow) return null;
          const recipients = await loadActiveProjectRecipients(trx, params.projectId, {
            excludeUserIds: [viewer.session.user.id],
            documentId: params.documentId,
          });
          if (recipients.length === 0) return null;
          const revRow = await trx
            .selectFrom('revisions')
            .select('label')
            .where('id', '=', params.revisionId)
            .executeTakeFirst();
          const input = buildSheetMatchConfirmedNotification({
            projectId: params.projectId,
            projectName: project.name,
            actorUserId: viewer.session.user.id,
            actorName: viewer.session.user.name,
            documentId: params.documentId,
            documentNumber: docRow.number,
            documentTitle: docRow.title,
            revisionId: params.revisionId,
            revisionLabel: revRow?.label ?? '',
          });
          const written = await insertUserNotificationsInTx(trx, recipients, input, now);
          return written.length > 0 ? { recipients: written, input } : null;
        });
      });
    } catch (err) {
      if (err instanceof ConfirmRefused) return reply.code(err.status).send({ error: err.code });
      if (isUniqueViolation(err)) return reply.code(409).send({ error: 'sheet_number_exists' });
      throw err;
    }

    if (pendingNotif) {
      const { recipients, input } = pendingNotif as { recipients: NotificationRecipient[]; input: RecordNotificationInput };
      await dispatchNotificationChannels(recipients, input, notifications, now);
    }

    const view = await readView(db, params, viewer);
    return reply.code(200).send(view);
  });
}
