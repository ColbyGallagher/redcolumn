import type { HostBlock } from './hostBlock.ts';

export interface LocalModeConfig {
  mode: 'local';
}

export interface AuthProviderInfo {
  id: string;
  kind: 'oidc';
  name: string;
}

export interface ServerModeConfig {
  mode: 'server';
  origin: string;
  version: string;
  auth: {
    local: boolean;
    /** Desktop app, hosted servers only: the server takes a password typed into the app. */
    desktopDirect?: boolean;
  };
  authProviders?: AuthProviderInfo[];
  /** Desktop app, hosted servers only: what the server says about itself, when it is about the key held. */
  host?: HostBlock;
  /** Desktop app, hosted servers only: the computer's name, to show instead of its address. */
  name?: string;
}

export type AppConfig = LocalModeConfig | ServerModeConfig;

export const LOCAL_MODE_CONFIG: LocalModeConfig = Object.freeze({ mode: 'local' });

/** What was last served for this origin, kept so the app still knows it is a server's when offline. */
const REMEMBERED_CONFIG = 'redcolumn.serverConfig';

function browserStorage(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

function parseAuthProviders(raw: unknown): AuthProviderInfo[] {
  if (!Array.isArray(raw)) return [];
  const providers: AuthProviderInfo[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    if (
      typeof rec.id === 'string' &&
      rec.id.trim() !== '' &&
      rec.kind === 'oidc' &&
      typeof rec.name === 'string' &&
      rec.name.trim() !== ''
    ) {
      providers.push({ id: rec.id.trim(), kind: 'oidc', name: rec.name.trim() });
    }
  }
  return providers;
}

function toServerModeConfig(data: ServerModeConfig & { authProviders?: unknown }): ServerModeConfig {
  const authProviders = parseAuthProviders(data.authProviders);
  return {
    mode: 'server',
    origin: data.origin,
    version: data.version,
    auth: { local: data.auth.local },
    ...(authProviders.length > 0 ? { authProviders } : {}),
  };
}

function isServerModeConfig(value: unknown): value is ServerModeConfig {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  if (record.mode !== 'server') return false;
  if (typeof record.origin !== 'string' || record.origin.trim() === '') return false;
  if (typeof record.version !== 'string') return false;
  if (!record.auth || typeof record.auth !== 'object') return false;
  const auth = record.auth as Record<string, unknown>;
  if (typeof auth.local !== 'boolean') return false;
  return true;
}

/**
 * Loads `/config.json` from the same origin to detect whether the web app is served
 * by a redcolumn server. Any 404, network error, non-JSON payload, or unexpected shape
 * falls back silently to `{ mode: 'local' }` so static hosts and local dev stay unchanged.
 *
 * What is remembered, for opening with no server to ask, is cleared only by an answer that shows
 * this is not a server: a 200 that is not a server's config (local mode, another page, another
 * shape), or a 404 that is not JSON (a static host's). Not by a gateway error, a 429 or other 4xx/5xx
 * (a server mid-deploy, or rate limiting it), a JSON 404 (the server's own), or no answer. Those are
 * local for now, and the app is still the server's the next time it is opened.
 */
export async function loadAppConfig(fetchImpl: FetchLike = fetch, storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null = browserStorage()): Promise<AppConfig> {
  const remembered = (): AppConfig => {
    try {
      const text = storage?.getItem(REMEMBERED_CONFIG);
      const data: unknown = text ? JSON.parse(text) : null;
      return isServerModeConfig(data) ? toServerModeConfig(data) : LOCAL_MODE_CONFIG;
    } catch {
      return LOCAL_MODE_CONFIG;
    }
  };
  const remember = (config: AppConfig | null) => {
    try {
      if (config?.mode === 'server') storage?.setItem(REMEMBERED_CONFIG, JSON.stringify(config));
      else storage?.removeItem(REMEMBERED_CONFIG);
    } catch {
      // Storage may be blocked or full: the app then opens as local when the server cannot be reached.
    }
  };
  try {
    const res = await fetchImpl('/config.json', {
      method: 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { accept: 'application/json' },
    });
    if (!res.ok) {
      // Only a static host's 404 page says this is not a server. A server's own 404 is JSON, and
      // other failures (gateway, rate limit, error) say nothing about what serves this origin.
      const isJson = (res.headers.get('content-type') ?? '').toLowerCase().includes('json');
      if (res.status === 404 && !isJson) {
        remember(null);
        return LOCAL_MODE_CONFIG;
      }
      return remembered();
    }
    const contentType = res.headers.get('content-type') ?? '';
    if (contentType && !contentType.toLowerCase().includes('json')) {
      remember(null);
      return LOCAL_MODE_CONFIG;
    }
    const data: unknown = await res.json();
    if (!isServerModeConfig(data)) {
      remember(null);
      return LOCAL_MODE_CONFIG;
    }
    const config = toServerModeConfig(data);
    remember(config);
    return config;
  } catch {
    // No answer at all: an app that was served by a server, opened with none to ask (a reload
    // offline, from the installed app), is still that server's. One that never was stays local.
    return remembered();
  }
}

export const SAFE_INVITE_TOKEN_RE = /^[A-Za-z0-9_.-]{8,256}$/;

/**
 * Extracts an invitation token from `#/invite/<token>`, `#invite/<token>`, `/invite/<token>`,
 * or `?invite=<token>`. Returns `null` when absent or malformed.
 */
export function parseInviteToken(locationLike: { hash: string; search: string; pathname?: string }): string | null {
  const hash = locationLike.hash ?? '';
  const hashMatch = /^#\/?invite\/([^/?#]+)/i.exec(hash);
  if (hashMatch?.[1]) {
    try {
      const decoded = decodeURIComponent(hashMatch[1]).trim();
      if (SAFE_INVITE_TOKEN_RE.test(decoded)) return decoded;
    } catch {
      return null;
    }
  }

  const pathname = locationLike.pathname ?? '';
  const pathMatch = /^\/invite\/([^/?#]+)/i.exec(pathname);
  if (pathMatch?.[1]) {
    try {
      const decoded = decodeURIComponent(pathMatch[1]).trim();
      if (SAFE_INVITE_TOKEN_RE.test(decoded)) return decoded;
    } catch {
      return null;
    }
  }

  const search = locationLike.search ?? '';
  if (search) {
    try {
      const params = new URLSearchParams(search);
      const raw = params.get('invite')?.trim();
      if (raw && SAFE_INVITE_TOKEN_RE.test(raw)) return raw;
    } catch {
      return null;
    }
  }

  return null;
}

/** Removes any `#/invite/...` hash, `/invite/...` path, or `?invite=...` query parameter from the browser URL without reloading. */
export function clearInviteFromUrl(): void {
  if (typeof window === 'undefined' || !window.history?.replaceState) return;
  try {
    const url = new URL(window.location.href);
    url.searchParams.delete('invite');
    if (/^#\/?invite\//i.test(url.hash)) {
      url.hash = '';
    }
    if (/^\/invite\//i.test(url.pathname)) {
      url.pathname = '/';
    }
    window.history.replaceState(null, '', url.pathname + url.search + url.hash);
  } catch {
    // Ignore history restrictions in sandboxed environments.
  }
}

const SAFE_OIDC_ERROR_RE = /^[a-z0-9_]{1,64}$/;

/** Extracts an `?oidcError=...` query parameter returned by `/auth/oidc/callback`. */
export function parseOidcError(locationLike: { search: string }): string | null {
  const search = locationLike.search ?? '';
  if (!search) return null;
  try {
    const raw = new URLSearchParams(search).get('oidcError')?.trim();
    return raw && SAFE_OIDC_ERROR_RE.test(raw) ? raw : null;
  } catch {
    return null;
  }
}

/** Removes `?oidcError=...` from the browser URL without reloading. */
export function clearOidcErrorFromUrl(): void {
  if (typeof window === 'undefined' || !window.history?.replaceState) return;
  try {
    const url = new URL(window.location.href);
    if (!url.searchParams.has('oidcError')) return;
    url.searchParams.delete('oidcError');
    window.history.replaceState(null, '', url.pathname + url.search + url.hash);
  } catch {
    // Ignore history restrictions in sandboxed environments.
  }
}

/** Builds a safe `/auth/oidc/start` URL carrying an optional relative `returnTo` path. */
export function buildOidcStartUrl(returnTo?: string): string {
  const safe =
    typeof returnTo === 'string' && returnTo.startsWith('/') && !returnTo.startsWith('//')
      ? returnTo
      : '/';
  if (safe === '/') return '/auth/oidc/start';
  return `/auth/oidc/start?returnTo=${encodeURIComponent(safe)}`;
}
