// HTTP routes for Generic OpenID Connect sign-in: /auth/oidc/start and /auth/oidc/callback.
import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import {
  createSession,
  extractCookieToken,
  formatSessionCookie,
  withSignInAccount,
  type UserProfile,
} from './auth.ts';
import type { OidcConfig, ServerConfig } from './config.ts';
import type { Database } from './db.ts';
import { authRateLimit } from './loginFlow.ts';
import {
  constantTimeEqual,
  ensureOidcProviderRow,
  formatClearOidcStateCookie,
  formatOidcStateCookie,
  generateOidcToken,
  generatePkcePair,
  OIDC_STATE_COOKIE_NAME,
  OIDC_STATE_TTL_MS,
  OidcClient,
  OidcError,
  OidcStateReplayGuard,
  sanitizeReturnTo,
  sealOidcState,
  unsealOidcState,
  type VerifiedIdToken,
} from './oidc.ts';
import { isTotpEnabled } from './totpStore.ts';

const SAFE_INVITE_TOKEN_RE = /^[A-Za-z0-9_.-]{8,256}$/;

/** Sentinel stored in users.password_hash for OIDC-provisioned accounts; Argon2 never matches it. */
export const OIDC_NO_PASSWORD_SENTINEL = '!oidc-no-password';

export interface RegisterOidcRoutesOptions {
  config: ServerConfig;
  db: Kysely<Database>;
  stateKey: Buffer;
  resolveOrigin: (request: FastifyRequest) => string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

type OidcResolutionResult =
  | { ok: true; user: UserProfile }
  | {
      ok: false;
      errorCode: 'account_disabled' | 'email_unverified' | 'no_account' | 'link_blocked' | 'totp_required';
    };

async function resolveOidcUser(
  db: Kysely<Database>,
  oidcConfig: OidcConfig,
  verified: VerifiedIdToken,
): Promise<OidcResolutionResult> {
  await ensureOidcProviderRow(db, oidcConfig);
  const now = new Date();

  return db.transaction().execute(async (trx): Promise<OidcResolutionResult> => {
    // 1. Existing identity for (provider_id, sub).
    const existingIdentity = await trx
      .selectFrom('identities')
      .innerJoin('users', 'users.id', 'identities.user_id')
      .select([
        'identities.id as identity_id',
        'users.id as user_id',
        'users.email as email',
        'users.name as name',
        'users.role as role',
        'users.is_admin as is_admin',
        'users.disabled_at as disabled_at',
      ])
      .where('identities.provider_id', '=', oidcConfig.providerId)
      .where('identities.subject', '=', verified.sub)
      .executeTakeFirst();

    if (existingIdentity) {
      if (existingIdentity.disabled_at !== null) {
        return { ok: false, errorCode: 'account_disabled' };
      }
      // Single sign-on never stands in for this server's own second factor.
      if (await isTotpEnabled(trx, existingIdentity.user_id)) {
        return { ok: false, errorCode: 'totp_required' };
      }
      await trx
        .updateTable('identities')
        .set({
          last_used_at: now,
          ...(verified.email ? { email: verified.email } : {}),
        })
        .where('id', '=', existingIdentity.identity_id)
        .execute();

      return {
        ok: true,
        user: {
          id: existingIdentity.user_id,
          email: existingIdentity.email,
          name: existingIdentity.name,
          role: existingIdentity.role,
          isAdmin: existingIdentity.is_admin,
        },
      };
    }

    // 2. Never auto-link or auto-provision without a verified email claim.
    if (!verified.emailVerified || !verified.email) {
      return {
        ok: false,
        errorCode: verified.email && !verified.emailVerified ? 'email_unverified' : 'no_account',
      };
    }

    const emailLower = verified.email.toLowerCase();
    const existingUser = await trx
      .selectFrom('users')
      .select(['id', 'email', 'name', 'role', 'is_admin', 'disabled_at'])
      .where('email_lower', '=', emailLower)
      .executeTakeFirst();

    if (existingUser) {
      if (existingUser.disabled_at !== null) {
        return { ok: false, errorCode: 'account_disabled' };
      }
      // A matching email from the provider is not enough to take over an administrator, or an
      // account its owner has protected with a second factor.
      if (existingUser.is_admin || (await isTotpEnabled(trx, existingUser.id))) {
        return { ok: false, errorCode: 'link_blocked' };
      }

      await trx
        .insertInto('identities')
        .values({
          id: randomUUID(),
          user_id: existingUser.id,
          provider_id: oidcConfig.providerId,
          subject: verified.sub,
          email: verified.email,
          last_used_at: now,
        })
        .onConflict((oc) =>
          oc.columns(['provider_id', 'subject']).doUpdateSet({
            last_used_at: now,
            email: verified.email,
          }),
        )
        .execute();

      return {
        ok: true,
        user: {
          id: existingUser.id,
          email: existingUser.email,
          name: existingUser.name,
          role: existingUser.role,
          isAdmin: existingUser.is_admin,
        },
      };
    }

    // 3. Auto-provision a new user only when explicitly enabled.
    if (!oidcConfig.autoProvision) {
      return { ok: false, errorCode: 'no_account' };
    }

    const newUserId = randomUUID();
    const displayName = verified.name || verified.email.split('@')[0] || 'User';

    await trx
      .insertInto('users')
      .values({
        id: newUserId,
        email: verified.email,
        email_lower: emailLower,
        name: displayName,
        password_hash: OIDC_NO_PASSWORD_SENTINEL,
        role: 'user',
        is_admin: false,
        disabled_at: null,
      })
      .execute();

    await trx
      .insertInto('identities')
      .values({
        id: randomUUID(),
        user_id: newUserId,
        provider_id: oidcConfig.providerId,
        subject: verified.sub,
        email: verified.email,
        last_used_at: now,
      })
      .execute();

    return {
      ok: true,
      user: {
        id: newUserId,
        email: verified.email,
        name: displayName,
        role: 'user',
        isAdmin: false,
      },
    };
  });
}

function redirectWithOidcError(
  reply: FastifyReply,
  config: ServerConfig,
  code: string,
  clearStateCookie: boolean,
) {
  reply.header('Cache-Control', 'no-store');
  if (clearStateCookie) {
    reply.header('Set-Cookie', formatClearOidcStateCookie({ secure: config.cookieSecure }));
  }
  return reply.code(302).redirect(`/?oidcError=${encodeURIComponent(code)}`);
}

export function registerOidcRoutes(app: FastifyInstance, options: RegisterOidcRoutesOptions): void {
  const { config, db, stateKey, resolveOrigin } = options;
  const nowFn = options.now ?? (() => Date.now());
  const client = config.oidc
    ? new OidcClient({
        config: config.oidc,
        fetchImpl: options.fetchImpl,
        now: nowFn,
      })
    : null;
  const replayGuard = new OidcStateReplayGuard();

  app.get<{ Querystring: { returnTo?: unknown; invite?: unknown } }>(
    '/auth/oidc/start',
    {
      config: authRateLimit(config, 2),
    },
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      if (!config.oidc || !client) {
        return reply.code(404).send({ error: 'oidc_not_configured' });
      }

      let returnTo = sanitizeReturnTo(request.query?.returnTo);
      if (returnTo === '/' && typeof request.query?.invite === 'string') {
        const invite = request.query.invite.trim();
        if (SAFE_INVITE_TOKEN_RE.test(invite)) {
          returnTo = `/#/invite/${encodeURIComponent(invite)}`;
        }
      }

      const state = generateOidcToken();
      const nonce = generateOidcToken();
      const pkce = generatePkcePair();
      const redirectUri = `${resolveOrigin(request)}/auth/oidc/callback`;

      let authorizationUrl: string;
      try {
        authorizationUrl = await client.buildAuthorizationUrl({
          redirectUri,
          state,
          nonce,
          codeChallenge: pkce.codeChallenge,
        });
      } catch (err) {
        request.log.warn({ err }, 'OIDC discovery failed during sign-in start');
        return redirectWithOidcError(reply, config, 'provider_unavailable', false);
      }

      const sealed = sealOidcState(stateKey, {
        state,
        nonce,
        codeVerifier: pkce.codeVerifier,
        providerId: config.oidc.providerId,
        returnTo,
        expiresAt: nowFn() + OIDC_STATE_TTL_MS,
      });

      reply.header(
        'Set-Cookie',
        formatOidcStateCookie(sealed, {
          secure: config.cookieSecure,
          maxAgeSeconds: Math.floor(OIDC_STATE_TTL_MS / 1000),
        }),
      );
      return reply.code(302).redirect(authorizationUrl);
    },
  );

  app.get<{ Querystring: { code?: unknown; state?: unknown; error?: unknown } }>(
    '/auth/oidc/callback',
    {
      config: authRateLimit(config, 2),
    },
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      if (!config.oidc || !client) {
        return reply.code(404).send({ error: 'oidc_not_configured' });
      }

      const rawIdpError = typeof request.query?.error === 'string' ? request.query.error.trim() : '';
      if (rawIdpError) {
        const code = rawIdpError === 'access_denied' ? 'access_denied' : 'oidc_failed';
        return redirectWithOidcError(reply, config, code, true);
      }

      const code = typeof request.query?.code === 'string' ? request.query.code.trim() : '';
      const stateParam = typeof request.query?.state === 'string' ? request.query.state : '';
      if (!code || !stateParam) {
        return redirectWithOidcError(reply, config, 'invalid_state', true);
      }

      const sealedCookie = extractCookieToken(request.headers, OIDC_STATE_COOKIE_NAME);
      if (!sealedCookie) {
        return redirectWithOidcError(reply, config, 'invalid_state', true);
      }

      const currentMs = nowFn();
      const authState = unsealOidcState(stateKey, sealedCookie, currentMs);
      if (
        !authState ||
        authState.providerId !== config.oidc.providerId ||
        !constantTimeEqual(authState.state, stateParam)
      ) {
        return redirectWithOidcError(reply, config, 'invalid_state', true);
      }

      if (!replayGuard.consume(authState.state, authState.expiresAt, currentMs)) {
        return redirectWithOidcError(reply, config, 'invalid_state', true);
      }

      const redirectUri = `${resolveOrigin(request)}/auth/oidc/callback`;
      let idToken: string;
      try {
        const tokens = await client.exchangeCode({
          code,
          redirectUri,
          codeVerifier: authState.codeVerifier,
        });
        idToken = tokens.idToken;
      } catch (err) {
        request.log.warn({ err }, 'OIDC token exchange failed');
        return redirectWithOidcError(reply, config, 'token_exchange_failed', true);
      }

      let verified: VerifiedIdToken;
      try {
        verified = await client.verifyIdToken(idToken, {
          expectedNonce: authState.nonce,
          nowMs: nowFn(),
        });
      } catch (err) {
        const errCode = err instanceof OidcError ? err.code : 'invalid_token';
        request.log.warn({ err, errCode }, 'OIDC ID token verification failed');
        return redirectWithOidcError(reply, config, 'invalid_token', true);
      }

      const resolved = await resolveOidcUser(db, config.oidc, verified);
      if (!resolved.ok) {
        request.log.info({ reason: resolved.errorCode }, 'OIDC sign-in refused');
        return redirectWithOidcError(reply, config, resolved.errorCode, true);
      }

      const session = await withSignInAccount(db, resolved.user.id, null, async (trx) =>
        // Looked at again with the account locked: single sign-on never stands in for it.
        (await isTotpEnabled(trx, resolved.user.id))
          ? ('totp_required' as const)
          : createSession(trx, resolved.user.id, config.sessionTtlMs, {
              userAgent: request.headers['user-agent'],
              ipAddress: request.ip,
            }),
      );
      // Disabled, or two-factor turned on, while this ran.
      if (!session) return redirectWithOidcError(reply, config, 'account_disabled', true);
      if (session === 'totp_required') return redirectWithOidcError(reply, config, 'totp_required', true);

      reply.header('Set-Cookie', [
        formatClearOidcStateCookie({ secure: config.cookieSecure }),
        formatSessionCookie(config.sessionCookieName, session.token, {
          secure: config.cookieSecure,
          maxAgeSeconds: Math.floor(config.sessionTtlMs / 1000),
        }),
      ]);

      return reply.code(302).redirect(sanitizeReturnTo(authState.returnTo));
    },
  );
}
