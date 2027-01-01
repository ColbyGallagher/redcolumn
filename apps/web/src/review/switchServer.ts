// Changing which server the desktop app is on, from the Projects panel and the chooser.
import { msg } from '@nb/i18n';
import { notifyDesktopServerChanged } from '../connect/desktopServer.ts';
import { desktop } from '../desktop/host.ts';
import { isIssuingFor } from './issuingDrafts.ts';
import type { ServerView } from './serverViews.ts';
import { serverWorkspace } from './serverWorkspace.ts';

export interface SwitchDeps {
  /** The key of the server the window is on. */
  current(): string;
  /** Something under way on it would be stopped by leaving: an upload, or else 'export'. */
  busy(): boolean | 'export';
  ask(question: string): boolean;
  select(key: string | null): Promise<void>;
}

const appDeps: SwitchDeps = {
  current: () => serverWorkspace.remoteServer?.storageKey ?? '',
  busy: () => {
    const { uploads } = serverWorkspace.getSnapshot();
    const userId = serverWorkspace.userId;
    const work = serverWorkspace.workUnderWay();
    if (work === 'upload' || Object.values(uploads).some((u) => u.busy)) return true;
    if (!!userId && isIssuingFor({ origin: serverWorkspace.storageKey, userId })) return true;
    return work === 'export' && 'export';
  },
  ask: (question) => confirm(question),
  select: async (key) => {
    const bridge = desktop()!.servers!;
    notifyDesktopServerChanged(await bridge.select(key));
  },
};

/**
 * Whether the server shown may be left for `key`, `null` for none. Changes not yet sent stay with their
 * documents and on this computer; an upload or export under way would not, so it is asked about.
 */
export function mayLeave(key: string | null, name: string, deps: SwitchDeps = appDeps): boolean {
  const busy = deps.current() !== key && deps.busy();
  if (!busy) return true;
  if (busy === 'export') {
    return deps.ask(
      key === null
        ? msg('An export is still under way, and disconnecting stops it. Disconnect anyway?')
        : msg('An export is still under way, and changing to {server} stops it. Change anyway?', { server: name }),
    );
  }
  return deps.ask(
    key === null
      ? msg('An upload is still under way, and disconnecting stops it. Disconnect anyway?')
      : msg('An upload is still under way, and changing to {server} stops it. Change anyway?', { server: name }),
  );
}

/**
 * Selects the server `key`, or disconnects. `first` is what has to be done before it, such as signing
 * in: with it, the server already shown is selected again. False: left as it was.
 */
export async function changeServer(key: string | null, name: string, deps: SwitchDeps = appDeps, first?: () => Promise<unknown>): Promise<boolean> {
  if (!first && deps.current() === key) return true;
  if (!mayLeave(key, name, deps)) return false;
  await first?.();
  await deps.select(key);
  return true;
}

export interface SignedInWorkspace {
  readonly storageKey: string;
  readonly userId: string | null;
  getSnapshot(): { list: unknown };
  subscribe(listener: () => void): () => void;
  showView(view: ServerView): void;
}

/** Shows `view` once the window is signed in to the server `key` and has its list. Given up if it goes elsewhere. */
export function showOnceSignedIn(workspace: SignedInWorkspace, key: string, view: ServerView): () => void {
  let off: (() => void) | null = null;
  let done = false;
  const stop = () => {
    done = true;
    off?.();
  };
  const look = () => {
    if (done) return;
    if (workspace.storageKey !== key) return stop();
    // Not before the list: the views kept from before come back with it, and would cover this one.
    if (!workspace.userId || !workspace.getSnapshot().list) return;
    stop();
    workspace.showView(view);
  };
  off = workspace.subscribe(look);
  look();
  return stop;
}
