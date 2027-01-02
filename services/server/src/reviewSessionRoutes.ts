import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import { extractSessionToken, lookupSession, type UserProfile } from './auth.ts';
import type { ServerConfig } from './config.ts';
import type { Database } from './db.ts';
import type { NotificationDispatchDeps } from './notificationStore.ts';
import {
  closeReviewSession,
  createReviewSession,
  listReviewSessions,
  reopenReviewSession,
  setReviewerFinished,
  updateReviewSession,
} from './reviewSessions.ts';

export interface ReviewSessionRoutesOptions {
  config: ServerConfig;
  db: Kysely<Database>;
  notifications?: NotificationDispatchDeps;
}

interface ProjectParams {
  projectId: string;
}

interface SessionParams extends ProjectParams {
  sessionId: string;
}

export function registerReviewSessionRoutes(app: FastifyInstance, options: ReviewSessionRoutesOptions): void {
  const { config, db, notifications } = options;

  async function authenticate(request: FastifyRequest, reply: FastifyReply): Promise<UserProfile | null> {
    const token = extractSessionToken(request.headers, config.sessionCookieName);
    const session = token ? await lookupSession(db, token) : null;
    if (!session) {
      reply.code(401).send({ error: 'unauthenticated' });
      return null;
    }
    return session.user;
  }

  app.get<{ Params: ProjectParams }>('/api/projects/:projectId/review-sessions', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const user = await authenticate(request, reply);
    if (!user) return;
    const result = await listReviewSessions(db, request.params.projectId, user.id);
    if (!result.ok) return reply.code(result.status).send({ error: result.code });
    return reply.code(200).send({ role: result.role, sessions: result.sessions });
  });

  app.post<{ Params: ProjectParams; Body: unknown }>('/api/projects/:projectId/review-sessions', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const user = await authenticate(request, reply);
    if (!user) return;
    const body = request.body && typeof request.body === 'object' ? (request.body as Record<string, unknown>) : {};
    const result = await createReviewSession(
      db,
      request.params.projectId,
      user,
      {
        name: body.name,
        note: body.note,
        dueDate: body.dueDate,
        documents: body.documents,
        reviewerIds: body.reviewerIds,
      },
      notifications,
    );
    if (!result.ok) {
      return reply.code(result.status).send({
        error: result.code,
        ...(result.currentVersion !== undefined ? { currentVersion: result.currentVersion } : {}),
      });
    }
    return reply.code(201).send({ session: result.session });
  });

  app.patch<{ Params: SessionParams; Body: unknown }>(
    '/api/projects/:projectId/review-sessions/:sessionId',
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      const user = await authenticate(request, reply);
      if (!user) return;
      const body = request.body && typeof request.body === 'object' ? (request.body as Record<string, unknown>) : {};
      const result = await updateReviewSession(
        db,
        request.params.projectId,
        request.params.sessionId,
        user,
        {
          version: body.version,
          name: body.name,
          note: body.note,
          dueDate: body.dueDate,
          documents: body.documents,
          reviewerIds: body.reviewerIds,
        },
        notifications,
      );
      if (!result.ok) {
        return reply.code(result.status).send({
          error: result.code,
          ...(result.currentVersion !== undefined ? { currentVersion: result.currentVersion } : {}),
        });
      }
      return reply.code(200).send({ session: result.session });
    },
  );

  app.post<{ Params: SessionParams; Body: unknown }>(
    '/api/projects/:projectId/review-sessions/:sessionId/close',
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      const user = await authenticate(request, reply);
      if (!user) return;
      const body = request.body && typeof request.body === 'object' ? (request.body as Record<string, unknown>) : {};
      const result = await closeReviewSession(
        db,
        request.params.projectId,
        request.params.sessionId,
        user.id,
        body.version,
        notifications,
      );
      if (!result.ok) {
        return reply.code(result.status).send({
          error: result.code,
          ...(result.currentVersion !== undefined ? { currentVersion: result.currentVersion } : {}),
        });
      }
      return reply.code(200).send({ session: result.session });
    },
  );

  app.post<{ Params: SessionParams; Body: unknown }>(
    '/api/projects/:projectId/review-sessions/:sessionId/reopen',
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      const user = await authenticate(request, reply);
      if (!user) return;
      const body = request.body && typeof request.body === 'object' ? (request.body as Record<string, unknown>) : {};
      const result = await reopenReviewSession(
        db,
        request.params.projectId,
        request.params.sessionId,
        user.id,
        body.version,
        notifications,
      );
      if (!result.ok) {
        return reply.code(result.status).send({
          error: result.code,
          ...(result.currentVersion !== undefined ? { currentVersion: result.currentVersion } : {}),
        });
      }
      return reply.code(200).send({ session: result.session });
    },
  );

  app.post<{ Params: SessionParams; Body: unknown }>(
    '/api/projects/:projectId/review-sessions/:sessionId/finish',
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      const user = await authenticate(request, reply);
      if (!user) return;
      const body = request.body && typeof request.body === 'object' ? (request.body as Record<string, unknown>) : {};
      if (body.finished !== undefined && typeof body.finished !== 'boolean') {
        return reply.code(400).send({ error: 'invalid_request' });
      }
      const finished = body.finished !== false;
      const result = await setReviewerFinished(
        db,
        request.params.projectId,
        request.params.sessionId,
        user.id,
        finished,
        notifications,
      );
      if (!result.ok) return reply.code(result.status).send({ error: result.code });
      return reply.code(200).send({ session: result.session });
    },
  );
}
