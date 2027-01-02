import { forgetDrawings } from '../review/serverDrawings.ts';
import { noteSignOut } from '../review/signOutMarks.ts';
import { keepAccount } from './lastAccounts.ts';
import { forgetReloaded } from './reloadMark.ts';
import type { DesktopServersBridge, DesktopServersState } from '../desktop/host.ts';
import type { OfflineCache } from '../review/offlineCache.ts';
import { offlineCacheFor, type ServerWorkspace } from '../review/serverWorkspace.ts';

/** A server picked in Preferences: its storage key (serverAddress.ts) and who it is listed as signed in to. */
export interface PickedServer {
  key: string;
  userId: string | null;
}

type Workspace = Pick<ServerWorkspace, 'remoteServer' | 'signOut' | 'tellSignedOut'>;
type CacheFor = (storageKey: string) => OfflineCache | null;

// Another window may have switched the app's selected server, so what counts is the one this window is on.
const isOn = (workspace: Workspace, key: string): boolean => workspace.remoteServer?.storageKey === key;

/**
 * Drops what this device keeps of `server`, as ending a session does: for the person listed, which
 * may be out of date, and for the one it would open as offline. The function returned drops it for
 * the same people again, for what was saved meanwhile.
 */
async function dropCopy({ key, userId }: PickedServer, cacheFor: CacheFor): Promise<() => Promise<void>> {
  const cache = cacheFor(key);
  const marked = await cache?.whoWasSignedIn().catch(() => null);
  const people = [...new Set([userId, marked?.data.id])].filter((id) => typeof id === 'string');
  const drop = async () => {
    try {
      for (const id of people) await cache?.forget(id);
    } catch (err) {
      console.warn('Could not drop the copy of the projects:', err);
    }
  };
  await drop();
  return drop;
}

/**
 * Signs out of the server picked. False when the person chose to stay signed in.
 */
export async function signOutServer(
  server: PickedServer,
  workspace: Workspace,
  bridge: Pick<DesktopServersBridge, 'signOut'>,
  settleDrafts: () => Promise<boolean>,
  cacheFor: CacheFor = offlineCacheFor,
): Promise<boolean> {
  if (isOn(workspace, server.key) && !(await settleDrafts())) return false;
  // Before the server is told, which can take a while, and again after.
  const dropAgain = await dropCopy(server, cacheFor);
  try {
    // Looked at again: the window may have changed server while drafts were asked about.
    if (isOn(workspace, server.key)) await workspace.signOut(server.key);
    else {
      await bridge.signOut(server.key);
      noteSignOut(server.key);
      forgetDrawings({ server: server.key });
    }
    // The tokens are gone, so another window on that server cannot save the copy again.
    workspace.tellSignedOut(server.key);
  } finally {
    await dropAgain();
  }
  return true;
}

/**
 * Removes the server picked, signing out of it. `wasHere` says the window was on it, and has to be
 * moved off. Null when the person chose to stay signed in.
 */
export async function removeServer(
  server: PickedServer,
  workspace: Workspace,
  bridge: Pick<DesktopServersBridge, 'remove'>,
  settleDrafts: () => Promise<boolean>,
  cacheFor: CacheFor = offlineCacheFor,
): Promise<{ state: DesktopServersState; wasHere: boolean } | null> {
  if (isOn(workspace, server.key) && !(await settleDrafts())) return null;
  const dropAgain = await dropCopy(server, cacheFor);
  // Removing signs out in any case, so a sign-out that fails does not stop it.
  const here = isOn(workspace, server.key);
  if (here) {
    await workspace.signOut(server.key).catch((err: unknown) => console.warn('Could not sign out:', err));
  }
  try {
    const state = await bridge.remove(server.key);
    // The one this window is on was counted as it was signed out of.
    if (!here) noteSignOut(server.key);
    workspace.tellSignedOut(server.key);
    keepAccount(server.key, null);
    // Added again, it may be connected to only after the page is loaded again.
    forgetReloaded(server.key);
    return { state, wasHere: isOn(workspace, server.key) };
  } finally {
    await dropAgain();
  }
}
