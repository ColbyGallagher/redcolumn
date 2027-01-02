import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { IncomingMessage, Server as HttpServer, ServerResponse } from 'node:http';
import rateLimit from '@fastify/rate-limit';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import type pg from 'pg';
import type { Logger } from 'pino';
import {
  createSession,
  EXPECTED_USER_HEADER,
  extractBearerToken,
  extractSessionToken,
  formatClearSessionCookie,
  formatSessionCookie,
  lookupSession,
  revokeSession,
  withSignInAccount,
} from './auth.ts';
import {
  DESKTOP_APP_ORIGIN,
  DESKTOP_PUBLIC_AUTH_PATHS,
  registerDesktopAuthRoutes,
} from './desktopAuth.ts';
import { registerDesktopDirectRoutes } from './desktopDirectAuth.ts';
import type { HostIdentity } from './hostIdentity.ts';
import { registerAccountRoutes } from './accountRoutes.ts';
import { httpPlacementProvider, type PlacementProvider } from './aiPlacement.ts';
import { registerAiPlacementRoute } from './aiPlacementRoute.ts';
import { LocalDiskBlobStore, type BlobStore } from './blobStore.ts';
import { InProcessBroadcaster, type Broadcaster } from './broadcaster.ts';
import { isOriginAllowed, type ServerConfig } from './config.ts';
import { deriveCursorKey } from './cursor.ts';
import { checkDbConnection, onConnectionLost, type Database } from './db.ts';
import { registerDocumentRoutes } from './documentRoutes.ts';
import { acceptInvite, listAccessibleSessions, previewInvite } from './invites.ts';
import { beginPasswordSignIn } from './loginFlow.ts';
import { createLogger } from './logger.ts';
import { registerNotificationRoutes } from './notificationRoutes.ts';
import type { NotificationSink } from './notifications.ts';
import { pruneOldReadNotifications, type NotificationDispatchDeps } from './notificationStore.ts';
import { deriveOidcStateKey } from './oidc.ts';
import { registerOidcRoutes } from './oidcRoutes.ts';
import { InProcessJobRunner, registerPdfJobs, type JobRunner, type PdfReading } from './pdfJob.ts';
import { OpPipeline, type OpPipelineHooks } from './pipeline.ts';
import { registerProcessRoutes } from './processRoutes.ts';
import { registerProjectRoutes } from './projectRoutes.ts';
import { PdfAttemptLog } from './recovery.ts';
import { registerReleaseRoutes } from './releaseRoutes.ts';
import { registerReleaseJobs } from './releaseStore.ts';
import { registerReviewRoutes } from './reviewRoutes.ts';
import { registerReviewSessionRoutes } from './reviewSessionRoutes.ts';
import { registerScopeRevisionRoutes } from './scopeRevisionRoutes.ts';
import { registerSheetMatchRoutes } from './sheetMatchRoutes.ts';
import { ReviewStore } from './reviewStore.ts';
import { createSmtpTransport, type EmailTransport } from './smtpMailer.ts';
import { registerStaticWebApp } from './static.ts';
import { SyncHub, type SyncHubOptions } from './syncHub.ts';
import { mayCreateProjects, serverAdminName, type ProjectCreation } from './projectCreation.ts';
import { deriveTotpKeys } from './totp.ts';
import { isTotpEnabled } from './totpStore.ts';
import { registerUploadRoutes } from './uploadRoutes.ts';
import { attachWebSocketServer, type WsHandle } from './ws.ts';

const SERVER_VERSION: string = (() => {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: unknown };
    return typeof pkg.version === 'string' && pkg.version.length > 0 ? pkg.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
})();

/**
 * Fastify trusts nothing when given a hop count, because a count alone cannot check who is
 * connecting. So the count is applied here: the peer and the next `hops - 1` addresses are proxies.
 * It is only safe when the server cannot be reached except through them, as in compose.yaml.
 */
function fastifyTrustProxy(trustProxy: ServerConfig['trustProxy']) {
  if (typeof trustProxy !== 'number') return trustProxy;
  return (_address: string, hop: number): boolean => hop < trustProxy;
}

function resolveRequestOrigin(request: FastifyRequest, config: ServerConfig): string {
  if (config.publicOrigin) return config.publicOrigin;
  if (config.allowedOrigins.length === 1) return config.allowedOrigins[0]!;
  const forwardedProto = request.headers['x-forwarded-proto'];
  const rawProto = Array.isArray(forwardedProto) ? forwardedProto[0] : forwardedProto;
  const proto = rawProto === 'https' || rawProto === 'http' ? rawProto : request.protocol;
  const host = request.headers.host || `${config.host}:${config.port}`;
  return `${proto}://${host}`;
}

export interface BuildServerOptions {
  config: ServerConfig;
  db: Kysely<Database>;
  pool: pg.Pool;
  logger?: Logger;
  broadcaster?: Broadcaster;
  pipelineHooks?: OpPipelineHooks;
  /** How document streams are read. Tests use it to delay or fail a read. */
  feedReader?: SyncHubOptions['feedReader'];
  blobStore?: BlobStore;
  jobRunner?: JobRunner;
  pdfReading?: PdfReading;
  /** Non-BYPASSRLS Postgres role used for RLS-enforced review reads. */
  readerRole?: string;
  /** Secret used to derive the AEAD key for opaque stream cursors. */
  cursorSecret?: string;
  /** Secret used to derive the AEAD key for OIDC transient state cookies. */
  oidcStateSecret?: string;
  /** Optional custom fetch implementation for OIDC discovery/token/JWKS calls (used in tests). */
  oidcFetch?: typeof fetch;
  /** Sink for capturing outbound notifications/emails. */
  notifications?: NotificationSink;
  /** Optional email transport override (defaults to SMTP when `config.smtp` is set). */
  emailTransport?: EmailTransport;
  /** Who may create projects, in place of `config.projectCreation`. */
  projectCreation?: ProjectCreation;
  /** Stands in for the HTTP AI placement provider (used in tests). Unused unless `config.aiPlacement` is set. */
  placementProvider?: PlacementProvider;
  /**
   * Set only by the entry the desktop app starts (hostIdentity.ts). Read on each request, so it can
   * change while the server runs.
   */
  hostIdentity?: () => HostIdentity | null;
  /** PEM key and certificate. With them the server speaks HTTPS and wss, TLS 1.2 or later. */
  tls?: { key: string; cert: string };
  /** The time a client has to send a whole request, body and all. Without it there is no limit. */
  requestTimeoutMs?: number;
  /** Connections held at once, WebSockets among them; more are closed at once. No limit without it. */
  maxConnections?: number;
  /** Answers `GET /` with a page that sends people to the desktop app, for a server with no web app. */
  frontPage?: boolean;
}

// It has no script and loads nothing, so the policy allows nothing.
const FRONT_PAGE = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>redcolumn</title>
<p>Open this workspace in the redcolumn desktop app.</p>
</html>
`;

export interface ServerInstance {
  app: FastifyInstance<HttpServer, IncomingMessage, ServerResponse, Logger>;
  broadcaster: Broadcaster;
  pipeline: OpPipeline;
  ws: WsHandle;
  blobStore: BlobStore;
  jobRunner: JobRunner;
  reviewStore?: ReviewStore;
  /** Changes who may create projects, from the next request on. */
  setProjectCreation: (value: ProjectCreation) => void;
}

const STATE_CHANGING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Headers every response carries. A route that sets one itself keeps its own value (the desktop
 * sign-in page needs a different Referrer-Policy). Strict-Transport-Security is only for requests
 * that arrived over HTTPS, as far as this server can tell: set by configuration (cookies are
 * Secure-only) or by a proxy's X-Forwarded-Proto. A plain-HTTP development server never sends it.
 */
export function securityHeadersFor(
  config: Pick<ServerConfig, 'cookieSecure'>,
  forwardedProto: string | string[] | undefined,
): Record<string, string> {
  const proto = (Array.isArray(forwardedProto) ? forwardedProto[0] : forwardedProto)?.split(',')[0]?.trim().toLowerCase();
  const headers: Record<string, string> = {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Permissions-Policy': 'camera=(self), microphone=(self), geolocation=()',
  };
  if (config.cookieSecure || proto === 'https') {
    headers['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains';
  }
  return headers;
}

export function buildServer(options: BuildServerOptions): ServerInstance {
  const { config, db, pool } = options;
  const logger = options.logger ?? createLogger(config.logLevel);
  let projectCreation = options.projectCreation ?? config.projectCreation;
  const broadcaster =
    options.broadcaster ??
    new InProcessBroadcaster({
      onError: (err, event) => logger.error({ err, streamId: event.streamId, seq: event.seq }, 'Broadcast listener failed'),
    });

  const pipeline = new OpPipeline({
    db,
    broadcaster,
    maxOpBytes: config.maxOpBytes,
    maxBatchBytes: config.maxBatchBytes,
    hooks: options.pipelineHooks,
  });

  const emailTransport = options.emailTransport ?? (config.smtp ? createSmtpTransport(config.smtp) : undefined);
  const notificationDeps: NotificationDispatchDeps = {
    sink: options.notifications,
    emailTransport,
    logger,
  };

  const blobStore = options.blobStore ?? new LocalDiskBlobStore(config.blobDir);
  const jobRunner =
    options.jobRunner ??
    new InProcessJobRunner({
      onError: (err, job) => logger.error({ err, jobId: job.id, jobName: job.name }, 'Background job failed'),
    });
  const attempts = new PdfAttemptLog(config.blobDir, logger);
  registerPdfJobs(jobRunner, { db, blobStore, logger, attempts, reading: options.pdfReading });
  registerReleaseJobs(jobRunner, { db, logger, notifications: notificationDeps, broadcaster });

  // The message and code only: pg-pool hangs the client, and so its settings, on some of these.
  const stopReporting = onConnectionLost(pool, (err) =>
    logger.warn({ errorCode: (err as { code?: string }).code, reason: err.message }, 'Lost a database connection'),
  );

  const appOptions = {
    loggerInstance: logger,
    genReqId: () => randomUUID(),
    trustProxy: fastifyTrustProxy(config.trustProxy),
  };
  // With TLS the server is node:https's, which is used in all that follows as node:http's is.
  const { requestTimeoutMs, maxConnections } = options;
  const https = options.tls && {
    ...options.tls,
    minVersion: 'TLSv1.2' as const,
    ALPNProtocols: ['http/1.1'],
    // How often Node looks for requests over their time: every 30 s unless told otherwise.
    ...(requestTimeoutMs && { connectionsCheckingInterval: Math.min(requestTimeoutMs, 30_000) }),
  };
  const app = Fastify<HttpServer, IncomingMessage, ServerResponse, Logger>({
    ...appOptions,
    ...(https && { https }),
    ...(requestTimeoutMs && { requestTimeout: requestTimeoutMs }),
  });
  // Node swaps the two limits when the one for the headers is the longer.
  if (requestTimeoutMs) app.server.headersTimeout = Math.min(app.server.headersTimeout, requestTimeoutMs);
  if (maxConnections) app.server.maxConnections = maxConnections;

  // Support HTML form submissions (e.g. POST /auth/desktop/authorize) without extra dependencies.
  app.addContentTypeParser(
    'application/x-www-form-urlencoded',
    { parseAs: 'string' },
    (_request, body, done) => {
      try {
        done(null, Object.fromEntries(new URLSearchParams(body as string)));
      } catch (err) {
        done(err instanceof Error ? err : new Error('Invalid form body'));
      }
    },
  );

  app.addHook('onSend', async (request, reply, payload) => {
    for (const [name, value] of Object.entries(securityHeadersFor(config, request.headers['x-forwarded-proto']))) {
      if (!reply.hasHeader(name)) reply.header(name, value);
    }
    return payload;
  });

  // CORS for the Electron desktop app origin (app://redcolumn). Desktop uses Bearer tokens
  // with credentials omitted; Access-Control-Allow-Credentials is never set.
  app.addHook('onRequest', async (request, reply) => {
    if (request.headers.origin !== DESKTOP_APP_ORIGIN) return;
    reply.header('Vary', 'Origin');
    reply.header('Access-Control-Allow-Origin', DESKTOP_APP_ORIGIN);
    if (request.method === 'OPTIONS') {
      reply.header('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
      reply.header('Access-Control-Allow-Headers', `Authorization, Content-Type, ${EXPECTED_USER_HEADER}, X-Upload-Offset`);
      reply.header('Access-Control-Max-Age', '600');
      return reply.code(204).send();
    }
  });

  // Origin check for CSRF protection on state-changing HTTP requests.
  app.addHook('onRequest', async (request, reply) => {
    if (!STATE_CHANGING_METHODS.has(request.method)) return;
    const originHeader = request.headers.origin;
    if (originHeader !== undefined) {
      if (originHeader === DESKTOP_APP_ORIGIN) {
        const pathname = (request.raw.url ?? request.url).split('?')[0] ?? '/';
        if (extractBearerToken(request.headers) !== null || DESKTOP_PUBLIC_AUTH_PATHS.has(pathname)) {
          return;
        }
        return reply.code(403).send({ error: 'origin_not_allowed' });
      }
      if (!isOriginAllowed(originHeader, config.allowedOrigins, request.headers.host)) {
        return reply.code(403).send({ error: 'origin_not_allowed' });
      }
      return;
    }
    const refererHeader = request.headers.referer;
    if (refererHeader !== undefined) {
      let refererOrigin: string | undefined;
      try {
        refererOrigin = new URL(refererHeader).origin;
      } catch {
        return reply.code(403).send({ error: 'origin_not_allowed' });
      }
      if (!isOriginAllowed(refererOrigin, config.allowedOrigins, request.headers.host)) {
        return reply.code(403).send({ error: 'origin_not_allowed' });
      }
    }
  });

  // Checked before a body is read, so nothing sent for one person is kept under another.
  app.addHook('onRequest', async (request, reply) => {
    const expected = request.headers[EXPECTED_USER_HEADER];
    if (expected === undefined) return;
    const token = extractSessionToken(request.headers, config.sessionCookieName);
    const session = token ? await lookupSession(db, token) : null;
    // With no session, each route answers as it does anyone signed out.
    if (session && session.user.id !== expected) return reply.code(409).send({ error: 'user_changed' });
  });

  app.get('/healthz', async () => ({ ok: true }));

  if (options.frontPage) {
    app.get('/', async (_request, reply) => {
      reply.header('Content-Type', 'text/html; charset=utf-8');
      reply.header('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
      return FRONT_PAGE;
    });
  }

  app.get('/readyz', async (_request, reply) => {
    const ok = await checkDbConnection(pool);
    if (!ok) {
      return reply.code(503).send({ ok: false, error: 'database_unavailable' });
    }
    return { ok: true };
  });

  app.get('/config.json', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const host = options.hostIdentity?.();
    return {
      mode: 'server' as const,
      origin: resolveRequestOrigin(request, config),
      version: SERVER_VERSION,
      // Said only when it is on: no `desktopDirect` means the app signs in through the system browser.
      auth: config.desktopDirectAuth ? { local: true, desktopDirect: true } : { local: true },
      authProviders: config.oidc
        ? [{ id: config.oidc.providerId, kind: 'oidc' as const, name: config.oidc.displayName }]
        : [],
      ...(host ? { host: { id: host.id, name: host.name, addresses: host.addresses } } : {}),
    };
  });

  const hub = new SyncHub({ db, pool, pipeline, broadcaster, logger, feedReader: options.feedReader });

  const reviewStore = options.readerRole
    ? new ReviewStore({
        pool,
        readerRole: options.readerRole,
        cursorKey: deriveCursorKey(options.cursorSecret),
        notifications: options.notifications,
      })
    : undefined;
  const ws = attachWebSocketServer({
    httpServer: app.server,
    config,
    db,
    hub,
    logger,
    reviewStore,
  });

  if (reviewStore) {
    registerReviewRoutes({
      app,
      db,
      config,
      reviewStore,
      onReviewEvents: (events) => {
        void ws.publishReviewEvents(events);
      },
    });
  }

  const totpKeys = config.totpEncryptionKey ? deriveTotpKeys(config.totpEncryptionKey) : null;
  const oidcStateKey = deriveOidcStateKey(
    options.oidcStateSecret ?? config.totpEncryptionKey ?? config.oidc?.clientSecret,
  );

  // Routes opt in to rate limiting with `config.rateLimit`. The limit keys on `request.ip`,
  // which is the socket address unless Fastify's trustProxy is configured.
  app.register(rateLimit, { global: false });

  // Registered as a plugin so it loads after the rate-limit plugin and its routes get the hook.
  app.register(async (auth) => {
    auth.post<{ Body: { email?: unknown; password?: unknown } }>(
      '/auth/login',
      {
        config: {
          rateLimit: {
            max: config.loginRateLimitMax,
            timeWindow: config.loginRateLimitWindowMs,
            keyGenerator: (request) => request.ip,
          },
        },
      },
      async (request, reply) => {
        const email = typeof request.body?.email === 'string' ? request.body.email : '';
        const password = typeof request.body?.password === 'string' ? request.body.password : '';
        if (!email || !password) {
          return reply.code(400).send({ error: 'invalid_request' });
        }

        const step = await beginPasswordSignIn(db, config, totpKeys, email, password);
        if (step.kind === 'invalid') {
          // A locked account is answered exactly as a wrong password (see lockout.ts).
          if (step.locked) request.log.warn({ event: 'login_locked' }, 'Sign-in refused: account is locked');
          return reply.code(401).send({ error: 'invalid_credentials' });
        }
        if (step.kind === 'mfa_unavailable') {
          return reply.code(503).send({ error: 'totp_unavailable' });
        }
        if (step.kind === 'mfa_required') {
          reply.header('Cache-Control', 'no-store');
          return reply.code(200).send({
            mfaRequired: true,
            challengeToken: step.challengeToken,
            expiresAt: step.challengeExpiresAt.toISOString(),
          });
        }
        const user = step.user;

        const session = await withSignInAccount(db, user.id, step.passwordHash, async (trx) =>
          // Looked at again with the account locked: a password alone is enough only without one.
          (await isTotpEnabled(trx, user.id))
            ? null
            : createSession(trx, user.id, config.sessionTtlMs, {
                userAgent: request.headers['user-agent'],
                ipAddress: request.ip,
              }),
        );
        // The password was changed, two-factor turned on, or the account disabled, while this ran.
        if (!session) return reply.code(401).send({ error: 'invalid_credentials' });
        reply.header(
          'Set-Cookie',
          formatSessionCookie(config.sessionCookieName, session.token, {
            secure: config.cookieSecure,
            maxAgeSeconds: Math.floor(config.sessionTtlMs / 1000),
          }),
        );

        return reply.code(200).send({
          user,
          sessionId: session.sessionId,
          expiresAt: session.expiresAt.toISOString(),
        });
      },
    );

    auth.post('/auth/logout', async (request, reply) => {
      const token = extractSessionToken(request.headers, config.sessionCookieName);
      if (token) {
        const sessionId = await revokeSession(db, token);
        if (sessionId) ws.closeSession(sessionId);
      }
      reply.header(
        'Set-Cookie',
        formatClearSessionCookie(config.sessionCookieName, { secure: config.cookieSecure }),
      );
      return reply.code(200).send({ ok: true });
    });

    auth.get('/auth/me', async (request, reply) => {
      const token = extractSessionToken(request.headers, config.sessionCookieName);
      if (!token) {
        return reply.code(401).send({ error: 'unauthenticated' });
      }
      const session = await lookupSession(db, token);
      if (!session) {
        return reply.code(401).send({ error: 'unauthenticated' });
      }
      return { user: session.user };
    });

    auth.get<{ Params: { token: string } }>(
      '/api/invites/:token',
      {
        config: {
          rateLimit: {
            max: config.loginRateLimitMax * 2,
            timeWindow: config.loginRateLimitWindowMs,
            keyGenerator: (request) => request.ip,
          },
        },
      },
      async (request, reply) => {
        reply.header('Cache-Control', 'no-store');
        const result = await previewInvite(db, request.params.token);
        if (!result.ok) {
          const status =
            result.code === 'invite_expired' || result.code === 'invite_revoked'
              ? 410
              : result.code === 'invite_already_accepted'
                ? 409
                : 404;
          return reply.code(status).send({ error: result.code });
        }
        return reply.code(200).send({ invite: result.invite });
      },
    );

    auth.post<{ Params: { token: string }; Body: { email?: unknown; name?: unknown; password?: unknown } }>(
      '/api/invites/:token/accept',
      {
        config: {
          rateLimit: {
            max: config.loginRateLimitMax,
            timeWindow: config.loginRateLimitWindowMs,
            keyGenerator: (request) => request.ip,
          },
        },
      },
      async (request, reply) => {
        const sessionToken = extractSessionToken(request.headers, config.sessionCookieName);
        const existingSession = sessionToken ? await lookupSession(db, sessionToken) : null;

        const email = typeof request.body?.email === 'string' ? request.body.email : undefined;
        const name = typeof request.body?.name === 'string' ? request.body.name : undefined;
        const password = typeof request.body?.password === 'string' ? request.body.password : undefined;

        const result = await acceptInvite(db, request.params.token, {
          signedInUser: existingSession?.user ?? null,
          email,
          name,
          password,
          sessionTtlMs: config.sessionTtlMs,
          sessionClient: { userAgent: request.headers['user-agent'], ipAddress: request.ip },
          notifications: options.notifications,
          emailTransport,
          logger,
        });

        if (!result.ok) {
          return reply.code(result.status).send({ error: result.code });
        }

        if (result.session) {
          reply.header(
            'Set-Cookie',
            formatSessionCookie(config.sessionCookieName, result.session.token, {
              secure: config.cookieSecure,
              maxAgeSeconds: Math.floor(config.sessionTtlMs / 1000),
            }),
          );
          return reply.code(200).send({
            ok: true,
            user: result.user,
            sessionId: result.session.sessionId,
            expiresAt: result.session.expiresAt.toISOString(),
          });
        }

        return reply.code(200).send({ ok: true, user: result.user });
      },
    );

    auth.get('/api/sessions', async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      const token = extractSessionToken(request.headers, config.sessionCookieName);
      if (!token) {
        return reply.code(401).send({ error: 'unauthenticated' });
      }
      const session = await lookupSession(db, token);
      if (!session) {
        return reply.code(401).send({ error: 'unauthenticated' });
      }
      const data = await listAccessibleSessions(db, session.user, { hosted: !!options.hostIdentity });
      const canCreateProjects = mayCreateProjects(projectCreation, session.user);
      const needsAdminName =
        !canCreateProjects || (!session.user.isAdmin && data.projects.some((p) => !p.hasActiveAdmin));
      return reply.code(200).send({
        ...data,
        canCreateProjects,
        ...(needsAdminName ? { serverAdminName: await serverAdminName(db) } : {}),
      });
    });

    registerAccountRoutes(auth, {
      config,
      db,
      totpKeys,
      closeSession: (sessionId) => ws.closeSession(sessionId),
    });

    registerDesktopAuthRoutes(auth, {
      config,
      db,
      totpKeys,
      closeSession: (sessionId) => ws.closeSession(sessionId),
    });

    if (config.desktopDirectAuth) {
      registerDesktopDirectRoutes(auth, {
        config,
        db,
        totpKeys,
        notifications: options.notifications,
        emailTransport,
        logger,
      });
    }

    registerOidcRoutes(auth, {
      config,
      db,
      stateKey: oidcStateKey,
      resolveOrigin: (request) => resolveRequestOrigin(request, config),
      fetchImpl: options.oidcFetch,
    });

    // A removed member stops receiving a project's documents at once.
    registerProjectRoutes(auth, db, config, {
      projectCreation: () => projectCreation,
      notifications: notificationDeps,
      onMembershipChanged: () => {
        ws.revalidateAccess().catch((err: unknown) => logger.warn({ err }, 'Failed to re-check document access'));
      },
    });
    registerProcessRoutes(auth, db, config, {
      notifications: options.notifications,
      emailTransport,
      logger,
      broadcaster,
      onProcessChanged: () => {
        ws.revalidateAccess().catch((err: unknown) => logger.warn({ err }, 'Failed to re-check document access'));
      },
    });
    registerReleaseRoutes(auth, { db, config, jobRunner, notifications: notificationDeps, broadcaster });
    registerNotificationRoutes(auth, { db, config });
    registerDocumentRoutes(auth, { config, db, blobStore, pipeline });
    const { aiPlacement } = config;
    if (aiPlacement) {
      logger.info({ origin: new URL(aiPlacement.url).origin }, 'AI placement is on: drawing content is sent to this service when someone asks');
      registerAiPlacementRoute(auth, { config, aiPlacement, db, provider: options.placementProvider ?? httpPlacementProvider(aiPlacement) });
    }
    registerSheetMatchRoutes(auth, { config, db, notifications: notificationDeps });
    registerScopeRevisionRoutes(auth, { config, db, broadcaster, notifications: notificationDeps });
    registerReviewSessionRoutes(auth, { config, db, notifications: notificationDeps });
  });

  if (config.webDistDir) {
    const mounted = registerStaticWebApp(app, config.webDistDir);
    if (!mounted) {
      logger.warn({ webDistDir: config.webDistDir }, 'WEB_DIST_DIR does not exist or is not a directory; skipping static web serving');
    }
  }
  app.register(async (uploads) => {
    await registerUploadRoutes(uploads, { config, db, blobStore, jobRunner, notifications: notificationDeps });
  });

  // Modest periodic retention: remove read notifications older than 90 days.
  const pruneTimer = setInterval(() => {
    void pruneOldReadNotifications(db).catch((err: unknown) => {
      logger.warn({ err }, 'Failed to prune old read notifications');
    });
  }, 6 * 60 * 60 * 1000);
  pruneTimer.unref();

  // Before the server waits for requests and sockets still open, which a stopper may not sit out:
  // no further PDF is started, and browsers are disconnected.
  app.addHook('preClose', async () => {
    clearInterval(pruneTimer);
    // A connection still answering a request would otherwise be kept open long after its answer.
    app.server.keepAliveTimeout = 1;
    jobRunner.stop?.();
    await ws.close();
  });
  app.addHook('onClose', async () => {
    await jobRunner.close();
    stopReporting();
  });

  const setProjectCreation = (value: ProjectCreation) => {
    projectCreation = value;
  };
  return { app, broadcaster, pipeline, ws, blobStore, jobRunner, reviewStore, setProjectCreation };
}
