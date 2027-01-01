// Going to this computer's own server from the hosting window: choosing it, loading the page again
// where it may not connect to it yet (as after joining), and saying where to go afterwards.
import { notifyDesktopServerChanged } from '../connect/desktopServer.ts';
import { removeServer } from '../connect/signOutServer.ts';
import { mayLeave } from '../review/switchServer.ts';
import type { DesktopHostBridge, DesktopJoinBridge, DesktopServersBridge } from '../desktop/host.ts';

export type HostNext = 'create-project' | 'invite' | 'sign-in';

export interface OwnServerApp {
  servers: Pick<DesktopServersBridge, 'list' | 'select' | 'reload'>;
  join?: Pick<DesktopJoinBridge, 'reload'>;
  /** Asks before the server shown is left while something is under way on it. */
  mayLeave?: (key: string, name: string) => boolean;
}

type Held = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

const KEY = 'rc.hostNext';

/**
 * `reloading` carries on in the new page (takeHostNext). `unsaved`: it was not loaded again, and the
 * server chosen before still is. `gone`: the list no longer has it. `kept`: the person stayed.
 */
export async function openOwnServer(app: OwnServerApp, server: string, next: HostNext, storage: Held): Promise<'ready' | 'reloading' | 'unsaved' | 'gone' | 'kept'> {
  const named = (s: { hostId: string | null }) => !!s.hostId && `host:${s.hostId}` === server;
  const before = await app.servers.list();
  const known = before.servers.find(named);
  if (!known) return 'gone';
  if (!(app.mayLeave ?? mayLeave)(server, known.name ?? known.origin)) return 'kept';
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

/**
 * Takes this computer's own server off the app's list once hosting is removed, as **Remove** in
 * Preferences does: signed out, and the documents kept offline for it dropped. Unsent drafts were
 * asked about while it still ran.
 */
export async function forgetServer(
  server: string,
  servers: Pick<DesktopServersBridge, 'list' | 'remove'>,
  workspace: Parameters<typeof removeServer>[1],
  cacheFor?: Parameters<typeof removeServer>[4],
): Promise<void> {
  const entry = (await servers.list()).servers.find((s) => !!s.hostId && `host:${s.hostId}` === server);
  if (!entry) return;
  const removed = await removeServer({ key: server, userId: entry.user?.id ?? null }, workspace, servers, async () => true, cacheFor);
  if (removed?.wasHere) notifyDesktopServerChanged(removed.state);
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
  else if (outcome !== 'reloading' && outcome !== 'kept') explain();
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
