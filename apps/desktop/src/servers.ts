import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { writeAtomic } from './atomic';
import { listenForCode, SignInClosed } from './loopback';
import { isHostId, normalizeHostName, parseHostAddress, pinnedAddressOrigin, PinStore, type HostAddress } from './pins';
import { pkcePair } from './pkce';
import { normalizePolicyServerOrigin, type ManagedPolicy } from './policy';
import { probeAnswering, type ProbeResult } from './probe';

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
  /** The pins Chromium's certificate check reads. Filled by load(). */
  pins?: PinStore;
  /**
   * Requests to hosted servers: Electron's net.fetch, which uses that check. Node's fetch does
   * not, so without this they fail.
   */
  hostedFetch?: typeof fetch;
  probe?: typeof probeAnswering;
  listen?: typeof listenForCode;
  now?: () => number;
  deviceName?: string;
}

/** A workspace hosted on someone's computer, identified by its key and not by its address. */
export interface HostedServer {
  hostId: string;
  /** The one in use: one of `addresses`. */
  address: HostAddress;
  /** Each has answered with this key. */
  addresses: HostAddress[];
}

/** A HostedServer as servers.json holds it, with each address as `host:port`. */
interface StoredHostedServer {
  hostId: string;
  address: string;
  addresses: string[];
}

export type AddHostedResult =
  | { result: 'added'; origin: string; state: DesktopServersState }
  | { result: 'not-allowed' | 'address-in-use' | Exclude<ProbeResult, 'match'> };

interface StoredConfig {
  servers: string[];
  selectedOrigin: string | null;
  /** Left out when there are none, so files without hosted servers are as before. */
  hosted?: StoredHostedServer[];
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

const MAX_HOSTED = 32;
const MAX_ADDRESSES = 8;

const addressText = ({ host, port }: HostAddress) => `${host}:${port}`;
const originOf = (address: HostAddress) => pinnedAddressOrigin(addressText(address));

/** 1 to 8 valid addresses, without repeats; null when any of them is not one. */
function parseAddresses(value: unknown): HostAddress[] | null {
  if (!Array.isArray(value) || !value.length || value.length > MAX_ADDRESSES) return null;
  const parsed = value.map(parseHostAddress);
  if (parsed.some((a) => !a)) return null;
  return [...new Map((parsed as HostAddress[]).map((a) => [addressText(a), a])).values()];
}

/**
 * The `hosted` list of servers.json. An entry with anything wrong in it is left out whole, as is one
 * that repeats an earlier entry's key or address.
 */
export function parseHostedServers(value: unknown): HostedServer[] {
  const out: HostedServer[] = [];
  const ids = new Set<string>();
  const taken = new Set<string>();
  for (const item of Array.isArray(value) ? value.slice(0, MAX_HOSTED) : []) {
    if (!item || typeof item !== 'object') continue;
    const { hostId, address, addresses } = item as Record<string, unknown>;
    const list = parseAddresses(addresses);
    const current = parseHostAddress(address);
    const inUse = current && list?.find((a) => addressText(a) === addressText(current));
    if (!isHostId(hostId) || !list || !inUse) continue;
    if (ids.has(hostId) || list.some((a) => taken.has(addressText(a)))) continue;
    ids.add(hostId);
    for (const a of list) taken.add(addressText(a));
    out.push({ hostId, address: inUse, addresses: list });
  }
  return out;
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
  private readonly hostedFetch: typeof fetch | null;
  private readonly pins: PinStore;
  private readonly probe: typeof probeAnswering;
  private readonly listen: typeof listenForCode;
  private readonly now: () => number;
  private readonly deviceName: string;

  private userServers: string[] = [];
  /** As stored. activeHosted() is what may be used. */
  private hosted: HostedServer[] = [];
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
    this.hostedFetch = options.hostedFetch ?? null;
    this.pins = options.pins ?? new PinStore();
    this.probe = options.probe ?? probeAnswering;
    this.listen = options.listen ?? listenForCode;
    this.now = options.now ?? Date.now;
    this.deviceName = options.deviceName ?? os.hostname();
  }

  async load(): Promise<void> {
    await this.loadConfig();
    await this.loadTokens();
    this.reconcileWithPolicy();
    this.syncPins();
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
      this.hosted = parseHostedServers(parsed.hosted);
    } catch {
      this.userServers = [];
      this.hosted = [];
      this.selectedOrigin = null;
    }
  }

  private async saveConfig(): Promise<void> {
    await fs.mkdir(path.dirname(this.configFile), { recursive: true });
    const payload: StoredConfig = {
      servers: this.userServers,
      selectedOrigin: this.selectedOrigin,
    };
    if (this.hosted.length) {
      payload.hosted = this.hosted.map((h) => ({ hostId: h.hostId, address: addressText(h.address), addresses: h.addresses.map(addressText) }));
    }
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
    const hosted = this.activeHosted().map((h) => originOf(h.address));
    for (const origin of [...this.policy.presetServers, ...this.userServers, ...hosted]) {
      if (!isServerAllowedByPolicy(origin, this.policy)) continue;
      if (!seen.has(origin)) {
        seen.add(origin);
        out.push(origin);
      }
    }
    return out;
  }

  /** Host names of the https servers that are not hosted ones. Their certificate check stays Chromium's. */
  private ordinaryHosts(): Set<string> {
    const origins = [...this.policy.presetServers, ...this.userServers].filter(
      (o) => o.startsWith('https:') && isServerAllowedByPolicy(o, this.policy),
    );
    return new Set(origins.map((o) => normalizeHostName(new URL(o).hostname)));
  }

  /**
   * The hosted servers in use, with the addresses that are: those policy allows and no ordinary
   * server shares a host name with.
   */
  private activeHosted(): HostedServer[] {
    const ordinary = this.ordinaryHosts();
    return this.hosted.flatMap((server) => {
      const addresses = server.addresses.filter((a) => isServerAllowedByPolicy(originOf(a), this.policy) && !ordinary.has(a.host));
      if (!addresses.length) return [];
      const address = addresses.includes(server.address) ? server.address : addresses[0]!;
      return [{ hostId: server.hostId, address, addresses }];
    });
  }

  private syncPins(): void {
    this.pins.replace(this.activeHosted().map(({ hostId, addresses }) => ({ hostId, hosts: addresses.map((a) => a.host) })));
  }

  /** Whether `origin` is listed as a server that is not a hosted one. */
  private isOrdinary(origin: string): boolean {
    return this.policy.presetServers.includes(origin) || this.userServers.includes(origin);
  }

  /** Drops the sign-ins stored for these origins, leaving an ordinary server's alone. */
  private forgetSignIns(origins: readonly string[]): void {
    for (const origin of origins) {
      if (this.isOrdinary(origin)) continue;
      this.refreshTokens.delete(origin);
      this.accessTokens.delete(origin);
    }
  }

  /** How to reach `origin`: a hosted server's requests must pass Chromium's certificate check. */
  private fetchFor(origin: string): typeof fetch {
    if (this.isOrdinary(origin) || !this.hosted.some((h) => h.addresses.some((a) => originOf(a) === origin))) {
      return this.fetchImpl;
    }
    const hostedFetch = this.hostedFetch;
    return async (input, init) => {
      if (!hostedFetch) throw new Error('This server cannot be reached from here.');
      // As Node's fetch: no cookies. A hosted server never redirects, and a token must not follow one.
      return hostedFetch(input, { ...init, credentials: 'omit', redirect: 'error' });
    };
  }

  /** Origins currently permitted for CSP `connect-src` and renderer requests. */
  allowedOrigins(): string[] {
    // Every address of a hosted server, so that moving to another one needs no reload.
    const hosted = this.activeHosted().flatMap((h) => h.addresses.map(originOf));
    return [...new Set([...this.configuredOrigins(), ...hosted])];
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
    const url = new URL(origin);
    if (url.protocol === 'https:' && this.pins.pinsFor(url.hostname)) {
      // Listing a pinned name as an ordinary server would take its pin away.
      if (this.configuredOrigins().includes(origin)) return this.list();
      throw new Error('A workspace hosted on another computer uses this name. Remove it first.');
    }
    if (!this.policy.presetServers.includes(origin) && !this.userServers.includes(origin)) {
      this.userServers.push(origin);
      await this.saveConfig();
    }
    return this.list();
  }

  /**
   * Adds a workspace hosted on another computer, or replaces the addresses of one already known.
   * Only addresses where its key answers now are stored and pinned, and only then may Chromium
   * contact them. The arguments come from an invite link the person accepted, or from this
   * computer's own host: never from the network.
   */
  async addHostedServer(input: { hostId: string; addresses: readonly string[] }): Promise<AddHostedResult> {
    const { hostId } = input;
    const given = parseAddresses(input.addresses);
    if (!isHostId(hostId) || !given) throw new Error('That is not a hosted server.');
    const allowed = given.filter((a) => isServerAllowedByPolicy(originOf(a), this.policy));
    if (!allowed.length) return { result: 'not-allowed' };
    const others = () => this.hosted.filter((h) => h.hostId !== hostId);
    /** Without the addresses another server, hosted or not, already has. */
    const free = (list: readonly HostAddress[]) => {
      const ordinary = this.ordinaryHosts();
      const taken = new Set(others().flatMap((h) => h.addresses.map(addressText)));
      return list.filter((a) => !taken.has(addressText(a)) && !ordinary.has(a.host));
    };
    const candidates = free(allowed);
    if (!candidates.length) return { result: 'address-in-use' };
    const found = await this.probe(candidates, hostId);
    if (found.result !== 'match') return { result: found.result };

    // A pin has no port: a name shared with another hosted server would accept this key at that
    // server's address too. It is shared only while that server still answers on the name, as two
    // workspaces hosted on one computer do.
    const claimed = new Set(found.addresses.map((a) => a.host));
    const confirmed = new Set<string>();
    await Promise.all(
      others().map(async (other) => {
        const there = other.addresses.filter((a) => claimed.has(a.host) && isServerAllowedByPolicy(originOf(a), this.policy));
        const answer = await this.probe(there, other.hostId);
        if (answer.result === 'match') for (const a of answer.addresses) confirmed.add(`${other.hostId} ${a.host}`);
      }),
    );
    // Looked at again: the list may have changed while the addresses were tried.
    const addresses = free(found.addresses).filter((a) =>
      others().every((h) => confirmed.has(`${h.hostId} ${a.host}`) || !h.addresses.some((b) => b.host === a.host)),
    );
    const previous = this.hosted.find((h) => h.hostId === hostId);
    const address = addresses.find((a) => previous && originOf(a) === originOf(previous.address)) ?? addresses[0];
    if (!address) return { result: 'address-in-use' };
    if (others().length >= MAX_HOSTED) {
      throw new Error('There are too many hosted workspaces. Remove one first.');
    }

    const entry: HostedServer = { hostId, address, addresses };
    this.hosted = [...others(), entry];
    const origin = originOf(address);
    const oldOrigins = previous?.addresses.map(originOf) ?? [];
    const selected = this.selectedOrigin;
    const moved = selected !== null && oldOrigins.includes(selected) && !this.isOrdinary(selected);
    if (moved) this.selectedOrigin = origin;
    // A sign-in stored for one of these origins was made with another server, unless it is this one's own.
    const own = previous && originOf(previous.address) === origin ? origin : null;
    this.forgetSignIns([...addresses.map(originOf), ...oldOrigins].filter((o) => o !== own));
    this.syncPins();
    try {
      await this.saveTokens();
      await this.saveConfig();
    } catch (err) {
      // Only this entry goes back: others may have been added or removed meanwhile.
      if (this.hosted.includes(entry)) {
        this.hosted = [...others(), ...(previous ? [previous] : [])];
        if (moved && this.selectedOrigin === origin) this.selectedOrigin = selected;
        this.syncPins();
      }
      throw err;
    }
    return { result: 'added', origin, state: this.list() };
  }

  async remove(rawOrigin: string): Promise<DesktopServersState> {
    const origin = normalizeServerOrigin(rawOrigin);
    if (this.policy.presetServers.includes(origin)) {
      throw new Error('This server is configured by your organisation and cannot be removed.');
    }
    await this.signOut(origin).catch(() => undefined);
    this.userServers = this.userServers.filter((item) => item !== origin);
    const gone = new Set(this.activeHosted().filter((h) => originOf(h.address) === origin).map((h) => h.hostId));
    this.forgetSignIns(this.hosted.filter((h) => gone.has(h.hostId)).flatMap((h) => h.addresses.map(originOf)));
    this.hosted = this.hosted.filter((h) => !gone.has(h.hostId));
    this.syncPins();
    if (gone.size) await this.saveTokens().catch(() => undefined);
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
      const res = await this.fetchFor(origin)(tokenUrl, {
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
      res = await this.fetchFor(origin)(refreshUrl, {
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
    // Chosen now: remove() forgets a hosted server while this waits.
    const send = this.fetchFor(origin);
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
      await send(logoutUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(stored ? { refresh_token: stored.refreshToken } : {}),
      });
    } catch {
      // Best-effort revocation; local tokens are already cleared.
    }
  }
}
