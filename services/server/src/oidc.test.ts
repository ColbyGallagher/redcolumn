import assert from 'node:assert/strict';
import {
  createHash,
  createHmac,
  generateKeyPairSync,
  sign as cryptoSign,
  type KeyObject,
} from 'node:crypto';
import { createServer, type Server as HttpServer } from 'node:http';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { buildServer, type ServerInstance } from './app.ts';
import { authenticateLocalUser, createLocalUser } from './auth.ts';
import { ConfigError, loadConfig, type OidcConfig, type ServerConfig } from './config.ts';
import { createDb, type DbHandle } from './db.ts';
import { runMigrations } from './migrate.ts';
import { createPausableDb } from './testSupport.ts';
import {
  deriveOidcStateKey,
  generatePkcePair,
  OIDC_STATE_COOKIE_NAME,
  OidcClient,
  OidcError,
  OidcStateReplayGuard,
  sanitizeReturnTo,
  sealOidcState,
  unsealOidcState,
} from './oidc.ts';
import { OIDC_NO_PASSWORD_SENTINEL } from './oidcRoutes.ts';
import { makeTempDir } from '../../../scripts/lib/safe-node.mjs';

const DATABASE_URL = process.env.DATABASE_URL?.trim();
if (!DATABASE_URL && process.env.REQUIRE_POSTGRES_TESTS === '1') {
  throw new Error('REQUIRE_POSTGRES_TESTS=1 is set but DATABASE_URL is not configured');
}

function b64urlJson(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
}

function signJwt(
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
  key: KeyObject | string,
): string {
  const head = b64urlJson(header);
  const body = b64urlJson(payload);
  const input = Buffer.from(`${head}.${body}`, 'ascii');
  const alg = header.alg;

  if (alg === 'none') {
    return `${head}.${body}.`;
  }
  if (alg === 'HS256') {
    const sig = createHmac('sha256', typeof key === 'string' ? key : 'secret').update(input).digest('base64url');
    return `${head}.${body}.${sig}`;
  }
  if (alg === 'RS256') {
    const sig = cryptoSign('RSA-SHA256', input, key as KeyObject).toString('base64url');
    return `${head}.${body}.${sig}`;
  }
  if (alg === 'ES256') {
    const sig = cryptoSign('sha256', input, { key: key as KeyObject, dsaEncoding: 'ieee-p1363' }).toString('base64url');
    return `${head}.${body}.${sig}`;
  }
  throw new Error(`Unsupported test alg: ${String(alg)}`);
}

function extractSetCookies(res: Response): string[] {
  if (typeof res.headers.getSetCookie === 'function') {
    return res.headers.getSetCookie();
  }
  const single = res.headers.get('set-cookie');
  return single ? [single] : [];
}

function cookiePairFrom(setCookies: string[], name: string): string | null {
  for (const header of setCookies) {
    const first = header.split(';')[0]?.trim() ?? '';
    if (first.startsWith(`${name}=`)) return first;
  }
  return null;
}

describe('OIDC config parsing', () => {
  const baseEnv: NodeJS.ProcessEnv = {
    DATABASE_URL: 'postgres://redcolumn:test@127.0.0.1:5432/redcolumn',
  };

  it('leaves OIDC disabled when OIDC_ISSUER and OIDC_CLIENT_ID are unset', () => {
    const cfg = loadConfig(baseEnv);
    assert.equal(cfg.oidc, null);
  });

  it('requires both OIDC_ISSUER and OIDC_CLIENT_ID together', () => {
    assert.throws(
      () => loadConfig({ ...baseEnv, OIDC_ISSUER: 'https://idp.northbridge.example' }),
      ConfigError,
    );
    assert.throws(
      () => loadConfig({ ...baseEnv, OIDC_CLIENT_ID: 'redcolumn' }),
      ConfigError,
    );
  });

  it('rejects non-HTTPS non-localhost issuer and scopes missing openid', () => {
    assert.throws(
      () =>
        loadConfig({
          ...baseEnv,
          OIDC_ISSUER: 'http://idp.northbridge.example',
          OIDC_CLIENT_ID: 'redcolumn',
        }),
      ConfigError,
    );
    assert.throws(
      () =>
        loadConfig({
          ...baseEnv,
          OIDC_ISSUER: 'https://idp.northbridge.example',
          OIDC_CLIENT_ID: 'redcolumn',
          OIDC_SCOPES: 'profile email',
        }),
      ConfigError,
    );
  });

  it('parses valid HTTPS and localhost HTTP OIDC configs', () => {
    const cfg = loadConfig({
      ...baseEnv,
      OIDC_ISSUER: 'https://idp.northbridge.example/realms/main',
      OIDC_CLIENT_ID: 'rc-web',
      OIDC_CLIENT_SECRET: 'super-secret-value',
      OIDC_DISPLAY_NAME: 'Northbridge SSO',
      OIDC_SCOPES: 'openid profile email',
      OIDC_AUTO_PROVISION: 'true',
    });
    assert.deepEqual(cfg.oidc, {
      providerId: 'oidc-default',
      issuer: 'https://idp.northbridge.example/realms/main',
      clientId: 'rc-web',
      clientSecret: 'super-secret-value',
      displayName: 'Northbridge SSO',
      scopes: 'openid profile email',
      autoProvision: true,
    });

    const localCfg = loadConfig({
      ...baseEnv,
      OIDC_ISSUER: 'http://127.0.0.1:9999',
      OIDC_CLIENT_ID: 'rc-local',
    });
    assert.equal(localCfg.oidc?.displayName, 'Single sign-on');
    assert.equal(localCfg.oidc?.autoProvision, false);
    assert.equal(localCfg.oidc?.clientSecret, null);
  });
});

describe('OIDC unit helpers', () => {
  it('generates RFC 7636 PKCE S256 verifier and challenge pairs', () => {
    const pair = generatePkcePair();
    assert.equal(pair.codeChallengeMethod, 'S256');
    assert.ok(pair.codeVerifier.length >= 43);
    const expected = createHash('sha256').update(pair.codeVerifier, 'ascii').digest('base64url');
    assert.equal(pair.codeChallenge, expected);
  });

  it('sanitizes returnTo paths and blocks open redirects', () => {
    assert.equal(sanitizeReturnTo('/'), '/');
    assert.equal(sanitizeReturnTo('/projects/p1?tab=docs#top'), '/projects/p1?tab=docs#top');
    assert.equal(sanitizeReturnTo('/auth/desktop/authorize?state=abc'), '/auth/desktop/authorize?state=abc');

    assert.equal(sanitizeReturnTo('https://evil.example/phish'), '/');
    assert.equal(sanitizeReturnTo('//evil.example/phish'), '/');
    assert.equal(sanitizeReturnTo('/\\evil.example'), '/');
    assert.equal(sanitizeReturnTo('/a/..//evil.example'), '/');
    assert.equal(sanitizeReturnTo('/.//evil.example'), '/');
    assert.equal(sanitizeReturnTo('javascript:alert(1)'), '/');
    assert.equal(sanitizeReturnTo('/ok\r\nSet-Cookie: bad=1'), '/');
    assert.equal(sanitizeReturnTo(undefined), '/');
  });

  it('seals and unseals state cookies and rejects tampering, wrong keys, and expiry', () => {
    const key = deriveOidcStateKey('test-oidc-state-secret-12345');
    const otherKey = deriveOidcStateKey('different-oidc-state-secret-999');
    const now = 1_700_000_000_000;
    const payload = {
      state: 'st_abc123',
      nonce: 'nn_xyz789',
      codeVerifier: 'cv_verifier_value',
      providerId: 'oidc-default',
      returnTo: '/projects',
      expiresAt: now + 60_000,
    };

    const token = sealOidcState(key, payload);
    assert.deepEqual(unsealOidcState(key, token, now + 1000), payload);
    assert.equal(unsealOidcState(otherKey, token, now + 1000), null);
    assert.equal(unsealOidcState(key, token, now + 60_000), null);

    // Tamper last character
    const tampered = `${token.slice(0, -1)}${token.endsWith('A') ? 'B' : 'A'}`;
    assert.equal(unsealOidcState(key, tampered, now + 1000), null);
    assert.equal(unsealOidcState(key, 'v2.abc', now + 1000), null);
  });

  it('enforces single-use state consumption in OidcStateReplayGuard', () => {
    const guard = new OidcStateReplayGuard();
    const now = 1_700_000_000_000;
    assert.equal(guard.consume('state-1', now + 10_000, now), true);
    assert.equal(guard.consume('state-1', now + 10_000, now + 1000), false);
    assert.equal(guard.consume('state-2', now + 10_000, now + 1000), true);
  });
});

describe('OidcClient JWT verification & JWKS refresh', () => {
  const rsa1 = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const rsa2 = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const ec1 = generateKeyPairSync('ec', { namedCurve: 'P-256' });

  const rsa1Jwk = { ...rsa1.publicKey.export({ format: 'jwk' }), kid: 'rsa-1', use: 'sig', alg: 'RS256' };
  const rsa2Jwk = { ...rsa2.publicKey.export({ format: 'jwk' }), kid: 'rsa-2', use: 'sig', alg: 'RS256' };
  const ec1Jwk = { ...ec1.publicKey.export({ format: 'jwk' }), kid: 'ec-1', use: 'sig', alg: 'ES256' };

  const issuer = 'https://idp.northbridge.example';
  const oidcConfig: OidcConfig = {
    providerId: 'oidc-default',
    issuer,
    clientId: 'redcolumn-web',
    clientSecret: 'client-secret-123',
    displayName: 'Northbridge SSO',
    scopes: 'openid profile email',
    autoProvision: false,
  };

  function makeClient(opts: { keys: () => unknown[]; now?: () => number; onJwksFetch?: () => void }) {
    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url === `${issuer}/.well-known/openid-configuration`) {
        return new Response(
          JSON.stringify({
            issuer,
            authorization_endpoint: `${issuer}/authorize`,
            token_endpoint: `${issuer}/token`,
            jwks_uri: `${issuer}/jwks`,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url === `${issuer}/jwks`) {
        opts.onJwksFetch?.();
        return new Response(JSON.stringify({ keys: opts.keys() }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('Not Found', { status: 404 });
    };
    return new OidcClient({
      config: oidcConfig,
      fetchImpl: fakeFetch,
      now: opts.now,
      jwksMinRefreshIntervalMs: 30_000,
    });
  }

  it('verifies valid RS256 and ES256 ID tokens', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const client = makeClient({ keys: () => [rsa1Jwk, ec1Jwk] });

    const rsaToken = signJwt(
      { alg: 'RS256', typ: 'JWT', kid: 'rsa-1' },
      {
        iss: issuer,
        sub: 'user-rsa-1',
        aud: 'redcolumn-web',
        exp: nowSec + 300,
        iat: nowSec,
        nonce: 'nonce-1',
        email: 'ada@northbridge.example',
        email_verified: true,
        name: 'Ada Reviewer',
      },
      rsa1.privateKey,
    );
    const verifiedRsa = await client.verifyIdToken(rsaToken, { expectedNonce: 'nonce-1' });
    assert.equal(verifiedRsa.sub, 'user-rsa-1');
    assert.equal(verifiedRsa.email, 'ada@northbridge.example');
    assert.equal(verifiedRsa.emailVerified, true);
    assert.equal(verifiedRsa.name, 'Ada Reviewer');

    const ecToken = signJwt(
      { alg: 'ES256', typ: 'JWT', kid: 'ec-1' },
      {
        iss: issuer,
        sub: 'user-ec-1',
        aud: ['redcolumn-web', 'other-aud'],
        azp: 'redcolumn-web',
        exp: nowSec + 300,
        iat: nowSec,
        nonce: 'nonce-2',
        email: 'ben@northbridge.example',
        email_verified: true,
      },
      ec1.privateKey,
    );
    const verifiedEc = await client.verifyIdToken(ecToken, { expectedNonce: 'nonce-2' });
    assert.equal(verifiedEc.sub, 'user-ec-1');
    assert.equal(verifiedEc.email, 'ben@northbridge.example');
  });

  it('rejects alg=none, HS256, wrong iss, wrong aud/azp, wrong nonce, and expired exp', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const client = makeClient({ keys: () => [rsa1Jwk] });
    const validClaims = {
      iss: issuer,
      sub: 'user-1',
      aud: 'redcolumn-web',
      exp: nowSec + 300,
      iat: nowSec,
      nonce: 'expected-nonce',
    };

    const badTokens = [
      // alg: none
      signJwt({ alg: 'none', typ: 'JWT' }, validClaims, ''),
      // symmetric HS256
      signJwt({ alg: 'HS256', typ: 'JWT', kid: 'rsa-1' }, validClaims, 'client-secret-123'),
      // wrong iss
      signJwt({ alg: 'RS256', kid: 'rsa-1' }, { ...validClaims, iss: 'https://other.example' }, rsa1.privateKey),
      // wrong aud
      signJwt({ alg: 'RS256', kid: 'rsa-1' }, { ...validClaims, aud: 'wrong-client' }, rsa1.privateKey),
      // array aud without matching azp
      signJwt({ alg: 'RS256', kid: 'rsa-1' }, { ...validClaims, aud: ['redcolumn-web', 'extra'] }, rsa1.privateKey),
      // wrong nonce
      signJwt({ alg: 'RS256', kid: 'rsa-1' }, { ...validClaims, nonce: 'wrong-nonce' }, rsa1.privateKey),
      // expired past clock skew (60s)
      signJwt({ alg: 'RS256', kid: 'rsa-1' }, { ...validClaims, exp: nowSec - 120 }, rsa1.privateKey),
    ];

    for (const token of badTokens) {
      await assert.rejects(
        () => client.verifyIdToken(token, { expectedNonce: 'expected-nonce' }),
        (err: unknown) => err instanceof OidcError && err.code === 'invalid_token',
      );
    }

    // Tampered payload on a validly signed token must fail signature verification
    const goodToken = signJwt({ alg: 'RS256', kid: 'rsa-1' }, validClaims, rsa1.privateKey);
    const [hdr, , sig] = goodToken.split('.');
    const tamperedPayload = Buffer.from(JSON.stringify({ ...validClaims, sub: 'admin-override' }), 'utf8').toString('base64url');
    await assert.rejects(
      () => client.verifyIdToken(`${hdr}.${tamperedPayload}.${sig}`, { expectedNonce: 'expected-nonce' }),
      (err: unknown) => err instanceof OidcError && err.code === 'invalid_token',
    );

    // Unsupported crit header must be rejected
    const critToken = signJwt({ alg: 'RS256', kid: 'rsa-1', crit: ['exp'] }, validClaims, rsa1.privateKey);
    await assert.rejects(
      () => client.verifyIdToken(critToken, { expectedNonce: 'expected-nonce' }),
      (err: unknown) => err instanceof OidcError && err.code === 'invalid_token',
    );

    // Single-element array aud without azp is allowed per OIDC Core §3.1.3.7
    const singleAudToken = signJwt(
      { alg: 'RS256', kid: 'rsa-1' },
      { ...validClaims, aud: ['redcolumn-web'], email: 'ada@northbridge.example', email_verified: 'true' },
      rsa1.privateKey,
    );
    const verifiedSingle = await client.verifyIdToken(singleAudToken, { expectedNonce: 'expected-nonce' });
    assert.equal(verifiedSingle.sub, 'user-1');
    // String "true" is NOT treated as verified boolean true
    assert.equal(verifiedSingle.emailVerified, false);
  });

  it('rejects non-signature JWKs (use=enc, key_ops=encrypt) and EC curve mismatches', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const validClaims = {
      iss: issuer,
      sub: 'user-1',
      aud: 'redcolumn-web',
      exp: nowSec + 300,
      iat: nowSec,
      nonce: 'expected-nonce',
    };

    const encUseKey = { ...rsa1Jwk, kid: 'enc-use', use: 'enc' };
    const encOpsKey = { ...rsa1Jwk, kid: 'enc-ops', use: undefined, key_ops: ['encrypt'] };
    const p384 = generateKeyPairSync('ec', { namedCurve: 'P-384' });
    const p384Jwk = { ...p384.publicKey.export({ format: 'jwk' }), kid: 'ec-384', use: 'sig' };

    const client = makeClient({ keys: () => [encUseKey, encOpsKey, p384Jwk, rsa1Jwk] });

    const encUseToken = signJwt({ alg: 'RS256', kid: 'enc-use' }, validClaims, rsa1.privateKey);
    const encOpsToken = signJwt({ alg: 'RS256', kid: 'enc-ops' }, validClaims, rsa1.privateKey);
    const curveMismatchToken = signJwt({ alg: 'ES256', kid: 'ec-384' }, validClaims, p384.privateKey);
    const ktyMismatchToken = signJwt({ alg: 'ES256', kid: 'rsa-1' }, validClaims, ec1.privateKey);

    for (const token of [encUseToken, encOpsToken, curveMismatchToken, ktyMismatchToken]) {
      await assert.rejects(
        () => client.verifyIdToken(token, { expectedNonce: 'expected-nonce' }),
        (err: unknown) => err instanceof OidcError && err.code === 'invalid_token',
      );
    }
  });

  it('refreshes JWKS on unknown kid after rate-limit interval and prevents flooding', async () => {
    let clockMs = 1_700_000_000_000;
    const nowSec = () => Math.floor(clockMs / 1000);
    let currentKeys = [rsa1Jwk];
    let jwksFetches = 0;

    const client = makeClient({
      keys: () => currentKeys,
      now: () => clockMs,
      onJwksFetch: () => {
        jwksFetches += 1;
      },
    });

    // Initial verification populates JWKS cache with rsa-1.
    const t1 = signJwt(
      { alg: 'RS256', kid: 'rsa-1' },
      { iss: issuer, sub: 'u1', aud: 'redcolumn-web', exp: nowSec() + 300, iat: nowSec(), nonce: 'n1' },
      rsa1.privateKey,
    );
    await client.verifyIdToken(t1, { expectedNonce: 'n1' });
    assert.equal(jwksFetches, 1);

    // Rotate key on IdP to rsa-2. Immediately (within 30s), cache refresh is rate-limited.
    currentKeys = [rsa2Jwk];
    const t2 = signJwt(
      { alg: 'RS256', kid: 'rsa-2' },
      { iss: issuer, sub: 'u1', aud: 'redcolumn-web', exp: nowSec() + 300, iat: nowSec(), nonce: 'n2' },
      rsa2.privateKey,
    );
    await assert.rejects(() => client.verifyIdToken(t2, { expectedNonce: 'n2' }), OidcError);
    assert.equal(jwksFetches, 1);

    // Advance clock past 30s refresh interval: now JWKS refreshes once and rsa-2 succeeds.
    clockMs += 31_000;
    const verified = await client.verifyIdToken(t2, { expectedNonce: 'n2' });
    assert.equal(verified.sub, 'u1');
    assert.equal(jwksFetches, 2);
  });
});

interface MockIdpBehavior {
  sub: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
}

describe('OIDC Postgres integration', { skip: !DATABASE_URL }, () => {
  let dbHandle: DbHandle;
  let blobDir: string;
  let idpServer: HttpServer;
  let idpOrigin: string;
  const idpRsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const idpJwk = { ...idpRsa.publicKey.export({ format: 'jwk' }), kid: 'idp-key-1', use: 'sig', alg: 'RS256' };

  const issuedCodes = new Map<
    string,
    { nonce: string; codeChallenge: string; redirectUri: string; behavior: MockIdpBehavior }
  >();
  let nextBehavior: MockIdpBehavior = {
    sub: 'sub-default',
    email: 'ada@northbridge.example',
    email_verified: true,
    name: 'Ada Reviewer',
  };

  before(async () => {
    blobDir = makeTempDir('rc-oidc-test-');
    dbHandle = createDb(DATABASE_URL!);
    await runMigrations(dbHandle.pool);

    // Start local in-process mock OIDC IdP HTTP server.
    idpServer = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', idpOrigin);
      if (req.method === 'GET' && url.pathname === '/.well-known/openid-configuration') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            issuer: idpOrigin,
            authorization_endpoint: `${idpOrigin}/authorize`,
            token_endpoint: `${idpOrigin}/token`,
            jwks_uri: `${idpOrigin}/jwks`,
            token_endpoint_auth_methods_supported: ['client_secret_basic'],
          }),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/jwks') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ keys: [idpJwk] }));
        return;
      }

      if (req.method === 'GET' && url.pathname === '/authorize') {
        const redirectUri = url.searchParams.get('redirect_uri') ?? '';
        const state = url.searchParams.get('state') ?? '';
        const nonce = url.searchParams.get('nonce') ?? '';
        const codeChallenge = url.searchParams.get('code_challenge') ?? '';
        const code = `code_${Math.random().toString(36).slice(2)}`;
        issuedCodes.set(code, { nonce, codeChallenge, redirectUri, behavior: { ...nextBehavior } });
        const target = new URL(redirectUri);
        target.searchParams.set('code', code);
        target.searchParams.set('state', state);
        res.writeHead(302, { location: target.href });
        res.end();
        return;
      }

      if (req.method === 'POST' && url.pathname === '/token') {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const body = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
        const code = body.get('code') ?? '';
        const codeVerifier = body.get('code_verifier') ?? '';
        const record = issuedCodes.get(code);
        if (!record) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid_grant' }));
          return;
        }
        issuedCodes.delete(code);

        // Verify PKCE S256 on mock IdP side too.
        const computedChallenge = createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
        if (computedChallenge !== record.codeChallenge) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid_grant', error_description: 'pkce mismatch' }));
          return;
        }

        const nowSec = Math.floor(Date.now() / 1000);
        const idToken = signJwt(
          { alg: 'RS256', typ: 'JWT', kid: 'idp-key-1' },
          {
            iss: idpOrigin,
            sub: record.behavior.sub,
            aud: 'rc-test-client',
            exp: nowSec + 300,
            iat: nowSec,
            nonce: record.nonce,
            ...(record.behavior.email !== undefined ? { email: record.behavior.email } : {}),
            ...(record.behavior.email_verified !== undefined
              ? { email_verified: record.behavior.email_verified }
              : {}),
            ...(record.behavior.name !== undefined ? { name: record.behavior.name } : {}),
          },
          idpRsa.privateKey,
        );

        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ token_type: 'Bearer', access_token: 'mock-access', id_token: idToken }));
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => idpServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = idpServer.address();
    assert.ok(addr && typeof addr === 'object');
    idpOrigin = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => idpServer.close(() => resolve()));
    await dbHandle.close();
    await rm(blobDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    issuedCodes.clear();
    await dbHandle.pool.query('TRUNCATE identities, identity_providers, sessions, users RESTART IDENTITY CASCADE');
  });

  async function startApp(
    extraEnv: NodeJS.ProcessEnv = {},
    db = dbHandle.db,
  ): Promise<{ server: ServerInstance; baseUrl: string }> {
    const config: ServerConfig = loadConfig({
      DATABASE_URL: DATABASE_URL!,
      HOST: '127.0.0.1',
      PORT: '0',
      LOG_LEVEL: 'silent',
      COOKIE_SECURE: 'false',
      BLOB_DIR: blobDir,
      LOGIN_RATE_LIMIT_MAX: '100',
      ...extraEnv,
    });
    const server = buildServer({ config, db, pool: dbHandle.pool });
    const baseUrl = await server.app.listen({ host: config.host, port: config.port });
    return { server, baseUrl };
  }

  async function runOidcFlow(
    baseUrl: string,
    behavior: MockIdpBehavior,
    startQuery = '',
  ): Promise<{ callbackRes: Response; stateCookie: string; callbackUrl: string }> {
    nextBehavior = behavior;
    const startRes = await fetch(`${baseUrl}/auth/oidc/start${startQuery}`, { redirect: 'manual' });
    assert.equal(startRes.status, 302);
    const idpAuthUrl = startRes.headers.get('location');
    assert.ok(idpAuthUrl && idpAuthUrl.startsWith(`${idpOrigin}/authorize`));
    const stateCookie = cookiePairFrom(extractSetCookies(startRes), OIDC_STATE_COOKIE_NAME);
    assert.ok(stateCookie, 'expected rc_oidc_state cookie from /auth/oidc/start');

    const idpRes = await fetch(idpAuthUrl, { redirect: 'manual' });
    assert.equal(idpRes.status, 302);
    const callbackUrl = idpRes.headers.get('location');
    assert.ok(callbackUrl && callbackUrl.startsWith(`${baseUrl}/auth/oidc/callback`));

    const callbackRes = await fetch(callbackUrl, {
      redirect: 'manual',
      headers: { cookie: stateCookie },
    });
    return { callbackRes, stateCookie, callbackUrl };
  }

  it('hides OIDC provider in /config.json and returns 404 on /auth/oidc/start when disabled', async () => {
    const { server, baseUrl } = await startApp();
    try {
      const cfgRes = await fetch(`${baseUrl}/config.json`);
      assert.equal(cfgRes.status, 200);
      const cfg = (await cfgRes.json()) as { authProviders: unknown[] };
      assert.deepEqual(cfg.authProviders, []);

      const startRes = await fetch(`${baseUrl}/auth/oidc/start`, { redirect: 'manual' });
      assert.equal(startRes.status, 404);
    } finally {
      await server.app.close();
    }
  });

  it('links verified email to existing user, signs in returning identity, rejects replay, and sanitizes open redirects', async () => {
    const { server, baseUrl } = await startApp({
      OIDC_ISSUER: idpOrigin,
      OIDC_CLIENT_ID: 'rc-test-client',
      OIDC_CLIENT_SECRET: 'top-secret-never-store',
      OIDC_DISPLAY_NAME: 'Northbridge SSO',
      OIDC_AUTO_PROVISION: 'false',
    });

    try {
      const cfgRes = await fetch(`${baseUrl}/config.json`);
      const cfg = (await cfgRes.json()) as { authProviders: { id: string; kind: string; name: string }[] };
      assert.deepEqual(cfg.authProviders, [{ id: 'oidc-default', kind: 'oidc', name: 'Northbridge SSO' }]);

      const localUser = await createLocalUser(dbHandle.db, {
        email: 'ada@northbridge.example',
        name: 'Ada Local',
        password: 'local-password-123',
      });

      // 1. First SSO login links verified email to existing account and rejects open-redirect returnTo.
      const first = await runOidcFlow(
        baseUrl,
        {
          sub: 'sub-ada-1',
          email: 'ada@northbridge.example',
          email_verified: true,
          name: 'Ada SSO',
        },
        '?returnTo=https://evil.example/steal',
      );
      assert.equal(first.callbackRes.status, 302);
      assert.equal(first.callbackRes.headers.get('location'), '/');

      const sessionCookie = cookiePairFrom(extractSetCookies(first.callbackRes), 'rc_session');
      assert.ok(sessionCookie, 'expected rc_session cookie');

      const meRes = await fetch(`${baseUrl}/auth/me`, { headers: { cookie: sessionCookie } });
      assert.equal(meRes.status, 200);
      const me = (await meRes.json()) as { user: { id: string; email: string } };
      assert.equal(me.user.id, localUser.id);

      // Verify identity_providers row never stores clientSecret.
      const providerRow = await dbHandle.db
        .selectFrom('identity_providers')
        .selectAll()
        .where('id', '=', 'oidc-default')
        .executeTakeFirstOrThrow();
      assert.equal(JSON.stringify(providerRow.config_json).includes('top-secret-never-store'), false);

      // 2. Replaying the same callback state + cookie is rejected.
      const replayRes = await fetch(first.callbackUrl, {
        redirect: 'manual',
        headers: { cookie: first.stateCookie },
      });
      assert.equal(replayRes.status, 302);
      assert.equal(replayRes.headers.get('location'), '/?oidcError=invalid_state');

      // 3. Returning identity signs in by (provider_id, sub) even with a different returnTo.
      const second = await runOidcFlow(
        baseUrl,
        {
          sub: 'sub-ada-1',
          email: 'ada-renamed@northbridge.example',
          email_verified: false,
        },
        '?returnTo=%2Fprojects%2Fp-1',
      );
      assert.equal(second.callbackRes.status, 302);
      assert.equal(second.callbackRes.headers.get('location'), '/projects/p-1');
    } finally {
      await server.app.close();
    }
  });

  it('refuses unverified email linking, unknown user when auto-provision is off, and disabled users', async () => {
    const { server, baseUrl } = await startApp({
      OIDC_ISSUER: idpOrigin,
      OIDC_CLIENT_ID: 'rc-test-client',
      OIDC_CLIENT_SECRET: 'secret-value',
      OIDC_AUTO_PROVISION: 'false',
    });

    try {
      const existing = await createLocalUser(dbHandle.db, {
        email: 'ben@northbridge.example',
        name: 'Ben Reviewer',
        password: 'local-password-123',
      });

      // Unverified email MUST NOT link to existing account.
      const unverified = await runOidcFlow(baseUrl, {
        sub: 'sub-attacker-1',
        email: 'ben@northbridge.example',
        email_verified: false,
      });
      assert.equal(unverified.callbackRes.status, 302);
      assert.equal(unverified.callbackRes.headers.get('location'), '/?oidcError=email_unverified');
      assert.equal(cookiePairFrom(extractSetCookies(unverified.callbackRes), 'rc_session'), null);

      const identitiesCount = await dbHandle.db
        .selectFrom('identities')
        .select('id')
        .where('user_id', '=', existing.id)
        .execute();
      assert.equal(identitiesCount.length, 0);

      // Unknown user with verified email refused when OIDC_AUTO_PROVISION=false.
      const unknown = await runOidcFlow(baseUrl, {
        sub: 'sub-new-user',
        email: 'newperson@northbridge.example',
        email_verified: true,
      });
      assert.equal(unknown.callbackRes.status, 302);
      assert.equal(unknown.callbackRes.headers.get('location'), '/?oidcError=no_account');

      // Disabled user is refused.
      await dbHandle.db
        .updateTable('users')
        .set({ disabled_at: new Date() })
        .where('id', '=', existing.id)
        .execute();

      const disabled = await runOidcFlow(baseUrl, {
        sub: 'sub-ben-real',
        email: 'ben@northbridge.example',
        email_verified: true,
      });
      assert.equal(disabled.callbackRes.status, 302);
      assert.equal(disabled.callbackRes.headers.get('location'), '/?oidcError=account_disabled');
    } finally {
      await server.app.close();
    }
  });

  const SSO_ENV = () => ({
    OIDC_ISSUER: idpOrigin,
    OIDC_CLIENT_ID: 'rc-test-client',
    OIDC_AUTO_PROVISION: 'false',
  });

  const turnOnTotp = (userId: string) =>
    dbHandle.db
      .insertInto('user_totp')
      .values({ user_id: userId, secret_ciphertext: 'never-read-by-oidc', enabled_at: new Date(), last_used_step: 0 })
      .execute();

  const rowsFor = async (table: 'identities' | 'sessions', userId: string) =>
    (await dbHandle.db.selectFrom(table).select('id').where('user_id', '=', userId).execute()).length;

  async function assertRefused(callbackRes: Response, errorCode: string, userId: string): Promise<void> {
    assert.equal(callbackRes.status, 302);
    assert.equal(callbackRes.headers.get('location'), `/?oidcError=${errorCode}`);
    assert.equal(cookiePairFrom(extractSetCookies(callbackRes), 'rc_session'), null);
    assert.equal(await rowsFor('sessions', userId), 0);
  }

  it('creates no session for an account disabled while its sign-in is in progress', async () => {
    const paused = createPausableDb(DATABASE_URL!);
    const { server, baseUrl } = await startApp(
      { OIDC_ISSUER: idpOrigin, OIDC_CLIENT_ID: 'rc-test-client', OIDC_CLIENT_SECRET: 'top-secret-never-store' },
      paused.db,
    );
    try {
      const user = await createLocalUser(dbHandle.db, {
        email: 'ada@northbridge.example',
        name: 'Ada Local',
        password: 'local-password-123',
      });
      // Held once the identity is resolved, before the session is created.
      const pause = paused.pause(/^insert into "identities"/);
      const flow = runOidcFlow(baseUrl, { sub: 'sub-ada', email: user.email, email_verified: true });
      await pause.reached;
      await dbHandle.pool.query('UPDATE users SET disabled_at = now() WHERE id = $1', [user.id]);
      pause.release();
      await assertRefused((await flow).callbackRes, 'account_disabled', user.id);
    } finally {
      await server.app.close();
      await paused.close();
    }
  });

  it('creates no session when two-factor is turned on while its sign-in is in progress', async () => {
    const paused = createPausableDb(DATABASE_URL!);
    const { server, baseUrl } = await startApp(SSO_ENV(), paused.db);
    try {
      const user = await createLocalUser(dbHandle.db, {
        email: 'ada@northbridge.example',
        name: 'Ada Local',
        password: 'local-password-123',
      });
      // Held once the identity is resolved, before the session is created.
      const pause = paused.pause(/^insert into "identities"/);
      const flow = runOidcFlow(baseUrl, { sub: 'sub-ada', email: user.email, email_verified: true });
      await pause.reached;
      await turnOnTotp(user.id);
      pause.release();
      await assertRefused((await flow).callbackRes, 'totp_required', user.id);
    } finally {
      await server.app.close();
      await paused.close();
    }
  });

  it('never auto-links an administrator, even with a verified email', async () => {
    const { server, baseUrl } = await startApp(SSO_ENV());
    try {
      const admin = await createLocalUser(dbHandle.db, {
        email: 'dana@northbridge.example',
        name: 'Dana Admin',
        password: 'local-password-123',
        role: 'admin',
      });
      const flow = await runOidcFlow(baseUrl, {
        sub: 'sub-dana',
        email: 'dana@northbridge.example',
        email_verified: true,
      });
      await assertRefused(flow.callbackRes, 'link_blocked', admin.id);
      assert.equal(await rowsFor('identities', admin.id), 0);
    } finally {
      await server.app.close();
    }
  });

  it('never auto-links an account with two-factor on, but still links one without it', async () => {
    const { server, baseUrl } = await startApp(SSO_ENV());
    try {
      const guarded = await createLocalUser(dbHandle.db, {
        email: 'erin@northbridge.example',
        name: 'Erin Guarded',
        password: 'local-password-123',
      });
      await turnOnTotp(guarded.id);
      const refused = await runOidcFlow(baseUrl, {
        sub: 'sub-erin',
        email: 'erin@northbridge.example',
        email_verified: true,
      });
      await assertRefused(refused.callbackRes, 'link_blocked', guarded.id);
      assert.equal(await rowsFor('identities', guarded.id), 0);

      const plain = await createLocalUser(dbHandle.db, {
        email: 'finn@northbridge.example',
        name: 'Finn Plain',
        password: 'local-password-123',
      });
      const linked = await runOidcFlow(baseUrl, {
        sub: 'sub-finn',
        email: 'finn@northbridge.example',
        email_verified: true,
      });
      assert.equal(linked.callbackRes.headers.get('location'), '/');
      assert.ok(cookiePairFrom(extractSetCookies(linked.callbackRes), 'rc_session'));
      assert.equal(await rowsFor('identities', plain.id), 1);
    } finally {
      await server.app.close();
    }
  });

  for (const [label, totpKey] of [
    ['with', 'a-long-enough-totp-key-used-only-in-tests'],
    ['without', ''],
  ] as const) {
    it(`refuses an already-linked identity once two-factor is on (${label} TOTP_ENCRYPTION_KEY)`, async () => {
      const { server, baseUrl } = await startApp({ ...SSO_ENV(), TOTP_ENCRYPTION_KEY: totpKey });
      try {
        const user = await createLocalUser(dbHandle.db, {
          email: 'gail@northbridge.example',
          name: 'Gail Later',
          password: 'local-password-123',
        });
        const behavior = { sub: 'sub-gail', email: 'gail@northbridge.example', email_verified: true };
        const first = await runOidcFlow(baseUrl, behavior);
        assert.equal(first.callbackRes.headers.get('location'), '/');

        await turnOnTotp(user.id);
        await dbHandle.db.deleteFrom('sessions').where('user_id', '=', user.id).execute();
        const second = await runOidcFlow(baseUrl, behavior);
        await assertRefused(second.callbackRes, 'totp_required', user.id);
      } finally {
        await server.app.close();
      }
    });
  }

  it('auto-provisions a new user with unmatchable password hash when OIDC_AUTO_PROVISION=true', async () => {
    const { server, baseUrl } = await startApp({
      OIDC_ISSUER: idpOrigin,
      OIDC_CLIENT_ID: 'rc-test-client',
      OIDC_AUTO_PROVISION: 'true',
    });

    try {
      const flow = await runOidcFlow(baseUrl, {
        sub: 'sub-auto-1',
        email: 'clara@northbridge.example',
        email_verified: true,
        name: 'Clara Auto',
      });
      assert.equal(flow.callbackRes.status, 302);
      assert.equal(flow.callbackRes.headers.get('location'), '/');

      const sessionCookie = cookiePairFrom(extractSetCookies(flow.callbackRes), 'rc_session');
      assert.ok(sessionCookie);

      const meRes = await fetch(`${baseUrl}/auth/me`, { headers: { cookie: sessionCookie } });
      assert.equal(meRes.status, 200);
      const me = (await meRes.json()) as { user: { email: string; name: string; role: string } };
      assert.equal(me.user.email, 'clara@northbridge.example');
      assert.equal(me.user.name, 'Clara Auto');
      assert.equal(me.user.role, 'user');

      // Local password login with the sentinel value must never succeed.
      const localAuth = await authenticateLocalUser(
        dbHandle.db,
        'clara@northbridge.example',
        OIDC_NO_PASSWORD_SENTINEL,
      );
      assert.equal(localAuth, null);
    } finally {
      await server.app.close();
    }
  });
});
