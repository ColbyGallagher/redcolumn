import { MAX_BATCH_SIZE, type Actor } from '@nb/ops';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import {
  previewAudienceExport,
  readAudienceProjectRegister,
  readAudienceRevisionSnapshot,
} from './audienceExport.ts';
import { extractSessionToken, lookupSession, type UserProfile } from './auth.ts';
import type { BlobStore } from './blobStore.ts';
import { readCarryList } from './carry.ts';
import { readCommentCounts } from './commentCounts.ts';
import type { ServerConfig } from './config.ts';
import type { Database } from './db.ts';
import { loadProjectStatuses, resolveDocumentAccess, resolveProjectAccess, statusRules } from './documentAccess.ts';
import { readHistory } from './history.ts';
import type { OpPipeline, PipelineRejection } from './pipeline.ts';
import { readProjectRegister } from './register.ts';
import { CursorSealer, readFeed } from './syncFeed.ts';
import { getProjectForMember } from './projects.ts';

export interface DocumentRoutesOptions {
  config: ServerConfig;
  db: Kysely<Database>;
  blobStore: BlobStore;
  pipeline: OpPipeline;
}

function rejectionHttpStatus(code: PipelineRejection['code']): number {
  switch (code) {
    case 'forbidden':
      return 403;
    case 'payload_too_large':
      return 413;
    case 'conflict':
    case 'exists':
    case 'op_id_conflict':
      return 409;
    default:
      return 400;
  }
}

async function authenticate(
  request: FastifyRequest,
  reply: FastifyReply,
  options: DocumentRoutesOptions,
): Promise<UserProfile | null> {
  const token = extractSessionToken(request.headers, options.config.sessionCookieName);
  const session = token ? await lookupSession(options.db, token) : null;
  if (!session) {
    reply.code(401).send({ error: 'unauthenticated' });
    return null;
  }
  return session.user;
}

interface RevisionParams {
  projectId: string;
  documentId: string;
  revisionId: string;
}

/**
 * The revision, for a member who may open its document. Every refusal is the same 404, so these
 * routes say nothing about documents the user cannot see.
 */
async function openableRevision(db: Kysely<Database>, user: UserProfile, params: RevisionParams) {
  const access = await resolveDocumentAccess(db, user.id, params.documentId);
  if (!access || access.projectId !== params.projectId) return null;
  const revision = await db
    .selectFrom('revisions')
    .innerJoin('documents', 'documents.id', 'revisions.document_id')
    .innerJoin('projects', 'projects.id', 'documents.project_id')
    .select([
      'revisions.id as id',
      'revisions.label as label',
      'revisions.file_sha256 as file_sha256',
      'revisions.file_size as file_size',
      'revisions.page_count as page_count',
      'revisions.processing_status as processing_status',
      'documents.number as document_number',
      'documents.title as document_title',
      'projects.name as project_name',
    ])
    .where('revisions.id', '=', params.revisionId)
    .where('revisions.document_id', '=', params.documentId)
    .executeTakeFirst();
  return revision ? { access, revision } : null;
}

/** Listing a project's documents, and what the viewer needs to open one of their revisions. */
export function registerDocumentRoutes(app: FastifyInstance, options: DocumentRoutesOptions): void {
  const { config, db, blobStore, pipeline } = options;
  // Cursors for the history's older pages; they stop opening when the server restarts. This sealer is
  // deliberately its own, with its own random key, and is not the sync feed's: a history cursor can then
  // never open as a feed cursor, or the reverse, whatever either is bound to. Do not share the two.
  const cursors = new CursorSealer();

  app.get<{ Params: { projectId: string } }>('/api/projects/:projectId/documents', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const user = await authenticate(request, reply, options);
    if (!user) return;
    const membership = await getProjectForMember(db, request.params.projectId, user.id);
    if (!membership.ok) return reply.code(membership.status).send({ error: membership.code });

    const rows = await db
      .selectFrom('documents')
      .leftJoin('revisions', 'revisions.document_id', 'documents.id')
      .leftJoin('revision_sheet_matches', 'revision_sheet_matches.revision_id', 'revisions.id')
      .leftJoin('revisions as source', (join) =>
        join.onRef('source.id', '=', 'revisions.derived_from_revision_id').onRef('source.document_id', '=', 'documents.id'),
      )
      .leftJoin('users as issuer', 'issuer.id', 'revisions.issued_by')
      .leftJoin('document_uploads as upload', 'upload.revision_id', 'revisions.id')
      .select([
        'documents.id as document_id',
        'documents.number as number',
        'documents.title as title',
        'revisions.id as revision_id',
        'revisions.label as label',
        'revisions.file_size as file_size',
        'revisions.page_count as page_count',
        'revisions.processing_status as processing_status',
        'revisions.processing_error as processing_error',
        'revisions.created_at as revision_created_at',
        'revision_sheet_matches.state as sheet_match',
        'source.id as source_id',
        'source.label as source_label',
        'revisions.derived_summary as derived_summary',
        'issuer.name as issuer_name',
        'upload.filename as file_name',
      ])
      .where('documents.project_id', '=', request.params.projectId)
      .orderBy('documents.number', 'asc')
      .orderBy('revisions.created_at', 'asc')
      .execute();

    const documents = new Map<string, { id: string; number: string; title: string; revisions: unknown[] }>();
    for (const row of rows) {
      let document = documents.get(row.document_id);
      if (!document) {
        document = { id: row.document_id, number: row.number, title: row.title, revisions: [] };
        documents.set(row.document_id, document);
      }
      if (row.revision_id) {
        document.revisions.push({
          id: row.revision_id,
          label: row.label,
          // Null for a revision that did not come in as an upload.
          fileName: row.file_name ?? null,
          fileSize: Number(row.file_size),
          pageCount: row.page_count,
          processingStatus: row.processing_status,
          processingError: row.processing_error,
          createdAt: row.revision_created_at?.toISOString() ?? null,
          // Null for a first revision, whose pages took their sheets as they were read.
          sheetMatch: row.sheet_match ?? null,
          // Null for a revision uploaded as it is.
          derivedFrom: row.source_id
            ? { revisionId: row.source_id, label: row.source_label, by: row.issuer_name ?? null, summary: row.derived_summary ?? null }
            : null,
        });
      }
    }
    const counts = await readCommentCounts(db, user.id, request.params.projectId, [...documents.keys()]);
    return reply.code(200).send({
      role: membership.role,
      documents: [...documents.values()].map((d) => ({ ...d, comments: counts?.get(d.id) ?? null })),
    });
  });

  // Live register across all documents of the project, filtered by row-level security and
  // optionally intersected with what `audienceLaneId` may see.
  app.get<{ Params: { projectId: string }; Querystring: { audienceLaneId?: string } }>(
    '/api/projects/:projectId/register',
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      const user = await authenticate(request, reply, options);
      if (!user) return;
      const rawAudience = request.query.audienceLaneId;
      if (rawAudience !== undefined && rawAudience !== '') {
        if (typeof rawAudience !== 'string' || rawAudience.length > 128) {
          return reply.code(400).send({ error: 'invalid_audience_lane_id' });
        }
        const result = await readAudienceProjectRegister(db, user.id, request.params.projectId, rawAudience);
        if (result.kind === 'denied') return reply.code(404).send({ error: 'project_not_found' });
        return reply.code(200).send(result.register);
      }
      const result = await readProjectRegister(db, user.id, request.params.projectId);
      if (result.kind === 'denied') return reply.code(404).send({ error: 'project_not_found' });
      return reply.code(200).send(result.register);
    },
  );

  // Preview of what an audience-limited export includes vs withholds from the caller's view.
  app.post<{
    Params: { projectId: string };
    Body: { audienceLaneId?: unknown; revisionId?: unknown };
  }>('/api/projects/:projectId/exports/preview', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const user = await authenticate(request, reply, options);
    if (!user) return;
    const body = request.body && typeof request.body === 'object' ? request.body : {};
    const rawAudience = (body as { audienceLaneId?: unknown }).audienceLaneId;
    const rawRevision = (body as { revisionId?: unknown }).revisionId;

    let audienceLaneId: string | null = null;
    if (rawAudience !== undefined && rawAudience !== null && rawAudience !== '') {
      if (typeof rawAudience !== 'string' || rawAudience.length > 128) {
        return reply.code(400).send({ error: 'invalid_audience_lane_id' });
      }
      audienceLaneId = rawAudience;
    }

    let revisionId: string | null = null;
    if (rawRevision !== undefined && rawRevision !== null && rawRevision !== '') {
      if (typeof rawRevision !== 'string' || rawRevision.length > 128) {
        return reply.code(400).send({ error: 'invalid_revision_id' });
      }
      revisionId = rawRevision;
    }

    const result = await previewAudienceExport(db, user.id, request.params.projectId, {
      audienceLaneId,
      revisionId,
    });
    if (result.kind === 'denied') return reply.code(404).send({ error: 'project_not_found' });
    return reply.code(200).send(result.preview);
  });

  // RLS-filtered snapshot of a revision's markups, issues, and responses, for Bluebeam PDF export.
  // Optionally intersected with `audienceLaneId` for audience-limited annotated PDF exports.
  app.get<{ Params: RevisionParams; Querystring: { audienceLaneId?: string } }>(
    '/api/projects/:projectId/documents/:documentId/revisions/:revisionId/snapshot',
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      const user = await authenticate(request, reply, options);
      if (!user) return;
      const found = await openableRevision(db, user, request.params);
      if (!found) return reply.code(404).send({ error: 'revision_not_found' });
      const { access, revision } = found;
      if (revision.processing_status !== 'ready') {
        return reply.code(409).send({ error: 'revision_not_ready', processingStatus: revision.processing_status });
      }

      const rawAudience = request.query.audienceLaneId;
      let laneId = access.laneId;
      let state;
      let members: { userId: string; name: string }[];

      if (rawAudience !== undefined && rawAudience !== '') {
        if (typeof rawAudience !== 'string' || rawAudience.length > 128) {
          return reply.code(400).send({ error: 'invalid_audience_lane_id' });
        }
        const audienceSnap = await readAudienceRevisionSnapshot(
          db,
          user.id,
          access.projectId,
          access.documentId,
          rawAudience,
        );
        if (audienceSnap.kind === 'denied') return reply.code(404).send({ error: 'revision_not_found' });
        laneId = audienceSnap.laneId;
        state = audienceSnap.state;
        members = audienceSnap.members;
      } else {
        const feed = await readFeed(db, user.id, access.documentId, null);
        if (feed.kind !== 'snapshot') return reply.code(404).send({ error: 'revision_not_found' });
        state = feed.state;
        members = await db
          .selectFrom('project_members')
          .innerJoin('users', 'users.id', 'project_members.user_id')
          .select(['users.id as userId', 'users.name as name'])
          .where('project_members.project_id', '=', access.projectId)
          .execute();
      }

      const pages = await db
        .selectFrom('pages')
        .leftJoin('sheets', 'sheets.id', 'pages.sheet_id')
        .select(['pages.id as id', 'pages.position as position', 'sheets.sheet_number as sheet_number'])
        .where('pages.revision_id', '=', revision.id)
        .orderBy('pages.position', 'asc')
        .execute();

      return reply.code(200).send({
        project: { id: access.projectId, name: revision.project_name },
        document: { id: access.documentId, number: revision.document_number, title: revision.document_title },
        revision: { id: revision.id, label: revision.label, pageCount: revision.page_count },
        pages: pages.map((p) => p.id),
        pageLabels: pages.map((p) => p.sheet_number ?? null),
        laneId,
        statuses: await loadProjectStatuses(db, access.projectId),
        members,
        state,
      });
    },
  );

  app.get<{ Params: RevisionParams }>(
    '/api/projects/:projectId/documents/:documentId/revisions/:revisionId/open',
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      const user = await authenticate(request, reply, options);
      if (!user) return;
      const found = await openableRevision(db, user, request.params);
      if (!found) return reply.code(404).send({ error: 'revision_not_found' });
      const { access, revision } = found;
      if (revision.processing_status !== 'ready') {
        return reply.code(409).send({ error: 'revision_not_ready', processingStatus: revision.processing_status });
      }

      const pages = await db
        .selectFrom('pages')
        .select(['id', 'position'])
        .where('revision_id', '=', revision.id)
        .orderBy('position', 'asc')
        .execute();
      // Names for the authors of markups, including people who have since left the project.
      const members = await db
        .selectFrom('project_members')
        .innerJoin('users', 'users.id', 'project_members.user_id')
        .select(['users.id as userId', 'users.name as name'])
        .where('project_members.project_id', '=', access.projectId)
        .execute();

      return reply.code(200).send({
        project: { id: access.projectId, name: revision.project_name },
        document: { id: access.documentId, number: revision.document_number, title: revision.document_title },
        revision: {
          id: revision.id,
          label: revision.label,
          fileSha256: revision.file_sha256,
          fileSize: Number(revision.file_size),
          pageCount: revision.page_count,
        },
        pages: pages.map((p) => p.id),
        streamId: access.documentId,
        projectStreamId: access.projectId,
        scopeId: access.scopeId,
        laneId: access.laneId,
        role: access.role,
        statuses: await loadProjectStatuses(db, access.projectId),
        rules: statusRules(access),
        user: { id: user.id, name: user.name },
        members,
      });
    },
  );

  // What happened to the document and its issues. Only changes the person may see are returned, and
  // a document they cannot open is the same 404 as one that does not exist.
  app.get<{ Params: { projectId: string; documentId: string }; Querystring: { markupId?: string; before?: string } }>(
    '/api/projects/:projectId/documents/:documentId/history',
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      const user = await authenticate(request, reply, options);
      if (!user) return;
      const { markupId, before } = request.query;
      if (markupId !== undefined && (typeof markupId !== 'string' || !markupId || markupId.length > 200)) {
        return reply.code(400).send({ error: 'invalid_markup_id' });
      }
      // A cursor that is not the person's for this document and markup is the same 404 as a document that is not there.
      if (before !== undefined && (typeof before !== 'string' || !before || before.length > 400)) {
        return reply.code(404).send({ error: 'document_not_found' });
      }
      const history = await readHistory(db, cursors, user.id, request.params.projectId, request.params.documentId, markupId ?? null, before ?? null);
      if (history.kind === 'denied') return reply.code(404).send({ error: 'document_not_found' });
      return reply.code(200).send({ entries: history.entries, next: history.next });
    },
  );

  // The open comments of earlier revisions, with where each stands on this one.
  app.get<{ Params: RevisionParams }>(
    '/api/projects/:projectId/documents/:documentId/revisions/:revisionId/carry',
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      const user = await authenticate(request, reply, options);
      if (!user) return;
      const list = await readCarryList(db, user.id, request.params);
      if (!list) return reply.code(404).send({ error: 'revision_not_found' });
      // Says whether the operator turned AI placement on, so the app can offer it.
      return reply.code(200).send(config.aiPlacement ? { ...list, aiPlacement: true } : list);
    },
  );

  app.get<{ Params: RevisionParams }>(
    '/api/projects/:projectId/documents/:documentId/revisions/:revisionId/file',
    async (request, reply) => {
      const user = await authenticate(request, reply, options);
      if (!user) return;
      const found = await openableRevision(db, user, request.params);
      if (!found) return reply.code(404).send({ error: 'revision_not_found' });
      const stat = await blobStore.stat(found.access.projectId, found.revision.file_sha256);
      const stream = stat ? await blobStore.get(found.access.projectId, found.revision.file_sha256) : null;
      if (!stat || !stream) return reply.code(404).send({ error: 'file_not_found' });
      reply.header('Content-Type', 'application/pdf');
      reply.header('Content-Length', String(stat.sizeBytes));
      // Kept out of the browser's cache, so losing access also loses the way to read it again.
      reply.header('Cache-Control', 'no-store');
      reply.header('X-Content-Type-Options', 'nosniff');
      return reply.code(200).send(stream);
    },
  );

  // One-shot atomic batch submission (e.g. local PDF import), using the exact same pipeline,
  // authorization, and broadcast path as WebSocket frames.
  app.post<{ Params: { projectId: string; streamId: string }; Body: { ops?: unknown } }>(
    '/api/projects/:projectId/streams/:streamId/ops',
    { bodyLimit: config.maxBatchBytes + 64 * 1024 },
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      const user = await authenticate(request, reply, options);
      if (!user) return;

      const { projectId, streamId } = request.params;
      if (streamId === projectId) {
        const access = await resolveProjectAccess(db, user.id, projectId);
        if (!access) return reply.code(404).send({ error: 'stream_not_found' });
      } else {
        const access = await resolveDocumentAccess(db, user.id, streamId);
        if (!access || access.projectId !== projectId) return reply.code(404).send({ error: 'stream_not_found' });
      }

      const rawOps = request.body && typeof request.body === 'object' ? request.body.ops : undefined;
      if (!Array.isArray(rawOps) || rawOps.length === 0 || rawOps.length > MAX_BATCH_SIZE) {
        return reply.code(400).send({ error: 'invalid_request' });
      }
      for (const raw of rawOps) {
        if (!raw || typeof raw !== 'object' || (raw as { streamId?: unknown }).streamId !== streamId) {
          return reply.code(400).send({ error: 'stream_mismatch' });
        }
      }

      const actor: Actor = { userId: user.id, partyId: null, groupId: null };
      const submitOptions = { clientWrite: true };
      const single = rawOps.length === 1 && (rawOps[0] as { batchId?: unknown }).batchId === undefined;
      if (single) {
        const ack = await pipeline.submitOperation(rawOps[0], actor, undefined, submitOptions);
        if (ack.ok) {
          return reply.code(200).send({ ok: true, streamId, results: [ack] });
        }
        return reply.code(rejectionHttpStatus(ack.rejection.code)).send({
          ok: false,
          error: ack.rejection.code,
          index: 0,
          opId: ack.opId,
          rejection: ack.rejection,
        });
      }

      const ack = await pipeline.submitBatch(rawOps, actor, undefined, submitOptions);
      if (ack.ok) {
        return reply.code(200).send({ ok: true, streamId: ack.streamId, results: ack.results });
      }
      return reply.code(rejectionHttpStatus(ack.rejection.code)).send({
        ok: false,
        error: ack.rejection.code,
        index: ack.index,
        opId: ack.opId,
        rejection: ack.rejection,
      });
    },
  );
}
