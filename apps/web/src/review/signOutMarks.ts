// Signing out of a server on purpose closes its drawings in every window, which an expired sign-in or
// a server out of reach must not do. The server answers all of them alike, so the signing out is
// counted here, on this device, where each window can read it: a drawing closes once the count for
// its server has moved since it was opened.

type Store = Pick<Storage, 'getItem' | 'setItem'>;

const PREFIX = 'redcolumn.signOuts:';
/** This window's own, so that it closes its drawings where storage is blocked. */
const here = new Map<string, number>();
const listeners = new Set<() => void>();

function stored(server: string, storage?: Store): number {
  try {
    return Number((storage ?? globalThis.localStorage).getItem(PREFIX + server)) || 0;
  } catch {
    return 0;
  }
}

/** How often the server kept under `server` has been signed out of on purpose. */
export function signOutCount(server: string, storage?: Store): number {
  return Math.max(stored(server, storage), here.get(server) ?? 0);
}

export function noteSignOut(server: string, storage?: Store): void {
  const count = signOutCount(server, storage) + 1;
  here.set(server, count);
  try {
    (storage ?? globalThis.localStorage).setItem(PREFIX + server, String(count));
  } catch {
    // Storage may be full or blocked. The other windows then only lock their drawings.
  }
  for (const listener of [...listeners]) listener();
}

/** Calls `listener` when a server has been signed out of on purpose, here or in another window. */
export function onSignOut(listener: () => void): () => void {
  listeners.add(listener);
  // Storage tells the other windows of a change, also those left in the background.
  const heard = (e: StorageEvent) => {
    if (e.key?.startsWith(PREFIX)) listener();
  };
  if (typeof window !== 'undefined') window.addEventListener('storage', heard);
  return () => {
    listeners.delete(listener);
    if (typeof window !== 'undefined') window.removeEventListener('storage', heard);
  };
}
