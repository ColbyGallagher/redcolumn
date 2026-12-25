// Account security endpoints: two-factor (TOTP) enrollment and sign-in, and a person's own
// sessions. Registered inside the plugin that carries the rate limiter.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import {
  createSession,
  extractSessionToken,
  formatClearSessionCookie,
  formatSessionCookie,
  lookupSession,
  verifyAccountPassword,
  withSignInAccount,
  type SessionInfo,
} from './auth.ts';
import type { ServerConfig } from './config.ts';
import type { Database } from './db.ts';
import {
  listAccountSessions,
  revokeAccountSession,
  revokeAllAccountSessions,
} from './accountSessions.ts';
import { authRateLimit, lockoutPolicyOf } from './loginFlow.ts';
import { recordFailedLogin } from './lockout.ts';
import type { TotpKeys } from './totp.ts';
import {
  beginTotpEnrollment,
  confirmTotpEnrollment,
  disableTotp,
  getTotpStatus,
  redeemSecondFactor,
  verifyMfaChallenge,
} from './totpStore.ts';

export interface RegisterAccountRoutesOptions {
  config: ServerConfig;
  db: Kysely<Database>;
  /** Null when no TOTP_ENCRYPTION_KEY is configured: enrollment and the second step are off. */
  totpKeys: TotpKeys | null;
  closeSession: (sessionId: string) => void;
}

function clientInfo(request: FastifyRequest) {
  return { userAgent: request.headers['user-agent'], ipAddress: request.ip };
}

const bodyText = (body: unknown, key: string): string => {
  const value = body && typeof body === 'object' ? (body as Record<string, unknown>)[key] : undefined;
  return typeof value === 'string' ? value : '';
};

export function registerAccountRoutes(app: FastifyInstance, options: RegisterAccountRoutesOptions): void {
  const { config, db, totpKeys, closeSession } = options;
  const policy = lockoutPolicyOf(config);

  async function requireSession(request: FastifyRequest, reply: FastifyReply): Promise<SessionInfo | null> {
    reply.header('Cache-Control', 'no-store');
    const token = extractSessionToken(request.headers, config.sessionCookieName);
    const session = token ? await lookupSession(db, token) : null;
    if (!session) {
      void reply.code(401).send({ error: 'unauthenticated' });
      return null;
    }
    return session;
  }

  /** Setup and confirm need the key; the second step and disable work on what is already enrolled. */
  const unavailable = (reply: FastifyReply) => reply.code(503).send({ error: 'totp_unavailable' });

  app.get('/api/auth/totp/status', async (request, reply) => {
    const session = await requireSession(request, reply);
    if (!session) return reply;
    const status = await getTotpStatus(db, session.user.id);
    return reply.code(200).send({ ...status, available: totpKeys !== null });
  });

  app.post('/api/auth/totp/setup', { config: authRateLimit(config) }, async (request, reply) => {
    const session = await requireSession(request, reply);
    if (!session) return reply;
    if (!totpKeys) return unavailable(reply);
    const password = bodyText(request.body, 'password');
    if (!password) return reply.code(400).send({ error: 'invalid_request' });
    if (!(await verifyAccountPassword(db, session.user.id, password, policy))) {
      return reply.code(401).send({ error: 'invalid_credentials' });
    }
    const result = await beginTotpEnrollment(db, totpKeys, session.user);
    if (!result.ok) return reply.code(409).send({ error: result.error });
    const { ok: _ok, ...enrollment } = result;
    return reply.code(200).send(enrollment);
  });

  app.post('/api/auth/totp/confirm', { config: authRateLimit(config) }, async (request, reply) => {
    const session = await requireSession(request, reply);
    if (!session) return reply;
    if (!totpKeys) return unavailable(reply);
    const code = bodyText(request.body, 'code');
    const result = await confirmTotpEnrollment(db, totpKeys, session.user.id, code, new Date(), session.sessionId);
    if (!result.ok) {
      const status = { unauthenticated: 401, invalid_code: 400, totp_not_started: 409 }[result.error];
      return reply.code(status).send({ error: result.error });
    }
    for (const id of result.revoked) closeSession(id);
    return reply.code(200).send({ enabled: true, recoveryCodes: result.recoveryCodes });
  });

  app.post('/api/auth/totp/disable', { config: authRateLimit(config) }, async (request, reply) => {
    const session = await requireSession(request, reply);
    if (!session) return reply;
    if (!totpKeys) return unavailable(reply);
    const password = bodyText(request.body, 'password');
    const code = bodyText(request.body, 'code');
    if (!password || !code) return reply.code(400).send({ error: 'invalid_request' });

    if (!(await verifyAccountPassword(db, session.user.id, password, policy))) {
      return reply.code(401).send({ error: 'invalid_credentials' });
    }
    if (!(await redeemSecondFactor(db, totpKeys, session.user.id, code))) {
      await recordFailedLogin(db, session.user.id, policy);
      return reply.code(401).send({ error: 'invalid_code' });
    }
    const revoked = await disableTotp(db, session.user.id, session.sessionId);
    if (!revoked) return reply.code(401).send({ error: 'unauthenticated' });
    for (const id of revoked) closeSession(id);
    return reply.code(200).send({ enabled: false });
  });

  // The second step of a sign-in: a challenge from /auth/login and a code, for a session.
  app.post('/api/auth/totp/verify', { config: authRateLimit(config) }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!totpKeys) return unavailable(reply);
    const challengeToken = bodyText(request.body, 'challengeToken');
    const code = bodyText(request.body, 'code');
    if (!challengeToken || !code) return reply.code(400).send({ error: 'invalid_request' });

    const result = await verifyMfaChallenge(db, totpKeys, policy, challengeToken, code);
    if (!result.ok) return reply.code(401).send({ error: result.reason });

    const signedIn = await withSignInAccount(db, result.userId, result.proof, async (trx, user) => ({
      user,
      created: await createSession(trx, user.id, config.sessionTtlMs, clientInfo(request)),
    }));
    // The password was changed, two-factor turned off, or the account disabled, after the code was checked.
    if (!signedIn) return reply.code(401).send({ error: 'invalid_challenge' });
    const { user, created } = signedIn;
    reply.header(
      'Set-Cookie',
      formatSessionCookie(config.sessionCookieName, created.token, {
        secure: config.cookieSecure,
        maxAgeSeconds: Math.floor(config.sessionTtlMs / 1000),
      }),
    );
    return reply.code(200).send({
      user: { id: user.id, email: user.email, name: user.name, role: user.role, isAdmin: user.is_admin },
      sessionId: created.sessionId,
      expiresAt: created.expiresAt.toISOString(),
    });
  });

  app.get('/api/auth/sessions', async (request, reply) => {
    const session = await requireSession(request, reply);
    if (!session) return reply;
    return reply.code(200).send({ sessions: await listAccountSessions(db, session.user.id, session.sessionId) });
  });

  // Declared before the :sessionId route; find-my-way prefers the static segment either way.
  app.post('/api/auth/sessions/revoke-all', { config: authRateLimit(config, 2) }, async (request, reply) => {
    const session = await requireSession(request, reply);
    if (!session) return reply;
    const revoked = await revokeAllAccountSessions(db, session.user.id);
    for (const id of revoked) closeSession(id);
    reply.header('Set-Cookie', formatClearSessionCookie(config.sessionCookieName, { secure: config.cookieSecure }));
    return reply.code(200).send({ ok: true, revoked: revoked.length });
  });

  app.delete<{ Params: { sessionId: string } }>(
    '/api/auth/sessions/:sessionId',
    { config: authRateLimit(config, 4) },
    async (request, reply) => {
      const session = await requireSession(request, reply);
      if (!session) return reply;
      const revoked = await revokeAccountSession(db, session.user.id, request.params.sessionId);
      if (!revoked) return reply.code(404).send({ error: 'not_found' });
      for (const id of revoked) closeSession(id);
      if (revoked.includes(session.sessionId)) {
        reply.header('Set-Cookie', formatClearSessionCookie(config.sessionCookieName, { secure: config.cookieSecure }));
      }
      return reply.code(200).send({ ok: true });
    },
  );
}
