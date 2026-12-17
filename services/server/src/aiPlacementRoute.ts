import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import {
  askForPlacement,
  type PlacementBox,
  type PlacementPoint,
  type PlacementProvider,
  type PlacementShape,
} from './aiPlacement.ts';
import { extractSessionToken, lookupSession } from './auth.ts';
import { readCarryList, type CarryItem } from './carry.ts';
import type { AiPlacementConfig, ServerConfig } from './config.ts';
import type { Database } from './db.ts';
import { authorizePlacementChange } from './documentAccess.ts';

/*
 * Asking the AI placement service about one comment. The server has no PDF renderer, so the browser
 * sends the two pictures; everything else sent on is read here, as the person asking.
 *
 * Only someone who may place the comment can ask, so the service never receives a comment its asker
 * cannot see: another lane's, or a draft kept from them. Nor is it asked about one whose position
 * could not be saved, because it or the review is locked. The pictures are drawn from the revision
 * files, which hold no markups of the review. The server cannot check what they show, so it limits
 * their kind, size and how often they are sent.
 */

/** The most bytes of one picture, and the most pixels along either side. */
export const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
export const MAX_IMAGE_SIDE = 4096;
const MAX_BODY_BYTES = Math.ceil((2 * MAX_IMAGE_BYTES * 4) / 3) + 64 * 1024;
const MAX_TEXT_LENGTH = 2000;
const PNG_START = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Whether `value` is a base64 PNG within the limits. Reads its header only. */
export function isAcceptableImage(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return false;
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length < 24 || bytes.length > MAX_IMAGE_BYTES || !bytes.subarray(0, 8).equals(PNG_START)) return false;
  if (bytes.toString('latin1', 12, 16) !== 'IHDR') return false;
  const sides = [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
  return sides.every((side) => side >= 1 && side <= MAX_IMAGE_SIDE);
}

/** `value` as a box within the page, or null. */
export function boxOnPage(value: unknown, page: { width: number; height: number }): PlacementBox | null {
  if (typeof value !== 'object' || value === null) return null;
  const { x, y, width, height } = value as Record<string, unknown>;
  if (![x, y, width, height].every((n) => typeof n === 'number' && Number.isFinite(n))) return null;
  const box = { x, y, width, height } as PlacementBox;
  // Half a point of slack for rounding in the browser.
  const inside = box.x >= 0 && box.y >= 0 && box.width > 0 && box.height > 0 && box.x + box.width <= page.width + 0.5 && box.y + box.height <= page.height + 0.5;
  return inside ? box : null;
}

/**
 * Whether the service may be asked about a comment: lining up the sheets looked for it on this page
 * and did not find it. A person's "Not here" is final, and nobody is asked twice about a position.
 */
export function awaitsAiPlacement(item: CarryItem): boolean {
  const placement = item.placement;
  return (
    !!placement &&
    placement.state === 'not_found' &&
    placement.method === 'aligned' &&
    placement.reason !== 'empty-geometry' &&
    placement.pageId === item.targetPageId
  );
}

/** The shape alone: nothing else a markup's geometry may hold, such as the ids of what it connects. */
function shapeOf(item: CarryItem): PlacementShape {
  const { points, holes, rotation } = item.source.geometry as unknown as { points: PlacementPoint[]; holes?: PlacementPoint[][]; rotation?: number };
  return { points, ...(holes ? { holes } : {}), ...(rotation !== undefined ? { rotation } : {}) };
}

export interface AiPlacementRouteOptions {
  config: ServerConfig;
  aiPlacement: AiPlacementConfig;
  db: Kysely<Database>;
  provider: PlacementProvider;
}

/** Registered only when the operator turned AI placement on. Needs the rate-limit plugin loaded. */
export function registerAiPlacementRoute(app: FastifyInstance, options: AiPlacementRouteOptions): void {
  const { config, aiPlacement, db, provider } = options;
  // Counted per signed-in person as well as per address, with the same maximum.
  const userLimit = app.createRateLimit({
    max: aiPlacement.rateLimitMax,
    timeWindow: 60_000,
    keyGenerator: (request) => (request as FastifyRequest & { aiPlacementUserId: string }).aiPlacementUserId,
  });

  app.post<{
    Params: { projectId: string; documentId: string; revisionId: string; markupId: string };
    Body: { oldRegion?: unknown; oldImage?: unknown; newImage?: unknown } | null;
  }>(
    '/api/projects/:projectId/documents/:documentId/revisions/:revisionId/carry/:markupId/ai-suggestion',
    {
      bodyLimit: MAX_BODY_BYTES,
      config: { rateLimit: { max: aiPlacement.rateLimitMax, timeWindow: 60_000, keyGenerator: (request) => request.ip } },
    },
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      const token = extractSessionToken(request.headers, config.sessionCookieName);
      const session = token ? await lookupSession(db, token) : null;
      if (!session) return reply.code(401).send({ error: 'unauthenticated' });
      const limit = await userLimit(Object.assign(request, { aiPlacementUserId: session.user.id }));
      if (!limit.isAllowed && limit.isExceeded) {
        return reply.code(429).header('Retry-After', limit.ttlInSeconds).send({ error: 'rate_limited' });
      }

      const list = await readCarryList(db, session.user.id, request.params);
      if (!list) return reply.code(404).send({ error: 'revision_not_found' });
      // A comment the person cannot see is not in their list, so it is answered as one that does not exist.
      const item = list.items.find((i) => i.markupId === request.params.markupId);
      if (!item) return reply.code(404).send({ error: 'comment_not_found' });
      if (!item.canPlace) return reply.code(403).send({ error: 'forbidden' });
      if (!awaitsAiPlacement(item)) return reply.code(409).send({ error: 'not_awaiting_ai' });
      const allowed = await authorizePlacementChange(db, session.user.id, {
        documentId: request.params.documentId,
        markupId: item.markupId,
        placementId: item.placement!.id,
      });
      if (!allowed.ok) {
        return allowed.reason.code === 'locked'
          ? reply.code(409).send({ error: 'locked', detail: allowed.reason.reason })
          : reply.code(403).send({ error: 'forbidden' });
      }

      const newPage = list.pages.find((p) => p.id === item.targetPageId)!;
      const oldPage = await db.selectFrom('pages').select(['width', 'height']).where('id', '=', item.source.pageId).executeTakeFirstOrThrow();
      const body = request.body;
      const region = boxOnPage(body?.oldRegion, oldPage);
      const oldImage = body?.oldImage;
      const newImage = body?.newImage;
      if (!region || !isAcceptableImage(oldImage) || !isAcceptableImage(newImage)) {
        return reply.code(400).send({ error: 'invalid_request' });
      }

      const outcome = await askForPlacement(
        provider,
        {
          markup: { type: item.markupType, text: item.title.slice(0, MAX_TEXT_LENGTH), geometry: shapeOf(item) },
          oldPage: { width: oldPage.width, height: oldPage.height, region, image: { mediaType: 'image/png', data: oldImage } },
          newPage: { width: newPage.width, height: newPage.height, image: { mediaType: 'image/png', data: newImage } },
        },
        aiPlacement.timeoutMs,
        (err) => request.log.warn({ err }, 'AI placement request failed'),
      );
      return reply.code(200).send(outcome);
    },
  );
}
