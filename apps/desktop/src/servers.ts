import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readAnswer } from './answer';
import { writeAtomic } from './atomic';
import { sendDirect, type DirectSignInResult, type DirectTokens } from './directSignIn';
import { parseHostBlock, shownHostName } from './hostBlock';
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
  /** Set for a hosted server: what stays the same when its address, and so `origin`, changes. */
  hostId: string | null;
  /** What a hosted server's computer calls itself. Its own words: shown, and nothing more. */
  name: string | null;
  preset: boolean;
  signedIn: boolean;
  user: DesktopServerUser | null;
  /** The pages were loaded before it was added, so they may not connect to it yet. */
  needsReload: boolean;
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
  refreshTimeoutMs?: number;
}

/** A workspace hosted on someone's computer, identified by its key and not by its address. */
export interface HostedServer {
  hostId: string;
  /** The one in use: one of `addresses`. */
  address: HostAddress;
  /** Each has answered with this key. */
  addresses: HostAddress[];
  /** From its /config.json. */
  name?: string;
}

/** A HostedServer as servers.json holds it, with each address as `host:port`. */
interface StoredHostedServer {
  hostId: string;
  address: string;
  addresses: string[];
  name?: string;
}

export type HostedRefusal = 'not-allowed' | 'address-in-use' | 'full' | Exclude<ProbeResult, 'match'>;

export type AddHostedResult = { result: 'added'; origin: string; state: DesktopServersState } | { result: HostedRefusal };

export interface HostedInput {
  hostId: string;
  addresses: readonly string[];
  /** What this computer's own host calls it. An invite says none. */
  name?: string;
}

/**
 * A hosted server that has shown its key and is pinned but not stored, for an invite that may yet be
 * cancelled. One of `keep` or `discard` ends it.
 */
export interface HostedTrial {
  hostId: string;
  /** Whether this server was stored already. */
  known: boolean;
  /** Sends to the server, through the certificate check. */
  send(path: string, init?: RequestInit): Promise<Response>;
  /**
   * For a server stored already whose address did not answer: moves it to one that did, before
   * anything is asked of it by its key.
   */
  adopt(): Promise<void>;
  /**
   * Stores the server, selects it, and keeps the sign-in made on it, if one was. All or nothing:
   * when that cannot be saved it throws, the trial stands, and it may be called again.
   */
  keep(input: { name: string | null; tokens?: DirectTokens & { user: DesktopServerUser } }): Promise<{ origin: string }>;
  discard(): void;
}

/** How long a hosted server is given for its /config.json. */
const CONFIG_MS = 10_000;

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

/** No longer than the server reads (desktopDirectAuth.ts). */
const MAX_EMAIL = 320;
const MAX_PASSWORD = 16 * 1024;
const MAX_CHALLENGE = 128;
const MAX_CODE = 64;

/** How long ending a session that was not kept is tried for. Nothing waits for it. */
const END_SESSION_MS = 10_000;

/** The browser sign-in's failure when the token file cannot be written. The page words it (connect/desktopServer.ts). */
const NOT_SAVED = 'sign-in-not-saved';

/** How long after the addresses were last tried before they are tried again. */
const PROBE_GAP_MS = 10_000;

/*
 * A sign-in and the selection are kept under a key: the origin, or for a hosted server
 * `host:<hostId>`, since its address changes. Versions before this read such a token entry as no
 * origin and leave it out.
 */
const HOST_KEY = 'host:';
const hostKey = (hostId: string) => `${HOST_KEY}${hostId}`;
const hostIdIn = (key: string) => (key.startsWith(HOST_KEY) && isHostId(key.slice(HOST_KEY.length)) ? key.slice(HOST_KEY.length) : null);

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
 * that repeats an earlier entry's key or host name (see `addHostedServer`).
 */
export function parseHostedServers(value: unknown): HostedServer[] {
  const out: HostedServer[] = [];
  const ids = new Set<string>();
  const taken = new Set<string>();
  for (const item of Array.isArray(value) ? value.slice(0, MAX_HOSTED) : []) {
    if (!item || typeof item !== 'object') continue;
    const { hostId, address, addresses, name } = item as Record<string, unknown>;
    const list = parseAddresses(addresses);
    const current = parseHostAddress(address);
    const inUse = current && list?.find((a) => addressText(a) === addressText(current));
    if (!isHostId(hostId) || !list || !inUse) continue;
    if (ids.has(hostId) || list.some((a) => taken.has(a.host))) continue;
    ids.add(hostId);
    for (const a of list) taken.add(a.host);
    const shown = shownHostName(name);
    out.push({ hostId, address: inUse, addresses: list, ...(shown ? { name: shown } : {}) });
  }
  return out;
}

/** How long a refresh, or telling the server of a sign-out, is given before it counts as unanswered. */
const REFRESH_TIMEOUT_MS = 30_000;
/** What a redcolumn server answers when the refresh token is no longer good. */
const REFUSALS = new Set(['invalid_grant', 'token_reused']);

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
  private readonly refreshTimeoutMs: number;

  private userServers: string[] = [];
  /** As stored. activeHosted() is what may be used. */
  private hosted: HostedServer[] = [];
  /** The key of the selected server. servers.json holds its origin, as before. */
  private selected: string | null = null;
  /** Refresh tokens by server key. Kept in main process only; persisted encrypted via safeStorage. */
  private refreshTokens = new Map<string, StoredRefreshEntry>();
  /** Short-lived access tokens by server key. Kept in memory only. */
  private accessTokens = new Map<string, CachedAccess>();
  /** Deduplicates concurrent refresh requests per server so rotation never races itself. */
  private refreshing = new Map<string, Promise<DesktopAccessTokenResult | null>>();
  /** The search for a hosted server's address under way, and when the last one ended, by key. */
  private locating = new Map<string, Promise<void>>();
  private locatedAt = new Map<string, number>();
  /** The server this app runs itself, at the one address it is reached at (setOwnHost). */
  private own: { hostId: string; origin: string } | null = null;
  /** Hosted servers pinned for now but not stored (tryHosted). */
  private trials = new Set<HostedServer>();
  /** Every address a hosted server was reached at since the start: a window may still be on one. */
  private used = new Set<string>();
  /** The origins every page loaded so far may connect to (allowedOrigins). */
  private served: Set<string> | null = null;
  private activeFlow: { close: (reason?: Error) => void } | null = null;
  /** Counts, by key, each sign-in kept and each sign-out: a direct sign-in begun before the last one keeps nothing. */
  private signInTurns = new Map<string, number>();
  /** Settles when every write of the token file asked for so far is over. */
  private saving: Promise<unknown> = Promise.resolve();
  /** How many of them succeeded. */
  private saved = 0;
  /** Refresh tokens that could not be saved, whose sessions have been ended: never to be put back. */
  private readonly unsaved = new Set<string>();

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
    this.refreshTimeoutMs = options.refreshTimeoutMs ?? REFRESH_TIMEOUT_MS;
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
      this.hosted = parseHostedServers(parsed.hosted);
      this.selected = sel && this.keyFor(sel);
    } catch {
      this.userServers = [];
      this.hosted = [];
      this.selected = null;
    }
  }

  private async saveConfig(): Promise<void> {
    await fs.mkdir(path.dirname(this.configFile), { recursive: true });
    const payload: StoredConfig = {
      servers: this.userServers,
      selectedOrigin: this.selected && this.originFor(this.selected),
    };
    if (this.hosted.length) {
      payload.hosted = this.hosted.map((h) => ({
        hostId: h.hostId,
        address: addressText(h.address),
        addresses: h.addresses.map(addressText),
        ...(h.name ? { name: h.name } : {}),
      }));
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
      for (const [name, entry] of Object.entries(parsed)) {
        const key = hostIdIn(name) ? name : normalizePolicyServerOrigin(name);
        if (!key || !entry || typeof entry !== 'object') continue;
        const rec = entry as Record<string, unknown>;
        if (typeof rec.refreshToken === 'string' && rec.refreshToken.length > 0 && isServerUser(rec.user)) {
          this.refreshTokens.set(key, { refreshToken: rec.refreshToken, user: rec.user });
        }
      }
    } catch {
      this.refreshTokens.clear();
    }
  }

  /**
   * Writes the token file after the writes asked for before, so an older one cannot land after a
   * newer one. What is written is what is held when its turn comes. `failed` runs before the next
   * one starts, so that one does not write what is about to be taken back.
   */
  private saveTokens(failed?: () => void): Promise<void> {
    const write = this.saving
      .then(() => this.writeTokens())
      .then(
        () => void this.saved++,
        (err: unknown) => {
          failed?.();
          throw err;
        },
      );
    this.saving = write.catch(() => undefined);
    return write;
  }

  private async writeTokens(): Promise<void> {
    if (!this.cipher.isEncryptionAvailable()) {
      // Never write unencrypted refresh tokens to disk.
      return;
    }
    await fs.mkdir(path.dirname(this.tokensFile), { recursive: true });
    const obj: Record<string, StoredRefreshEntry> = {};
    for (const [key, entry] of this.refreshTokens) {
      obj[key] = entry;
    }
    const encrypted = Buffer.concat([ENC_PREFIX, this.cipher.encryptString(JSON.stringify(obj))]);
    await writeAtomic(this.tokensFile, encrypted, { mode: 0o600 });
  }

  private reconcileWithPolicy(): void {
    this.userServers = this.userServers.filter((origin) => isServerAllowedByPolicy(origin, this.policy));
    for (const key of [...this.refreshTokens.keys()]) {
      if (!this.keyAllowed(key)) {
        this.refreshTokens.delete(key);
        this.accessTokens.delete(key);
      }
    }
    if (this.selected && !this.originFor(this.selected)) {
      this.selected = null;
    }
  }

  /**
   * Names the server this app runs itself, which a managed list of servers never keeps it from: that
   * key at that loopback address, and nothing else. Only the main process calls this, with what the
   * host controller says; nothing a page, a link or a server says does.
   */
  setOwnHost({ hostId, addresses }: HostedInput): void {
    const address = parseAddresses(addresses)?.[0];
    this.own = isHostId(hostId) && address?.host === '127.0.0.1' ? { hostId, origin: originOf(address) } : null;
    this.syncPins();
  }

  private allowsHosted(hostId: string, address: HostAddress): boolean {
    const origin = originOf(address);
    return (this.own?.hostId === hostId && this.own.origin === origin) || isServerAllowedByPolicy(origin, this.policy);
  }

  private keyAllowed(key: string): boolean {
    const hostId = hostIdIn(key);
    if (!hostId) return isServerAllowedByPolicy(key, this.policy);
    if (this.policy.allowedServers === null) return true;
    return !!this.hosted.find((h) => h.hostId === hostId)?.addresses.some((a) => this.allowsHosted(hostId, a));
  }

  /**
   * The key of the server a page names, or null. An ordinary server is named by its origin, and a
   * hosted one only by `host:<hostId>`: an address it was at may be another computer's by now.
   */
  private keyNamed(name: string): string | null {
    if (hostIdIn(name)) return name;
    const origin = normalizeServerOrigin(name);
    return this.keyFor(origin) === origin ? origin : null;
  }

  /** What is kept for the server now listed at `origin` is kept under. */
  private keyFor(origin: string): string {
    if (this.isOrdinary(origin)) return origin;
    const server = this.hosted.find((h) => h.addresses.some((a) => originOf(a) === origin));
    return server ? hostKey(server.hostId) : origin;
  }

  /** Where the server with this key is reached now, or null when it is not one in use. */
  private originFor(key: string): string | null {
    const hostId = hostIdIn(key);
    if (!hostId) return this.configuredOrigins().includes(key) ? key : null;
    const server = this.activeHosted().find((h) => h.hostId === hostId);
    if (!server) return null;
    this.used.add(addressText(server.address));
    return originOf(server.address);
  }

  private configuredOrigins(): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    const hosted = this.activeHosted().map((h) => originOf(h.address));
    // A hosted server's addresses are already only those allowed (activeHosted).
    const ordinary = [...this.policy.presetServers, ...this.userServers].filter((o) => isServerAllowedByPolicy(o, this.policy));
    for (const origin of [...ordinary, ...hosted]) {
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
      const addresses = server.addresses.filter((a) => this.allowsHosted(server.hostId, a) && !ordinary.has(a.host));
      if (!addresses.length) return [];
      const address = addresses.includes(server.address) ? server.address : addresses[0]!;
      return [{ ...server, address, addresses }];
    });
  }

  private syncPins(): void {
    const all = [...this.activeHosted(), ...this.trials];
    this.pins.replace(all.map(({ hostId, addresses }) => ({ hostId, hosts: addresses.map((a) => a.host) })));
  }

  /** Whether `origin` is listed as a server that is not a hosted one. */
  private isOrdinary(origin: string): boolean {
    return this.policy.presetServers.includes(origin) || this.userServers.includes(origin);
  }

  /** How to reach `origin`: a hosted server's requests must pass Chromium's certificate check. */
  private fetchFor(origin: string): typeof fetch {
    const hosted = [...this.hosted, ...this.trials];
    if (this.isOrdinary(origin) || !hosted.some((h) => h.addresses.some((a) => originOf(a) === origin))) {
      return this.fetchImpl;
    }
    const hostedFetch = this.hostedFetch;
    return async (input, init) => {
      if (!hostedFetch) throw new Error('This server cannot be reached from here.');
      // As Node's fetch: no cookies. A hosted server never redirects, and a token must not follow one.
      return hostedFetch(input, { ...init, credentials: 'omit', redirect: 'error' });
    };
  }

  /** Whether every page loaded so far may connect to `origin`: if not, they need a reload first. */
  mayConnect(origin: string): boolean {
    return this.served?.has(origin) ?? false;
  }

  /** Every page is about to be loaded again, so what the old ones could connect to no longer counts. */
  pagesReloading(): void {
    this.served = null;
  }

  /** Ends on the server a sign-in made on a trial that is not being kept. Best effort. */
  async endTrialSession(trial: HostedTrial, refreshToken: string): Promise<void> {
    await trial
      .send('/api/auth/desktop/logout', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ refresh_token: refreshToken }),
        signal: AbortSignal.timeout(END_SESSION_MS),
      })
      .then(() => undefined, () => undefined);
  }

  /** Origins currently permitted for CSP `connect-src` and renderer requests. */
  allowedOrigins(): string[] {
    // Every address of a hosted server, so that moving to another one needs no reload.
    const hosted = this.activeHosted().flatMap((h) => h.addresses.map(originOf));
    const origins = [...new Set([...this.configuredOrigins(), ...hosted])];
    // Asked for by each page as it loads.
    const before = this.served;
    this.served = new Set(before ? origins.filter((o) => before.has(o)) : origins);
    return origins;
  }

  list(): DesktopServersState {
    const presetSet = new Set(this.policy.presetServers);
    const origins = this.configuredOrigins();
    const servers: DesktopServerInfo[] = origins.map((origin) => {
      const key = this.keyFor(origin);
      const cached = this.accessTokens.get(key);
      const stored = this.refreshTokens.get(key);
      const user = cached?.user ?? stored?.user ?? null;
      const hostId = hostIdIn(key);
      return {
        origin,
        hostId,
        name: (hostId && this.hosted.find((h) => h.hostId === hostId)?.name) || null,
        preset: presetSet.has(origin),
        signedIn: stored !== undefined || cached !== undefined,
        user,
        needsReload: this.served !== null && !this.served.has(origin),
      };
    });
    const canAdd =
      this.policy.allowedServers === null ||
      this.policy.allowedServers.some((origin) => !origins.includes(origin));
    return {
      servers,
      selectedOrigin: this.selected && this.originFor(this.selected),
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
   * contact them. Addresses already known are asked too, so one that still answers, which a window
   * may be using, is not dropped. The arguments come from an invite link the person accepted, or
   * from this computer's own host: never from the network.
   */
  async addHostedServer(input: HostedInput): Promise<AddHostedResult> {
    const found = await this.findHosted(input);
    if ('result' in found) return found;
    const origin = await this.storeHosted(found.entry);
    if (!origin) return { result: 'address-in-use' };
    return { result: 'added', origin, state: this.list() };
  }

  /** As addHostedServer, but storing nothing until it is kept. */
  async tryHosted(input: HostedInput): Promise<{ trial: HostedTrial } | { result: HostedRefusal }> {
    const found = await this.findHosted(input);
    if ('result' in found) return found;
    const { entry } = found;
    const { hostId } = entry;
    const known = this.hosted.some((h) => h.hostId === hostId);
    this.trials.add(entry);
    this.syncPins();
    const discard = () => {
      if (this.trials.delete(entry)) this.syncPins();
    };
    const send = (route: string, init?: RequestInit) => {
      // A stored server may have moved since, but its address is used only if it has just answered.
      const current = this.originFor(hostKey(hostId));
      const origin = current && entry.addresses.some((a) => originOf(a) === current) ? current : originOf(entry.address);
      return this.fetchFor(origin)(new URL(route, origin).href, init);
    };
    return {
      trial: {
        hostId,
        known,
        send,
        discard,
        adopt: async () => {
          if (this.hosted.some((h) => h.hostId === hostId)) await this.storeHosted(this.withAnswered(entry));
        },
        keep: async ({ name, tokens }) => {
          const key = hostKey(hostId);
          const known = this.hosted.some((h) => h.hostId === hostId);
          // A sign-out, or a removal, from here on ends this sign-in too.
          const turn = this.signInTurns.get(key);
          // Looked at again: another may have been added, with one of these names, since.
          const origin = await this.storeHosted({ ...this.withAnswered(entry), ...(name ? { name } : {}) });
          if (!origin) throw new Error('Another workspace uses this address.');
          // Chosen now: remove() forgets a hosted server while this waits.
          const send = this.fetchFor(origin);
          if (this.signInTurns.get(key) !== turn || !this.originFor(key)) {
            if (tokens) this.endSession(send, origin, tokens.refreshToken);
            throw new SignInClosed();
          }
          const before = { refresh: this.refreshTokens.get(key), access: this.accessTokens.get(key), selected: this.selected };
          let ours: number | undefined;
          try {
            if (tokens) {
              const { id, email, name: userName, role, isAdmin } = tokens.user;
              // The join holds these tokens to try saving again, so a failure does not end their session.
              const kept = await this.keepSignIn(key, { ...tokens, user: { id, email, name: userName, role, isAdmin } }, send, origin, { retried: true });
              if (kept !== 'kept') throw kept === 'failed' ? new Error(NOT_SAVED) : new SignInClosed();
              ours = this.signInTurns.get(key);
            }
            this.selected = key;
            await this.saveConfig();
          } catch (err) {
            // Not left listed as signed in, or listed at all if it was not: the join says it failed.
            if (ours !== undefined && this.signInTurns.get(key) === ours) {
              if (before.refresh) this.refreshTokens.set(key, before.refresh);
              else this.refreshTokens.delete(key);
              if (before.access) this.accessTokens.set(key, before.access);
              else this.accessTokens.delete(key);
              await this.saveTokens().catch(() => undefined);
            }
            if (this.selected === key) this.selected = before.selected;
            if (!known) this.hosted = this.hosted.filter((h) => h.hostId !== hostId);
            this.syncPins();
            await this.saveConfig().catch(() => undefined);
            throw err;
          }
          discard();
          // Only now: the session before this one goes on until this one is saved.
          if (tokens && before.refresh) this.endSession(send, origin, before.refresh.refreshToken);
          return { origin };
        },
      },
    };
  }

  /**
   * What is stored for this key with the addresses that have just answered added: it moves to one of
   * them unless the one in use is among them.
   */
  private withAnswered(answered: HostedServer): HostedServer {
    const stored = this.hosted.find((h) => h.hostId === answered.hostId);
    if (!stored) return answered;
    const live = new Set(answered.addresses.map(addressText));
    const address = live.has(addressText(stored.address)) ? stored.address : answered.address;
    // Those that answered first (stored ones ahead), so that they are what is left if there are too many.
    const all = new Map([...answered.addresses, ...stored.addresses].map((a) => [addressText(a), a]));
    return { ...stored, address, addresses: [...all.values()].slice(0, MAX_ADDRESSES) };
  }

  private takenNames(hostId: string): Set<string> {
    return new Set([...this.ordinaryHosts(), ...this.hosted.filter((h) => h.hostId !== hostId).flatMap((h) => h.addresses.map((a) => a.host))]);
  }

  /**
   * Without the host names another server, hosted or not, already has. A pin has no port: this key
   * would be accepted at the other server's address too, so no name is ever shared.
   */
  private freeAddresses(hostId: string, list: readonly HostAddress[]): HostAddress[] {
    const taken = this.takenNames(hostId);
    return list.filter((a) => !taken.has(a.host));
  }

  private async findHosted(input: HostedInput): Promise<{ entry: HostedServer } | { result: HostedRefusal }> {
    const { hostId } = input;
    const given = parseAddresses(input.addresses);
    if (!isHostId(hostId) || !given) throw new Error('That is not a hosted server.');
    const allowed = given.filter((a) => this.allowsHosted(hostId, a));
    if (!allowed.length) return { result: 'not-allowed' };
    const free = this.freeAddresses(hostId, allowed);
    if (!free.length) return { result: 'address-in-use' };
    const stored = this.activeHosted().find((h) => h.hostId === hostId);
    // Those stored first, so that a link full of other addresses cannot push out one that still answers.
    const asked = [...new Map([...(stored?.addresses ?? []), ...free].map((a) => [addressText(a), a])).values()];
    // Said before anything is sent: an invite accepted and then not kept could not be used again.
    if (!this.hosted.some((h) => h.hostId === hostId) && this.hosted.length >= MAX_HOSTED) return { result: 'full' };
    const found = await this.probe(asked, hostId);
    if (found.result !== 'match') return { result: found.result };
    const previous = this.hosted.find((h) => h.hostId === hostId);
    // Looked at again: the list may have changed while the addresses were tried.
    const addresses = this.freeAddresses(hostId, found.addresses).slice(0, MAX_ADDRESSES);
    const address = addresses.find((a) => previous && addressText(a) === addressText(previous.address)) ?? addresses[0];
    if (!address) return { result: 'address-in-use' };
    const name = previous?.name ?? (input.name === undefined ? null : shownHostName(input.name));
    return { entry: { hostId, address, addresses, ...(name ? { name } : {}) } };
  }

  /** Stores the entry in place of any with its key, and returns its origin; null when its names are taken by now. */
  private async storeHosted(found: HostedServer): Promise<string | null> {
    const { hostId } = found;
    const others = () => this.hosted.filter((h) => h.hostId !== hostId);
    const addresses = this.freeAddresses(hostId, found.addresses);
    const address = addresses.find((a) => addressText(a) === addressText(found.address)) ?? addresses[0];
    if (!address) return null;
    if (others().length >= MAX_HOSTED) {
      throw new Error('There are too many hosted workspaces. Remove one first.');
    }
    const previous = this.hosted.find((h) => h.hostId === hostId);
    const entry: HostedServer = { ...found, address, addresses };
    this.hosted = [...others(), entry];
    const origin = originOf(address);
    this.syncPins();
    try {
      await this.saveConfig();
    } catch (err) {
      // Only this entry goes back: others may have been added or removed meanwhile.
      if (this.hosted.includes(entry)) {
        // Not if another server has taken one of its names since.
        const back = previous && this.freeAddresses(hostId, previous.addresses).length === previous.addresses.length;
        this.hosted = [...others(), ...(back ? [previous] : [])];
        this.syncPins();
      }
      throw err;
    }
    return origin;
  }

  /**
   * After connecting to a hosted server: reads what it says about itself and, when that is about
   * this key, keeps its name and any new address of its that answers with the key. Addresses are
   * only added: none that may be in use is taken away.
   */
  async identify(name: string): Promise<DesktopServersState> {
    const key = this.keyNamed(name);
    const hostId = key && hostIdIn(key);
    const origin = key && hostId && this.originFor(key);
    if (!hostId || !origin) return this.list();
    let block;
    try {
      const res = await this.fetchFor(origin)(new URL('/config.json', origin).href, { signal: AbortSignal.timeout(CONFIG_MS) });
      const body = res.ok ? ((await readAnswer(res)) as { host?: unknown } | null) : null;
      block = parseHostBlock(body?.host, hostId);
    } catch {
      return this.list();
    }
    const stored = this.hosted.find((h) => h.hostId === hostId);
    if (!block || !stored) return this.list();
    const known = new Set(stored.addresses.map(addressText));
    const listed = block.addresses.map((a) => parseHostAddress(a)!);
    const fresh = this.freeAddresses(hostId, listed).filter((a) => !known.has(addressText(a)) && isServerAllowedByPolicy(originOf(a), this.policy));
    let added: HostAddress[] = [];
    if (fresh.length) {
      // With room for too few, the known ones are asked too, to see which can make way.
      const full = stored.addresses.length + fresh.length > MAX_ADDRESSES;
      const found = await this.probe(full ? [...fresh, ...stored.addresses] : fresh, hostId);
      if (found.result === 'match') added = found.addresses;
    }
    // Looked at again: the entry may have changed or gone while the server was asked.
    const now = this.hosted.find((h) => h.hostId === hostId);
    if (!now) return this.list();
    const have = new Set(now.addresses.map(addressText));
    const answering = new Set(added.map(addressText));
    const next = [...now.addresses];
    let spare = next.filter((a) => !answering.has(addressText(a)) && !this.used.has(addressText(a)) && a !== now.address);
    let changed = false;
    for (const a of this.freeAddresses(hostId, added)) {
      if (have.has(addressText(a))) continue;
      if (next.length >= MAX_ADDRESSES) {
        const drop = spare.shift();
        if (!drop) break;
        next.splice(next.indexOf(drop), 1);
      }
      next.push(a);
      changed = true;
    }
    const shown = block.name ?? now.name;
    if (changed || shown !== now.name) {
      now.addresses = next;
      if (shown) now.name = shown;
      this.syncPins();
      await this.saveConfig().catch((err: unknown) => console.warn('Could not save what a hosted server says about itself:', err));
    }
    return this.list();
  }

  async remove(name: string): Promise<DesktopServersState> {
    const key = this.keyNamed(name);
    if (key === null) throw new Error('A hosted server is named by its key.');
    if (this.policy.presetServers.includes(key)) {
      throw new Error('This server is configured by your organisation and cannot be removed.');
    }
    await this.signOut(key).catch(() => undefined);
    // A sign-in may have been kept while the server was being told.
    while (this.refreshTokens.has(key) || this.accessTokens.has(key)) await this.signOut(key).catch(() => undefined);
    this.userServers = this.userServers.filter((item) => item !== key);
    this.hosted = this.hosted.filter((h) => hostKey(h.hostId) !== key);
    this.syncPins();
    if (this.selected === key) {
      this.selected = null;
    }
    await this.saveConfig();
    return this.list();
  }

  async select(name: string | null): Promise<DesktopServersState> {
    if (name === null || name === '') {
      this.selected = null;
      await this.saveConfig();
      return this.list();
    }
    const key = this.keyNamed(name);
    if (key && !hostIdIn(key) && !isServerAllowedByPolicy(key, this.policy)) {
      throw new Error('This server is not allowed by your organisation.');
    }
    if (!key || !this.originFor(key)) {
      throw new Error('Add this server before connecting to it.');
    }
    this.selected = key;
    await this.saveConfig();
    return this.list();
  }

  /**
   * Runs system-browser PKCE sign-in against the server `name` (see keyNamed), exchanges the single-use code,
   * stores the refresh token encrypted via `safeStorage`, and caches the 15-minute access token in memory.
   */
  async signIn(name: string): Promise<{ origin: string; user: DesktopServerUser }> {
    const key = this.keyNamed(name);
    if (key && !hostIdIn(key) && !isServerAllowedByPolicy(key, this.policy)) {
      throw new Error('This server is not allowed by your organisation.');
    }
    const origin = key && this.originFor(key);
    if (!key || !origin) {
      throw new Error('Add this server before signing in.');
    }

    // A sign-out, or a removal, from here on ends this sign-in too.
    const turn = this.signInTurns.get(key);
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
      // Looked up again: a hosted server may have moved while the browser was open, and another
      // computer may have its old address.
      const current = this.originFor(key);
      if (!current) throw new Error('Add this server before signing in.');
      const tokenUrl = new URL('/api/auth/desktop/token', current).href;
      // Chosen now: remove() forgets a hosted server while this waits.
      const send = this.fetchFor(current);
      const res = await send(tokenUrl, {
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

      const body = await readAnswer(res);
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

      if (this.signInTurns.get(key) !== turn || !this.originFor(key)) {
        this.endSession(send, current, refreshToken);
        throw new SignInClosed();
      }
      const kept = await this.keepSignIn(key, { accessToken, refreshToken, expiresIn, user }, send, current);
      if (kept !== 'kept') throw kept === 'failed' ? new Error(NOT_SAVED) : new SignInClosed();

      return { origin: current, user };
    } finally {
      loop.close();
      if (this.activeFlow === flow) this.activeFlow = null;
    }
  }

  /**
   * Keeps a new sign-in, or nothing of it, ending its session on the server: `failed` when it cannot
   * be saved, `superseded` when a sign-out, a removal or a later sign-in came while it was being saved.
   * With `retried`, the caller tries saving again, so a failure leaves the session for that.
   */
  private async keepSignIn(
    key: string,
    tokens: { accessToken: string; refreshToken: string; expiresIn: number; user: DesktopServerUser },
    send: typeof fetch,
    origin: string,
    { retried = false }: { retried?: boolean } = {},
  ): Promise<'kept' | 'superseded' | 'failed'> {
    const { accessToken, refreshToken, expiresIn, user } = tokens;
    const before = { refresh: this.refreshTokens.get(key), access: this.accessTokens.get(key) };
    this.endTurn(key);
    const turn = this.signInTurns.get(key);
    this.refreshTokens.set(key, { refreshToken, user });
    this.accessTokens.set(key, { accessToken, expiresAt: this.now() + expiresIn * 1000, user });
    const saved = this.saved;
    /** Ours, or what a refresh has made of it since. */
    let ended = refreshToken;
    try {
      await this.saveTokens(() => {
        if (!retried) this.unsaved.add(refreshToken);
        // Put back as it was, unless something else has changed it since.
        const current = this.refreshTokens.get(key);
        if (this.signInTurns.get(key) !== turn || !current) return;
        ended = current.refreshToken;
        const back = before.refresh && !this.unsaved.has(before.refresh.refreshToken) ? before : null;
        if (back?.refresh) this.refreshTokens.set(key, back.refresh);
        else this.refreshTokens.delete(key);
        if (back?.access) this.accessTokens.set(key, back.access);
        else this.accessTokens.delete(key);
      });
    } catch {
      if (!retried) this.endSession(send, origin, ended);
      // A write made meanwhile may have carried it to the file.
      if (this.saved !== saved) await this.saveTokens().catch(() => undefined);
      return 'failed';
    }
    if (this.signInTurns.get(key) === turn) return 'kept';
    this.endSession(send, origin, refreshToken);
    return 'superseded';
  }

  private endTurn(key: string): void {
    this.signInTurns.set(key, (this.signInTurns.get(key) ?? 0) + 1);
  }

  /**
   * The first step of signing in with a password typed into the app, to a hosted server only: its
   * pin says who receives it. Any other server is answered 'off' and nothing is sent, whatever the
   * page believes, and signs in through the system browser.
   */
  async signInDirect(name: string, email: string, password: string): Promise<DirectSignInResult> {
    if (!email || email.length > MAX_EMAIL || !password || password.length > MAX_PASSWORD) return { error: 'credentials' };
    return this.directSignIn(name, '/api/auth/desktop/password', { email, password });
  }

  /** The second step, for an account with two-factor on. */
  async signInCode(name: string, challengeToken: string, code: string): Promise<DirectSignInResult> {
    if (!challengeToken || challengeToken.length > MAX_CHALLENGE) return { error: 'expired' };
    if (!code || code.length > MAX_CODE) return { error: 'code' };
    return this.directSignIn(name, '/api/auth/desktop/mfa', { challenge_token: challengeToken, code });
  }

  private async directSignIn(name: string, route: string, fields: Record<string, string>): Promise<DirectSignInResult> {
    const key = this.keyNamed(name);
    const hostId = key && hostIdIn(key);
    if (!key || !hostId) return { error: 'off' };
    if (!this.originFor(key)) throw new Error('Add this server before signing in.');
    const turn = this.signInTurns.get(key);
    const superseded = () => this.signInTurns.get(key) !== turn || !this.originFor(key);

    const reached = await this.reachHosted(key, hostId);
    if (reached !== 'match') return { error: reached };
    const origin = this.originFor(key);
    if (!origin || superseded()) return { error: 'interrupted' };
    const send = this.fetchFor(origin);
    const reply = await sendDirect(send, new URL(route, origin).href, { ...fields, device_name: this.deviceName });
    if (!('tokens' in reply)) return reply;
    const { user, ...tokens } = reply.tokens;
    const unkept = !isServerUser(user) ? 'failed' : superseded() ? 'interrupted' : null;
    if (unkept || !isServerUser(user)) {
      this.endSession(send, origin, tokens.refreshToken);
      return { error: unkept ?? 'failed' };
    }
    // Only these fields: whatever else the server put there does not reach the page.
    const { id, email, name: userName, role, isAdmin } = user;
    const kept = { id, email, name: userName, role, isAdmin };
    const outcome = await this.keepSignIn(key, { ...tokens, user: kept }, send, origin);
    if (outcome !== 'kept') return { error: outcome === 'failed' ? 'failed' : 'interrupted' };
    return { user: kept };
  }

  /** Ends, on the server, a session that is not being kept here. Best effort, and not waited for. */
  private endSession(send: typeof fetch, origin: string, refreshToken: string): void {
    void send(new URL('/api/auth/desktop/logout', origin).href, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ refresh_token: refreshToken }),
      signal: AbortSignal.timeout(END_SESSION_MS),
    }).catch(() => undefined);
  }

  /**
   * Whether the hosted server's key answers, asked before a password is sent, moving to another of
   * its addresses if the one in use no longer does.
   */
  private async reachHosted(key: string, hostId: string): Promise<'match' | 'wrong-computer' | 'unreachable'> {
    const server = this.activeHosted().find((h) => h.hostId === hostId);
    if (!server) return 'unreachable';
    const { result } = await this.probe([server.address], hostId);
    if (result === 'match') return 'match';
    await this.locate(key);
    const moved = this.originFor(key);
    if (moved && moved !== originOf(server.address)) return 'match';
    return result === 'wrong-key' ? 'wrong-computer' : 'unreachable';
  }

  /**
   * Returns a valid short-lived Bearer access token for the server `name`, transparently refreshing
   * via the stored refresh token when expired or when `forceRefresh` is true.
   * Returns `null` when signed out or when the server refuses the refresh token, and rejects when
   * the server gave no answer: the sign-in is kept, to be tried again.
   */
  async getAccessToken(
    name: string,
    options: { forceRefresh?: boolean } = {},
  ): Promise<DesktopAccessTokenResult | null> {
    const key = this.keyNamed(name);
    // Not null, which the page takes to mean signed out.
    if (key === null) throw new Error('A hosted server is named by its key.');
    if (!this.originFor(key)) return null;

    if (!options.forceRefresh) {
      const cached = this.accessTokens.get(key);
      if (cached && cached.expiresAt > this.now() + ACCESS_REFRESH_LEEWAY_MS) {
        return { accessToken: cached.accessToken, expiresAt: cached.expiresAt, user: cached.user };
      }
    }

    const existing = this.refreshing.get(key);
    if (existing) return existing;

    const job = this.refreshAccessToken(key).finally(() => {
      if (this.refreshing.get(key) === job) this.refreshing.delete(key);
    });
    this.refreshing.set(key, job);
    return job;
  }

  private async refreshAccessToken(key: string): Promise<DesktopAccessTokenResult | null> {
    const stored = this.refreshTokens.get(key);
    const origin = this.originFor(key);
    if (!stored || !origin) {
      this.accessTokens.delete(key);
      return null;
    }
    /*
     * No answer, or one that says nothing about the sign-in. That is an error and not null, which
     * the page takes to mean signed out.
     */
    const noAnswer = (): never => {
      throw new Error('The server cannot be reached.');
    };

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
        signal: AbortSignal.timeout(this.refreshTimeoutMs),
      });
    } catch {
      // Network/server unreachable: keep refresh token so we can retry when back online.
      return noAnswer();
    }

    const body = await readAnswer(res);
    if (res.status === 401 || res.status === 400 || res.status === 403) {
      // A proxy or a network's sign-in page can answer with these too.
      if (typeof body?.error !== 'string' || !REFUSALS.has(body.error)) return noAnswer();
      if (this.refreshTokens.get(key)?.refreshToken !== stored.refreshToken) return this.heldAccess(key);
      this.refreshTokens.delete(key);
      this.accessTokens.delete(key);
      await this.saveTokens().catch(() => undefined);
      return null;
    }

    if (!res.ok) {
      return noAnswer();
    }

    // Cut off or not what was asked for, as from a connection that was lost partway.
    if (!body) return noAnswer();
    const accessToken = typeof body.access_token === 'string' ? body.access_token : '';
    const nextRefresh = typeof body.refresh_token === 'string' ? body.refresh_token : '';
    const expiresIn = typeof body.expires_in === 'number' && body.expires_in > 0 ? body.expires_in : 900;
    const user = isServerUser(body.user) ? body.user : stored.user;
    if (!accessToken || !nextRefresh) return noAnswer();

    const expiresAt = this.now() + expiresIn * 1000;
    // Guard against a concurrent signOut() or fresh signIn() while the refresh was in flight.
    if (this.refreshTokens.get(key)?.refreshToken !== stored.refreshToken) {
      // The new sign-in may still fail to be saved and put this session back: with the token it has now.
      Object.assign(stored, { refreshToken: nextRefresh, user });
      await this.saving;
      if (this.refreshTokens.get(key) !== stored) return this.heldAccess(key);
      this.accessTokens.set(key, { accessToken, expiresAt, user });
      await this.saveTokens();
      return { accessToken, expiresAt, user };
    }

    this.refreshTokens.set(key, { refreshToken: nextRefresh, user });
    this.accessTokens.set(key, { accessToken, expiresAt, user });
    await this.saveTokens();

    return { accessToken, expiresAt, user };
  }

  /**
   * What a refresh overtaken by a sign-in or a sign-out answers, once that is written or given up:
   * the sign-in there is now, or null when there is none.
   */
  private async heldAccess(key: string): Promise<DesktopAccessTokenResult | null> {
    await this.saving;
    const held = this.accessTokens.get(key);
    return held ? { accessToken: held.accessToken, expiresAt: held.expiresAt, user: held.user } : null;
  }

  async signOut(name: string): Promise<void> {
    const key = this.keyNamed(name);
    if (key === null) throw new Error('A hosted server is named by its key.');
    // A hosted server that is not in use has no address anything may be sent to.
    const origin = this.originFor(key) ?? (hostIdIn(key) ? null : key);
    const stored = this.refreshTokens.get(key);
    const cached = this.accessTokens.get(key);
    this.endTurn(key);
    // Chosen now: remove() forgets a hosted server while this waits.
    const send = origin ? this.fetchFor(origin) : null;
    this.refreshTokens.delete(key);
    this.accessTokens.delete(key);
    await this.saveTokens().catch(() => undefined);

    if (!origin || !send || (!stored && !cached)) return;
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
        signal: AbortSignal.timeout(this.refreshTimeoutMs),
      });
    } catch {
      // Best-effort revocation; local tokens are already cleared.
    }
  }

  /**
   * For a request that got no answer: asks a hosted server's addresses which of them has its key
   * now, and moves to one. Only the TLS handshake is made, so nothing is sent to an address before
   * its key has matched. Every caller at once shares one search, and another is not started just
   * after it. Returns where the server is now, or null when `name` is not a hosted one in use.
   */
  async locate(name: string): Promise<{ origin: string } | null> {
    const key = this.keyNamed(name);
    if (!key || !hostIdIn(key) || !this.originFor(key)) return null;
    let search = this.locating.get(key);
    const since = this.now() - (this.locatedAt.get(key) ?? -Infinity);
    // A clock set back since then must not stop it being tried.
    if (!search && !(since >= 0 && since < PROBE_GAP_MS)) {
      search = this.moveToAnswering(hostIdIn(key)!).finally(() => {
        this.locating.delete(key);
        this.locatedAt.set(key, this.now());
      });
      this.locating.set(key, search);
    }
    await search;
    const origin = this.originFor(key);
    return origin ? { origin } : null;
  }

  private async moveToAnswering(hostId: string): Promise<void> {
    const tried = this.activeHosted().find((h) => h.hostId === hostId);
    if (!tried) return;
    const found = await this.probe(tried.addresses, hostId);
    if (found.result !== 'match') return;
    // Looked at again: the entry may have changed or gone while the addresses were tried.
    const now = this.activeHosted().find((h) => h.hostId === hostId);
    const stored = this.hosted.find((h) => h.hostId === hostId);
    if (!now || !stored) return;
    const answering = new Set(found.addresses.map(addressText));
    if (answering.has(addressText(now.address))) return;
    // Best one that every page may already connect to: another needs a reload first.
    const reachable = now.addresses.filter((a) => answering.has(addressText(a)));
    const next = reachable.find((a) => this.served?.has(originOf(a))) ?? reachable[0];
    if (!next) return;
    stored.address = next;
    await this.saveConfig().catch((err: unknown) => console.warn('Could not save the new address of a hosted server:', err));
  }
}
