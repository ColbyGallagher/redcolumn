// Generic OpenID Connect (Authorization Code + PKCE S256) protocol helpers, discovery/JWKS cache,
// ID token verification, and AEAD-sealed state cookies using Node's built-in crypto and fetch.
import {
  constants as cryptoConstants,
  createCipheriv,
  createDecipheriv,
  createHash,
  createPublicKey,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
  verify as cryptoVerify,
  type KeyObject,
} from 'node:crypto';
import type { Kysely } from 'kysely';
import { isLoopbackHostname, type OidcConfig } from './config.ts';
import type { Database } from './db.ts';
import { isValidEmail } from './invites.ts';

export const OIDC_STATE_COOKIE_NAME = 'rc_oidc_state';
export const OIDC_STATE_TTL_MS = 10 * 60 * 1000;
export const DEFAULT_CLOCK_SKEW_SECONDS = 60;
export const DEFAULT_MAX_IAT_AGE_SECONDS = 24 * 60 * 60;
export const DEFAULT_DISCOVERY_TTL_MS = 60 * 60 * 1000;
export const DEFAULT_JWKS_TTL_MS = 60 * 60 * 1000;
export const DEFAULT_JWKS_MIN_REFRESH_MS = 30 * 1000;
export const DEFAULT_FETCH_TIMEOUT_MS = 10_000;

const STATE_PREFIX = 'v1';
const STATE_IV_BYTES = 12;
const STATE_TAG_BYTES = 16;
const STATE_AAD = Buffer.from('rc-oidc-state-v1', 'utf8');
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

export const ALLOWED_JWS_ALGS = ['RS256', 'RS384', 'RS512', 'PS256', 'ES256', 'ES384', 'EdDSA'] as const;
export type AllowedJwsAlg = (typeof ALLOWED_JWS_ALGS)[number];
const ALLOWED_JWS_ALG_SET = new Set<string>(ALLOWED_JWS_ALGS);

export class OidcError extends Error {
  readonly code:
    | 'discovery_failed'
    | 'token_exchange_failed'
    | 'jwks_failed'
    | 'invalid_token';

  constructor(
    code: 'discovery_failed' | 'token_exchange_failed' | 'jwks_failed' | 'invalid_token',
    message: string,
  ) {
    super(message);
    this.name = 'OidcError';
    this.code = code;
  }
}

// ---------------------------------------------------------------------------------------------
// PKCE, state tokens, and safe returnTo validation
// ---------------------------------------------------------------------------------------------

export interface PkcePair {
  codeVerifier: string;
  codeChallenge: string;
  codeChallengeMethod: 'S256';
}

export function generatePkcePair(): PkcePair {
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
  return { codeVerifier, codeChallenge, codeChallengeMethod: 'S256' };
}

export function generateOidcToken(): string {
  return randomBytes(32).toString('base64url');
}

export function constantTimeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * Validates that `returnTo` is a safe relative path on this origin (starts with `/`, never `//`,
 * no backslashes or control characters). Returns `'/'` for anything absent or unsafe.
 */
export function sanitizeReturnTo(raw: unknown): string {
  if (typeof raw !== 'string') return '/';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return '/';
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return '/';
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f\\]/.test(trimmed)) return '/';
  try {
    const resolved = new URL(trimmed, 'https://redcolumn.invalid');
    if (resolved.origin !== 'https://redcolumn.invalid') return '/';
    if (!resolved.pathname.startsWith('/') || resolved.pathname.startsWith('//')) return '/';
    return `${resolved.pathname}${resolved.search}${resolved.hash}`;
  } catch {
    return '/';
  }
}

// ---------------------------------------------------------------------------------------------
// AEAD-sealed transient OIDC state cookie
// ---------------------------------------------------------------------------------------------

export interface OidcAuthState {
  state: string;
  nonce: string;
  codeVerifier: string;
  providerId: string;
  returnTo: string;
  expiresAt: number;
}

/** Derives a 32-byte AES-256-GCM key via HKDF-SHA256 from a server secret, or a random key. */
export function deriveOidcStateKey(secret?: string | null): Buffer {
  if (secret && secret.length > 0) {
    return Buffer.from(
      hkdfSync(
        'sha256',
        Buffer.from(secret, 'utf8'),
        Buffer.from('redcolumn-oidc-state-v1', 'utf8'),
        Buffer.from('oidc-state-cookie-aes-256-gcm', 'utf8'),
        32,
      ),
    );
  }
  return randomBytes(32);
}

export function sealOidcState(key: Buffer, payload: OidcAuthState): string {
  const iv = randomBytes(STATE_IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(STATE_AAD);
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${STATE_PREFIX}.${Buffer.concat([iv, tag, ciphertext]).toString('base64url')}`;
}

export function unsealOidcState(key: Buffer, token: string, nowMs = Date.now()): OidcAuthState | null {
  if (typeof token !== 'string' || token.length === 0 || token.length > 8192) return null;
  const dot = token.indexOf('.');
  if (dot <= 0) return null;
  const prefix = token.slice(0, dot);
  const body = token.slice(dot + 1);
  if (prefix !== STATE_PREFIX || !body || !BASE64URL_RE.test(body)) return null;

  let raw: Buffer;
  try {
    raw = Buffer.from(body, 'base64url');
  } catch {
    return null;
  }
  if (raw.length <= STATE_IV_BYTES + STATE_TAG_BYTES) return null;
  if (raw.toString('base64url') !== body) return null;

  const iv = raw.subarray(0, STATE_IV_BYTES);
  const tag = raw.subarray(STATE_IV_BYTES, STATE_IV_BYTES + STATE_TAG_BYTES);
  const ciphertext = raw.subarray(STATE_IV_BYTES + STATE_TAG_BYTES);

  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(STATE_AAD);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    const parsed = JSON.parse(plaintext) as Record<string, unknown>;
    if (
      typeof parsed.state !== 'string' ||
      parsed.state.length === 0 ||
      typeof parsed.nonce !== 'string' ||
      parsed.nonce.length === 0 ||
      typeof parsed.codeVerifier !== 'string' ||
      parsed.codeVerifier.length === 0 ||
      typeof parsed.providerId !== 'string' ||
      parsed.providerId.length === 0 ||
      typeof parsed.returnTo !== 'string' ||
      typeof parsed.expiresAt !== 'number' ||
      !Number.isFinite(parsed.expiresAt)
    ) {
      return null;
    }
    if (nowMs >= parsed.expiresAt) return null;
    return {
      state: parsed.state,
      nonce: parsed.nonce,
      codeVerifier: parsed.codeVerifier,
      providerId: parsed.providerId,
      returnTo: sanitizeReturnTo(parsed.returnTo),
      expiresAt: parsed.expiresAt,
    };
  } catch {
    return null;
  }
}

export function formatOidcStateCookie(
  token: string,
  options: { secure: boolean; maxAgeSeconds?: number },
): string {
  const maxAge = Math.max(0, Math.floor(options.maxAgeSeconds ?? OIDC_STATE_TTL_MS / 1000));
  const parts = [
    `${OIDC_STATE_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/auth/oidc',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAge}`,
  ];
  if (options.secure) parts.push('Secure');
  return parts.join('; ');
}

export function formatClearOidcStateCookie(options: { secure: boolean }): string {
  const parts = [`${OIDC_STATE_COOKIE_NAME}=`, 'Path=/auth/oidc', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (options.secure) parts.push('Secure');
  return parts.join('; ');
}

/**
 * In-memory single-use guard for consumed OIDC `state` values so a replayed callback cannot reuse
 * a state cookie before it expires.
 */
export class OidcStateReplayGuard {
  private readonly consumed = new Map<string, number>();

  /** Marks `state` as consumed. Returns `false` if it was already consumed. */
  consume(state: string, expiresAtMs: number, nowMs = Date.now()): boolean {
    this.prune(nowMs);
    const existing = this.consumed.get(state);
    if (existing !== undefined && existing > nowMs) return false;
    this.consumed.set(state, expiresAtMs);
    return true;
  }

  private prune(nowMs: number): void {
    for (const [key, exp] of this.consumed) {
      if (exp <= nowMs) this.consumed.delete(key);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Discovery metadata, JWKS, and ID token verification
// ---------------------------------------------------------------------------------------------

export interface OidcDiscoveryDocument {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  token_endpoint_auth_methods_supported?: string[];
}

export interface VerifiedIdToken {
  sub: string;
  email: string | null;
  emailVerified: boolean;
  name: string | null;
  claims: Record<string, unknown>;
}

type FetchLike = typeof fetch;

const MAX_OIDC_JSON_BYTES = 256 * 1024;

async function readBoundedJson(res: Response, errorCode: OidcError['code'], label: string): Promise<unknown> {
  const contentLength = res.headers?.get?.('content-length');
  if (contentLength !== null && contentLength !== undefined) {
    const parsedLength = Number(contentLength);
    if (Number.isFinite(parsedLength) && parsedLength > MAX_OIDC_JSON_BYTES) {
      throw new OidcError(errorCode, `${label} response exceeded ${MAX_OIDC_JSON_BYTES} bytes`);
    }
  }

  let text: string;
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > MAX_OIDC_JSON_BYTES) {
            await reader.cancel().catch(() => {});
            throw new OidcError(errorCode, `${label} response exceeded ${MAX_OIDC_JSON_BYTES} bytes`);
          }
          chunks.push(value);
        }
      }
    } catch (err) {
      if (err instanceof OidcError) throw err;
      throw new OidcError(errorCode, `Failed to read ${label} response`);
    }
    text = Buffer.concat(chunks, total).toString('utf8');
  } else {
    try {
      text = await res.text();
    } catch {
      throw new OidcError(errorCode, `Failed to read ${label} response`);
    }
    if (Buffer.byteLength(text, 'utf8') > MAX_OIDC_JSON_BYTES) {
      throw new OidcError(errorCode, `${label} response exceeded ${MAX_OIDC_JSON_BYTES} bytes`);
    }
  }

  try {
    return JSON.parse(text);
  } catch {
    throw new OidcError(errorCode, `${label} response is not valid JSON`);
  }
}

function validateEndpointUrl(raw: unknown, allowLocalHttp: boolean, fieldName: string): string {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new OidcError('discovery_failed', `OIDC discovery metadata missing ${fieldName}`);
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new OidcError('discovery_failed', `OIDC discovery ${fieldName} is not a valid URL`);
  }
  if (parsed.username || parsed.password || parsed.hash) {
    throw new OidcError('discovery_failed', `OIDC discovery ${fieldName} must not include credentials or fragment`);
  }
  const isHttps = parsed.protocol === 'https:';
  const isLocalHttp = allowLocalHttp && parsed.protocol === 'http:' && isLoopbackHostname(parsed.hostname);
  if (!isHttps && !isLocalHttp) {
    throw new OidcError('discovery_failed', `OIDC discovery ${fieldName} must use https://`);
  }
  return parsed.href;
}

function decodeBase64UrlSegment(segment: string): Buffer {
  if (!segment || !BASE64URL_RE.test(segment)) {
    throw new OidcError('invalid_token', 'Malformed base64url segment in ID token');
  }
  const buf = Buffer.from(segment, 'base64url');
  if (buf.toString('base64url') !== segment) {
    throw new OidcError('invalid_token', 'Non-canonical base64url encoding in ID token');
  }
  return buf;
}

function decodeJwtJson(segment: string, label: string): Record<string, unknown> {
  const bytes = decodeBase64UrlSegment(segment);
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new OidcError('invalid_token', `Invalid JSON in ID token ${label}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new OidcError('invalid_token', `ID token ${label} must be a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

function expectedKtyForAlg(alg: AllowedJwsAlg): 'RSA' | 'EC' | 'OKP' {
  if (alg === 'ES256' || alg === 'ES384') return 'EC';
  if (alg === 'EdDSA') return 'OKP';
  return 'RSA';
}

function verifyJwsSignature(
  alg: AllowedJwsAlg,
  signingInput: Buffer,
  signature: Buffer,
  publicKey: KeyObject,
): boolean {
  switch (alg) {
    case 'RS256':
      return cryptoVerify('RSA-SHA256', signingInput, publicKey, signature);
    case 'RS384':
      return cryptoVerify('RSA-SHA384', signingInput, publicKey, signature);
    case 'RS512':
      return cryptoVerify('RSA-SHA512', signingInput, publicKey, signature);
    case 'PS256':
      return cryptoVerify(
        'RSA-SHA256',
        signingInput,
        {
          key: publicKey,
          padding: cryptoConstants.RSA_PKCS1_PSS_PADDING,
          saltLength: cryptoConstants.RSA_PSS_SALTLEN_DIGEST,
        },
        signature,
      );
    case 'ES256':
      return cryptoVerify('sha256', signingInput, { key: publicKey, dsaEncoding: 'ieee-p1363' }, signature);
    case 'ES384':
      return cryptoVerify('sha384', signingInput, { key: publicKey, dsaEncoding: 'ieee-p1363' }, signature);
    case 'EdDSA':
      return cryptoVerify(null, signingInput, publicKey, signature);
  }
}

interface JwkEntry {
  kid?: string;
  kty?: string;
  use?: string;
  key_ops?: unknown;
  crv?: string;
  alg?: string;
  [key: string]: unknown;
}

function jwkMatchesCurveForAlg(key: JwkEntry, alg: AllowedJwsAlg): boolean {
  if (alg === 'ES256') return key.crv === 'P-256';
  if (alg === 'ES384') return key.crv === 'P-384';
  if (alg === 'EdDSA') return key.crv === 'Ed25519' || key.crv === 'Ed448';
  return true;
}

export interface VerifyIdTokenOptions {
  expectedNonce: string;
  nowMs?: number;
  clockSkewSeconds?: number;
  maxIatAgeSeconds?: number;
}

export interface OidcClientOptions {
  config: OidcConfig;
  fetchImpl?: FetchLike;
  now?: () => number;
  discoveryTtlMs?: number;
  jwksTtlMs?: number;
  jwksMinRefreshIntervalMs?: number;
  fetchTimeoutMs?: number;
}

export class OidcClient {
  readonly config: OidcConfig;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  private readonly discoveryTtlMs: number;
  private readonly jwksTtlMs: number;
  private readonly jwksMinRefreshIntervalMs: number;
  private readonly fetchTimeoutMs: number;
  private readonly allowLocalHttp: boolean;

  private discoveryCache: { doc: OidcDiscoveryDocument; expiresAt: number } | null = null;
  private jwksCache: { keys: JwkEntry[]; expiresAt: number; fetchedAt: number } | null = null;

  constructor(options: OidcClientOptions) {
    this.config = options.config;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => Date.now());
    this.discoveryTtlMs = options.discoveryTtlMs ?? DEFAULT_DISCOVERY_TTL_MS;
    this.jwksTtlMs = options.jwksTtlMs ?? DEFAULT_JWKS_TTL_MS;
    this.jwksMinRefreshIntervalMs = options.jwksMinRefreshIntervalMs ?? DEFAULT_JWKS_MIN_REFRESH_MS;
    this.fetchTimeoutMs = options.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
    const issuerUrl = new URL(this.config.issuer);
    this.allowLocalHttp = issuerUrl.protocol === 'http:' && isLoopbackHostname(issuerUrl.hostname);
  }

  async getDiscovery(forceRefresh = false): Promise<OidcDiscoveryDocument> {
    const current = this.now();
    if (!forceRefresh && this.discoveryCache && current < this.discoveryCache.expiresAt) {
      return this.discoveryCache.doc;
    }

    const discoveryUrl = `${this.config.issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`;
    let res: Response;
    try {
      res = await this.fetchImpl(discoveryUrl, {
        method: 'GET',
        headers: { accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(this.fetchTimeoutMs),
      });
    } catch (err) {
      throw new OidcError(
        'discovery_failed',
        `Failed to fetch OIDC discovery document: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (!res.ok) {
      throw new OidcError('discovery_failed', `OIDC discovery endpoint returned HTTP ${res.status}`);
    }

    const raw = await readBoundedJson(res, 'discovery_failed', 'OIDC discovery');

    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new OidcError('discovery_failed', 'OIDC discovery response must be a JSON object');
    }
    const obj = raw as Record<string, unknown>;
    if (obj.issuer !== this.config.issuer) {
      throw new OidcError(
        'discovery_failed',
        `OIDC discovery issuer mismatch: expected "${this.config.issuer}", got "${String(obj.issuer)}"`,
      );
    }

    const doc: OidcDiscoveryDocument = {
      issuer: this.config.issuer,
      authorization_endpoint: validateEndpointUrl(
        obj.authorization_endpoint,
        this.allowLocalHttp,
        'authorization_endpoint',
      ),
      token_endpoint: validateEndpointUrl(obj.token_endpoint, this.allowLocalHttp, 'token_endpoint'),
      jwks_uri: validateEndpointUrl(obj.jwks_uri, this.allowLocalHttp, 'jwks_uri'),
      token_endpoint_auth_methods_supported: Array.isArray(obj.token_endpoint_auth_methods_supported)
        ? obj.token_endpoint_auth_methods_supported.filter((v): v is string => typeof v === 'string')
        : undefined,
    };

    this.discoveryCache = { doc, expiresAt: current + this.discoveryTtlMs };
    return doc;
  }

  async buildAuthorizationUrl(input: {
    redirectUri: string;
    state: string;
    nonce: string;
    codeChallenge: string;
  }): Promise<string> {
    const discovery = await this.getDiscovery();
    const url = new URL(discovery.authorization_endpoint);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', this.config.clientId);
    url.searchParams.set('redirect_uri', input.redirectUri);
    url.searchParams.set('scope', this.config.scopes);
    url.searchParams.set('state', input.state);
    url.searchParams.set('nonce', input.nonce);
    url.searchParams.set('code_challenge', input.codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
    return url.href;
  }

  async exchangeCode(input: {
    code: string;
    redirectUri: string;
    codeVerifier: string;
  }): Promise<{ idToken: string; accessToken: string | null }> {
    const discovery = await this.getDiscovery();
    const params = new URLSearchParams({
      grant_type: 'authorization_code',
      code: input.code,
      redirect_uri: input.redirectUri,
      code_verifier: input.codeVerifier,
    });

    const headers: Record<string, string> = {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
    };

    if (this.config.clientSecret) {
      const supported = discovery.token_endpoint_auth_methods_supported;
      const preferPost =
        Array.isArray(supported) &&
        !supported.includes('client_secret_basic') &&
        supported.includes('client_secret_post');

      if (preferPost) {
        params.set('client_id', this.config.clientId);
        params.set('client_secret', this.config.clientSecret);
      } else {
        const credentials = `${encodeURIComponent(this.config.clientId)}:${encodeURIComponent(this.config.clientSecret)}`;
        headers.authorization = `Basic ${Buffer.from(credentials, 'utf8').toString('base64')}`;
      }
    } else {
      params.set('client_id', this.config.clientId);
    }

    let res: Response;
    try {
      res = await this.fetchImpl(discovery.token_endpoint, {
        method: 'POST',
        headers,
        body: params.toString(),
        redirect: 'error',
        signal: AbortSignal.timeout(this.fetchTimeoutMs),
      });
    } catch (err) {
      throw new OidcError(
        'token_exchange_failed',
        `Token exchange request failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (!res.ok) {
      throw new OidcError('token_exchange_failed', `Token endpoint returned HTTP ${res.status}`);
    }

    const raw = await readBoundedJson(res, 'token_exchange_failed', 'Token endpoint');
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new OidcError('token_exchange_failed', 'Token endpoint response must be a JSON object');
    }
    const obj = raw as Record<string, unknown>;
    if (typeof obj.id_token !== 'string' || obj.id_token.trim() === '') {
      throw new OidcError('token_exchange_failed', 'Token endpoint response did not contain an id_token');
    }
    const accessToken = typeof obj.access_token === 'string' && obj.access_token.length > 0 ? obj.access_token : null;
    return { idToken: obj.id_token, accessToken };
  }

  private async fetchJwks(jwksUri: string): Promise<JwkEntry[]> {
    let res: Response;
    try {
      res = await this.fetchImpl(jwksUri, {
        method: 'GET',
        headers: { accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(this.fetchTimeoutMs),
      });
    } catch (err) {
      throw new OidcError(
        'jwks_failed',
        `Failed to fetch JWKS: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!res.ok) {
      throw new OidcError('jwks_failed', `JWKS endpoint returned HTTP ${res.status}`);
    }
    const raw = await readBoundedJson(res, 'jwks_failed', 'JWKS');
    if (!raw || typeof raw !== 'object' || !Array.isArray((raw as { keys?: unknown }).keys)) {
      throw new OidcError('jwks_failed', 'JWKS response missing keys array');
    }
    const keys = (raw as { keys: unknown[] }).keys.filter(
      (entry): entry is JwkEntry => Boolean(entry && typeof entry === 'object' && !Array.isArray(entry)),
    );
    const current = this.now();
    this.jwksCache = { keys, expiresAt: current + this.jwksTtlMs, fetchedAt: current };
    return keys;
  }

  private selectJwk(keys: readonly JwkEntry[], kid: string | undefined, alg: AllowedJwsAlg): JwkEntry | null {
    const expectedKty = expectedKtyForAlg(alg);
    const eligible = keys.filter(
      (key) =>
        key.kty === expectedKty &&
        (key.use === undefined || key.use === 'sig') &&
        (key.key_ops === undefined || (Array.isArray(key.key_ops) && key.key_ops.includes('verify'))) &&
        jwkMatchesCurveForAlg(key, alg) &&
        (key.alg === undefined || key.alg === alg),
    );
    if (kid !== undefined) {
      return eligible.find((key) => key.kid === kid) ?? null;
    }
    if (eligible.length === 1) {
      return eligible[0]!;
    }
    return null;
  }

  private async resolveSigningKey(kid: string | undefined, alg: AllowedJwsAlg): Promise<KeyObject> {
    const discovery = await this.getDiscovery();
    const current = this.now();

    let keys: JwkEntry[];
    if (this.jwksCache && current < this.jwksCache.expiresAt) {
      keys = this.jwksCache.keys;
    } else {
      keys = await this.fetchJwks(discovery.jwks_uri);
    }

    let matched = this.selectJwk(keys, kid, alg);
    if (!matched && this.jwksCache && current - this.jwksCache.fetchedAt >= this.jwksMinRefreshIntervalMs) {
      keys = await this.fetchJwks(discovery.jwks_uri);
      matched = this.selectJwk(keys, kid, alg);
    }

    if (!matched) {
      throw new OidcError('invalid_token', 'No matching signing key found in JWKS');
    }

    try {
      return createPublicKey({ key: matched as JsonWebKey, format: 'jwk' });
    } catch {
      throw new OidcError('invalid_token', 'Invalid JWK material in JWKS');
    }
  }

  async verifyIdToken(idToken: string, options: VerifyIdTokenOptions): Promise<VerifiedIdToken> {
    if (typeof idToken !== 'string' || idToken.length === 0 || idToken.length > 32_768) {
      throw new OidcError('invalid_token', 'Invalid ID token');
    }
    const parts = idToken.split('.');
    if (parts.length !== 3) {
      throw new OidcError('invalid_token', 'ID token must have 3 JWS segments');
    }
    const [headerB64, payloadB64, sigB64] = parts as [string, string, string];
    const header = decodeJwtJson(headerB64, 'header');
    const claims = decodeJwtJson(payloadB64, 'payload');
    const signature = decodeBase64UrlSegment(sigB64);

    if (header.crit !== undefined) {
      throw new OidcError('invalid_token', 'Unsupported critical JWS header extensions');
    }
    const alg = header.alg;
    if (typeof alg !== 'string' || !ALLOWED_JWS_ALG_SET.has(alg)) {
      throw new OidcError('invalid_token', `Disallowed or unsupported ID token alg "${String(alg)}"`);
    }
    const allowedAlg = alg as AllowedJwsAlg;
    const kid = typeof header.kid === 'string' && header.kid.length > 0 ? header.kid : undefined;

    const publicKey = await this.resolveSigningKey(kid, allowedAlg);
    const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, 'ascii');
    let signatureOk = false;
    try {
      signatureOk = verifyJwsSignature(allowedAlg, signingInput, signature, publicKey);
    } catch {
      signatureOk = false;
    }
    if (!signatureOk) {
      throw new OidcError('invalid_token', 'ID token signature verification failed');
    }

    const nowSeconds = Math.floor((options.nowMs ?? this.now()) / 1000);
    const clockSkew = options.clockSkewSeconds ?? DEFAULT_CLOCK_SKEW_SECONDS;
    const maxIatAge = options.maxIatAgeSeconds ?? DEFAULT_MAX_IAT_AGE_SECONDS;

    if (claims.iss !== this.config.issuer) {
      throw new OidcError('invalid_token', 'ID token issuer mismatch');
    }

    const sub = typeof claims.sub === 'string' ? claims.sub.trim() : '';
    if (!sub) {
      throw new OidcError('invalid_token', 'ID token missing sub claim');
    }

    const aud = claims.aud;
    if (typeof aud === 'string') {
      if (aud !== this.config.clientId) {
        throw new OidcError('invalid_token', 'ID token audience mismatch');
      }
      if (claims.azp !== undefined && claims.azp !== this.config.clientId) {
        throw new OidcError('invalid_token', 'ID token authorized party mismatch');
      }
    } else if (Array.isArray(aud)) {
      if (!aud.includes(this.config.clientId)) {
        throw new OidcError('invalid_token', 'ID token audience does not include client_id');
      }
      if (aud.length > 1) {
        if (claims.azp !== this.config.clientId) {
          throw new OidcError('invalid_token', 'ID token with multi-value aud must set azp to client_id');
        }
      } else if (claims.azp !== undefined && claims.azp !== this.config.clientId) {
        throw new OidcError('invalid_token', 'ID token authorized party mismatch');
      }
    } else {
      throw new OidcError('invalid_token', 'ID token missing aud claim');
    }

    if (typeof claims.exp !== 'number' || !Number.isFinite(claims.exp)) {
      throw new OidcError('invalid_token', 'ID token missing exp claim');
    }
    if (claims.exp + clockSkew <= nowSeconds) {
      throw new OidcError('invalid_token', 'ID token has expired');
    }

    if (claims.nbf !== undefined) {
      if (typeof claims.nbf !== 'number' || !Number.isFinite(claims.nbf)) {
        throw new OidcError('invalid_token', 'ID token nbf claim is invalid');
      }
      if (claims.nbf - clockSkew > nowSeconds) {
        throw new OidcError('invalid_token', 'ID token is not yet valid');
      }
    }

    if (typeof claims.iat !== 'number' || !Number.isFinite(claims.iat)) {
      throw new OidcError('invalid_token', 'ID token missing iat claim');
    }
    if (claims.iat - clockSkew > nowSeconds || nowSeconds - claims.iat > maxIatAge) {
      throw new OidcError('invalid_token', 'ID token iat claim is out of range');
    }

    if (typeof claims.nonce !== 'string' || !constantTimeEqual(claims.nonce, options.expectedNonce)) {
      throw new OidcError('invalid_token', 'ID token nonce mismatch');
    }

    const rawEmail = typeof claims.email === 'string' ? claims.email.trim() : '';
    const email = rawEmail && isValidEmail(rawEmail) ? rawEmail : null;
    const emailVerified = claims.email_verified === true;
    const rawName = typeof claims.name === 'string' ? claims.name.trim() : '';
    const name = rawName.length > 0 ? rawName.slice(0, 160) : null;

    return { sub, email, emailVerified, name, claims };
  }
}

// ---------------------------------------------------------------------------------------------
// Database provider registration
// ---------------------------------------------------------------------------------------------

/**
 * Ensures the configured server-wide OIDC provider row exists in `identity_providers`.
 * Never persists `clientSecret` into `config_json`.
 */
export async function ensureOidcProviderRow(db: Kysely<Database>, config: OidcConfig): Promise<void> {
  const safeConfig = {
    issuer: config.issuer,
    clientId: config.clientId,
    scopes: config.scopes,
    autoProvision: config.autoProvision,
  };
  await db
    .insertInto('identity_providers')
    .values({
      id: config.providerId,
      workspace_id: null,
      kind: 'oidc',
      name: config.displayName,
      config_json: safeConfig,
      enabled: true,
    })
    .onConflict((oc) =>
      oc.column('id').doUpdateSet({
        name: config.displayName,
        config_json: safeConfig,
        enabled: true,
      }),
    )
    .execute();
}
