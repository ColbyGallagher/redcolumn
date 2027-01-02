import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import { extractSessionToken, lookupSession, type UserProfile } from './auth.ts';
import type { ServerConfig } from './config.ts';
import type { Database } from './db.ts';
import {
  listUserNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  parseNotificationCursor,
  type NotificationCursor,
} from './notificationStore.ts';

/*
 * In-app notifications endpoints for the signed-in user:
 *   GET  /api/notifications           list notifications + unreadCount (filtered by active project/lane membership)
 *   POST /api/notifications/:id/read  mark a single notification read (404 if not owned by caller)
 *   POST /api/notifications/read-all  mark all unread notifications for caller read
 */

async function authenticate(
  request: FastifyRequest,
  reply: FastifyReply,
  db: Kysely<Database>,
  config: ServerConfig,
  options: { touchLastSeen?: boolean } = {},
): Promise<UserProfile | null> {
  const token = extractSessionToken(request.headers, config.sessionCookieName);
  const session = token ? await lookupSession(db, token, options) : null;
  if (!session) {
    reply.code(401).send({ error: 'unauthenticated' });
    return null;
  }
  return session.user;
}

export interface NotificationRoutesDeps {
  db: Kysely<Database>;
  config: ServerConfig;
}

export function registerNotificationRoutes(app: FastifyInstance, deps: NotificationRoutesDeps): void {
  const { db, config } = deps;

  app.get<{ Querystring: { unreadOnly?: string | string[]; limit?: string | string[]; before?: string | string[]; background?: string | string[] } }>(
    '/api/notifications',
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      const rawBackground = request.query?.background;
      if (Array.isArray(rawBackground)) {
        return reply.code(400).send({ error: 'invalid_request' });
      }
      const isBackground = rawBackground === '1' || rawBackground === 'true';
      const user = await authenticate(request, reply, db, config, { touchLastSeen: !isBackground });
      if (!user) return;

      const rawUnreadOnly = request.query?.unreadOnly;
      const rawLimit = request.query?.limit;
      const rawBefore = request.query?.before;
      if (Array.isArray(rawUnreadOnly) || Array.isArray(rawLimit) || Array.isArray(rawBefore)) {
        return reply.code(400).send({ error: 'invalid_request' });
      }

      const unreadOnly = rawUnreadOnly === 'true' || rawUnreadOnly === '1';
      let limit = 50;
      if (rawLimit !== undefined && rawLimit !== '') {
        if (!/^\d+$/.test(rawLimit)) {
          return reply.code(400).send({ error: 'invalid_request', detail: 'limit must be a positive integer' });
        }
        limit = Math.min(Math.max(Number(rawLimit), 1), 100);
      }

      let before: NotificationCursor | undefined;
      if (rawBefore !== undefined && rawBefore !== '') {
        const parsed = parseNotificationCursor(rawBefore);
        if (!parsed) {
          return reply.code(400).send({ error: 'invalid_request', detail: 'invalid before cursor' });
        }
        before = parsed;
      }

      const result = await listUserNotifications(db, user.id, { unreadOnly, limit, before });
      return reply.code(200).send(result);
    },
  );

  app.post('/api/notifications/read-all', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const user = await authenticate(request, reply, db, config);
    if (!user) return;

    const updatedCount = await markAllNotificationsRead(db, user.id);
    return reply.code(200).send({ ok: true, updatedCount });
  });

  app.post<{ Params: { id: string } }>('/api/notifications/:id/read', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const user = await authenticate(request, reply, db, config);
    if (!user) return;

    const id = request.params.id;
    if (!id || id.length > 128) {
      return reply.code(404).send({ error: 'not_found' });
    }

    const updated = await markNotificationRead(db, user.id, id);
    if (!updated) {
      return reply.code(404).send({ error: 'not_found' });
    }
    return reply.code(200).send({ ok: true });
  });
}
