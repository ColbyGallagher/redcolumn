// Which hosted server this window was last loaded again for, so that it is done once. Kept for the
// window's session only.
const KEY = 'rc.reloadedFor';

const store = (): Storage | null => (typeof window === 'undefined' ? null : (window.sessionStorage ?? null));

export const wasReloadedFor = (server: string): boolean => store()?.getItem(KEY) === server;

export const markReloaded = (server: string): void => void store()?.setItem(KEY, server);

/** For a server taken off the list. */
export function forgetReloaded(server: string): void {
  if (wasReloadedFor(server)) store()?.removeItem(KEY);
}
