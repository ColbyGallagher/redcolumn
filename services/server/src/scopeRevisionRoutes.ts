import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import { extractSessionToken, lookupSession, type UserProfile } from './auth.ts';
import type { Broadcaster } from './broadcaster.ts';
import type { ServerConfig } from './config.ts';
import type { Database } from './db.ts';
import type { NotificationDispatchDeps } from './notificationStore.ts';
import { addScopeRevision, readScopeRevisions } from './scopeRevisions.ts';

export interface ScopeRevisionRoutesOptions {
  config: ServerConfig;
  db: Kysely<Database>;
  broadcaster?: Broadcaster;
  notifications?: NotificationDispatchDeps;
}

interface Params {
  projectId: string;
  scopeId: string;
}

/** The revisions a review or session includes, and adding a newer one (see `scopeRevisions.ts`). */
export function registerScopeRevisionRoutes(app: FastifyInstance, options: ScopeRevisionRoutesOptions): void {
  const { config, db, broadcaster, notifications } = options;
  const path = '/api/projects/:projectId/scopes/:scopeId/revisions';

  async function authenticate(request: FastifyRequest, reply: FastifyReply): Promise<UserProfile | null> {
    const token = extractSessionToken(request.headers, config.sessionCookieName);
    const session = token ? await lookupSession(db, token) : null;
    if (!session) {
      reply.code(401).send({ error: 'unauthenticated' });
      return null;
    }
    return session.user;
  }

  app.get<{ Params: Params }>(path, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const user = await authenticate(request, reply);
    if (!user) return;
    const result = await readScopeRevisions(db, request.params.projectId, request.params.scopeId, user.id);
    if (!result.ok) return reply.code(result.status).send({ error: result.code });
    return reply.code(200).send(result.view);
  });

  app.post<{ Params: Params; Body: unknown }>(path, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const user = await authenticate(request, reply);
    if (!user) return;
    const body = request.body && typeof request.body === 'object' ? (request.body as { revisionId?: unknown }) : {};
    const { revisionId } = body;
    if (typeof revisionId !== 'string' || !revisionId || revisionId.length > 128) {
      return reply.code(400).send({ error: 'invalid_revision_id' });
    }
    const result = await addScopeRevision(db, {
      projectId: request.params.projectId,
      scopeId: request.params.scopeId,
      revisionId,
      actorId: user.id,
      ...(broadcaster ? { broadcaster } : {}),
      ...(notifications ? { notifications } : {}),
    });
    if (!result.ok) return reply.code(result.status).send({ error: result.code });
    return reply.code(result.added ? 201 : 200).send({ added: result.added });
  });
}
