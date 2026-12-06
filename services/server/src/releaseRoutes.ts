import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import { extractSessionToken, lookupSession, type UserProfile } from './auth.ts';
import type { ServerConfig } from './config.ts';
import type { Database } from './db.ts';
import type { JobRunner } from './pdfJob.ts';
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
 *   POST /api/projects/:projectId/releases/preview
 *   POST /api/projects/:projectId/releases
 *   GET  /api/projects/:projectId/releases/batches/:batchId
 */

type ProjectParams = { projectId: string };
type BatchParams = { projectId: string; batchId: string };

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

export interface RegisterReleaseRoutesDeps {
  db: Kysely<Database>;
  config: ServerConfig;
  jobRunner: JobRunner;
}

export function registerReleaseRoutes(app: FastifyInstance, deps: RegisterReleaseRoutesDeps): void {
  const { db, config, jobRunner } = deps;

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
      });
      if (!result.ok) return sendWorkflowError(reply, result);
      return reply.code(200).send({ results: result.results });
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
