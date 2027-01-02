// A window is told by message when another signs out or changes account, and looks for itself when it
// is brought back to. One that misses the message and stays in the background does neither, so while
// it shows a project drawing it also looks every few seconds. What it finds goes where the message
// goes (ServerWorkspace.heardElsewhere).
import type { DesktopServersBridge } from '../desktop/host.ts';
import { desktop } from '../desktop/host.ts';
import { storageKeyOf } from '../connect/serverAddress.ts';
import { serverWorkspace } from './serverWorkspace.ts';

/** Rings once, at its next tick, for each call of `next`, until stopped. It ticks every few seconds. */
export interface Timer {
  next(): void;
  stop(): void;
}

export interface AccountWatchDeps {
  /** Who is signed in now: null for nobody, undefined where it cannot be told. */
  account(): Promise<string | null | undefined>;
  /** Who this window takes to be signed in. */
  userId(): string | null;
  /** Whether the window is already asking the server who is. */
  asking(): boolean;
  heard(userId: string | null): void;
  timer(ring: () => void): Timer;
}

/**
 * The desktop app's main process holds each server's sign-in, so it is asked first hand and nothing is
 * sent to the server: one that is offline or slow cannot look like a sign-out.
 */
export async function desktopAccount(bridge: Pick<DesktopServersBridge, 'list'>, server: string): Promise<string | null | undefined> {
  const entry = (await bridge.list()).servers.find((s) => storageKeyOf(s.origin, s.hostId) === server);
  if (!entry?.signedIn) return null;
  return entry.user?.id;
}

/**
 * The timer of a worker: a page left in the background has its own timers slowed to one a minute,
 * a worker has not.
 */
function workerTimer(ring: () => void): Timer {
  const worker = new Worker(new URL('./accountWatch.worker.ts', import.meta.url), { type: 'module' });
  let wanted = false;
  worker.onmessage = () => {
    if (!wanted) return;
    wanted = false;
    ring();
  };
  return { next: () => void (wanted = true), stop: () => worker.terminate() };
}

const appDeps: AccountWatchDeps = {
  account: async () => {
    const bridge = desktop()?.servers;
    if (bridge && serverWorkspace.remoteServer) return desktopAccount(bridge, serverWorkspace.storageKey);
    // A browser keeps the sign-in in a cookie no page can read, so only the server can say.
    return (await serverWorkspace.client.me())?.id ?? null;
  },
  userId: () => serverWorkspace.userId,
  asking: () => serverWorkspace.asking,
  heard: (userId) => serverWorkspace.heardElsewhere(userId),
  timer: workerTimer,
};

/**
 * Watches, until the returned function is called, for the account to stop being `owner`, whose drawings
 * are open. It only ever moves the window away from them: their signing in again is left to the message
 * and to coming back to the window, as before.
 */
export function watchAccount(owner: string, deps: AccountWatchDeps = appDeps): () => void {
  let stopped = false;
  /** Whether the source has named anyone: until it has, its "nobody" is not a sign-out. */
  let named = false;
  let timer: Timer | null = null;

  const look = async () => {
    let seen: string | null | undefined;
    try {
      seen = await deps.account();
    } catch {
      seen = undefined; // No answer changes nothing.
    }
    if (stopped) return;
    if (seen) named = true;
    const current = deps.userId();
    const changed = seen === null ? named && current === owner : seen !== undefined && seen !== owner && seen !== current;
    if (changed && !deps.asking()) deps.heard(seen!);
    // The next one is set only now, so that no two overlap.
    timer?.next();
  };

  timer = deps.timer(() => void look());
  void look();
  return () => {
    stopped = true;
    timer?.stop();
  };
}
