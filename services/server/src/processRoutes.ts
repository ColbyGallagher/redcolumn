import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import { extractSessionToken, lookupSession, type UserProfile } from './auth.ts';
import type { Broadcaster } from './broadcaster.ts';
import type { ServerConfig } from './config.ts';
import type { Logger } from 'pino';
import type { Database } from './db.ts';
import type { NotificationSink } from './notifications.ts';
import type { EmailTransport } from './smtpMailer.ts';
import { listLaneNoticesForMember, previewProcessAccess } from './accessPreview.ts';
import {
  PROCESS_PRESET_IDS,
  parseProcessSettings,
  type Perspective,
  type ProcessPresetId,
} from './processSettings.ts';
import {
  callerOf,
  canManageProcess,
  checkCandidate,
  loadProcess,
  presentProcess,
  previewViewAs,
  saveProcess,
  type CandidateInput,
  type Caller,
  type ProcessError,
} from './processStore.ts';

/*
 * The review process of a project, for its settings editor:
 *   GET  /api/projects/:projectId/process            what is set now, and whether the caller may change it
 *   POST /api/projects/:projectId/process/validate   checks settings (or a preset) without storing them
 *   PUT  /api/projects/:projectId/process            validates, then stores
 *   POST /api/projects/:projectId/process/view-as    what a side, firm or person would see and do
 *
 * Anyone who is not a member of the project is told "not found". A member who is not an admin may
 * read the process (without other sides' people) and nothing else.
 */

type Params = { projectId: string };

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

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function sendError(reply: FastifyReply, err: ProcessError): FastifyReply {
  return reply.code(err.status).send({
    error: err.code,
    ...(err.issues ? { issues: err.issues } : {}),
    ...(err.laneIds ? { laneIds: err.laneIds } : {}),
    ...(err.gateIds ? { gateIds: err.gateIds } : {}),
  });
}

type BodyRead<T> = { ok: true; value: T } | { ok: false; reason: string };

function readScopeId(body: Record<string, unknown>): BodyRead<string | undefined> {
  const raw = body.scopeId;
  if (raw === undefined || raw === null) return { ok: true, value: undefined };
  return typeof raw === 'string' && raw.length > 0 && raw.length <= 128 ? { ok: true, value: raw } : { ok: false, reason: 'scopeId must be a text' };
}

/** The settings or preset a request carries. `required` says whether having neither is an error. */
function readCandidate(body: Record<string, unknown>, required: boolean): BodyRead<CandidateInput | null> {
  const hasSettings = body.settings !== undefined && body.settings !== null;
  const hasPreset = body.preset !== undefined && body.preset !== null;
  if (hasSettings && hasPreset) return { ok: false, reason: 'Send settings or a preset, not both' };
  if (hasPreset) {
    return (PROCESS_PRESET_IDS as readonly unknown[]).includes(body.preset)
      ? { ok: true, value: { kind: 'preset', preset: body.preset as ProcessPresetId } }
      : { ok: false, reason: 'Unknown preset' };
  }
  if (hasSettings) {
    const parsed = parseProcessSettings(body.settings);
    return parsed.ok ? { ok: true, value: { kind: 'settings', settings: parsed.value } } : { ok: false, reason: parsed.reason };
  }
  return required ? { ok: false, reason: 'Send settings or a preset' } : { ok: true, value: null };
}

function readPerspective(raw: unknown): BodyRead<Perspective> {
  if (!isRecord(raw)) return { ok: false, reason: 'perspective must be an object' };
  const text = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 128;
  if (text(raw.laneId)) return { ok: true, value: { laneId: raw.laneId } };
  if (text(raw.partyId)) return { ok: true, value: { partyId: raw.partyId } };
  if (text(raw.userId)) return { ok: true, value: { userId: raw.userId } };
  return { ok: false, reason: 'perspective needs a laneId, partyId or userId' };
}

export interface ProcessRoutesOptions {
  notifications?: NotificationSink;
  emailTransport?: EmailTransport;
  logger?: Logger;
  broadcaster?: Broadcaster;
  /** Called after process settings are saved so open WebSockets re-check roles and rules live. */
  onProcessChanged?: () => void;
}

export function registerProcessRoutes(
  app: FastifyInstance,
  db: Kysely<Database>,
  config: ServerConfig,
  options: ProcessRoutesOptions = {},
): void {
  /** Signs the caller in and finds their place on the project; a non-member gets "not found". */
  async function member(request: FastifyRequest<{ Params: Params }>, reply: FastifyReply): Promise<Caller | null> {
    const user = await authenticate(request, reply, db, config);
    if (!user) return null;
    const caller = await callerOf(db, request.params.projectId, user.id);
    if (!caller) {
      reply.code(404).send({ error: 'not_found' });
      return null;
    }
    return caller;
  }

  async function admin(request: FastifyRequest<{ Params: Params }>, reply: FastifyReply): Promise<Caller | null> {
    const caller = await member(request, reply);
    if (!caller) return null;
    if (!canManageProcess(caller.role)) {
      reply.code(403).send({ error: 'forbidden' });
      return null;
    }
    return caller;
  }

  app.get<{ Params: Params; Querystring: { scopeId?: string | string[] } }>('/api/projects/:projectId/process', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const caller = await member(request, reply);
    if (!caller) return;
    const rawScopeId = request.query?.scopeId;
    if (Array.isArray(rawScopeId)) {
      return reply.code(400).send({ error: 'invalid_request', reason: 'scopeId may only be given once' });
    }
    const scopeId = typeof rawScopeId === 'string' && rawScopeId ? rawScopeId : undefined;
    const loaded = await loadProcess(db, request.params.projectId, scopeId);
    if (!loaded) return reply.code(404).send({ error: 'not_found' });
    return reply.code(200).send(presentProcess(loaded, caller));
  });

  app.post<{ Params: Params; Body: unknown }>('/api/projects/:projectId/process/validate', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const caller = await admin(request, reply);
    if (!caller) return;
    const body = isRecord(request.body) ? request.body : {};
    const scope = readScopeId(body);
    const candidate = readCandidate(body, true);
    if (!scope.ok || !candidate.ok || !candidate.value) {
      return reply.code(400).send({ error: 'invalid_request', reason: !scope.ok ? scope.reason : !candidate.ok ? candidate.reason : 'Send settings or a preset' });
    }
    const checked = await checkCandidate(db, request.params.projectId, caller, scope.value, candidate.value);
    if (!checked.ok) return sendError(reply, checked);
    return reply.code(200).send({
      ok: checked.report.ok,
      issues: checked.report.issues,
      settings: checked.settings,
      preset: checked.preset,
    });
  });

  app.put<{ Params: Params; Body: unknown }>('/api/projects/:projectId/process', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const caller = await admin(request, reply);
    if (!caller) return;
    const body = isRecord(request.body) ? request.body : {};
    const scope = readScopeId(body);
    const candidate = readCandidate(body, true);
    const base = body.baseVersion;
    if (!scope.ok || !candidate.ok || !candidate.value || (base !== undefined && base !== null && typeof base !== 'string')) {
      return reply.code(400).send({ error: 'invalid_request', reason: !scope.ok ? scope.reason : !candidate.ok ? candidate.reason : 'Send settings or a preset' });
    }
    if (candidate.value.kind === 'settings' && (typeof base !== 'string' || base.length === 0)) {
      return reply.code(400).send({ error: 'invalid_request', reason: 'baseVersion is required when saving settings' });
    }
    const saved = await saveProcess(db, {
      projectId: request.params.projectId,
      ...(scope.value === undefined ? {} : { scopeId: scope.value }),
      actorId: caller.userId,
      input: candidate.value,
      ...(typeof base === 'string' && base.length > 0 ? { baseVersion: base } : {}),
      ...(options.notifications ? { notifications: options.notifications } : {}),
      ...(options.emailTransport ? { emailTransport: options.emailTransport } : {}),
      ...(options.logger ? { logger: options.logger } : {}),
      ...(options.broadcaster ? { broadcaster: options.broadcaster } : {}),
    });
    if (!saved.ok) return sendError(reply, saved);
    options.onProcessChanged?.();
    return reply.code(200).send(saved.view);
  });

  app.post<{ Params: Params; Body: unknown }>('/api/projects/:projectId/process/access-preview', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const caller = await admin(request, reply);
    if (!caller) return;
    const body = isRecord(request.body) ? request.body : {};
    const scope = readScopeId(body);
    const candidate = readCandidate(body, true);
    if (!scope.ok || !candidate.ok || !candidate.value) {
      return reply.code(400).send({
        error: 'invalid_request',
        reason: !scope.ok ? scope.reason : !candidate.ok ? candidate.reason : 'Send settings or a preset',
      });
    }
    const result = await previewProcessAccess(db, request.params.projectId, caller, scope.value, candidate.value);
    if (!result.ok) return sendError(reply, result);
    return reply.code(200).send(result.preview);
  });

  app.get<{ Params: Params }>('/api/projects/:projectId/lane-notices', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const caller = await member(request, reply);
    if (!caller) return;
    const result = await listLaneNoticesForMember(db, request.params.projectId, caller.userId);
    if (!result.ok) return reply.code(result.status).send({ error: result.code });
    return reply.code(200).send({ notices: result.notices });
  });

  app.post<{ Params: Params; Body: unknown }>('/api/projects/:projectId/process/view-as', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const caller = await admin(request, reply);
    if (!caller) return;
    const body = isRecord(request.body) ? request.body : {};
    const scope = readScopeId(body);
    const candidate = readCandidate(body, false);
    const perspective = readPerspective(body.perspective);
    if (!scope.ok || !candidate.ok || !perspective.ok) {
      const reason = !scope.ok ? scope.reason : !candidate.ok ? candidate.reason : !perspective.ok ? perspective.reason : '';
      return reply.code(400).send({ error: 'invalid_request', reason });
    }
    const result = await previewViewAs(db, request.params.projectId, caller, scope.value, candidate.value, perspective.value);
    if (!result.ok) return sendError(reply, result);
    return reply.code(200).send(result.preview);
  });
}
