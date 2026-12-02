import { WS_SESSION_ENDED, type WebSocketLike } from '@nb/sync';
import type { DesktopAccessTokenResult, DesktopServersBridge } from '../desktop/host.ts';
import type { AppConfig, ServerModeConfig } from './config.ts';
import { LOCAL_MODE_CONFIG } from './config.ts';

export type DesktopFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** Subprotocol used by desktop WebSocket connections so the server never echoes the Bearer token. */
export const WS_DESKTOP_SUBPROTOCOL = 'redcolumn.v1';

/** Converts an http(s) server origin into its `/ws` WebSocket URL. */
export function desktopSocketUrl(origin: string): string {
  const parsed = new URL(origin);
  return `${parsed.protocol === 'https:' ? 'wss:' : 'ws:'}//${parsed.host}/ws`;
}

/**
 * Creates a `fetch` implementation for the desktop renderer connecting to a remote redcolumn
 * server origin. Rewrites relative paths to `origin`, omits cookies, attaches short-lived
 * Bearer access tokens fetched over IPC, and transparently retries once on `401` after forcing
 * a token refresh.
 */
export function createDesktopServerFetch(
  origin: string,
  getAccessToken: (forceRefresh?: boolean) => Promise<DesktopAccessTokenResult | null>,
  fetchImpl: DesktopFetchLike = fetch,
): (input: string, init?: RequestInit) => Promise<Response> {
  const base = origin.replace(/\/+$/, '');

  const resolveUrl = (input: string): string => {
    if (input.startsWith('/')) return `${base}${input}`;
    return input;
  };

  const sendWithToken = async (url: string, init: RequestInit | undefined, token: string | null): Promise<Response> => {
    const headers = new Headers(init?.headers);
    if (token) {
      headers.set('authorization', `Bearer ${token}`);
    } else {
      headers.delete('authorization');
    }
    return fetchImpl(url, {
      ...init,
      credentials: 'omit',
      headers,
    });
  };

  return async (input: string, init?: RequestInit): Promise<Response> => {
    const url = resolveUrl(input);
    const current = await getAccessToken(false);
    const res = await sendWithToken(url, init, current?.accessToken ?? null);
    if (res.status !== 401) return res;

    // Access token may have expired or been rotated; ask the main process to refresh once.
    const refreshed = await getAccessToken(true);
    if (!refreshed?.accessToken || refreshed.accessToken === current?.accessToken) {
      return res;
    }
    return sendWithToken(url, init, refreshed.accessToken);
  };
}

export type BrowserWebSocketCtor = new (url: string, protocols?: string | string[]) => WebSocketLike;

/**
 * Creates a `WebSocketLike` for desktop server connections that asynchronously fetches a fresh
 * Bearer access token over IPC and authenticates via `Sec-WebSocket-Protocol` (`redcolumn.v1`,
 * `redcolumn-bearer.<token>`), avoiding tokens in URLs or cookies.
 */
export function createDesktopSocket(
  wsUrl: string,
  getAccessToken: (forceRefresh?: boolean) => Promise<DesktopAccessTokenResult | null>,
  SocketCtor?: BrowserWebSocketCtor,
): WebSocketLike {
  const Ctor =
    SocketCtor ??
    (globalThis as unknown as { WebSocket: BrowserWebSocketCtor }).WebSocket;

  let inner: WebSocketLike | null = null;
  let closedBeforeOpen = false;
  const queued: string[] = [];

  const wrapper: WebSocketLike = {
    get bufferedAmount() {
      return inner?.bufferedAmount ?? 0;
    },
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    send(data: string) {
      if (inner) inner.send(data);
      else if (!closedBeforeOpen) queued.push(data);
    },
    close(code?: number, reason?: string) {
      closedBeforeOpen = true;
      queued.length = 0;
      if (inner) inner.close(code, reason);
    },
  };

  void getAccessToken(false)
    .then((token) => {
      if (closedBeforeOpen) return;
      if (!token?.accessToken) {
        wrapper.onclose?.({ code: WS_SESSION_ENDED });
        return;
      }
      const sock = new Ctor(wsUrl, [WS_DESKTOP_SUBPROTOCOL, `redcolumn-bearer.${token.accessToken}`]);
      inner = sock;
      sock.onopen = (ev) => {
        for (const msg of queued.splice(0)) sock.send(msg);
        wrapper.onopen?.(ev);
      };
      sock.onmessage = (ev) => wrapper.onmessage?.(ev);
      sock.onclose = (ev) => wrapper.onclose?.(ev);
      sock.onerror = (ev) => wrapper.onerror?.(ev);
    })
    .catch(() => {
      if (!closedBeforeOpen) wrapper.onclose?.({ code: 1006 });
    });

  return wrapper;
}

/**
 * Loads `/config.json` from a desktop-configured review server origin.
 * Falls back to a valid `ServerModeConfig` for `origin` when offline so cached server projects
 * remain accessible until the server is reachable again.
 */
export async function loadDesktopServerConfig(
  origin: string,
  fetchImpl: DesktopFetchLike = fetch,
): Promise<ServerModeConfig> {
  const base = origin.replace(/\/+$/, '');
  try {
    const res = await fetchImpl(`${base}/config.json`, {
      method: 'GET',
      credentials: 'omit',
      cache: 'no-store',
      headers: { accept: 'application/json' },
    });
    if (res.ok) {
      const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (
        data &&
        data.mode === 'server' &&
        typeof data.version === 'string' &&
        data.auth &&
        typeof data.auth === 'object' &&
        typeof (data.auth as Record<string, unknown>).local === 'boolean'
      ) {
        return {
          mode: 'server',
          origin: base,
          version: data.version,
          auth: { local: (data.auth as { local: boolean }).local },
        };
      }
    }
  } catch {
    // Server may be offline; still keep server mode for this origin so offline cache works.
  }
  return {
    mode: 'server',
    origin: base,
    version: '',
    auth: { local: true },
  };
}

/** Resolves the initial desktop `AppConfig` from the main process's selected server. */
export async function resolveDesktopAppConfig(
  bridge: DesktopServersBridge,
  fetchImpl: DesktopFetchLike = fetch,
): Promise<AppConfig> {
  const state = await bridge.list();
  if (!state.selectedOrigin) return LOCAL_MODE_CONFIG;
  return loadDesktopServerConfig(state.selectedOrigin, fetchImpl);
}

const serverChangeListeners = new Set<(origin: string | null) => void>();

/** Notifies the app shell that the active desktop review server changed in Preferences › Servers. */
export function notifyDesktopServerChanged(origin: string | null): void {
  for (const listener of [...serverChangeListeners]) {
    listener(origin);
  }
}

export function onDesktopServerChanged(listener: (origin: string | null) => void): () => void {
  serverChangeListeners.add(listener);
  return () => {
    serverChangeListeners.delete(listener);
  };
}
