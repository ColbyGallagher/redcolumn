import { isIP } from 'node:net';
import { resolve } from 'node:path';
import { MAX_BATCH_BYTES } from '@nb/ops';
import { PROJECT_CREATION, type ProjectCreation } from './projectCreation.ts';
import type { SmtpConfig } from './smtpMailer.ts';

export const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export interface OidcConfig {
  providerId: string;
  issuer: string;
  clientId: string;
  clientSecret: string | null;
  displayName: string;
  scopes: string;
  autoProvision: boolean;
}

/** An AI service that suggests positions for comments on new revisions. Sends it drawing content. */
export interface AiPlacementConfig {
  url: string;
  /** Sent as a bearer token. */
  token: string | null;
  timeoutMs: number;
  /** Comments one client address may ask about per minute. */
  rateLimitMax: number;
}

export interface ServerConfig {
  databaseUrl: string;
  host: string;
  port: number;
  logLevel: LogLevel;
  allowedOrigins: readonly string[];
  cookieSecure: boolean;
  /**
   * Which reverse proxies' `X-Forwarded-*` headers to believe (default `false`, none): a number of
   * hops, or the proxies' addresses. See `parseTrustProxy`.
   */
  trustProxy: boolean | number | string | string[];
  sessionCookieName: string;
  sessionTtlMs: number;
  /** The most bytes of JSON one operation holds. */
  maxOpBytes: number;
  /** The most bytes of JSON one batch holds. Never less than `maxOpBytes`. */
  maxBatchBytes: number;
  wsHeartbeatMs: number;
  /** Login attempts allowed per client IP within `loginRateLimitWindowMs`. */
  loginRateLimitMax: number;
  loginRateLimitWindowMs: number;
  /** Consecutive failed sign-ins that lock one account. */
  authLockoutMaxAttempts: number;
  /** How long a locked account stays locked. */
  authLockoutDurationMs: number;
  /**
   * Secret the TOTP secrets and recovery codes are protected with (keys are derived from it with
   * HKDF). Null leaves two-factor enrollment off, since a secret nobody can decrypt later would lock
   * people out.
   */
  totpEncryptionKey: string | null;
  /** Optional server-wide OpenID Connect provider configuration. Null leaves OIDC off. */
  oidc: OidcConfig | null;
  /** Optional SMTP email transport configuration. Null leaves outbound email off. */
  smtp: SmtpConfig | null;
  /** Only the operator turns this on. Null leaves AI placement off: nothing is sent anywhere. */
  aiPlacement: AiPlacementConfig | null;
  autoMigrate: boolean;
  /**
   * Lets the desktop app sign in by posting the password to the server, for a server whose
   * certificate the system browser would refuse. Off by default.
   */
  desktopDirectAuth: boolean;
  /** Who may create projects (`PROJECT_CREATION`). `everyone` unless the operator says otherwise. */
  projectCreation: ProjectCreation;
  /** Root directory for local disk blob storage. */
  blobDir: string;
  /** Optional directory containing the built web app static bundle. */
  webDistDir: string | null;
  /** Optional explicit public origin reported in /config.json. */
  publicOrigin: string | null;
  /** Default chunk size (bytes) advertised to resumable upload clients. */
  uploadChunkBytes: number;
  /** Maximum total bytes accepted for a single document upload. */
  maxUploadBytes: number;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

const LOG_LEVEL_SET = new Set<string>(LOG_LEVELS);

function parseBoolean(name: string, raw: string | undefined, defaultValue: boolean): boolean {
  if (raw === undefined || raw.trim() === '') return defaultValue;
  const lower = raw.trim().toLowerCase();
  if (lower === 'true' || lower === '1' || lower === 'yes') return true;
  if (lower === 'false' || lower === '0' || lower === 'no') return false;
  throw new ConfigError(`${name} must be a boolean ("true" or "false"), got "${raw}"`);
}

function parseInteger(
  name: string,
  raw: string | undefined,
  defaultValue: number,
  bounds: { min: number; max: number },
): number {
  if (raw === undefined || raw.trim() === '') return defaultValue;
  if (!/^\d+$/.test(raw.trim())) {
    throw new ConfigError(`${name} must be an integer between ${bounds.min} and ${bounds.max}, got "${raw}"`);
  }
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value < bounds.min || value > bounds.max) {
    throw new ConfigError(`${name} must be an integer between ${bounds.min} and ${bounds.max}, got "${raw}"`);
  }
  return value;
}

const PROXY_RANGE_NAMES = new Set(['loopback', 'linklocal', 'uniquelocal']);
const MAX_PROXY_HOPS = 32;

function isProxyAddress(entry: string): boolean {
  if (PROXY_RANGE_NAMES.has(entry)) return true;
  const [address = '', prefix, ...rest] = entry.split('/');
  const family = isIP(address);
  if (family === 0 || rest.length > 0) return false;
  if (prefix === undefined) return true;
  return /^\d{1,3}$/.test(prefix) && Number(prefix) >= 1 && Number(prefix) <= (family === 4 ? 32 : 128);
}

/**
 * `TRUST_PROXY` is one of:
 * - unset, `false` or `0`: no proxy is trusted;
 * - a number of proxy hops in front of the server (`1` for the Caddy in compose.yaml);
 * - `true`: one hop. Trusting every hop would let a client choose its own address by writing
 *   `X-Forwarded-For` itself, and so get a fresh rate-limit bucket for every request;
 * - a comma-separated list of proxy IPs, CIDR ranges, `loopback`, `linklocal` or `uniquelocal`.
 */
function parseTrustProxy(raw: string | undefined): false | number | string[] {
  const value = raw?.trim().toLowerCase() ?? '';
  if (value === '' || value === 'false' || value === 'no') return false;
  if (value === 'true' || value === 'yes') return 1;
  if (/^\d+$/.test(value)) {
    const hops = Number(value);
    if (hops === 0) return false;
    if (hops <= MAX_PROXY_HOPS) return hops;
  } else {
    const entries = value.split(',').map((entry) => entry.trim());
    if (entries.every(isProxyAddress)) return entries;
  }
  throw new ConfigError(
    `TRUST_PROXY must be "false", a number of proxy hops (1 to ${MAX_PROXY_HOPS}), or a comma-separated list of proxy IP addresses or CIDR ranges, got "${raw}"`,
  );
}

export function normalizeOrigin(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new ConfigError(`Invalid origin "${raw}": must be an absolute http(s) URL`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ConfigError(`Invalid origin "${raw}": protocol must be http or https`);
  }
  if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') {
    throw new ConfigError(`Invalid origin "${raw}": must not contain path, query, or hash`);
  }
  return parsed.origin;
}

const OIDC_LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export const DEFAULT_OIDC_PROVIDER_ID = 'oidc-default';

export function isLoopbackHostname(hostname: string): boolean {
  return OIDC_LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

function parseOidcConfig(env: NodeJS.ProcessEnv): OidcConfig | null {
  const issuer = env.OIDC_ISSUER?.trim() || '';
  const clientId = env.OIDC_CLIENT_ID?.trim() || '';
  if (!issuer && !clientId) return null;
  if (!issuer || !clientId) {
    throw new ConfigError('Both OIDC_ISSUER and OIDC_CLIENT_ID must be set to enable OIDC sign-in');
  }

  let parsedIssuer: URL;
  try {
    parsedIssuer = new URL(issuer);
  } catch {
    throw new ConfigError(`Invalid OIDC_ISSUER "${issuer}": must be a valid URL`);
  }
  const isHttps = parsedIssuer.protocol === 'https:';
  const isLocalHttp = parsedIssuer.protocol === 'http:' && isLoopbackHostname(parsedIssuer.hostname);
  if (!isHttps && !isLocalHttp) {
    throw new ConfigError(`Invalid OIDC_ISSUER "${issuer}": must use https:// (http:// is only allowed on localhost)`);
  }
  if (parsedIssuer.search !== '' || parsedIssuer.hash !== '' || parsedIssuer.username !== '' || parsedIssuer.password !== '') {
    throw new ConfigError(`Invalid OIDC_ISSUER "${issuer}": must not contain credentials, query, or hash`);
  }

  const clientSecret = env.OIDC_CLIENT_SECRET?.trim() || null;
  const displayName = env.OIDC_DISPLAY_NAME?.trim() || 'Single sign-on';
  const rawScopes = env.OIDC_SCOPES?.trim() || 'openid profile email';
  const scopeTokens = rawScopes.split(/\s+/).filter((s) => s.length > 0);
  if (!scopeTokens.includes('openid')) {
    throw new ConfigError('OIDC_SCOPES must include the "openid" scope');
  }
  const scopes = scopeTokens.join(' ');
  const autoProvision = parseBoolean('OIDC_AUTO_PROVISION', env.OIDC_AUTO_PROVISION, false);

  return {
    providerId: DEFAULT_OIDC_PROVIDER_ID,
    issuer,
    clientId,
    clientSecret,
    displayName,
    scopes,
    autoProvision,
  };
}

function parseSmtpConfig(env: NodeJS.ProcessEnv): SmtpConfig | null {
  const host = env.SMTP_HOST?.trim() || '';
  if (!host) return null;
  if (/[\r\n\s]/.test(host)) {
    throw new ConfigError(`Invalid SMTP_HOST "${host}": must be a valid hostname`);
  }
  const port = parseInteger('SMTP_PORT', env.SMTP_PORT, 587, { min: 1, max: 65535 });
  const user = env.SMTP_USER?.trim() || null;
  const pass = env.SMTP_PASS !== undefined && env.SMTP_PASS !== '' ? env.SMTP_PASS : null;
  const from = env.SMTP_FROM?.trim() || `noreply@${host}`;
  if (/[\s<>\x00-\x1f\x7f]/.test(from) || !from.includes('@')) {
    throw new ConfigError(`Invalid SMTP_FROM "${from}": must be a valid email address`);
  }
  const secure = parseBoolean('SMTP_SECURE', env.SMTP_SECURE, port === 465);
  return { host, port, user, pass, from, secure };
}

function parseAiPlacementConfig(env: NodeJS.ProcessEnv): AiPlacementConfig | null {
  const provider = env.AI_PLACEMENT_PROVIDER?.trim().toLowerCase() || 'none';
  if (provider === 'none') return null;
  if (provider !== 'http') throw new ConfigError(`AI_PLACEMENT_PROVIDER must be "none" or "http", got "${env.AI_PLACEMENT_PROVIDER}"`);
  const raw = env.AI_PLACEMENT_URL?.trim() || '';
  // The value is left out of the messages: it may hold a key.
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigError('AI_PLACEMENT_URL must be a valid URL when AI_PLACEMENT_PROVIDER is "http"');
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopbackHostname(url.hostname))) {
    throw new ConfigError('AI_PLACEMENT_URL must use https:// (http:// is only allowed on localhost)');
  }
  if (url.username !== '' || url.password !== '' || url.hash !== '') {
    throw new ConfigError('AI_PLACEMENT_URL must not contain credentials or a hash; use AI_PLACEMENT_TOKEN');
  }
  const token = env.AI_PLACEMENT_TOKEN?.trim() || null;
  // It goes into a request header, so only printable ASCII is accepted. The value is left out of the message.
  if (token !== null && !/^[\x21-\x7e]+$/.test(token)) {
    throw new ConfigError('AI_PLACEMENT_TOKEN must be printable ASCII with no spaces or line breaks');
  }
  return {
    url: url.href,
    token,
    timeoutMs: parseInteger('AI_PLACEMENT_TIMEOUT_MS', env.AI_PLACEMENT_TIMEOUT_MS, 60_000, { min: 1000, max: 300_000 }),
    rateLimitMax: parseInteger('AI_PLACEMENT_RATE_LIMIT_MAX', env.AI_PLACEMENT_RATE_LIMIT_MAX, 30, { min: 1, max: 10_000 }),
  };
}

function parseProjectCreation(raw: string | undefined): ProjectCreation {
  const value = raw?.trim().toLowerCase() || 'everyone';
  const found = PROJECT_CREATION.find((known) => known === value);
  if (!found) throw new ConfigError(`PROJECT_CREATION must be one of ${PROJECT_CREATION.join(', ')}, got "${raw}"`);
  return found;
}

function parseAllowedOrigins(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === '') return [];
  const entries = raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const origin = normalizeOrigin(entry);
    if (!seen.has(origin)) {
      seen.add(origin);
      normalized.push(origin);
    }
  }
  return normalized;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const databaseUrl = env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    throw new ConfigError('DATABASE_URL is required');
  }
  let parsedDbUrl: URL;
  try {
    parsedDbUrl = new URL(databaseUrl);
  } catch {
    throw new ConfigError('DATABASE_URL must be a valid postgres:// or postgresql:// URL');
  }
  if (parsedDbUrl.protocol !== 'postgres:' && parsedDbUrl.protocol !== 'postgresql:') {
    throw new ConfigError('DATABASE_URL must use the postgres:// or postgresql:// scheme');
  }

  const host = env.HOST?.trim() || '127.0.0.1';
  const port = parseInteger('PORT', env.PORT, 3000, { min: 0, max: 65535 });

  const rawLogLevel = env.LOG_LEVEL?.trim().toLowerCase() || 'info';
  if (!LOG_LEVEL_SET.has(rawLogLevel)) {
    throw new ConfigError(`LOG_LEVEL must be one of ${LOG_LEVELS.join(', ')}, got "${env.LOG_LEVEL}"`);
  }
  const logLevel = rawLogLevel as LogLevel;

  const allowedOrigins = parseAllowedOrigins(env.ALLOWED_ORIGINS);
  const cookieSecure = parseBoolean('COOKIE_SECURE', env.COOKIE_SECURE, true);
  const trustProxy = parseTrustProxy(env.TRUST_PROXY);
  const sessionCookieName = env.SESSION_COOKIE_NAME?.trim() || 'rc_session';
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(sessionCookieName)) {
    throw new ConfigError(`SESSION_COOKIE_NAME contains invalid characters: "${sessionCookieName}"`);
  }

  const sessionTtlHours = parseInteger('SESSION_TTL_HOURS', env.SESSION_TTL_HOURS, 24 * 7, { min: 1, max: 24 * 365 });
  const maxOpBytes = parseInteger('MAX_OP_BYTES', env.MAX_OP_BYTES, 256 * 1024, { min: 1024, max: 16 * 1024 * 1024 });
  // Not a setting of its own: clients cut large edits at `MAX_BATCH_BYTES`, so it must not be less.
  const maxBatchBytes = Math.max(maxOpBytes, MAX_BATCH_BYTES);
  const wsHeartbeatMs = parseInteger('WS_HEARTBEAT_MS', env.WS_HEARTBEAT_MS, 30_000, { min: 1000, max: 300_000 });
  const loginRateLimitMax = parseInteger('LOGIN_RATE_LIMIT_MAX', env.LOGIN_RATE_LIMIT_MAX, 10, { min: 1, max: 10_000 });
  const loginRateLimitWindowMs = parseInteger('LOGIN_RATE_LIMIT_WINDOW_MS', env.LOGIN_RATE_LIMIT_WINDOW_MS, 60_000, {
    min: 1000,
    max: 24 * 60 * 60 * 1000,
  });
  const authLockoutMaxAttempts = parseInteger('AUTH_LOCKOUT_MAX_ATTEMPTS', env.AUTH_LOCKOUT_MAX_ATTEMPTS, 5, {
    min: 1,
    max: 1000,
  });
  const authLockoutDurationMs = parseInteger('AUTH_LOCKOUT_DURATION_MS', env.AUTH_LOCKOUT_DURATION_MS, 15 * 60 * 1000, {
    min: 1000,
    max: 7 * 24 * 60 * 60 * 1000,
  });
  const totpEncryptionKey = env.TOTP_ENCRYPTION_KEY?.trim() || null;
  if (totpEncryptionKey !== null && totpEncryptionKey.length < 16) {
    throw new ConfigError('TOTP_ENCRYPTION_KEY must be at least 16 characters (for example the output of `openssl rand -hex 32`)');
  }
  const oidc = parseOidcConfig(env);
  const smtp = parseSmtpConfig(env);
  const aiPlacement = parseAiPlacementConfig(env);
  const autoMigrate = parseBoolean('AUTO_MIGRATE', env.AUTO_MIGRATE, true);
  const desktopDirectAuth = parseBoolean('DESKTOP_DIRECT_AUTH', env.DESKTOP_DIRECT_AUTH, false);
  const projectCreation = parseProjectCreation(env.PROJECT_CREATION);
  const blobDir = resolve(env.BLOB_DIR?.trim() || './data/blobs');
  const webDistDir = env.WEB_DIST_DIR?.trim() || null;
  const rawPublicOrigin = env.PUBLIC_ORIGIN?.trim();
  const publicOrigin = rawPublicOrigin ? normalizeOrigin(rawPublicOrigin) : null;
  const uploadChunkBytes = parseInteger('UPLOAD_CHUNK_BYTES', env.UPLOAD_CHUNK_BYTES, 4 * 1024 * 1024, {
    min: 1024,
    max: 64 * 1024 * 1024,
  });
  const maxUploadBytes = parseInteger('MAX_UPLOAD_BYTES', env.MAX_UPLOAD_BYTES, 1024 * 1024 * 1024, {
    min: 1024,
    max: 4 * 1024 * 1024 * 1024,
  });

  return {
    databaseUrl,
    host,
    port,
    logLevel,
    allowedOrigins,
    cookieSecure,
    trustProxy,
    sessionCookieName,
    sessionTtlMs: sessionTtlHours * 60 * 60 * 1000,
    maxOpBytes,
    maxBatchBytes,
    wsHeartbeatMs,
    loginRateLimitMax,
    loginRateLimitWindowMs,
    authLockoutMaxAttempts,
    authLockoutDurationMs,
    totpEncryptionKey,
    oidc,
    smtp,
    aiPlacement,
    autoMigrate,
    desktopDirectAuth,
    projectCreation,
    blobDir,
    webDistDir,
    publicOrigin,
    uploadChunkBytes,
    maxUploadBytes,
  };
}

/**
 * Checks whether an HTTP/WebSocket Origin header is permitted.
 * - If `origin` is absent (e.g., non-browser CLI or same-origin tool without Origin), callers
 *   decide whether an Origin header is required (e.g., WebSocket upgrades from browsers send it).
 * - If `allowedOrigins` is non-empty, `origin` must match one of the configured origins.
 * - Otherwise, `origin` must match the request's `Host` header (same-origin).
 */
export function isOriginAllowed(
  originHeader: string | undefined,
  allowedOrigins: readonly string[],
  requestHost: string | undefined,
  options: { allowMissingOrigin?: boolean } = {},
): boolean {
  if (!originHeader) return Boolean(options.allowMissingOrigin);
  let parsed: URL;
  try {
    parsed = new URL(originHeader);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  const normalized = parsed.origin;
  if (allowedOrigins.length > 0) {
    return allowedOrigins.includes(normalized);
  }
  if (!requestHost) return false;
  return parsed.host.toLowerCase() === requestHost.toLowerCase();
}
