import type { Backend } from './types';

/** Small per-browser memory for sessions: the one to rejoin, recent ones, and host keys. */

export function readLocal<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

// Kept in this browser on purpose: a session's link key is the same secret its invite link carries after #.
export function writeLocal(key: string, value: unknown) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Remembered for this visit only.
  }
}

const CURRENT_KEY = 'nb.studio.current';
const RECENT_KEY = 'nb.studio.recent';

export interface SessionRef {
  backend: Backend;
  id: string;
}

export interface RecentSession extends SessionRef {
  name: string;
  joinedAt: number;
  /** Removed from the list: hidden under Active, shown under All with a Restore button. */
  removed?: boolean;
}

/** Sessions this browser has created or joined, newest first: the Sessions list. */
export function recentSessions(): RecentSession[] {
  // Older builds also kept redcolumn server sessions (no backend, or 'server') and Google Drive
  // sessions ('drive'): they are dropped.
  return readLocal<(Omit<RecentSession, 'backend'> & { backend?: string })[]>(RECENT_KEY, []).filter((r): r is RecentSession => isBackend(r.backend));
}

/** The sessions this browser is in (it can be in several at once), rejoined on the next visit. */
export function currentSessions(): SessionRef[] {
  // Older builds kept one session (an id string, or one ref), and also server sessions: dropped.
  const cur = readLocal<{ backend?: string; id: string }[] | { backend?: string; id: string } | string | null>(CURRENT_KEY, null);
  if (!cur || typeof cur === 'string') return [];
  return (Array.isArray(cur) ? cur : [cur]).filter((r): r is SessionRef => isBackend(r.backend));
}

const isBackend = (b: string | undefined): b is Backend => b === 'onedrive' || b === 'folder' || b === 'relay';

export function rememberSession(ref: SessionRef, name: string) {
  const recent = recentSessions().filter((r) => r.id !== ref.id);
  writeLocal(RECENT_KEY, [{ ...ref, name, joinedAt: Date.now() }, ...recent].slice(0, 40));
  writeLocal(CURRENT_KEY, [...currentSessions().filter((r) => r.id !== ref.id), { backend: ref.backend, id: ref.id }]);
}

/** Stops rejoining a session on the next visit (after leaving it). */
export function forgetCurrentSession(id: string) {
  writeLocal(CURRENT_KEY, currentSessions().filter((r) => r.id !== id));
}

/** Removes a session from the Sessions list: it moves to All, tagged Removed, until restored. */
export function forgetRecentSession(id: string) {
  writeLocal(RECENT_KEY, recentSessions().map((r) => (r.id === id ? { ...r, removed: true } : r)));
  forgetCurrentSession(id);
}

/** Takes a session off the list for good (it was ended, so there is nothing to rejoin). */
export function dropRecentSession(id: string) {
  writeLocal(RECENT_KEY, recentSessions().filter((r) => r.id !== id));
  forgetCurrentSession(id);
}

/** Puts a removed session back in the Sessions list. */
export function restoreRecentSession(id: string) {
  writeLocal(RECENT_KEY, recentSessions().map((r) => (r.id === id ? { ...r, removed: undefined } : r)));
}

/**
 * A link that opens the app and joins a session: `?onedrive=<share id>` or `?relay=<session id>`.
 * A session in a folder on this computer has none (each person opens the folder itself), so it is
 * empty.
 */
export function inviteLink(ref: SessionRef): string {
  if (ref.backend === 'folder') return '';
  const url = new URL(typeof window === 'undefined' ? 'http://localhost/' : window.location.href);
  url.search = '';
  url.hash = '';
  url.searchParams.set(ref.backend === 'relay' ? 'relay' : 'onedrive', ref.id);
  return url.href;
}
