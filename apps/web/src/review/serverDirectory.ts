// What the desktop app knows of every server in its list: which is selected, which this computer hosts,
// and the projects of the others, read with each one's own token. Read only: nothing here changes a
// server or which one is selected.
import { useSyncExternalStore } from 'react';
import { keepAccount } from '../connect/lastAccounts.ts';
import { createServerClient, ServerClientError, type ServerSessionsResponse } from '../connect/client.ts';
import { desktopServerConnection, notifyDesktopServerChanged, onDesktopServerChanged } from '../connect/desktopServer.ts';
import { onJoinChanged } from '../connect/joinRequest.ts';
import { serverAddress } from '../connect/serverAddress.ts';
import { desktop, type DesktopHostBridge, type DesktopHostState, type DesktopServerInfo, type DesktopServersBridge, type DesktopServersState } from '../desktop/host.ts';
import { hostBridge } from '../hosting/bridge.ts';
import { MAX_OFFLINE_AGE_MS } from './offlineCache.ts';
import { readEach } from './projectSummaries.ts';
import { keyOfServer, type ServerRead } from './serverGroups.ts';
import { offlineCacheFor, serverWorkspace } from './serverWorkspace.ts';

const AT_ONCE = 3;
const TIMEOUT_MS = 8000;

export interface DirectoryState {
  /** The list has been read at least once. */
  listed: boolean;
  servers: readonly DesktopServerInfo[];
  /** The selected server's key. */
  selected: string | null;
  managed: DesktopServersState['managed'] | null;
  own: string | null;
  hosting: boolean;
  reads: Readonly<Record<string, ServerRead>>;
  /** What a selected server has said it is called, by key. */
  known: Readonly<Record<string, string>>;
}

export interface DirectoryDeps {
  list(): Promise<DesktopServersState>;
  host: Pick<DesktopHostBridge, 'state' | 'removalInfo' | 'onChange'> | null;
  read(server: DesktopServerInfo): Promise<ServerSessionsResponse>;
  /** The list this computer kept for a server that is away. */
  kept(key: string, userId: string): Promise<ServerSessionsResponse | null>;
  timeoutMs: number;
  /** The key of the server the window is on, and the way to tell the app of another. */
  shown?(): string | null;
  /** Who the window has signed in on the server it is on. */
  windowUser?(): string | null;
  announce?(state: DesktopServersState): void;
}

const EMPTY: DirectoryState = { listed: false, servers: [], selected: null, managed: null, own: null, hosting: false, reads: {}, known: {} };

const isHosting = (view: DesktopHostState) => ['starting', 'updating', 'running', 'backing-up'].includes(view.phase);

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new TypeError('The server cannot be reached')), ms);
    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

export class ServerDirectory {
  private readonly deps: DirectoryDeps;
  private readonly failures = new Map<string, unknown>();
  private state: DirectoryState = EMPTY;
  private readonly listeners = new Set<() => void>();
  private offs: (() => void)[] = [];
  private generation = 0;
  /** Whose each read is, so that nobody is shown what was read for another. */
  private readonly readFor = new Map<string, string>();
  private hostSeen = '';

  constructor(deps: DirectoryDeps) {
    this.deps = deps;
  }

  readonly getSnapshot = (): DirectoryState => this.state;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    if (this.listeners.size === 1) this.watch();
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size) return;
      for (const off of this.offs.splice(0)) off();
    };
  };

  private watch(): void {
    const again = () => void this.refresh();
    this.offs = [onDesktopServerChanged(again), onJoinChanged(again)];
    if (this.deps.host) {
      this.offs.push(
        this.deps.host.onChange((view) => {
          // Said often while something is under way: only what changes a group is followed.
          const now = `${view.server}|${view.ownHost}|${isHosting(view)}`;
          if (now !== this.hostSeen) void this.refresh(true);
          this.hostSeen = now;
        }),
      );
    }
    again();
  }

  private set(patch: Partial<DirectoryState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of [...this.listeners]) listener();
  }

  /** A server's name for itself, from its own settings: the list has none for some. */
  know(key: string, name: string): void {
    if (this.state.known[key] !== name) this.set({ known: { ...this.state.known, [key]: name } });
  }

  private async hosted(): Promise<Pick<DirectoryState, 'own' | 'hosting'>> {
    const host = this.deps.host;
    if (!host) return { own: null, hosting: false };
    const view = await host.state().catch(() => null);
    if (!view) return { own: this.state.own, hosting: this.state.hosting };
    // While hosting is stopped the state names no server; what would be removed does.
    const own = view.server ?? (view.phase === 'not-set-up' ? null : await host.removalInfo().then((info) => info.server, () => null));
    return { own, hosting: isHosting(view) };
  }

  /** Reads the list again, then the projects of every other server signed in to. */
  async refresh(followSelection = false): Promise<void> {
    const generation = ++this.generation;
    const current = () => generation === this.generation;
    let state: DesktopServersState;
    let hosted: Pick<DirectoryState, 'own' | 'hosting'>;
    try {
      [state, hosted] = await Promise.all([this.deps.list(), this.hosted()]);
    } catch {
      return;
    }
    if (!current()) return;
    const chosen = state.servers.find((s) => s.origin === state.selectedOrigin);
    const selected = chosen ? keyOfServer(chosen) : null;
    const others = new Map(state.servers.filter((s) => keyOfServer(s) !== selected && s.signedIn && s.user && !s.needsReload).map((s) => [keyOfServer(s), s]));
    for (const s of state.servers) if (s.user) keepAccount(keyOfServer(s), s.user.email);
    // The app's own sign-in to this computer's server selects it where none was, or changes who is signed
    // in to the one the window is on, and tells no page.
    if (followSelection && chosen && !chosen.needsReload && this.deps.shown) {
      const signedInAs = chosen.signedIn ? (chosen.user?.id ?? null) : null;
      if (this.deps.shown() !== selected || (this.deps.windowUser && this.deps.windowUser() !== signedInAs)) this.deps.announce?.(state);
    }
    // What was read stays up while it is read again.
    const reads: Record<string, ServerRead> = {};
    for (const [key, read] of Object.entries(this.state.reads)) {
      if (others.get(key)?.user!.id === this.readFor.get(key)) reads[key] = read;
    }
    this.set({ listed: true, servers: state.servers, selected, managed: state.managed, reads, ...hosted });
    await readEach(
      [...others.keys()],
      AT_ONCE,
      async (key): Promise<ServerRead> => {
        const server = others.get(key)!;
        try {
          const list = await withTimeout(this.deps.read(server), this.deps.timeoutMs);
          this.failures.delete(key);
          return { status: 'ok', list };
        } catch (err) {
          this.failures.set(key, err);
          if (err instanceof ServerClientError && err.status === 401) return { status: 'signed-out', list: null };
          const before = this.readFor.get(key) === server.user!.id ? (this.state.reads[key]?.list ?? null) : null;
          return { status: 'unreachable', list: before ?? (await this.deps.kept(key, server.user!.id).catch(() => null)) };
        }
      },
      (key, read) => {
        if (!read) return;
        this.readFor.set(key, others.get(key)!.user!.id);
        this.set({ reads: { ...this.state.reads, [key]: read } });
      },
      current,
    );
  }

  /** Why a server was last not read, for telling no answer from an error. */
  failure(key: string): unknown {
    return this.failures.get(key);
  }
}

async function keptList(key: string, userId: string): Promise<ServerSessionsResponse | null> {
  const cache = offlineCacheFor(key);
  const who = await cache?.whoWasSignedIn();
  if (!cache || !who || who.data.id !== userId || Date.now() - who.at > MAX_OFFLINE_AGE_MS) return null;
  return (await cache.loadList(userId))?.data ?? null;
}

/** A client that reaches one server of the list with its own token, whichever server the window is on. */
export function pinnedClient({ origin, hostId }: Pick<DesktopServerInfo, 'origin' | 'hostId'>, bridge: DesktopServersBridge) {
  const { fetchImpl } = desktopServerConnection(serverAddress(origin, hostId, bridge), bridge);
  return createServerClient((input, init) => fetchImpl(String(input), init));
}

let shared: ServerDirectory | null = null;

/** The one for this window; null in a browser, which has its own server only. */
export function serverDirectory(): ServerDirectory | null {
  const bridge = desktop()?.servers;
  if (!bridge) return null;
  shared ??= new ServerDirectory({
    list: () => bridge.list(),
    host: hostBridge() ?? null,
    read: (server) => pinnedClient(server, bridge).listSessions(),
    kept: keptList,
    timeoutMs: TIMEOUT_MS,
    shown: () => serverWorkspace.remoteServer?.storageKey ?? null,
    windowUser: () => serverWorkspace.userId,
    announce: notifyDesktopServerChanged,
  });
  return shared;
}

const none = () => () => {};
const empty = () => EMPTY;

export function useServerDirectory(): DirectoryState {
  const directory = serverDirectory();
  return useSyncExternalStore(directory?.subscribe ?? none, directory?.getSnapshot ?? empty, empty);
}
