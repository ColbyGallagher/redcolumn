import { randomUUID } from 'node:crypto';
import type { IncomingMessage, Server as HttpServer } from 'node:http';
import type { Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { negotiateProtocol, SUPPORTED_PROTOCOL, type ProtocolRange } from '@nb/ops';
import type { Kysely } from 'kysely';
import type { Logger } from 'pino';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import { extractBearerToken, extractSessionToken, lookupSession, type SessionInfo } from './auth.ts';
import { isOriginAllowed, type ServerConfig } from './config.ts';
import type { Database } from './db.ts';
import { fromElsewhere } from './elsewhere.ts';
import { DESKTOP_APP_ORIGIN } from './desktopAuth.ts';
import type { ReviewEvent, ReviewStore } from './reviewStore.ts';
import type { SyncHub } from './syncHub.ts';

export interface WsServerOptions {
  httpServer: HttpServer;
  config: ServerConfig;
  db: Kysely<Database>;
  hub: SyncHub;
  logger: Logger;
  reviewStore?: ReviewStore;
}

export interface WsHandle {
  wss: WebSocketServer;
  /** Closes every socket opened with this session. Call it when the session is revoked. */
  closeSession: (sessionId: string) => void;
  /** Re-checks every open socket's session now and closes those that are no longer valid. */
  revalidateSessions: () => Promise<void>;
  /** Re-checks every open document stream now. Call it when memberships or roles change. */
  revalidateAccess: () => Promise<void>;
  /** Fans out review events only to subscribed connections allowed by Postgres RLS. */
  publishReviewEvents: (events: readonly ReviewEvent[]) => Promise<void>;
  /** Open sockets, and how many different people they are signed in as; those of the user `except` are left out. */
  /** `elsewhere` covers every socket, those of `except` too: their other device is another device. */
  counts: (except?: string) => { people: number; connections: number; elsewhere?: true };
  close: () => Promise<void>;
}

/** Close code sent when the socket's session is revoked, expired, or its user disabled. */
export const WS_CLOSE_SESSION_ENDED = 4401;

const STREAM_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
/** The most pending operation ids an open frame may list; clients send no more. */
const MAX_OPEN_PENDING_IDS = 4000;

interface Connection {
  session: SessionInfo;
  token: string;
  ended: boolean;
  elsewhere: boolean;
  subscribedStreams: Set<string>;
}

function writeHttpError(socket: Duplex, statusCode: number, reason: string): void {
  socket.write(`HTTP/1.1 ${statusCode} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

function sendJson(ws: WebSocket, payload: unknown): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

/** Subprotocol selected when desktop clients authenticate via Sec-WebSocket-Protocol. */
export const WS_DESKTOP_SUBPROTOCOL = 'redcolumn.v1';
const WS_BEARER_SUBPROTOCOL_RE = /^redcolumn-bearer\.([A-Za-z0-9_.-]+)$/;

export function extractWsBearerToken(headers: IncomingMessage['headers']): string | null {
  const fromHeader = extractBearerToken(headers);
  if (fromHeader) return fromHeader;
  const rawProto = headers['sec-websocket-protocol'];
  const protoHeader = Array.isArray(rawProto) ? rawProto.join(',') : rawProto;
  if (!protoHeader) return null;
  for (const part of protoHeader.split(',')) {
    const match = WS_BEARER_SUBPROTOCOL_RE.exec(part.trim());
    if (match?.[1]) return match[1];
  }
  return null;
}

export function attachWebSocketServer(options: WsServerOptions): WsHandle {
  const { httpServer, config, db, hub, logger, reviewStore } = options;

  const wss = new WebSocketServer({
    noServer: true,
    // Room for the largest operation or batch with its frame, and always for a full open frame.
    maxPayload: Math.max(config.maxOpBytes + 16_384, config.maxBatchBytes + 16_384, MAX_OPEN_PENDING_IDS * 64),
    handleProtocols: (protocols) => (protocols.has(WS_DESKTOP_SUBPROTOCOL) ? WS_DESKTOP_SUBPROTOCOL : false),
  });

  const alive = new WeakMap<WebSocket, boolean>();
  const connections = new Map<WebSocket, Connection>();

  const publishReviewEvents = async (events: readonly ReviewEvent[]): Promise<void> => {
    if (!reviewStore || events.length === 0) return;
    for (const ev of events) {
      for (const [ws, conn] of connections) {
        if (conn.ended || ws.readyState !== WebSocket.OPEN) continue;
        if (!conn.subscribedStreams.has(ev.streamId)) continue;
        try {
          const visible = await reviewStore.canUserSeeEvent(conn.session.user.id, ev.streamId, ev.seq);
          if (!visible || conn.ended || ws.readyState !== WebSocket.OPEN) continue;
          const cursor = reviewStore.sealStreamCursor(conn.session.user.id, ev.streamId, ev.seq);
          sendJson(ws, {
            type: 'event',
            event: {
              opId: ev.opId,
              opType: ev.opType,
              itemKind: ev.itemKind,
              entityId: ev.entityId,
              versionRev: ev.versionRev,
              payload: ev.payload,
              receivedAt: ev.receivedAt,
            },
            cursor,
          });
        } catch (err) {
          logger.warn({ err, userId: conn.session.user.id }, 'Failed to evaluate review event visibility');
        }
      }
    }
  };

  const endSession = (ws: WebSocket, conn: Connection) => {
    if (conn.ended) return;
    conn.ended = true;
    ws.close(WS_CLOSE_SESSION_ENDED, 'session_ended');
  };

  const revalidateSessions = async () => {
    await Promise.all(
      [...connections].map(async ([ws, conn]) => {
        if (conn.ended) return;
        try {
          const current = await lookupSession(db, conn.token);
          if (!current || current.sessionId !== conn.session.sessionId) endSession(ws, conn);
        } catch (err) {
          logger.warn({ err, userId: conn.session.user.id }, 'Failed to re-check WebSocket session');
        }
      }),
    );
  };

  const heartbeatTimer = setInterval(() => {
    for (const client of wss.clients) {
      if (alive.get(client) === false) {
        client.terminate();
        continue;
      }
      alive.set(client, false);
      client.ping();
    }
    // Logout on this server closes sockets at once (closeSession). This catches sessions that
    // expired, were revoked elsewhere, or whose user was disabled.
    void revalidateSessions();
    void hub.revalidate();
  }, config.wsHeartbeatMs);
  heartbeatTimer.unref();

  const handleConnection = (ws: WebSocket, socket: Duplex, session: SessionInfo, token: string) => {
    alive.set(ws, true);
    const heard = () => {
      alive.set(ws, true);
    };
    ws.on('pong', heard);
    // A pong cannot overtake a large frame still arriving over a slow link, so bytes count too.
    socket.on('data', heard);

    const { remoteAddress, localAddress } = socket as Socket;
    const conn: Connection = { session, token, ended: false, elsewhere: fromElsewhere(remoteAddress, localAddress), subscribedStreams: new Set() };
    connections.set(ws, conn);

    const connectionId = randomUUID();
    const sync = hub.createSession({
      id: connectionId,
      user: { id: session.user.id, name: session.user.name },
      send: (frame) => {
        if (!conn.ended) sendJson(ws, frame);
      },
      close: () => ws.close(1011, 'internal_error'),
      pointerBacklog: () => (takesPointers ? ws.bufferedAmount : null),
    });
    let negotiatedVersion: number | null = null;
    /** The client said in its hello that it takes pointer frames. */
    let takesPointers = false;

    const cleanup = () => {
      connections.delete(ws);
      sync.dispose();
      conn.subscribedStreams.clear();
    };

    ws.on('close', cleanup);
    ws.on('error', (err) => {
      logger.warn({ err, userId: session.user.id }, 'WebSocket connection error');
      cleanup();
    });

    const handleMessage = async (raw: RawData) => {
      if (conn.ended || ws.readyState !== WebSocket.OPEN) return;
      if (conn.session.expiresAt.getTime() <= Date.now()) {
        endSession(ws, conn);
        return;
      }

      const buf = rawDataToBuffer(raw);
      let frame: unknown;
      try {
        frame = JSON.parse(buf.toString('utf8'));
      } catch {
        sendJson(ws, { type: 'error', code: 'invalid_json', message: 'Frame must be valid JSON' });
        return;
      }

      if (!frame || typeof frame !== 'object' || !('type' in frame) || typeof (frame as { type: unknown }).type !== 'string') {
        sendJson(ws, { type: 'error', code: 'invalid_frame', message: 'Frame must have a string type' });
        return;
      }

      const typed = frame as Record<string, unknown>;

      if (typed.type === 'ping') {
        sendJson(ws, { type: 'pong' });
        return;
      }

      if (typed.type === 'hello') {
        const result = negotiateProtocol(typed.protocol as ProtocolRange);
        if (!result.ok) {
          sendJson(ws, { type: 'error', code: result.reason, server: result.server });
          ws.close(1008, result.reason);
          return;
        }
        negotiatedVersion = result.version;
        takesPointers = Array.isArray(typed.features) && typed.features.includes('pointers');
        sendJson(ws, {
          type: 'welcome',
          protocolVersion: result.version,
          user: session.user,
          connectionId,
          maxOpBytes: config.maxOpBytes,
          maxBatchBytes: config.maxBatchBytes,
          features: ['pointers'],
        });
        return;
      }

      if (negotiatedVersion === null) {
        sendJson(ws, { type: 'error', code: 'handshake_required', message: 'Send a hello frame before other messages' });
        return;
      }

      if (typed.type === 'open' || typed.type === 'send' || typed.type === 'presence' || typed.type === 'pointer' || typed.type === 'close') {
        const streamId = typeof typed.streamId === 'string' ? typed.streamId : '';
        if (!STREAM_ID_RE.test(streamId)) {
          sendJson(ws, { type: 'error', code: 'invalid_stream_id', message: 'Invalid streamId' });
          return;
        }
        try {
          if (typed.type === 'open') {
            const cursor = typeof typed.cursor === 'string' ? typed.cursor : null;
            const pending = Array.isArray(typed.pendingOpIds)
              ? typed.pendingOpIds.filter((id): id is string => typeof id === 'string' && STREAM_ID_RE.test(id))
              : [];
            await sync.open(streamId, cursor, pending.slice(0, MAX_OPEN_PENDING_IDS), {
              ...SUPPORTED_PROTOCOL,
              version: negotiatedVersion,
            });
          } else if (typed.type === 'send') {
            await sync.submit(streamId, typed.ops);
          } else if (typed.type === 'presence') {
            sync.setPage(streamId, typed.pageIndex);
          } else if (typed.type === 'pointer') {
            sync.setPointer(streamId, typed.at);
          } else {
            sync.close(streamId);
          }
        } catch (err) {
          logger.error({ err, userId: session.user.id, frame: typed.type }, 'Failed to handle sync frame');
          // The client reconnects and sends anything unanswered again.
          sendJson(ws, { type: 'error', code: 'internal_error', streamId, message: 'Failed to process the message' });
          ws.close(1011, 'internal_error');
        }
        return;
      }

      if (typed.type === 'subscribe') {
        const streamId = typeof typed.streamId === 'string' ? typed.streamId : '';
        if (!STREAM_ID_RE.test(streamId)) {
          sendJson(ws, { type: 'error', code: 'invalid_stream_id', message: 'Invalid streamId' });
          return;
        }
        conn.subscribedStreams.add(streamId);
        sendJson(ws, { type: 'subscribed', streamId });
        return;
      }

      if (typed.type === 'unsubscribe') {
        const streamId = typeof typed.streamId === 'string' ? typed.streamId : '';
        conn.subscribedStreams.delete(streamId);
        sendJson(ws, { type: 'unsubscribed', streamId });
        return;
      }

      if (typed.type === 'sync') {
        if (!reviewStore) {
          sendJson(ws, { type: 'error', code: 'unsupported', message: 'Sync feed is not configured' });
          return;
        }
        const streamId = typeof typed.streamId === 'string' ? typed.streamId : '';
        if (!STREAM_ID_RE.test(streamId)) {
          sendJson(ws, { type: 'error', code: 'invalid_stream_id', message: 'Invalid streamId' });
          return;
        }
        const cursor = typeof typed.cursor === 'string' ? typed.cursor : null;
        try {
          const feed = await reviewStore.readSyncFeed(streamId, session.user.id, cursor);
          if (!feed.ok) {
            sendJson(ws, { type: 'error', code: 'invalid_cursor', message: 'Invalid cursor' });
            return;
          }
          sendJson(ws, { type: 'sync_result', streamId, events: feed.events, cursor: feed.cursor });
        } catch (err) {
          logger.error({ err, userId: session.user.id }, 'Failed to read sync feed');
          sendJson(ws, { type: 'error', code: 'internal_error', message: 'Failed to read sync feed' });
        }
        return;
      }

      if (typed.type === 'op' && reviewStore) {
        const streamId =
          typed.op && typeof typed.op === 'object' && typeof (typed.op as { streamId?: unknown }).streamId === 'string'
            ? (typed.op as { streamId: string }).streamId
            : null;
        const reviewScope = streamId !== null ? await reviewStore.resolveStreamScope(streamId) : null;
        if (reviewScope) {
          const opId =
            typed.op && typeof typed.op === 'object' && typeof (typed.op as { opId?: unknown }).opId === 'string'
              ? (typed.op as { opId: string }).opId
              : null;
          if (!reviewScope.scopeId) {
            sendJson(ws, { type: 'ack', result: { ok: false, opId, rejection: { code: 'not_found', message: 'Not found' } } });
            return;
          }
          try {
            const outcome = await reviewStore.submitOperation(reviewScope.scopeId, session.user.id, typed.op);
            if (!outcome.ok) {
              const rejection =
                outcome.code === 'not_found'
                  ? { code: 'not_found', message: 'Not found' }
                  : { code: outcome.code, message: outcome.error };
              sendJson(ws, { type: 'ack', result: { ok: false, opId, rejection } });
              return;
            }
            sendJson(ws, { type: 'ack', result: { ok: true, opId, streamId } });
            if (outcome.events.length > 0) {
              await publishReviewEvents(outcome.events);
            }
          } catch (err) {
            logger.error({ err, userId: session.user.id }, 'Failed to process review operation');
            sendJson(ws, { type: 'error', code: 'internal_error', message: 'Failed to process operation' });
          }
          return;
        }
      }

      if (typed.type === 'batch' && reviewStore) {
        const ops = Array.isArray(typed.ops) ? typed.ops : [];
        let touchesReviewStream = false;
        for (const op of ops) {
          const streamId =
            op && typeof op === 'object' && typeof (op as { streamId?: unknown }).streamId === 'string'
              ? (op as { streamId: string }).streamId
              : null;
          if (streamId !== null) {
            const reviewScope = await reviewStore.resolveStreamScope(streamId);
            if (reviewScope !== null) {
              touchesReviewStream = true;
            }
          }
        }
        if (touchesReviewStream) {
          sendJson(ws, {
            type: 'batch_ack',
            result: {
              ok: false,
              results: [],
              rejection: {
                code: 'unsupported_batch',
                message: 'Batch frames are not supported on review streams',
              },
            },
          });
          return;
        }
      }

      sendJson(ws, { type: 'error', code: 'unknown_frame_type', message: `Unknown frame type "${typed.type}"` });
    };

    // Frames on one connection are handled strictly in arrival order, so an op sent right after
    // another (a patch after its create) never overtakes it, and acks come back in order.
    let queue: Promise<void> = Promise.resolve();
    ws.on('message', (raw) => {
      queue = hub.track(
        queue
          .then(() => handleMessage(raw))
          .catch((err) => {
            logger.error({ err, userId: session.user.id }, 'Failed to handle WebSocket frame');
          }),
      );
    });
  };

  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    let pathname: string;
    try {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
      pathname = url.pathname;
    } catch {
      writeHttpError(socket, 400, 'Bad Request');
      return;
    }

    if (pathname !== '/ws') {
      writeHttpError(socket, 404, 'Not Found');
      return;
    }

    const origin = req.headers.origin;
    let token: string | null;
    if (origin === DESKTOP_APP_ORIGIN) {
      // Desktop renderer connects cross-origin using a Bearer access token (never cookies).
      token = extractWsBearerToken(req.headers);
      if (!token) {
        writeHttpError(socket, 401, 'Unauthorized');
        return;
      }
    } else {
      if (!isOriginAllowed(origin, config.allowedOrigins, req.headers.host, { allowMissingOrigin: true })) {
        logger.warn({ origin, host: req.headers.host }, 'Rejected WebSocket upgrade with disallowed origin');
        writeHttpError(socket, 403, 'Forbidden');
        return;
      }

      token = extractSessionToken(req.headers, config.sessionCookieName) ?? extractWsBearerToken(req.headers);
      if (!token) {
        writeHttpError(socket, 401, 'Unauthorized');
        return;
      }
    }

    lookupSession(db, token)
      .then((session) => {
        if (!session) {
          writeHttpError(socket, 401, 'Unauthorized');
          return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => {
          handleConnection(ws, socket, session, token);
        });
      })
      .catch((err) => {
        logger.error({ err }, 'Error authenticating WebSocket upgrade');
        writeHttpError(socket, 500, 'Internal Server Error');
      });
  };

  httpServer.on('upgrade', onUpgrade);

  return {
    wss,
    closeSession: (sessionId) => {
      for (const [ws, conn] of connections) {
        if (conn.session.sessionId === sessionId) endSession(ws, conn);
      }
    },
    revalidateSessions,
    revalidateAccess: () => hub.revalidate(),
    publishReviewEvents,
    counts: (except) => {
      const all = [...connections.values()].filter((conn) => !conn.ended);
      const open = all.filter((conn) => conn.session.user.id !== except);
      return { people: new Set(open.map((conn) => conn.session.user.id)).size, connections: open.length, ...(all.some((conn) => conn.elsewhere) ? { elsewhere: true as const } : {}) };
    },
    close: async () => {
      clearInterval(heartbeatTimer);
      httpServer.off('upgrade', onUpgrade);
      for (const client of wss.clients) {
        client.close(1001, 'Server shutting down');
      }
      // One that does not answer is not waited for.
      const impatient = setTimeout(() => {
        for (const client of wss.clients) client.terminate();
      }, 1_000);
      await new Promise<void>((resolve) => {
        wss.close(() => resolve());
      });
      clearTimeout(impatient);
      await hub.close();
    },
  };
}
