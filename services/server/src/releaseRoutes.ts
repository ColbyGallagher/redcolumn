import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import { extractSessionToken, lookupSession, type UserProfile } from './auth.ts';
import type { Broadcaster } from './broadcaster.ts';
import type { ServerConfig } from './config.ts';
import type { Database } from './db.ts';
import type { NotificationDispatchDeps } from './notificationStore.ts';
import type { JobRunner } from './pdfJob.ts';
import {
  checkerDeleteItem,
  checkerEditItem,
  isCheckerItemKind,
  parseCheckerNote,
  parseCheckerPatch,
  readCheckerHistory,
} from './checkerActions.ts';
import {
  approveCheckedItems,
  getReleaseBatch,
  isValidBatchId,
  listWorkflowItems,
  MAX_WORKFLOW_ITEMS_PER_REQUEST,
  previewRelease,
  returnCheckedItems,
  startReleaseBatch,
  submitForCheck,
  type ReleaseItemInput,
  type WorkflowError,
  type WorkflowItemKind,
  type WorkflowItemRef,
} from './releaseStore.ts';

/*
 * Checking & release workflow endpoints for a project:
 *   GET  /api/projects/:projectId/workflow/items
 *   POST /api/projects/:projectId/checking/submit
 *   POST /api/projects/:projectId/checking/approve
 *   POST /api/projects/:projectId/checking/return
 *   POST /api/projects/:projectId/checking/edit
 *   POST /api/projects/:projectId/checking/delete
 *   GET  /api/projects/:projectId/checking/history/:itemKind/:itemId
 *   POST /api/projects/:projectId/releases/preview
 *   POST /api/projects/:projectId/releases
 *   GET  /api/projects/:projectId/releases/batches/:batchId
 */

type ProjectParams = { projectId: string };
type BatchParams = { projectId: string; batchId: string };
type HistoryParams = { projectId: string; itemKind: string; itemId: string };

const VALID_KINDS = new Set<string>(['issue', 'markup', 'response', 'statusEvent']);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

async function authenticate(
  request: FastifyRequest,
  reply: FastifyReply,
  db: Kysely<Database>,
  config: ServerConfig,
): Promise<UserProfile | null> {
  const token = extractSessionToken(request.headers, config.sessionCookieName);
  const session = token ? await lookupSession(db, token) : null;
  if (!session) {
    reply.code(401).send({ error: 'unauthenticated' });
    return null;
  }
  return session.user;
}

function sendWorkflowError(reply: FastifyReply, err: WorkflowError): FastifyReply {
  return reply.code(err.status).send({
    error: err.code,
    ...(err.detail ? { detail: err.detail } : {}),
  });
}

function readOptionalShortString(raw: unknown, field: string): { ok: true; value: string | undefined } | { ok: false; detail: string } {
  if (raw === undefined || raw === null) return { ok: true, value: undefined };
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 128) {
    return { ok: false, detail: `${field} must be a non-empty short string` };
  }
  return { ok: true, value: raw };
}

function parseWorkflowItems(raw: unknown): { ok: true; items: WorkflowItemRef[] } | { ok: false; detail: string } {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_WORKFLOW_ITEMS_PER_REQUEST) {
    return { ok: false, detail: `items must be an array of 1..${MAX_WORKFLOW_ITEMS_PER_REQUEST} entries` };
  }
  const items: WorkflowItemRef[] = [];
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i];
    if (!isRecord(entry) || typeof entry.kind !== 'string' || !VALID_KINDS.has(entry.kind) || typeof entry.id !== 'string' || entry.id.length === 0 || entry.id.length > 128) {
      return { ok: false, detail: `items[${i}] must have valid kind and id` };
    }
    items.push({ kind: entry.kind as WorkflowItemKind, id: entry.id });
  }
  return { ok: true, items };
}

function parseReleaseItems(raw: unknown): { ok: true; items: ReleaseItemInput[] } | { ok: false; detail: string } {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_WORKFLOW_ITEMS_PER_REQUEST) {
    return { ok: false, detail: `items must be an array of 1..${MAX_WORKFLOW_ITEMS_PER_REQUEST} entries` };
  }
  const items: ReleaseItemInput[] = [];
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i];
    if (!isRecord(entry) || typeof entry.kind !== 'string' || !VALID_KINDS.has(entry.kind) || typeof entry.id !== 'string' || entry.id.length === 0 || entry.id.length > 128) {
      return { ok: false, detail: `items[${i}] must have valid kind and id` };
    }
    if (entry.expectedRev !== undefined && (typeof entry.expectedRev !== 'number' || !Number.isSafeInteger(entry.expectedRev) || entry.expectedRev < 1)) {
      return { ok: false, detail: `items[${i}].expectedRev must be a positive integer` };
    }
    items.push({
      kind: entry.kind as WorkflowItemKind,
      id: entry.id,
      ...(entry.expectedRev !== undefined ? { expectedRev: entry.expectedRev } : {}),
    });
  }
  return { ok: true, items };
}

function parseOptionalStringArray(raw: unknown, field: string): { ok: true; value: string[] | undefined } | { ok: false; detail: string } {
  if (raw === undefined || raw === null) return { ok: true, value: undefined };
  if (!Array.isArray(raw) || !raw.every((v) => typeof v === 'string' && v.length > 0 && v.length <= 128)) {
    return { ok: false, detail: `${field} must be an array of non-empty strings` };
  }
  return { ok: true, value: raw as string[] };
}

/** The item a checker edit or delete names, or the response to send instead. */
function parseCheckerTarget(
  body: Record<string, unknown>,
): { ok: true; kind: 'issue' | 'markup' | 'response'; id: string } | { ok: false; status: 400; error: string; detail: string } {
  if (body.itemKind === 'statusEvent') {
    return { ok: false, status: 400, error: 'invalid_state', detail: 'Status events are immutable and cannot be changed by a checker' };
  }
  if (!isCheckerItemKind(body.itemKind) || typeof body.itemId !== 'string' || body.itemId.length === 0 || body.itemId.length > 128) {
    return { ok: false, status: 400, error: 'invalid_request', detail: 'itemKind and itemId must name an issue, markup or response' };
  }
  return { ok: true, kind: body.itemKind, id: body.itemId };
}

function parseExpectedRev(raw: unknown): { ok: true; value: number | undefined } | { ok: false; detail: string } {
  if (raw === undefined || raw === null) return { ok: true, value: undefined };
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1) return { ok: false, detail: 'expectedRev must be a positive integer' };
  return { ok: true, value: raw };
}

export interface RegisterReleaseRoutesDeps {
  db: Kysely<Database>;
  config: ServerConfig;
  jobRunner: JobRunner;
  notifications?: NotificationDispatchDeps;
  broadcaster?: Broadcaster;
}

export function registerReleaseRoutes(app: FastifyInstance, deps: RegisterReleaseRoutesDeps): void {
  const { db, config, jobRunner, notifications, broadcaster } = deps;

  app.get<{ Params: ProjectParams; Querystring: { scopeId?: string | string[] } }>(
    '/api/projects/:projectId/workflow/items',
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      const user = await authenticate(request, reply, db, config);
      if (!user) return;
      const rawScopeId = request.query?.scopeId;
      if (Array.isArray(rawScopeId)) {
        return reply.code(400).send({ error: 'invalid_request', detail: 'scopeId may only be given once' });
      }
      const scopeId = typeof rawScopeId === 'string' && rawScopeId.length > 0 ? rawScopeId : undefined;
      const result = await listWorkflowItems(db, {
        projectId: request.params.projectId,
        ...(scopeId ? { scopeId } : {}),
        actorUserId: user.id,
      });
      if (!result.ok) return sendWorkflowError(reply, result);
      return reply.code(200).send(result.overview);
    },
  );

  app.post<{ Params: ProjectParams; Body: unknown }>(
    '/api/projects/:projectId/checking/submit',
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      const user = await authenticate(request, reply, db, config);
      if (!user) return;
      const body = isRecord(request.body) ? request.body : {};
      const scope = readOptionalShortString(body.scopeId, 'scopeId');
      const items = parseWorkflowItems(body.items);
      if (!scope.ok || !items.ok) {
        return reply.code(400).send({ error: 'invalid_request', detail: !scope.ok ? scope.detail : !items.ok ? items.detail : '' });
      }
      const result = await submitForCheck(db, {
        projectId: request.params.projectId,
        ...(scope.value ? { scopeId: scope.value } : {}),
        actorUserId: user.id,
        items: items.items,
        notifications,
      });
      if (!result.ok) return sendWorkflowError(reply, result);
      return reply.code(200).send({ results: result.results });
    },
  );

  app.post<{ Params: ProjectParams; Body: unknown }>(
    '/api/projects/:projectId/checking/approve',
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      const user = await authenticate(request, reply, db, config);
      if (!user) return;
      const body = isRecord(request.body) ? request.body : {};
      const scope = readOptionalShortString(body.scopeId, 'scopeId');
      const gate = readOptionalShortString(body.gateId, 'gateId');
      const items = parseWorkflowItems(body.items);
      if (!scope.ok || !gate.ok || !items.ok) {
        const detail = !scope.ok ? scope.detail : !gate.ok ? gate.detail : !items.ok ? items.detail : '';
        return reply.code(400).send({ error: 'invalid_request', detail });
      }
      const result = await approveCheckedItems(db, {
        projectId: request.params.projectId,
        ...(scope.value ? { scopeId: scope.value } : {}),
        ...(gate.value ? { gateId: gate.value } : {}),
        actorUserId: user.id,
        items: items.items,
      });
      if (!result.ok) return sendWorkflowError(reply, result);
      return reply.code(200).send({ results: result.results });
    },
  );

  app.post<{ Params: ProjectParams; Body: unknown }>(
    '/api/projects/:projectId/checking/return',
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      const user = await authenticate(request, reply, db, config);
      if (!user) return;
      const body = isRecord(request.body) ? request.body : {};
      const scope = readOptionalShortString(body.scopeId, 'scopeId');
      const gate = readOptionalShortString(body.gateId, 'gateId');
      const items = parseWorkflowItems(body.items);
      if (body.note !== undefined && body.note !== null && typeof body.note !== 'string') {
        return reply.code(400).send({ error: 'invalid_request', detail: 'note must be a string' });
      }
      if (!scope.ok || !gate.ok || !items.ok) {
        const detail = !scope.ok ? scope.detail : !gate.ok ? gate.detail : !items.ok ? items.detail : '';
        return reply.code(400).send({ error: 'invalid_request', detail });
      }
      const result = await returnCheckedItems(db, {
        projectId: request.params.projectId,
        ...(scope.value ? { scopeId: scope.value } : {}),
        ...(gate.value ? { gateId: gate.value } : {}),
        ...(typeof body.note === 'string' ? { note: body.note } : {}),
        actorUserId: user.id,
        items: items.items,
        notifications,
      });
      if (!result.ok) return sendWorkflowError(reply, result);
      return reply.code(200).send({ results: result.results });
    },
  );

  app.post<{ Params: ProjectParams; Body: unknown }>(
    '/api/projects/:projectId/checking/edit',
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      const user = await authenticate(request, reply, db, config);
      if (!user) return;
      const body = isRecord(request.body) ? request.body : {};
      const target = parseCheckerTarget(body);
      if (!target.ok) return reply.code(target.status).send({ error: target.error, detail: target.detail });
      const scope = readOptionalShortString(body.scopeId, 'scopeId');
      const gate = readOptionalShortString(body.gateId, 'gateId');
      const note = parseCheckerNote(body.note);
      const patch = parseCheckerPatch(target.kind, body.patch);
      const expected = parseExpectedRev(body.expectedRev);
      if (!scope.ok || !gate.ok || !note.ok || !patch.ok || !expected.ok) {
        const detail = !scope.ok ? scope.detail : !gate.ok ? gate.detail : !note.ok ? note.detail : !patch.ok ? patch.detail : !expected.ok ? expected.detail : '';
        return reply.code(400).send({ error: 'invalid_request', detail });
      }
      const result = await checkerEditItem(db, {
        projectId: request.params.projectId,
        ...(scope.value ? { scopeId: scope.value } : {}),
        actorUserId: user.id,
        itemKind: target.kind,
        itemId: target.id,
        ...(gate.value ? { gateId: gate.value } : {}),
        patch: { field: patch.field, value: patch.value },
        note: note.note,
        ...(expected.value !== undefined ? { expectedRev: expected.value } : {}),
        notifications,
        broadcaster,
      });
      if (!result.ok) return sendWorkflowError(reply, result);
      return reply.code(200).send({ ok: true, ...result.result });
    },
  );

  app.post<{ Params: ProjectParams; Body: unknown }>(
    '/api/projects/:projectId/checking/delete',
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      const user = await authenticate(request, reply, db, config);
      if (!user) return;
      const body = isRecord(request.body) ? request.body : {};
      const target = parseCheckerTarget(body);
      if (!target.ok) return reply.code(target.status).send({ error: target.error, detail: target.detail });
      const scope = readOptionalShortString(body.scopeId, 'scopeId');
      const gate = readOptionalShortString(body.gateId, 'gateId');
      const note = parseCheckerNote(body.note);
      const expected = parseExpectedRev(body.expectedRev);
      if (!scope.ok || !gate.ok || !note.ok || !expected.ok) {
        const detail = !scope.ok ? scope.detail : !gate.ok ? gate.detail : !note.ok ? note.detail : !expected.ok ? expected.detail : '';
        return reply.code(400).send({ error: 'invalid_request', detail });
      }
      const result = await checkerDeleteItem(db, {
        projectId: request.params.projectId,
        ...(scope.value ? { scopeId: scope.value } : {}),
        actorUserId: user.id,
        itemKind: target.kind,
        itemId: target.id,
        ...(gate.value ? { gateId: gate.value } : {}),
        note: note.note,
        ...(expected.value !== undefined ? { expectedRev: expected.value } : {}),
        notifications,
        broadcaster,
      });
      if (!result.ok) return sendWorkflowError(reply, result);
      return reply.code(200).send({ ok: true, ...result.result });
    },
  );

  app.get<{ Params: HistoryParams; Querystring: { scopeId?: string | string[] } }>(
    '/api/projects/:projectId/checking/history/:itemKind/:itemId',
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      const user = await authenticate(request, reply, db, config);
      if (!user) return;
      const rawScopeId = request.query?.scopeId;
      if (Array.isArray(rawScopeId)) {
        return reply.code(400).send({ error: 'invalid_request', detail: 'scopeId may only be given once' });
      }
      const scopeId = typeof rawScopeId === 'string' && rawScopeId.length > 0 ? rawScopeId : undefined;
      const { itemKind, itemId } = request.params;
      // A kind with no checker history is told no more than an item that does not exist.
      if (!isCheckerItemKind(itemKind) || itemId.length === 0 || itemId.length > 128) {
        return reply.code(404).send({ error: 'not_found' });
      }
      const result = await readCheckerHistory(db, {
        projectId: request.params.projectId,
        ...(scopeId ? { scopeId } : {}),
        actorUserId: user.id,
        itemKind,
        itemId,
      });
      if (!result.ok) return sendWorkflowError(reply, result);
      return reply.code(200).send(result.history);
    },
  );

  app.post<{ Params: ProjectParams; Body: unknown }>(
    '/api/projects/:projectId/releases/preview',
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      const user = await authenticate(request, reply, db, config);
      if (!user) return;
      const body = isRecord(request.body) ? request.body : {};
      const scope = readOptionalShortString(body.scopeId, 'scopeId');
      const gate = readOptionalShortString(body.gateId, 'gateId');
      const targets = parseOptionalStringArray(body.targetLaneIds, 'targetLaneIds');
      const items = parseWorkflowItems(body.items);
      if (!scope.ok || !gate.ok || !gate.value || !targets.ok || !items.ok) {
        const detail = !scope.ok
          ? scope.detail
          : !gate.ok || !gate.value
            ? 'gateId is required'
            : !targets.ok
              ? targets.detail
              : !items.ok
                ? items.detail
                : '';
        return reply.code(400).send({ error: 'invalid_request', detail });
      }
      const result = await previewRelease(db, {
        projectId: request.params.projectId,
        ...(scope.value ? { scopeId: scope.value } : {}),
        actorUserId: user.id,
        gateId: gate.value,
        ...(targets.value ? { targetLaneIds: targets.value } : {}),
        items: items.items,
      });
      if (!result.ok) return sendWorkflowError(reply, result);
      return reply.code(200).send(result.preview);
    },
  );

  app.post<{ Params: ProjectParams; Body: unknown }>(
    '/api/projects/:projectId/releases',
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      const user = await authenticate(request, reply, db, config);
      if (!user) return;
      const body = isRecord(request.body) ? request.body : {};
      const batchId = body.batchId;
      if (!isValidBatchId(batchId)) {
        return reply.code(400).send({ error: 'invalid_batch_id' });
      }
      const scope = readOptionalShortString(body.scopeId, 'scopeId');
      const gate = readOptionalShortString(body.gateId, 'gateId');
      const targets = parseOptionalStringArray(body.targetLaneIds, 'targetLaneIds');
      const items = parseReleaseItems(body.items);
      if (!scope.ok || !gate.ok || !gate.value || !targets.ok || !items.ok) {
        const detail = !scope.ok
          ? scope.detail
          : !gate.ok || !gate.value
            ? 'gateId is required'
            : !targets.ok
              ? targets.detail
              : !items.ok
                ? items.detail
                : '';
        return reply.code(400).send({ error: 'invalid_request', detail });
      }
      const result = await startReleaseBatch(db, jobRunner, {
        batchId,
        projectId: request.params.projectId,
        ...(scope.value ? { scopeId: scope.value } : {}),
        actorUserId: user.id,
        gateId: gate.value,
        ...(targets.value ? { targetLaneIds: targets.value } : {}),
        items: items.items,
        ...(body.retryFailed === true ? { retryFailed: true } : {}),
      });
      if (!result.ok) return sendWorkflowError(reply, result);
      return reply.code(result.status).send(result.batch);
    },
  );

  app.get<{ Params: BatchParams }>(
    '/api/projects/:projectId/releases/batches/:batchId',
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      const user = await authenticate(request, reply, db, config);
      if (!user) return;
      const result = await getReleaseBatch(db, {
        projectId: request.params.projectId,
        batchId: request.params.batchId,
        actorUserId: user.id,
      });
      if (!result.ok) return sendWorkflowError(reply, result);
      return reply.code(200).send(result.batch);
    },
  );
}
