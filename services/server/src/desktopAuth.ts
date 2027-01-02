import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Kysely, Transaction } from 'kysely';
import {
  createSession,
  extractBearerToken,
  extractCookieToken,
  formatSessionCookie,
  generateSessionToken,
  hashSessionToken,
  lookupSession,
  SESSION_NEVER_USED,
  withSignInAccount,
  type SessionInfo,
  type SignInProof,
  type UserProfile,
} from './auth.ts';
import type { ServerConfig } from './config.ts';
import type { Database } from './db.ts';
import { authRateLimit, beginPasswordSignIn, lockoutPolicyOf } from './loginFlow.ts';
import type { TotpKeys } from './totp.ts';
import { isTotpEnabled, verifyMfaChallenge } from './totpStore.ts';

export const DESKTOP_APP_ORIGIN = 'app://redcolumn';

/** Authorization codes live for 60 seconds and are single-use. */
export const DESKTOP_AUTH_CODE_TTL_MS = 60_000;
/** Short-lived opaque Bearer access tokens for desktop clients (15 minutes). */
export const DESKTOP_ACCESS_TTL_MS = 15 * 60 * 1000;
/** Rotating refresh tokens for desktop device sessions (30 days). */
export const DESKTOP_REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** How long a used refresh token is still answered, for an app that never got the answer. */
export const DESKTOP_REFRESH_RETRY_MS = 10 * 60 * 1000;
/** How far back the clock may have been set since a token was used, for a retry of it to be answered. */
const DESKTOP_REFRESH_CLOCK_SLACK_MS = 60 * 1000;

export const DESKTOP_PUBLIC_AUTH_PATHS = new Set([
  '/api/auth/desktop/token',
  '/api/auth/desktop/refresh',
  '/api/auth/desktop/logout',
]);

const PKCE_CHALLENGE_RE = /^[A-Za-z0-9_-]{43,128}$/;
const PKCE_VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]']);

/**
 * Validates that a desktop OAuth redirect URI targets a loopback IP (`127.0.0.1` or `[::1]`)
 * over plain `http:` with an explicit port and no credentials or fragment (RFC 8252).
 * Returns the normalized URL string, or `null` if invalid.
 */
export function validateLoopbackRedirectUri(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:') return null;
  if (!LOOPBACK_HOSTS.has(parsed.hostname)) return null;
  if (!/^\d+$/.test(parsed.port)) return null;
  const port = Number(parsed.port);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) return null;
  if (parsed.username !== '' || parsed.password !== '') return null;
  if (parsed.hash !== '') return null;
  return parsed.href;
}

export function validatePkceChallenge(challenge: unknown, method: unknown): boolean {
  return method === 'S256' && typeof challenge === 'string' && PKCE_CHALLENGE_RE.test(challenge);
}

export function validateState(state: unknown): state is string {
  return typeof state === 'string' && state.length >= 1 && state.length <= 256 && !/[\r\n\0]/.test(state);
}

export function computePkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier, 'ascii').digest('base64url');
}

export function verifyPkceVerifier(verifier: unknown, expectedChallenge: string): boolean {
  if (typeof verifier !== 'string' || !PKCE_VERIFIER_RE.test(verifier)) return false;
  if (!PKCE_CHALLENGE_RE.test(expectedChallenge)) return false;
  const computed = Buffer.from(computePkceChallenge(verifier), 'ascii');
  const expected = Buffer.from(expectedChallenge, 'ascii');
  if (computed.length !== expected.length) return false;
  return timingSafeEqual(computed, expected);
}

export function buildLoopbackRedirect(
  redirectUri: string,
  params: { code?: string; error?: string; state: string },
): string {
  const url = new URL(redirectUri);
  url.searchParams.set('state', params.state);
  if (params.code !== undefined) url.searchParams.set('code', params.code);
  if (params.error !== undefined) url.searchParams.set('error', params.error);
  return url.href;
}

export interface DesktopTokenPair {
  accessToken: string;
  expiresAt: Date;
  expiresInSeconds: number;
  refreshToken: string;
  user: UserProfile;
  sessionId: string;
  familyId: string;
}

export type DesktopGrantResult =
  | { ok: true; tokens: DesktopTokenPair }
  /** `try_again`: nothing was issued or ended. */
  | { ok: false; error: 'invalid_grant' | 'token_reused' | 'try_again' };

export async function issueDesktopAuthCode(
  db: Kysely<Database>,
  input: {
    userId: string;
    redirectUri: string;
    codeChallenge: string;
    ttlMs?: number;
  },
): Promise<{ code: string; expiresAt: Date }> {
  const code = generateSessionToken();
  const codeHash = hashSessionToken(code);
  const expiresAt = new Date(Date.now() + (input.ttlMs ?? DESKTOP_AUTH_CODE_TTL_MS));
  await db
    .insertInto('desktop_auth_codes')
    .values({
      id: randomUUID(),
      code_hash: codeHash,
      user_id: input.userId,
      redirect_uri: input.redirectUri,
      code_challenge: input.codeChallenge,
      code_challenge_method: 'S256',
      expires_at: expiresAt,
      consumed_at: null,
    })
    .execute();
  return { code, expiresAt };
}

/**
 * Ends a device: its refresh tokens and access sessions, including those of a refresh that was
 * running when this was called. Returns the ids of the sessions that ended. Runs its own
 * transaction, so it stands even when the request that asked for it is refused.
 */
export async function revokeRefreshFamily(
  db: Kysely<Database>,
  familyId: string,
  now: Date,
): Promise<string[]> {
  return (await endDevice(db, familyId, now)).sessionIds;
}

/** As revokeRefreshFamily, also saying whether the device still had a refresh token to end. */
async function endDevice(
  db: Kysely<Database>,
  familyId: string,
  now: Date,
): Promise<{ sessionIds: string[]; wasSignedIn: boolean }> {
  return db.transaction().execute(async (trx) => {
    // Waits for a refresh that holds the account, and makes a later one wait: each statement
    // below then sees everything that was issued (lock order in auth.ts). NO KEY, so that a row
    // that only refers to the account is not waited for.
    await trx
      .selectFrom('users')
      .select('id')
      .where('id', 'in', trx.selectFrom('desktop_refresh_tokens').select('user_id').where('family_id', '=', familyId))
      .forNoKeyUpdate()
      .execute();

    const tokens = await trx
      .updateTable('desktop_refresh_tokens')
      .set({ revoked_at: now })
      .where('family_id', '=', familyId)
      .where('revoked_at', 'is', null)
      .returning('id')
      .execute();

    const revokedSessions = await trx
      .updateTable('sessions')
      .set({ revoked_at: now })
      .where('refresh_family_id', '=', familyId)
      .where('revoked_at', 'is', null)
      .returning('id')
      .execute();

    return { sessionIds: revokedSessions.map((row) => row.id), wasSignedIn: tokens.length > 0 };
  });
}

/**
 * The account desktop tokens are about to be issued to, locked FOR SHARE so a concurrent
 * revoke-all (FOR NO KEY UPDATE) cannot run between reading it and writing the new tokens. Call it in the
 * transaction that then calls `issueDesktopTokens`, and issue nothing if it returns no row or a
 * disabled one.
 */
export async function lockDesktopUser(trx: Transaction<Database>, userId: string) {
  return trx
    .selectFrom('users')
    .select(['id', 'email', 'name', 'role', 'is_admin', 'disabled_at'])
    .where('id', '=', userId)
    .forShare()
    .executeTakeFirst();
}

/**
 * Writes a new refresh token family and its first access session. The account must be locked in this
 * transaction: as above, or by `withSignInAccount` in auth.ts.
 */
export async function issueDesktopTokens(
  trx: Transaction<Database>,
  userRow: NonNullable<Awaited<ReturnType<typeof lockDesktopUser>>>,
  input: { deviceName?: string | null; accessTtlMs?: number; refreshTtlMs?: number; now?: Date } = {},
): Promise<DesktopTokenPair> {
  const now = input.now ?? new Date();
  const accessTtlMs = input.accessTtlMs ?? DESKTOP_ACCESS_TTL_MS;
  const refreshTtlMs = input.refreshTtlMs ?? DESKTOP_REFRESH_TTL_MS;
  const familyId = randomUUID();
  const refreshToken = generateSessionToken();
  const deviceName =
    typeof input.deviceName === 'string' && input.deviceName.trim().length > 0
      ? input.deviceName.trim().slice(0, 128)
      : null;

  await trx
    .insertInto('desktop_refresh_tokens')
    .values({
      id: randomUUID(),
      family_id: familyId,
      user_id: userRow.id,
      token_hash: hashSessionToken(refreshToken),
      device_name: deviceName,
      created_at: now,
      expires_at: new Date(now.getTime() + refreshTtlMs),
      rotated_at: null,
      revoked_at: null,
      last_used_at: now,
    })
    .execute();

  const accessSession = await createSession(trx, userRow.id, accessTtlMs, { refreshFamilyId: familyId });
  return {
    accessToken: accessSession.token,
    expiresAt: accessSession.expiresAt,
    expiresInSeconds: Math.max(1, Math.floor(accessTtlMs / 1000)),
    refreshToken,
    sessionId: accessSession.sessionId,
    familyId,
    user: {
      id: userRow.id,
      email: userRow.email,
      name: userRow.name,
      role: userRow.role,
      isAdmin: userRow.is_admin,
    },
  };
}

/** The JSON body of a response that hands a desktop client its tokens. */
export function desktopTokenResponse(tokens: DesktopTokenPair) {
  return {
    access_token: tokens.accessToken,
    token_type: 'Bearer' as const,
    expires_in: tokens.expiresInSeconds,
    expires_at: tokens.expiresAt.toISOString(),
    refresh_token: tokens.refreshToken,
    user: tokens.user,
  };
}

export async function exchangeDesktopAuthCode(
  db: Kysely<Database>,
  input: {
    code: string;
    codeVerifier: string;
    redirectUri: string;
    deviceName?: string | null;
    accessTtlMs?: number;
    refreshTtlMs?: number;
  },
): Promise<DesktopGrantResult> {
  const normalizedRedirect = validateLoopbackRedirectUri(input.redirectUri);
  if (!normalizedRedirect || !input.code || !input.codeVerifier) {
    return { ok: false, error: 'invalid_grant' };
  }

  const now = new Date();
  const codeHash = hashSessionToken(input.code);

  return db.transaction().execute(async (trx): Promise<DesktopGrantResult> => {
    const lookup = await trx
      .selectFrom('desktop_auth_codes')
      .select(['id', 'user_id'])
      .where('code_hash', '=', codeHash)
      .where('consumed_at', 'is', null)
      .where('expires_at', '>', now)
      .executeTakeFirst();

    if (!lookup) {
      return { ok: false, error: 'invalid_grant' };
    }

    // Locked before the code is consumed, so a concurrent revoke-all cannot race with exchanging
    // this code for a fresh refresh token + session.
    const userRow = await lockDesktopUser(trx, lookup.user_id);

    const consumed = await trx
      .updateTable('desktop_auth_codes')
      .set({ consumed_at: now })
      .where('id', '=', lookup.id)
      .where('consumed_at', 'is', null)
      .where('expires_at', '>', now)
      .returning(['id', 'user_id', 'redirect_uri', 'code_challenge'])
      .executeTakeFirst();

    if (!consumed) {
      return { ok: false, error: 'invalid_grant' };
    }

    if (
      !userRow ||
      userRow.disabled_at !== null ||
      consumed.redirect_uri !== normalizedRedirect ||
      !verifyPkceVerifier(input.codeVerifier, consumed.code_challenge)
    ) {
      return { ok: false, error: 'invalid_grant' };
    }

    const tokens = await issueDesktopTokens(trx, userRow, {
      deviceName: input.deviceName,
      accessTtlMs: input.accessTtlMs,
      refreshTtlMs: input.refreshTtlMs,
      now,
    });
    return { ok: true, tokens };
  });
}

/**
 * Takes back what was issued for `token` the last time, if none of it has been used: the app sending
 * the token again never got it. False when the new refresh token or access token has been used, or
 * there is nothing to take back. Both rows of one refresh carry the time the token was first used
 * (`rotated_at`), which is how they are found.
 */
async function withdrawUnused(
  trx: Transaction<Database>,
  token: { family_id: string; rotated_at: Date },
  now: Date,
): Promise<boolean> {
  const successor = await trx
    .updateTable('desktop_refresh_tokens')
    .set({ revoked_at: now })
    .where('family_id', '=', token.family_id)
    .where('created_at', '=', token.rotated_at)
    .where('rotated_at', 'is', null)
    .where('revoked_at', 'is', null)
    .returning('id')
    .execute();
  if (successor.length !== 1) return false;
  // Matches nothing if the access token has been used: a first use writes last_seen_at.
  const session = await trx
    .updateTable('sessions')
    .set({ revoked_at: now })
    .where('refresh_family_id', '=', token.family_id)
    .where('created_at', '=', token.rotated_at)
    .where('last_seen_at', '=', SESSION_NEVER_USED)
    .where('revoked_at', 'is', null)
    .returning('id')
    .execute();
  return session.length === 1;
}

/**
 * Exchanges a refresh token for a new one and a new access token. A token works once. It is answered
 * again within DESKTOP_REFRESH_RETRY_MS while nothing issued for it has been used, which replaces
 * what was issued; sent at any other time after its use, it ends the device. A request that was
 * overtaken by another with the same token gets `try_again`.
 */
export async function rotateDesktopRefreshToken(
  db: Kysely<Database>,
  input: {
    refreshToken: string;
    accessTtlMs?: number;
    refreshTtlMs?: number;
    onSessionsRevoked?: (sessionIds: string[]) => void;
    /** A sign-in was ended because its token was used again. */
    onTokenReused?: (userId: string) => void;
  },
): Promise<DesktopGrantResult> {
  if (!input.refreshToken) {
    return { ok: false, error: 'invalid_grant' };
  }

  const now = new Date();
  const tokenHash = hashSessionToken(input.refreshToken);
  // Only to know whose account to lock; a token never changes hands.
  const owner = await db
    .selectFrom('desktop_refresh_tokens')
    .select('user_id')
    .where('token_hash', '=', tokenHash)
    .executeTakeFirst();

  if (!owner) {
    return { ok: false, error: 'invalid_grant' };
  }

  const accessTtlMs = input.accessTtlMs ?? DESKTOP_ACCESS_TTL_MS;
  const refreshTtlMs = input.refreshTtlMs ?? DESKTOP_REFRESH_TTL_MS;
  const newRefreshToken = generateSessionToken();
  const newRefreshHash = hashSessionToken(newRefreshToken);
  const newRefreshExpiresAt = new Date(now.getTime() + refreshTtlMs);

  const outcome = await db.transaction().execute(async (trx) => {
    // Held while the token is read and the new one issued, so that ending the device or the
    // account's sessions (FOR NO KEY UPDATE, or a change to the users row) happens wholly before or
    // after. FOR SHARE: two devices of one account do not wait for each other.
    const account = await trx
      .selectFrom('users')
      .select(['id', 'email', 'name', 'role', 'is_admin', 'disabled_at'])
      .where('id', '=', owner.user_id)
      .forShare()
      .executeTakeFirst();
    const row = await trx
      .selectFrom('desktop_refresh_tokens')
      .select(['id', 'family_id', 'device_name', 'created_at', 'last_used_at', 'expires_at', 'rotated_at', 'revoked_at'])
      .where('token_hash', '=', tokenHash)
      // Two requests with one token are answered one after the other.
      .forUpdate()
      .executeTakeFirst();

    if (!account || !row) {
      return { refused: 'invalid_grant' as const };
    }

    // A revoked token (its device ended, or it was itself replaced) revokes the entire family.
    if (row.revoked_at !== null) {
      return { refused: 'token_reused' as const, endFamilyId: row.family_id };
    }

    // Read with the row locked, so it is not before a use that was waited for. A first use is
    // later than the token itself, even within one millisecond: withdrawUnused tells the two apart
    // by their times.
    const usedAt = new Date(row.rotated_at === null ? Math.max(Date.now(), row.created_at.getTime() + 1) : Date.now());
    if (row.rotated_at !== null) {
      // Answered since this request arrived: what that answer holds may be on its way to the app,
      // so it is not replaced.
      const answeredAt = row.last_used_at ?? row.rotated_at;
      if (now < answeredAt && usedAt >= answeredAt) {
        return { refused: 'try_again' as const };
      }
      const since = usedAt.getTime() - row.rotated_at.getTime();
      if (since < -DESKTOP_REFRESH_CLOCK_SLACK_MS || since >= DESKTOP_REFRESH_RETRY_MS) {
        return { refused: 'token_reused' as const, endFamilyId: row.family_id };
      }
    }

    if (row.expires_at.getTime() <= usedAt.getTime() || account.disabled_at !== null) {
      return { refused: 'invalid_grant' as const, endFamilyId: row.family_id };
    }

    if (row.rotated_at !== null && !(await withdrawUnused(trx, { family_id: row.family_id, rotated_at: row.rotated_at }, usedAt))) {
      return { refused: 'token_reused' as const, endFamilyId: row.family_id };
    }
    // Kept from the first use, so that sending the token again does not lengthen the time allowed.
    const issuedAt = row.rotated_at ?? usedAt;
    await trx
      .updateTable('desktop_refresh_tokens')
      .set({ rotated_at: issuedAt, last_used_at: usedAt })
      .where('id', '=', row.id)
      .execute();

    await trx
      .insertInto('desktop_refresh_tokens')
      .values({
        id: randomUUID(),
        family_id: row.family_id,
        user_id: account.id,
        token_hash: newRefreshHash,
        device_name: row.device_name,
        created_at: issuedAt,
        expires_at: newRefreshExpiresAt,
        rotated_at: null,
        revoked_at: null,
        last_used_at: usedAt,
      })
      .execute();

    const session = await createSession(trx, account.id, accessTtlMs, {
      refreshFamilyId: row.family_id,
      unusedSince: issuedAt,
    });
    return { session, account, familyId: row.family_id };
  });

  if (outcome.refused !== undefined) {
    // After the transaction above: FOR SHARE cannot safely be raised to FOR NO KEY UPDATE.
    if (outcome.endFamilyId) {
      const ended = await endDevice(db, outcome.endFamilyId, now);
      if (ended.sessionIds.length > 0) input.onSessionsRevoked?.(ended.sessionIds);
      if (outcome.refused === 'token_reused' && ended.wasSignedIn) input.onTokenReused?.(owner.user_id);
    }
    return { ok: false, error: outcome.refused };
  }

  const { session, account, familyId } = outcome;
  return {
    ok: true,
    tokens: {
      accessToken: session.token,
      expiresAt: session.expiresAt,
      expiresInSeconds: Math.max(1, Math.floor(accessTtlMs / 1000)),
      refreshToken: newRefreshToken,
      sessionId: session.sessionId,
      familyId,
      user: {
        id: account.id,
        email: account.email,
        name: account.name,
        role: account.role,
        isAdmin: account.is_admin,
      },
    },
  };
}

export async function revokeDesktopSession(
  db: Kysely<Database>,
  input: {
    refreshToken?: string | null;
    accessToken?: string | null;
    onSessionsRevoked?: (sessionIds: string[]) => void;
  },
): Promise<string[]> {
  const now = new Date();
  const familyIds = new Set<string>();
  const revokedIds = new Set<string>();

  if (input.refreshToken) {
    const refreshRow = await db
      .selectFrom('desktop_refresh_tokens')
      .select(['family_id'])
      .where('token_hash', '=', hashSessionToken(input.refreshToken))
      .executeTakeFirst();
    if (refreshRow) familyIds.add(refreshRow.family_id);
  }

  if (input.accessToken) {
    const accessHash = hashSessionToken(input.accessToken);
    // Found whether or not the session is already revoked, so that repeating a sign-out that
    // failed part way still ends the device.
    const sessionRow = await db
      .selectFrom('sessions')
      .select('refresh_family_id')
      .where('token_hash', '=', accessHash)
      .executeTakeFirst();
    if (sessionRow?.refresh_family_id) familyIds.add(sessionRow.refresh_family_id);

    const revoked = await db
      .updateTable('sessions')
      .set({ revoked_at: now })
      .where('token_hash', '=', accessHash)
      .where('revoked_at', 'is', null)
      .returning('id')
      .executeTakeFirst();
    if (revoked) revokedIds.add(revoked.id);
  }

  for (const familyId of familyIds) {
    for (const id of await revokeRefreshFamily(db, familyId, now)) {
      revokedIds.add(id);
    }
  }

  const list = [...revokedIds];
  if (list.length > 0) input.onSessionsRevoked?.(list);
  return list;
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&#39;';
    }
  });
}

function setAuthPageHeaders(reply: FastifyReply, redirectOrigin?: string): void {
  const formAction = redirectOrigin ? `'self' ${redirectOrigin}` : "'none'";
  reply.header('Cache-Control', 'no-store');
  reply.header('X-Frame-Options', 'DENY');
  // Use same-origin (not no-referrer): Chromium sends `Origin: null` on POST forms under
  // `no-referrer`, which fails the server's CSRF origin check, while `same-origin` still omits
  // the Referer on cross-origin redirects (such as back to the loopback callback port).
  reply.header('Referrer-Policy', 'same-origin');
  reply.header(
    'Content-Security-Policy',
    `default-src 'none'; style-src 'unsafe-inline'; form-action ${formAction}; frame-ancestors 'none'; base-uri 'none'`,
  );
  reply.header('Content-Type', 'text/html; charset=utf-8');
}

function renderDesktopSignInPage(params: {
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  state: string;
  email?: string;
  error?: string;
  /** Set once the password was right and the account's second factor is the next step. */
  challengeToken?: string;
}): string {
  const errBlock = params.error
    ? `<p class="err" role="alert">${escapeHtml(params.error)}</p>`
    : '';
  const fields = params.challengeToken
    ? `<input type="hidden" name="challenge_token" value="${escapeHtml(params.challengeToken)}">
    <label>Authentication code
      <input type="text" name="code" inputmode="numeric" autocomplete="one-time-code" autocapitalize="characters" spellcheck="false" required autofocus>
    </label>
    <p class="sub">Enter the 6-digit code from your authenticator app, or one of your recovery codes.</p>`
    : `<label>Email
      <input type="email" name="email" autocomplete="username" required value="${escapeHtml(params.email ?? '')}">
    </label>
    <label>Password
      <input type="password" name="password" autocomplete="current-password" required>
    </label>`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sign in to redcolumn Desktop</title>
<style>
  :root { color-scheme: light dark; font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0f1115; color: #e7ecf5; }
  main { width: min(380px, 92vw); padding: 28px; border-radius: 12px; background: #171b22; border: 1px solid #2b3240; box-sizing: border-box; }
  h1 { margin: 0 0 8px; font-size: 20px; }
  p.sub { margin: 0 0 20px; color: #9aa4b6; font-size: 14px; line-height: 1.4; }
  label { display: block; margin-bottom: 14px; font-size: 13px; color: #c7d0e0; }
  input[type=email], input[type=password], input[type=text] { display: block; width: 100%; margin-top: 6px; padding: 10px 12px; border-radius: 8px; border: 1px solid #323b4c; background: #0f1319; color: #e7ecf5; font-size: 14px; box-sizing: border-box; }
  button { width: 100%; padding: 10px 14px; border: 0; border-radius: 8px; background: #c93b2b; color: #fff; font-size: 14px; font-weight: 600; cursor: pointer; }
  button:hover { background: #b13224; }
  .err { margin: 0 0 14px; padding: 10px 12px; border-radius: 8px; background: #3b1719; border: 1px solid #8a2c32; color: #ffd4d6; font-size: 13px; }
</style>
</head>
<body>
<main>
  <h1>Sign in to redcolumn Desktop</h1>
  <p class="sub">Sign in with your server account to connect the redcolumn desktop app.</p>
  ${errBlock}
  <form method="POST" action="${params.challengeToken ? '/auth/desktop/authorize/mfa' : '/auth/desktop/authorize'}">
    <input type="hidden" name="redirect_uri" value="${escapeHtml(params.redirectUri)}">
    <input type="hidden" name="code_challenge" value="${escapeHtml(params.codeChallenge)}">
    <input type="hidden" name="code_challenge_method" value="${escapeHtml(params.codeChallengeMethod)}">
    <input type="hidden" name="state" value="${escapeHtml(params.state)}">
    ${fields}
    <button type="submit">Sign in</button>
  </form>
</main>
</body>
</html>`;
}

function renderDesktopErrorPage(message: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>redcolumn Desktop sign-in</title>
<style>
  :root { color-scheme: light dark; font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0f1115; color: #e7ecf5; }
  main { width: min(380px, 92vw); padding: 28px; border-radius: 12px; background: #171b22; border: 1px solid #2b3240; }
  h1 { margin: 0 0 8px; font-size: 18px; }
  p { margin: 0; color: #9aa4b6; font-size: 14px; line-height: 1.4; }
</style>
</head>
<body>
<main>
  <h1>Invalid sign-in request</h1>
  <p>${escapeHtml(message)}</p>
</main>
</body>
</html>`;
}

interface AuthorizeParams {
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: 'S256';
  state: string;
}

function parseAuthorizeParams(raw: Record<string, unknown>): AuthorizeParams | null {
  const redirectUri = validateLoopbackRedirectUri(raw.redirect_uri);
  if (!redirectUri) return null;
  if (!validatePkceChallenge(raw.code_challenge, raw.code_challenge_method)) return null;
  if (!validateState(raw.state)) return null;
  return {
    redirectUri,
    codeChallenge: raw.code_challenge as string,
    codeChallengeMethod: 'S256',
    state: raw.state,
  };
}

export interface RegisterDesktopAuthOptions {
  config: ServerConfig;
  db: Kysely<Database>;
  /** Null when two-factor is not configured on this server. */
  totpKeys: TotpKeys | null;
  closeSession: (sessionId: string) => void;
}

export function registerDesktopAuthRoutes(
  app: FastifyInstance,
  options: RegisterDesktopAuthOptions,
): void {
  const { config, db, totpKeys, closeSession } = options;

  const onSessionsRevoked = (sessionIds: string[]) => {
    for (const id of sessionIds) closeSession(id);
  };

  /** A code for someone already signed in, or null if that sign-in ended while the request ran. */
  const codeForSession = (session: SessionInfo, params: AuthorizeParams) =>
    withSignInAccount(db, session.user.id, null, async (trx) => {
      // A reset or "sign out everywhere" may have committed since the session was looked up.
      const live = await trx
        .selectFrom('sessions')
        .select('id')
        .where('id', '=', session.sessionId)
        // Only a web session authorizes a new device, never another device's session.
        .where('refresh_family_id', 'is', null)
        .where('revoked_at', 'is', null)
        .executeTakeFirst();
      if (!live) return null;
      return issueDesktopAuthCode(trx, {
        userId: session.user.id,
        redirectUri: params.redirectUri,
        codeChallenge: params.codeChallenge,
      });
    });

  app.get<{ Querystring: Record<string, unknown> }>(
    '/auth/desktop/authorize',
    async (request, reply) => {
      const params = parseAuthorizeParams(request.query ?? {});
      if (!params) {
        setAuthPageHeaders(reply);
        return reply.code(400).send(renderDesktopErrorPage('Missing or invalid redirect_uri, PKCE challenge, or state.'));
      }

      const cookieToken = extractCookieToken(request.headers, config.sessionCookieName);
      const session = cookieToken ? await lookupSession(db, cookieToken) : null;
      const issued = session ? await codeForSession(session, params) : null;
      if (issued) {
        reply.header('Cache-Control', 'no-store');
        return reply.redirect(buildLoopbackRedirect(params.redirectUri, { code: issued.code, state: params.state }));
      }

      setAuthPageHeaders(reply, new URL(params.redirectUri).origin);
      return reply.code(200).send(renderDesktopSignInPage(params));
    },
  );

  const finishDesktopSignIn = async (
    request: { headers: Record<string, unknown>; ip: string },
    reply: {
      code: (status: number) => { send: (body: string) => unknown };
      header: (name: string, value: string) => unknown;
      redirect: (url: string) => unknown;
    },
    params: AuthorizeParams,
    signIn: {
      userId: string;
      proof: SignInProof;
      /** No second factor was checked, so the account must still have none. */
      passwordOnly: boolean;
      refusal: { email?: string; error: string };
    },
  ) => {
    const redirectOrigin = new URL(params.redirectUri).origin;
    const { userId, proof, passwordOnly, refusal } = signIn;
    const signedIn = await withSignInAccount(db, userId, proof, async (trx) => {
      if (passwordOnly && (await isTotpEnabled(trx, userId))) return null;
      return {
        webSession: await createSession(trx, userId, config.sessionTtlMs, {
          userAgent: typeof request.headers['user-agent'] === 'string' ? request.headers['user-agent'] : undefined,
          ipAddress: request.ip,
        }),
        issued: await issueDesktopAuthCode(trx, {
          userId,
          redirectUri: params.redirectUri,
          codeChallenge: params.codeChallenge,
        }),
      };
    });
    if (!signedIn) {
      setAuthPageHeaders(reply as Parameters<typeof setAuthPageHeaders>[0], redirectOrigin);
      return reply.code(401).send(renderDesktopSignInPage({ ...params, ...refusal }));
    }
    reply.header(
      'Set-Cookie',
      formatSessionCookie(config.sessionCookieName, signedIn.webSession.token, {
        secure: config.cookieSecure,
        maxAgeSeconds: Math.floor(config.sessionTtlMs / 1000),
      }),
    );
    reply.header('Cache-Control', 'no-store');
    return reply.redirect(buildLoopbackRedirect(params.redirectUri, { code: signedIn.issued.code, state: params.state }));
  };

  app.post<{ Body: Record<string, unknown> }>(
    '/auth/desktop/authorize',
    { config: authRateLimit(config) },
    async (request, reply) => {
      const body = request.body && typeof request.body === 'object' ? request.body : {};
      const params = parseAuthorizeParams(body);
      if (!params) {
        setAuthPageHeaders(reply);
        return reply.code(400).send(renderDesktopErrorPage('Missing or invalid redirect_uri, PKCE challenge, or state.'));
      }

      const cookieToken = extractCookieToken(request.headers, config.sessionCookieName);
      const existing = cookieToken ? await lookupSession(db, cookieToken) : null;
      const existingCode = existing ? (await codeForSession(existing, params))?.code : undefined;
      if (existingCode) {
        reply.header('Cache-Control', 'no-store');
        return reply.redirect(buildLoopbackRedirect(params.redirectUri, { code: existingCode, state: params.state }));
      }

      const redirectOrigin = new URL(params.redirectUri).origin;
      const email = typeof body.email === 'string' ? body.email : '';
      const password = typeof body.password === 'string' ? body.password : '';
      if (!email || !password) {
        setAuthPageHeaders(reply, redirectOrigin);
        return reply.code(400).send(
          renderDesktopSignInPage({
            ...params,
            email,
            error: 'Enter both your email address and password.',
          }),
        );
      }

      const step = await beginPasswordSignIn(db, config, totpKeys, email, password);
      if (step.kind === 'mfa_required') {
        setAuthPageHeaders(reply, redirectOrigin);
        return reply.code(200).send(renderDesktopSignInPage({ ...params, challengeToken: step.challengeToken }));
      }
      if (step.kind !== 'signed_in') {
        setAuthPageHeaders(reply, redirectOrigin);
        if (step.kind === 'invalid' && step.locked) {
          request.log.warn({ event: 'login_locked' }, 'Desktop sign-in refused: account is locked');
        }
        return reply.code(step.kind === 'mfa_unavailable' ? 503 : 401).send(
          renderDesktopSignInPage({
            ...params,
            email,
            error:
              step.kind === 'mfa_unavailable'
                ? 'Two-factor sign-in is not available on this server. Ask your administrator.'
                : 'Invalid email or password.',
          }),
        );
      }

      return finishDesktopSignIn(request, reply, params, {
        userId: step.user.id,
        proof: step.passwordHash,
        passwordOnly: true,
        refusal: { email, error: 'Invalid email or password.' },
      });
    },
  );

  app.post<{ Body: Record<string, unknown> }>(
    '/auth/desktop/authorize/mfa',
    { config: authRateLimit(config) },
    async (request, reply) => {
      const body = request.body && typeof request.body === 'object' ? request.body : {};
      const params = parseAuthorizeParams(body);
      if (!params) {
        setAuthPageHeaders(reply);
        return reply.code(400).send(renderDesktopErrorPage('Missing or invalid redirect_uri, PKCE challenge, or state.'));
      }

      const cookieToken = extractCookieToken(request.headers, config.sessionCookieName);
      const existing = cookieToken ? await lookupSession(db, cookieToken) : null;
      const existingCode = existing ? (await codeForSession(existing, params))?.code : undefined;
      if (existingCode) {
        reply.header('Cache-Control', 'no-store');
        return reply.redirect(buildLoopbackRedirect(params.redirectUri, { code: existingCode, state: params.state }));
      }

      const redirectOrigin = new URL(params.redirectUri).origin;
      const challengeToken = typeof body.challenge_token === 'string' ? body.challenge_token : '';
      const totpCode = typeof body.code === 'string' ? body.code : '';
      const checked =
        challengeToken && totpKeys
          ? await verifyMfaChallenge(db, totpKeys, lockoutPolicyOf(config), challengeToken, totpCode)
          : null;
      if (!checked?.ok) {
        setAuthPageHeaders(reply, redirectOrigin);
        const stillOpen = checked?.ok === false && checked.reason === 'invalid_code';
        return reply.code(401).send(
          renderDesktopSignInPage({
            ...params,
            ...(stillOpen ? { challengeToken } : {}),
            error: stillOpen
              ? 'That code was not accepted. Try again.'
              : 'Your sign-in expired. Enter your email address and password again.',
          }),
        );
      }

      return finishDesktopSignIn(request, reply, params, {
        userId: checked.userId,
        proof: checked.proof,
        passwordOnly: false,
        refusal: { error: 'Your sign-in expired. Enter your email address and password again.' },
      });
    },
  );

  app.post<{
    Body: {
      code?: unknown;
      code_verifier?: unknown;
      redirect_uri?: unknown;
      device_name?: unknown;
    };
  }>(
    '/api/auth/desktop/token',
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
      const code = typeof request.body?.code === 'string' ? request.body.code : '';
      const codeVerifier = typeof request.body?.code_verifier === 'string' ? request.body.code_verifier : '';
      const redirectUri = typeof request.body?.redirect_uri === 'string' ? request.body.redirect_uri : '';
      const deviceName = typeof request.body?.device_name === 'string' ? request.body.device_name : null;

      const result = await exchangeDesktopAuthCode(db, {
        code,
        codeVerifier,
        redirectUri,
        deviceName,
      });

      if (!result.ok) {
        return reply.code(400).send({ error: result.error });
      }

      return reply.code(200).send(desktopTokenResponse(result.tokens));
    },
  );

  app.post<{ Body: { refresh_token?: unknown } }>(
    '/api/auth/desktop/refresh',
    {
      config: {
        rateLimit: {
          max: config.loginRateLimitMax * 4,
          timeWindow: config.loginRateLimitWindowMs,
          keyGenerator: (request) => request.ip,
        },
      },
    },
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      const refreshToken = typeof request.body?.refresh_token === 'string' ? request.body.refresh_token : '';
      if (!refreshToken) {
        return reply.code(400).send({ error: 'invalid_request' });
      }

      const result = await rotateDesktopRefreshToken(db, {
        refreshToken,
        onSessionsRevoked,
        onTokenReused: (userId) =>
          request.log.warn({ event: 'desktop_refresh_token_reused', userId }, 'Desktop sign-in ended: a refresh token was used again'),
      });

      if (!result.ok) {
        // The app takes a 503 as no answer, keeps its token and sends it again.
        if (result.error === 'try_again') return reply.code(503).send({ error: result.error });
        return reply.code(401).send({ error: result.error });
      }

      return reply.code(200).send({
        access_token: result.tokens.accessToken,
        token_type: 'Bearer',
        expires_in: result.tokens.expiresInSeconds,
        expires_at: result.tokens.expiresAt.toISOString(),
        refresh_token: result.tokens.refreshToken,
        user: result.tokens.user,
      });
    },
  );

  app.post<{ Body: { refresh_token?: unknown } }>(
    '/api/auth/desktop/logout',
    {
      config: {
        rateLimit: {
          max: config.loginRateLimitMax * 4,
          timeWindow: config.loginRateLimitWindowMs,
          keyGenerator: (request) => request.ip,
        },
      },
    },
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      const refreshToken = typeof request.body?.refresh_token === 'string' ? request.body.refresh_token : null;
      const accessToken = extractBearerToken(request.headers);

      await revokeDesktopSession(db, {
        refreshToken,
        accessToken,
        onSessionsRevoked,
      });

      return reply.code(200).send({ ok: true });
    },
  );
}
