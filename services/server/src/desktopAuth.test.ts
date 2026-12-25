import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { WebSocket } from 'ws';
import { buildServer, type ServerInstance } from './app.ts';
import { createLocalUser, extractSessionToken } from './auth.ts';
import { loadConfig, type ServerConfig } from './config.ts';
import { createDb, type DbHandle } from './db.ts';
import {
  buildLoopbackRedirect,
  computePkceChallenge,
  DESKTOP_APP_ORIGIN,
  exchangeDesktopAuthCode,
  issueDesktopAuthCode,
  validateLoopbackRedirectUri,
  validatePkceChallenge,
  validateState,
  verifyPkceVerifier,
} from './desktopAuth.ts';
import { createLogger } from './logger.ts';
import { runMigrations } from './migrate.ts';
import { extractWsBearerToken, WS_DESKTOP_SUBPROTOCOL } from './ws.ts';
import { makeTempDir } from '../../../scripts/lib/safe-node.mjs';

const DATABASE_URL = process.env.DATABASE_URL?.trim();
if (!DATABASE_URL && process.env.REQUIRE_POSTGRES_TESTS === '1') {
  throw new Error('REQUIRE_POSTGRES_TESTS=1 is set but DATABASE_URL is not configured');
}

function makePkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier, 'ascii').digest('base64url');
  return { verifier, challenge };
}

describe('desktopAuth unit helpers', () => {
  it('validates loopback redirect URIs strictly', () => {
    assert.equal(validateLoopbackRedirectUri('http://127.0.0.1:54321'), 'http://127.0.0.1:54321/');
    assert.equal(validateLoopbackRedirectUri('http://127.0.0.1:54321/callback'), 'http://127.0.0.1:54321/callback');
    assert.equal(validateLoopbackRedirectUri('http://[::1]:54321/cb'), 'http://[::1]:54321/cb');

    assert.equal(validateLoopbackRedirectUri('https://127.0.0.1:54321/'), null);
    assert.equal(validateLoopbackRedirectUri('http://localhost:54321/'), null);
    assert.equal(validateLoopbackRedirectUri('http://127.0.0.1/'), null);
    assert.equal(validateLoopbackRedirectUri('http://127.0.0.1:0/'), null);
    assert.equal(validateLoopbackRedirectUri('http://example.com:54321/'), null);
    assert.equal(validateLoopbackRedirectUri('http://user:pass@127.0.0.1:54321/'), null);
    assert.equal(validateLoopbackRedirectUri('http://127.0.0.1:54321/#frag'), null);
    assert.equal(validateLoopbackRedirectUri('javascript:alert(1)'), null);
  });

  it('validates and verifies PKCE S256 challenges and verifiers', () => {
    const { verifier, challenge } = makePkce();
    assert.equal(computePkceChallenge(verifier), challenge);
    assert.equal(validatePkceChallenge(challenge, 'S256'), true);
    assert.equal(validatePkceChallenge(challenge, 'plain'), false);
    assert.equal(validatePkceChallenge('too-short', 'S256'), false);
    assert.equal(verifyPkceVerifier(verifier, challenge), true);
    assert.equal(verifyPkceVerifier(`${verifier}x`, challenge), false);
  });

  it('validates state and builds loopback redirects', () => {
    assert.equal(validateState('abc-123'), true);
    assert.equal(validateState(''), false);
    assert.equal(validateState('bad\nstate'), false);

    const url = new URL(buildLoopbackRedirect('http://127.0.0.1:54321/', { code: 'c1', state: 's1' }));
    assert.equal(url.origin, 'http://127.0.0.1:54321');
    assert.equal(url.searchParams.get('code'), 'c1');
    assert.equal(url.searchParams.get('state'), 's1');
  });

  it('extracts Bearer tokens from Authorization header or Sec-WebSocket-Protocol and ignores cookies for app://redcolumn', () => {
    assert.equal(extractWsBearerToken({ authorization: 'Bearer tok_123' }), 'tok_123');
    assert.equal(
      extractWsBearerToken({ 'sec-websocket-protocol': `${WS_DESKTOP_SUBPROTOCOL}, redcolumn-bearer.tok_ws` }),
      'tok_ws',
    );
    assert.equal(extractWsBearerToken({ 'sec-websocket-protocol': 'other.proto' }), null);

    // For app://redcolumn origin, cookies are ignored and only Bearer tokens are accepted.
    assert.equal(
      extractSessionToken({ origin: DESKTOP_APP_ORIGIN, cookie: 'rc_session=cookie_tok' }, 'rc_session'),
      null,
    );
    assert.equal(
      extractSessionToken(
        { origin: DESKTOP_APP_ORIGIN, cookie: 'rc_session=cookie_tok', authorization: 'Bearer bearer_tok' },
        'rc_session',
      ),
      'bearer_tok',
    );
  });
});

describe('desktopAuth Postgres integration', { skip: !DATABASE_URL }, () => {
  let dbHandle: DbHandle;
  let server: ServerInstance;
  let baseUrl: string;
  let wsUrl: string;
  let blobDir: string;

  before(async () => {
    blobDir = makeTempDir('rc-desktop-auth-');
    dbHandle = createDb(DATABASE_URL!);
    await runMigrations(dbHandle.pool);
    const config: ServerConfig = loadConfig({
      DATABASE_URL: DATABASE_URL!,
      HOST: '127.0.0.1',
      PORT: '0',
      LOG_LEVEL: 'silent',
      COOKIE_SECURE: 'false',
      BLOB_DIR: blobDir,
      LOGIN_RATE_LIMIT_MAX: '100',
    });
    server = buildServer({ config, db: dbHandle.db, pool: dbHandle.pool });
    await server.app.listen({ host: config.host, port: 0 });
    const addr = server.app.server.address();
    assert.ok(addr && typeof addr === 'object');
    baseUrl = `http://127.0.0.1:${addr.port}`;
    wsUrl = `ws://127.0.0.1:${addr.port}/ws`;
  });

  after(async () => {
    await server?.app.close();
    await dbHandle?.close();
    if (blobDir) await rm(blobDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await dbHandle.pool.query('TRUNCATE desktop_auth_codes, desktop_refresh_tokens, sessions, users CASCADE');
  });

  it('logs a warning, with no token or address, when a reused refresh token ends a sign-in', async () => {
    const user = await createLocalUser(dbHandle.db, { email: 'ada@northbridge.example', name: 'Ada Reviewer', password: 'fictional-password-123' });
    const { verifier, challenge } = makePkce();
    const redirect = 'http://127.0.0.1:54321/';
    const { code } = await issueDesktopAuthCode(dbHandle.db, { userId: user.id, redirectUri: redirect, codeChallenge: challenge });
    const first = await exchangeDesktopAuthCode(dbHandle.db, { code, codeVerifier: verifier, redirectUri: redirect });
    assert.ok(first.ok);

    const lines: string[] = [];
    const config = loadConfig({ DATABASE_URL: DATABASE_URL!, COOKIE_SECURE: 'false', BLOB_DIR: blobDir, LOGIN_RATE_LIMIT_MAX: '100' });
    const logged = buildServer({ config, db: dbHandle.db, pool: dbHandle.pool, logger: createLogger('warn', { write: (line) => void lines.push(line) }) });
    try {
      const refresh = (token: string) => logged.app.inject({ method: 'POST', url: '/api/auth/desktop/refresh', payload: { refresh_token: token } });
      const next = (await refresh(first.tokens.refreshToken)).json() as { refresh_token: string };
      await refresh(next.refresh_token);
      assert.equal((await refresh(first.tokens.refreshToken)).statusCode, 401);
      const warnings = lines.filter((line) => line.includes('desktop_refresh_token_reused'));
      assert.equal(warnings.length, 1);
      assert.equal((JSON.parse(warnings[0]!) as { level: number }).level, 40);
      assert.doesNotMatch(warnings[0]!, /127\.0\.0\.1|remoteAddress|ada@/);
      assert.ok(!warnings[0]!.includes(first.tokens.refreshToken));
    } finally {
      await logged.app.close();
    }
  });

  it('completes PKCE authorize -> token -> CORS/Bearer API -> refresh rotation -> reuse detection -> WS + logout', async () => {
    const user = await createLocalUser(dbHandle.db, {
      email: 'desktop-tester@example.test',
      name: 'Desktop Tester',
      password: 'fictional-password-123',
    });

    const redirectUri = 'http://127.0.0.1:54321';
    const state = 'state-xyz-123';
    const { verifier, challenge } = makePkce();

    // 1. Unauthenticated GET /auth/desktop/authorize renders sign-in page (no redirect)
    // and allows form-action redirect to the validated loopback origin.
    const getRes = await server.app.inject({
      method: 'GET',
      url: `/auth/desktop/authorize?redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${challenge}&code_challenge_method=S256&state=${state}`,
    });
    assert.equal(getRes.statusCode, 200);
    assert.match(getRes.body, /Sign in to redcolumn Desktop/);
    assert.match(String(getRes.headers['content-security-policy']), /form-action 'self' http:\/\/127\.0\.0\.1:54321/);

    // Invalid redirect_uri is rejected with 400 (never redirects) and form-action 'none'.
    const badRedirectRes = await server.app.inject({
      method: 'GET',
      url: `/auth/desktop/authorize?redirect_uri=${encodeURIComponent('https://evil.example/cb')}&code_challenge=${challenge}&code_challenge_method=S256&state=${state}`,
    });
    assert.equal(badRedirectRes.statusCode, 400);
    assert.match(String(badRedirectRes.headers['content-security-policy']), /form-action 'none'/);

    // 2. POST /auth/desktop/authorize with credentials issues a single-use code & redirects to loopback.
    const postRes = await server.app.inject({
      method: 'POST',
      url: '/auth/desktop/authorize',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({
        redirect_uri: redirectUri,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state,
        email: user.email,
        password: 'fictional-password-123',
      }).toString(),
    });
    assert.equal(postRes.statusCode, 302);
    const location = new URL(String(postRes.headers.location));
    assert.equal(location.origin, redirectUri);
    assert.equal(location.searchParams.get('state'), state);
    const code = location.searchParams.get('code');
    assert.ok(code && code.length > 20);

    // 3. Exchange code with valid PKCE verifier.
    const tokenRes = await server.app.inject({
      method: 'POST',
      url: '/api/auth/desktop/token',
      payload: { code, code_verifier: verifier, redirect_uri: redirectUri, device_name: 'test-workstation' },
    });
    assert.equal(tokenRes.statusCode, 200);
    const tokenBody = tokenRes.json() as {
      access_token: string;
      token_type: string;
      expires_in: number;
      refresh_token: string;
      user: { id: string; email: string };
    };
    assert.equal(tokenBody.token_type, 'Bearer');
    assert.equal(tokenBody.expires_in, 900);
    assert.equal(tokenBody.user.id, user.id);

    // Single-use code replay is rejected.
    const replayCodeRes = await server.app.inject({
      method: 'POST',
      url: '/api/auth/desktop/token',
      payload: { code, code_verifier: verifier, redirect_uri: redirectUri },
    });
    assert.equal(replayCodeRes.statusCode, 400);
    assert.equal((replayCodeRes.json() as { error: string }).error, 'invalid_grant');

    // 4. CORS preflight + Bearer-authenticated requests from app://redcolumn succeed without credentials header.
    const preflightRes = await server.app.inject({
      method: 'OPTIONS',
      url: '/api/projects',
      headers: {
        origin: DESKTOP_APP_ORIGIN,
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'authorization, content-type, x-redcolumn-user',
      },
    });
    assert.equal(preflightRes.statusCode, 204);
    assert.equal(preflightRes.headers['access-control-allow-origin'], DESKTOP_APP_ORIGIN);
    assert.equal(preflightRes.headers['access-control-allow-credentials'], undefined);
    assert.match(String(preflightRes.headers['access-control-allow-headers']), /X-Upload-Offset/);

    const meRes = await server.app.inject({
      method: 'GET',
      url: '/auth/me',
      headers: {
        origin: DESKTOP_APP_ORIGIN,
        authorization: `Bearer ${tokenBody.access_token}`,
      },
    });
    assert.equal(meRes.statusCode, 200);
    assert.equal(meRes.headers['access-control-allow-origin'], DESKTOP_APP_ORIGIN);
    assert.equal((meRes.json() as { user: { id: string } }).user.id, user.id);

    // Cookie-only state-changing request from app://redcolumn (without Bearer) is refused!
    const cookieHeader = String(postRes.headers['set-cookie']).split(';')[0]!;
    const cookieFromDesktopRes = await server.app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: {
        origin: DESKTOP_APP_ORIGIN,
        cookie: cookieHeader,
      },
      payload: { name: 'Should fail' },
    });
    assert.equal(cookieFromDesktopRes.statusCode, 403);
    assert.equal((cookieFromDesktopRes.json() as { error: string }).error, 'origin_not_allowed');

    // 5. WebSocket upgrade from app://redcolumn using Sec-WebSocket-Protocol succeeds and selects redcolumn.v1.
    const ws = new WebSocket(wsUrl, [WS_DESKTOP_SUBPROTOCOL, `redcolumn-bearer.${tokenBody.access_token}`], {
      headers: { origin: DESKTOP_APP_ORIGIN },
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    assert.equal(ws.protocol, WS_DESKTOP_SUBPROTOCOL);

    // 6. Refresh token rotation issues a new pair.
    const refresh1Res = await server.app.inject({
      method: 'POST',
      url: '/api/auth/desktop/refresh',
      payload: { refresh_token: tokenBody.refresh_token },
    });
    assert.equal(refresh1Res.statusCode, 200);
    const refresh1 = refresh1Res.json() as { access_token: string; refresh_token: string };
    assert.notEqual(refresh1.refresh_token, tokenBody.refresh_token);
    assert.notEqual(refresh1.access_token, tokenBody.access_token);

    const usedRes = await fetch(`${baseUrl}/auth/me`, {
      headers: { authorization: `Bearer ${refresh1.access_token}` },
    });
    assert.equal(usedRes.status, 200);

    // 7. Replaying the already-rotated refresh token revokes the entire family and closes open WS!
    const closedPromise = new Promise<number>((resolve) => ws.once('close', (closeCode) => resolve(closeCode)));
    const replayRefreshRes = await server.app.inject({
      method: 'POST',
      url: '/api/auth/desktop/refresh',
      payload: { refresh_token: tokenBody.refresh_token },
    });
    assert.equal(replayRefreshRes.statusCode, 401);
    assert.equal((replayRefreshRes.json() as { error: string }).error, 'token_reused');
    assert.equal(await closedPromise, 4401);

    // Both the newer refresh token AND newer access token in the family are now revoked.
    const refreshAfterRevoke = await server.app.inject({
      method: 'POST',
      url: '/api/auth/desktop/refresh',
      payload: { refresh_token: refresh1.refresh_token },
    });
    assert.equal(refreshAfterRevoke.statusCode, 401);

    const meAfterRevoke = await fetch(`${baseUrl}/auth/me`, {
      headers: { authorization: `Bearer ${refresh1.access_token}` },
    });
    assert.equal(meAfterRevoke.status, 401);
  });
});
