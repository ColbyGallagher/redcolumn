import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { writeAtomic } from './atomic';
import { listenForCode, SignInClosed } from './loopback';
import { pkcePair } from './pkce';
import { normalizePolicyServerOrigin, type ManagedPolicy } from './policy';

export interface DesktopServerUser {
  id: string;
  email: string;
  name: string;
  role: 'user' | 'admin';
  isAdmin: boolean;
}

export interface DesktopServerInfo {
  origin: string;
  preset: boolean;
  signedIn: boolean;
  user: DesktopServerUser | null;
}

export interface DesktopServersState {
  servers: DesktopServerInfo[];
  selectedOrigin: string | null;
  managed: {
    allowedServers: string[] | null;
    presetServers: string[];
    canAdd: boolean;
  };
}

export interface DesktopAccessTokenResult {
  accessToken: string;
  expiresAt: number;
  user: DesktopServerUser;
}

export interface TokenCipher {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

export interface DesktopServersOptions {
  dir: string;
  policy: Pick<ManagedPolicy, 'presetServers' | 'allowedServers'>;
  cipher: TokenCipher;
  openExternal: (url: string) => Promise<void>;
  fetchImpl?: typeof fetch;
  listen?: typeof listenForCode;
  now?: () => number;
  deviceName?: string;
}

interface StoredConfig {
  servers: string[];
  selectedOrigin: string | null;
}

interface StoredRefreshEntry {
  refreshToken: string;
  user: DesktopServerUser;
}

interface CachedAccess {
  accessToken: string;
  expiresAt: number;
  user: DesktopServerUser;
}

const ENC_PREFIX = Buffer.from('enc:');
/** Refresh proactively when less than 60 seconds remain on the 15-minute access token. */
const ACCESS_REFRESH_LEEWAY_MS = 60_000;

/**
 * Normalizes a user-entered review server URL to its canonical origin.
 * Allows `https:` for any host and `http:` only for loopback (`localhost`, `127.0.0.1`, `[::1]`).
 * Throws an Error with a clear message if invalid.
 */
export function normalizeServerOrigin(raw: string): string {
  const origin = normalizePolicyServerOrigin(raw);
  if (!origin) {
    throw new Error('Enter a valid https:// server origin (or http://localhost / http://127.0.0.1 for local development) with no path or query.');
  }
  return origin;
}

/** Whether `origin` is permitted under the computer's managed policy. */
export function isServerAllowedByPolicy(
  origin: string,
  policy: Pick<ManagedPolicy, 'allowedServers'>,
): boolean {
  if (policy.allowedServers === null) return true;
  return policy.allowedServers.includes(origin);
}

function isServerUser(value: unknown): value is DesktopServerUser {
  if (!value || typeof value !== 'object') return false;
  const u = value as Record<string, unknown>;
  return (
    typeof u.id === 'string' &&
    u.id.length > 0 &&
    typeof u.email === 'string' &&
    typeof u.name === 'string' &&
    (u.role === 'user' || u.role === 'admin') &&
    typeof u.isAdmin === 'boolean'
  );
}

/**
 * Manages configured redcolumn review servers, system-browser PKCE sign-in,
 * encrypted refresh token storage (`safeStorage`), and in-memory 15-minute access tokens.
 * Refresh tokens never leave the main process.
 */
export class DesktopServers {
  private readonly configFile: string;
  private readonly tokensFile: string;
  private readonly policy: Pick<ManagedPolicy, 'presetServers' | 'allowedServers'>;
  private readonly cipher: TokenCipher;
  private readonly openExternal: (url: string) => Promise<void>;
  private readonly fetchImpl: typeof fetch;
  private readonly listen: typeof listenForCode;
  private readonly now: () => number;
  private readonly deviceName: string;

  private userServers: string[] = [];
  private selectedOrigin: string | null = null;
  /** Refresh tokens by server origin. Kept in main process only; persisted encrypted via safeStorage. */
  private refreshTokens = new Map<string, StoredRefreshEntry>();
  /** Short-lived access tokens by server origin. Kept in memory only. */
  private accessTokens = new Map<string, CachedAccess>();
  /** Deduplicates concurrent refresh requests per origin so rotation never races itself. */
  private refreshing = new Map<string, Promise<DesktopAccessTokenResult | null>>();
  private activeFlow: { close: (reason?: Error) => void } | null = null;

  constructor(options: DesktopServersOptions) {
    this.configFile = path.join(options.dir, 'servers.json');
    this.tokensFile = path.join(options.dir, 'server-tokens.bin');
    this.policy = options.policy;
    this.cipher = options.cipher;
    this.openExternal = options.openExternal;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.listen = options.listen ?? listenForCode;
    this.now = options.now ?? Date.now;
    this.deviceName = options.deviceName ?? os.hostname();
  }

  async load(): Promise<void> {
    await this.loadConfig();
    await this.loadTokens();
    this.reconcileWithPolicy();
  }

  private async loadConfig(): Promise<void> {
    try {
      const raw = await fs.readFile(this.configFile, 'utf8');
      const parsed = JSON.parse(raw) as Partial<StoredConfig>;
      const list = Array.isArray(parsed.servers) ? parsed.servers : [];
      const seen = new Set<string>();
      this.userServers = [];
      for (const item of list) {
        const origin = normalizePolicyServerOrigin(item);
        if (origin && !seen.has(origin)) {
          seen.add(origin);
          this.userServers.push(origin);
        }
      }
      const sel = normalizePolicyServerOrigin(parsed.selectedOrigin);
      this.selectedOrigin = sel;
    } catch {
      this.userServers = [];
      this.selectedOrigin = null;
    }
  }

  private async saveConfig(): Promise<void> {
    await fs.mkdir(path.dirname(this.configFile), { recursive: true });
    const payload: StoredConfig = {
      servers: this.userServers,
      selectedOrigin: this.selectedOrigin,
    };
    await writeAtomic(this.configFile, JSON.stringify(payload, null, 2), { mode: 0o600 });
  }

  private async loadTokens(): Promise<void> {
    this.refreshTokens.clear();
    if (!this.cipher.isEncryptionAvailable()) return;
    try {
      const raw = await fs.readFile(this.tokensFile);
      if (raw.length <= ENC_PREFIX.length || !raw.subarray(0, ENC_PREFIX.length).equals(ENC_PREFIX)) {
        return;
      }
      const plain = this.cipher.decryptString(raw.subarray(ENC_PREFIX.length));
      const parsed = JSON.parse(plain) as Record<string, unknown>;
      if (!parsed || typeof parsed !== 'object') return;
      for (const [origin, entry] of Object.entries(parsed)) {
        const normalized = normalizePolicyServerOrigin(origin);
        if (!normalized || !entry || typeof entry !== 'object') continue;
        const rec = entry as Record<string, unknown>;
        if (typeof rec.refreshToken === 'string' && rec.refreshToken.length > 0 && isServerUser(rec.user)) {
          this.refreshTokens.set(normalized, { refreshToken: rec.refreshToken, user: rec.user });
        }
      }
    } catch {
      this.refreshTokens.clear();
    }
  }

  private async saveTokens(): Promise<void> {
    if (!this.cipher.isEncryptionAvailable()) {
      // Never write unencrypted refresh tokens to disk.
      return;
    }
    await fs.mkdir(path.dirname(this.tokensFile), { recursive: true });
    const obj: Record<string, StoredRefreshEntry> = {};
    for (const [origin, entry] of this.refreshTokens) {
      obj[origin] = entry;
    }
    const encrypted = Buffer.concat([ENC_PREFIX, this.cipher.encryptString(JSON.stringify(obj))]);
    await writeAtomic(this.tokensFile, encrypted, { mode: 0o600 });
  }

  private reconcileWithPolicy(): void {
    this.userServers = this.userServers.filter((origin) => isServerAllowedByPolicy(origin, this.policy));
    for (const origin of [...this.refreshTokens.keys()]) {
      if (!isServerAllowedByPolicy(origin, this.policy)) {
        this.refreshTokens.delete(origin);
        this.accessTokens.delete(origin);
      }
    }
    const configured = new Set(this.configuredOrigins());
    if (this.selectedOrigin && !configured.has(this.selectedOrigin)) {
      this.selectedOrigin = null;
    }
  }

  private configuredOrigins(): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const origin of [...this.policy.presetServers, ...this.userServers]) {
      if (!isServerAllowedByPolicy(origin, this.policy)) continue;
      if (!seen.has(origin)) {
        seen.add(origin);
        out.push(origin);
      }
    }
    return out;
  }

  /** Origins currently permitted for CSP `connect-src` and renderer requests. */
  allowedOrigins(): string[] {
    return this.configuredOrigins();
  }

  list(): DesktopServersState {
    const presetSet = new Set(this.policy.presetServers);
    const origins = this.configuredOrigins();
    const servers: DesktopServerInfo[] = origins.map((origin) => {
      const cached = this.accessTokens.get(origin);
      const stored = this.refreshTokens.get(origin);
      const user = cached?.user ?? stored?.user ?? null;
      return {
        origin,
        preset: presetSet.has(origin),
        signedIn: stored !== undefined || cached !== undefined,
        user,
      };
    });
    const canAdd =
      this.policy.allowedServers === null ||
      this.policy.allowedServers.some((origin) => !origins.includes(origin));
    return {
      servers,
      selectedOrigin: this.selectedOrigin,
      managed: {
        allowedServers: this.policy.allowedServers ? [...this.policy.allowedServers] : null,
        presetServers: [...this.policy.presetServers],
        canAdd,
      },
    };
  }

  async add(rawOrigin: string): Promise<DesktopServersState> {
    const origin = normalizeServerOrigin(rawOrigin);
    if (!isServerAllowedByPolicy(origin, this.policy)) {
      throw new Error('This server is not allowed by your organisation.');
    }
    if (!this.policy.presetServers.includes(origin) && !this.userServers.includes(origin)) {
      this.userServers.push(origin);
      await this.saveConfig();
    }
    return this.list();
  }

  async remove(rawOrigin: string): Promise<DesktopServersState> {
    const origin = normalizeServerOrigin(rawOrigin);
    if (this.policy.presetServers.includes(origin)) {
      throw new Error('This server is configured by your organisation and cannot be removed.');
    }
    await this.signOut(origin).catch(() => undefined);
    this.userServers = this.userServers.filter((item) => item !== origin);
    if (this.selectedOrigin === origin) {
      this.selectedOrigin = null;
    }
    await this.saveConfig();
    return this.list();
  }

  async select(rawOrigin: string | null): Promise<DesktopServersState> {
    if (rawOrigin === null || rawOrigin === '') {
      this.selectedOrigin = null;
      await this.saveConfig();
      return this.list();
    }
    const origin = normalizeServerOrigin(rawOrigin);
    if (!isServerAllowedByPolicy(origin, this.policy)) {
      throw new Error('This server is not allowed by your organisation.');
    }
    if (!this.configuredOrigins().includes(origin)) {
      throw new Error('Add this server before connecting to it.');
    }
    this.selectedOrigin = origin;
    await this.saveConfig();
    return this.list();
  }

  /**
   * Runs system-browser PKCE sign-in against `rawOrigin`, exchanges the single-use code,
   * stores the refresh token encrypted via `safeStorage`, and caches the 15-minute access token in memory.
   */
  async signIn(rawOrigin: string): Promise<{ origin: string; user: DesktopServerUser }> {
    const origin = normalizeServerOrigin(rawOrigin);
    if (!isServerAllowedByPolicy(origin, this.policy)) {
      throw new Error('This server is not allowed by your organisation.');
    }
    if (!this.configuredOrigins().includes(origin)) {
      throw new Error('Add this server before signing in.');
    }

    this.activeFlow?.close(new SignInClosed());
    const state = randomBytes(16).toString('base64url');
    const { verifier, challenge } = pkcePair();
    const loop = await this.listen(state);
    const flow = { close: loop.close };
    this.activeFlow = flow;

    try {
      const authUrl = new URL('/auth/desktop/authorize', origin);
      authUrl.searchParams.set('redirect_uri', loop.redirectUri);
      authUrl.searchParams.set('code_challenge', challenge);
      authUrl.searchParams.set('code_challenge_method', 'S256');
      authUrl.searchParams.set('state', state);
      await this.openExternal(authUrl.href);

      const code = await loop.code;
      const tokenUrl = new URL('/api/auth/desktop/token', origin).href;
      const res = await this.fetchImpl(tokenUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({
          code,
          code_verifier: verifier,
          redirect_uri: loop.redirectUri,
          device_name: this.deviceName,
        }),
      });

      const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (!res.ok || !body) {
        const errCode = typeof body?.error === 'string' ? body.error : `http_${res.status}`;
        throw new Error(`Sign-in failed (${errCode}).`);
      }

      const accessToken = typeof body.access_token === 'string' ? body.access_token : '';
      const refreshToken = typeof body.refresh_token === 'string' ? body.refresh_token : '';
      const expiresIn = typeof body.expires_in === 'number' && body.expires_in > 0 ? body.expires_in : 900;
      const user = body.user;
      if (!accessToken || !refreshToken || !isServerUser(user)) {
        throw new Error('The server returned an invalid sign-in response.');
      }

      const expiresAt = this.now() + expiresIn * 1000;
      this.refreshTokens.set(origin, { refreshToken, user });
      this.accessTokens.set(origin, { accessToken, expiresAt, user });
      await this.saveTokens();

      return { origin, user };
    } finally {
      loop.close();
      if (this.activeFlow === flow) this.activeFlow = null;
    }
  }

  /**
   * Returns a valid short-lived Bearer access token for `rawOrigin`, transparently refreshing
   * via the stored refresh token when expired or when `forceRefresh` is true.
   * Returns `null` when signed out or when the refresh token is no longer valid.
   */
  async getAccessToken(
    rawOrigin: string,
    options: { forceRefresh?: boolean } = {},
  ): Promise<DesktopAccessTokenResult | null> {
    const origin = normalizeServerOrigin(rawOrigin);
    if (!isServerAllowedByPolicy(origin, this.policy)) return null;
    if (!this.configuredOrigins().includes(origin)) return null;

    if (!options.forceRefresh) {
      const cached = this.accessTokens.get(origin);
      if (cached && cached.expiresAt > this.now() + ACCESS_REFRESH_LEEWAY_MS) {
        return { accessToken: cached.accessToken, expiresAt: cached.expiresAt, user: cached.user };
      }
    }

    const existing = this.refreshing.get(origin);
    if (existing) return existing;

    const job = this.refreshAccessToken(origin).finally(() => {
      if (this.refreshing.get(origin) === job) this.refreshing.delete(origin);
    });
    this.refreshing.set(origin, job);
    return job;
  }

  private async refreshAccessToken(origin: string): Promise<DesktopAccessTokenResult | null> {
    const stored = this.refreshTokens.get(origin);
    if (!stored) {
      this.accessTokens.delete(origin);
      return null;
    }

    const refreshUrl = new URL('/api/auth/desktop/refresh', origin).href;
    let res: Response;
    try {
      res = await this.fetchImpl(refreshUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({ refresh_token: stored.refreshToken }),
      });
    } catch {
      // Network/server unreachable: keep refresh token so we can retry when back online.
      return null;
    }

    if (res.status === 401 || res.status === 400 || res.status === 403) {
      if (this.refreshTokens.get(origin)?.refreshToken === stored.refreshToken) {
        this.refreshTokens.delete(origin);
        this.accessTokens.delete(origin);
        await this.saveTokens().catch(() => undefined);
      }
      return null;
    }

    if (!res.ok) {
      return null;
    }

    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) return null;
    const accessToken = typeof body.access_token === 'string' ? body.access_token : '';
    const nextRefresh = typeof body.refresh_token === 'string' ? body.refresh_token : '';
    const expiresIn = typeof body.expires_in === 'number' && body.expires_in > 0 ? body.expires_in : 900;
    const user = isServerUser(body.user) ? body.user : stored.user;
    if (!accessToken || !nextRefresh) return null;

    // Guard against a concurrent signOut() or fresh signIn() while the refresh was in flight.
    if (this.refreshTokens.get(origin)?.refreshToken !== stored.refreshToken) {
      return null;
    }

    const expiresAt = this.now() + expiresIn * 1000;
    this.refreshTokens.set(origin, { refreshToken: nextRefresh, user });
    this.accessTokens.set(origin, { accessToken, expiresAt, user });
    await this.saveTokens();

    return { accessToken, expiresAt, user };
  }

  async signOut(rawOrigin: string): Promise<void> {
    const origin = normalizeServerOrigin(rawOrigin);
    const stored = this.refreshTokens.get(origin);
    const cached = this.accessTokens.get(origin);
    this.refreshTokens.delete(origin);
    this.accessTokens.delete(origin);
    await this.saveTokens().catch(() => undefined);

    if (!stored && !cached) return;
    const logoutUrl = new URL('/api/auth/desktop/logout', origin).href;
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json',
    };
    if (cached?.accessToken) {
      headers.authorization = `Bearer ${cached.accessToken}`;
    }
    try {
      await this.fetchImpl(logoutUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(stored ? { refresh_token: stored.refreshToken } : {}),
      });
    } catch {
      // Best-effort revocation; local tokens are already cleared.
    }
  }
}
