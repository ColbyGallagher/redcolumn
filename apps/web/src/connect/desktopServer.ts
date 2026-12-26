import { WS_SESSION_ENDED, type WebSocketLike } from '@nb/sync';
import type { DesktopAccessTokenResult, DesktopServersBridge, DesktopServersState } from '../desktop/host.ts';
import { describeSignInNotSaved } from './authErrors.ts';
import type { ServerUser } from './client.ts';
import type { AppConfig, ServerModeConfig } from './config.ts';
import { LOCAL_MODE_CONFIG } from './config.ts';
import { parseHostBlock } from './hostBlock.ts';
import { serverToken, type ServerAddress } from './serverAddress.ts';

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
 *
 * Given a hosted server, a request with no answer looks for its new address. A read is then sent
 * there at once. Anything else fails as unreachable, for its caller to send again.
 */
export function createDesktopServerFetch(
  server: string | ServerAddress,
  getAccessToken: (forceRefresh?: boolean) => Promise<DesktopAccessTokenResult | null>,
  fetchImpl: DesktopFetchLike = fetch,
): (input: string, init?: RequestInit) => Promise<Response> {
  const address: ServerAddress = typeof server === 'string' ? { storageKey: server, origin: server } : server;

  const resolveUrl = (input: string): string => `${address.origin.replace(/\/+$/, '')}${input}`;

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

  // No token to be had is no answer from the server, not a refusal: the main process says which.
  const token = async (forceRefresh: boolean) => {
    try {
      return await getAccessToken(forceRefresh);
    } catch (err) {
      throw new TypeError('The server cannot be reached', { cause: err });
    }
  };

  const send = async (input: string, init?: RequestInit): Promise<Response> => {
    const current = await token(false);
    // Resolved after: getting the token brings a hosted server's address up to date.
    const res = await sendWithToken(resolveUrl(input), init, current?.accessToken ?? null);
    if (res.status !== 401) return res;

    // Access token may have expired or been rotated; ask the main process to refresh once.
    const refreshed = await token(true);
    if (!refreshed?.accessToken || refreshed.accessToken === current?.accessToken) {
      return res;
    }
    return sendWithToken(resolveUrl(input), init, refreshed.accessToken);
  };

  return async (input: string, init?: RequestInit): Promise<Response> => {
    // The token goes with the request, so only a path on this server is taken: not an address, and not
    // "//host" or "/\host", which a browser reads as one.
    if (!/^\/(?![/\\])/.test(input)) throw new Error('A server request takes a path that starts with one "/"');
    const used = address.origin;
    try {
      return await send(input, init);
    } catch (err) {
      if (!address.relocate || init?.signal?.aborted) throw err;
      await address.relocate();
      const read = ['GET', 'HEAD'].includes(init?.method ?? 'GET');
      if (read && address.origin !== used) return send(input, init);
      throw err instanceof TypeError ? err : new TypeError('The server cannot be reached', { cause: err });
    }
  };
}

export type BrowserWebSocketCtor = new (url: string, protocols?: string | string[]) => WebSocketLike;

/**
 * Creates a `WebSocketLike` for desktop server connections that asynchronously fetches a fresh
 * Bearer access token over IPC and authenticates via `Sec-WebSocket-Protocol` (`redcolumn.v1`,
 * `redcolumn-bearer.<token>`), avoiding tokens in URLs or cookies.
 */
export function createDesktopSocket(
  /** As a function, read once the token has been got: a hosted server's address may change until then. */
  wsUrl: string | (() => string),
  getAccessToken: (forceRefresh?: boolean) => Promise<DesktopAccessTokenResult | null>,
  SocketCtor?: BrowserWebSocketCtor,
  /** Told when the server gave no answer, or the connection was lost. */
  unreachable?: () => void,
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
      const sock = new Ctor(typeof wsUrl === 'string' ? wsUrl : wsUrl(), [WS_DESKTOP_SUBPROTOCOL, `redcolumn-bearer.${token.accessToken}`]);
      inner = sock;
      sock.onopen = (ev) => {
        for (const msg of queued.splice(0)) sock.send(msg);
        wrapper.onopen?.(ev);
      };
      sock.onmessage = (ev) => wrapper.onmessage?.(ev);
      sock.onclose = (ev) => {
        if (ev.code === 1006) unreachable?.();
        wrapper.onclose?.(ev);
      };
      sock.onerror = (ev) => wrapper.onerror?.(ev);
    })
    .catch(() => {
      unreachable?.();
      if (!closedBeforeOpen) wrapper.onclose?.({ code: 1006 });
    });

  return wrapper;
}

/**
 * The requests, socket and sign-out of the server a window is on, all naming it to the main process
 * by its key (see serverAddress.ts).
 */
export function desktopServerConnection(
  server: ServerAddress,
  bridge: Pick<DesktopServersBridge, 'accessToken' | 'signOut'>,
  fetchImpl: DesktopFetchLike = fetch,
) {
  const token = (forceRefresh?: boolean) => serverToken(server, bridge, forceRefresh);
  return {
    server,
    fetchImpl: createDesktopServerFetch(server, token, fetchImpl),
    signOut: () => bridge.signOut(server.storageKey),
    socket: (SocketCtor?: BrowserWebSocketCtor): WebSocketLike =>
      createDesktopSocket(() => desktopSocketUrl(server.origin), token, SocketCtor, () => void server.relocate?.()),
  };
}

/** How long a hosted server's address is given before the others are tried: a computer that has left one may never refuse. */
const HOSTED_ANSWER_MS = 4000;

/**
 * Loads `/config.json` from a desktop-configured review server origin.
 * Falls back to a valid `ServerModeConfig` for `origin` when offline so cached server projects
 * remain accessible until the server is reachable again.
 */
export async function loadDesktopServerConfig(
  server: string | ServerAddress,
  fetchImpl: DesktopFetchLike = fetch,
  answerMs: number = HOSTED_ANSWER_MS,
): Promise<ServerModeConfig> {
  const address: ServerAddress = typeof server === 'string' ? { storageKey: server, origin: server } : server;
  // Read when used: looking for a hosted server may move it.
  const base = () => address.origin.replace(/\/+$/, '');
  const init: RequestInit = { method: 'GET', credentials: 'omit', cache: 'no-store', headers: { accept: 'application/json' } };
  // A hosted server is asked as for its other requests, so that one which has moved is found. No token: anyone may read this.
  const hosted = () =>
    createDesktopServerFetch(
      address,
      async () => {
        await address.refresh?.();
        return null;
      },
      (url, sent) => fetchImpl(url, { ...sent, signal: AbortSignal.timeout(answerMs) }),
    )('/config.json', init);
  try {
    const res = await (address.relocate ? hosted() : fetchImpl(`${base()}/config.json`, init));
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
        const host = parseHostBlock(data.host, address.storageKey);
        return {
          mode: 'server',
          origin: base(),
          version: data.version,
          ...(host ? { host, ...(host.name ? { name: host.name } : {}) } : {}),
          auth: {
            local: (data.auth as { local: boolean }).local,
            // Heeded from a hosted server only: any other signs in through the browser, whatever it says.
            ...(address.relocate && (data.auth as { desktopDirect?: unknown }).desktopDirect === true ? { desktopDirect: true } : {}),
          },
        };
      }
    }
  } catch {
    // Server may be offline; still keep server mode for this origin so offline cache works.
  }
  return {
    mode: 'server',
    origin: base(),
    version: '',
    auth: { local: true },
  };
}

/**
 * What `load` answers for the server the window is on now, or null if it is on another by then,
 * whether it answered or failed.
 */
export async function unlessServerChanged<T>(workspace: { readonly storageKey: string }, load: () => Promise<T>): Promise<T | null> {
  const server = workspace.storageKey;
  try {
    const value = await load();
    return workspace.storageKey === server ? value : null;
  } catch (err) {
    if (workspace.storageKey === server) throw err;
    return null;
  }
}

/** The app's browser sign-in for `server`, with a failure to save it put into words. */
export async function signInThroughBrowser(bridge: Pick<DesktopServersBridge, 'signIn'>, server: string) {
  try {
    return await bridge.signIn(server);
  } catch (err) {
    // Only the end is the app's: a rejection over IPC is prefixed with the channel.
    if (err instanceof Error && err.message.endsWith('sign-in-not-saved')) throw new Error(describeSignInNotSaved());
    throw err;
  }
}

/**
 * Signs in through the system browser to the server the window is on now. Null once it is on
 * another: nobody is to be signed in to that one with this.
 */
export async function browserSignIn(
  workspace: { readonly storageKey: string },
  bridge: Pick<DesktopServersBridge, 'signIn'>,
): Promise<ServerUser | null> {
  const server = workspace.storageKey;
  const result = await unlessServerChanged(workspace, () => signInThroughBrowser(bridge, server));
  return result && result.user;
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

export type ServerSelection = Pick<DesktopServersState, 'servers' | 'selectedOrigin'>;

const serverChangeListeners = new Set<(state: ServerSelection) => void>();

/** Notifies the app shell that the active desktop review server changed in Preferences › Servers. */
export function notifyDesktopServerChanged(state: ServerSelection): void {
  for (const listener of [...serverChangeListeners]) {
    listener(state);
  }
}

export function onDesktopServerChanged(listener: (state: ServerSelection) => void): () => void {
  serverChangeListeners.add(listener);
  return () => {
    serverChangeListeners.delete(listener);
  };
}
