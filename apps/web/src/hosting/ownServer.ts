// Going to this computer's own server from the hosting window: choosing it, loading the page again
// where it may not connect to it yet (as after joining), and saying where to go afterwards.
import { notifyDesktopServerChanged } from '../connect/desktopServer.ts';
import type { DesktopHostBridge, DesktopJoinBridge, DesktopServersBridge } from '../desktop/host.ts';

export type HostNext = 'create-project' | 'invite' | 'sign-in';

export interface OwnServerApp {
  servers: Pick<DesktopServersBridge, 'list' | 'select' | 'reload'>;
  join?: Pick<DesktopJoinBridge, 'reload'>;
}

type Held = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

const KEY = 'rc.hostNext';

/**
 * `reloading` carries on in the new page (takeHostNext). `unsaved`: it was not loaded again, and the
 * server chosen before still is. `gone`: the list no longer has it.
 */
export async function openOwnServer(app: OwnServerApp, server: string, next: HostNext, storage: Held): Promise<'ready' | 'reloading' | 'unsaved' | 'gone'> {
  const named = (s: { hostId: string | null }) => !!s.hostId && `host:${s.hostId}` === server;
  const before = await app.servers.list();
  if (!before.servers.some(named)) return 'gone';
  const state = await app.servers.select(server);
  const entry = state.servers.find(named);
  if (!entry) return 'gone';
  if (!entry.needsReload) {
    notifyDesktopServerChanged(state);
    return 'ready';
  }
  storage.setItem(KEY, JSON.stringify({ server, next }));
  // Joining's reload refuses while anything would be lost by it.
  if (app.join) {
    if (await app.join.reload()) return 'reloading';
    storage.removeItem(KEY);
    // A hosted server is named by its key, an ordinary one by its origin.
    const chosen = before.servers.find((s) => s.origin === before.selectedOrigin);
    await app.servers.select(chosen?.hostId ? `host:${chosen.hostId}` : before.selectedOrigin).catch(() => {});
    return 'unsaved';
  }
  await app.servers.reload();
  return 'reloading';
}

export interface TrayInvite {
  bridge: Pick<DesktopHostBridge, 'state' | 'takeRequest'>;
  app: OwnServerApp | null;
  storage: Held;
  /** Signed in or about to be: go on to the invitation. */
  show: (server: string) => void;
  /** Where it cannot be gone to from here: the hosting window says why. */
  explain: () => void;
}

/** **Invite people…** in the notification area: the same way as from the hosting window. */
export async function answerTrayInvite({ bridge, app, storage, show, explain }: TrayInvite): Promise<void> {
  if ((await bridge.takeRequest()) !== 'invite') return;
  const { server } = await bridge.state();
  if (!server || !app) return explain();
  const outcome = await openOwnServer(app, server, 'invite', storage);
  if (outcome === 'ready') show(server);
  else if (outcome !== 'reloading') explain();
}

export interface OwnWorkspace {
  readonly storageKey: string | null;
  getSnapshot(): { phase: string; offline: unknown; needsServer: boolean };
  reconnect(): Promise<void>;
}

/**
 * For each thing hosting says: once this app is signed in to its own server, a page on that server
 * that could not reach it asks again at once rather than at its next retry.
 */
export function reconnectWhenOwnServerIsBack(workspace: OwnWorkspace) {
  let was = false;
  return (view: { ownHost?: string; server?: string }): void => {
    const is = view.ownHost === 'connected';
    if (is && !was && view.server === workspace.storageKey) {
      const { phase, offline, needsServer } = workspace.getSnapshot();
      if (offline || needsServer || phase === 'unreachable') void workspace.reconnect();
    }
    was = is;
  };
}

/** Where a page that was loaded again for it is to go, once. */
export function takeHostNext(storage: Held): { server: string; next: HostNext } | null {
  try {
    const kept: unknown = JSON.parse(storage.getItem(KEY) ?? 'null');
    storage.removeItem(KEY);
    const { server, next } = (kept ?? {}) as { server?: unknown; next?: unknown };
    const known = next === 'create-project' || next === 'invite' || next === 'sign-in';
    return typeof server === 'string' && known ? { server, next } : null;
  } catch {
    return null;
  }
}
