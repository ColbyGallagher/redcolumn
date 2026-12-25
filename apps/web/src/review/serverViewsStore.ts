import { NO_SERVER_VIEWS, projectView, viewKey, OVERVIEW, type ServerView, type ServerViewTabs } from './serverViews.ts';

/*
 * The server's view tabs kept on this device, so a reload brings back the overview and project
 * views that were open. They are kept for each person on each server, and read back only for the
 * person signed in: someone else signing in here never sees them.
 */

/** Where one person's view tabs are kept. Both may throw, as browser storage can. */
export interface ViewStore {
  load(userId: string): string | null;
  /** Keeps `text` for `userId`, or forgets what was kept when it is null. */
  save(userId: string, text: string | null): void;
}

/** The text kept for a set of view tabs. */
export function serializeViews(views: ServerViewTabs): string {
  return JSON.stringify({ v: 1, tabs: views.tabs, front: views.front });
}

const isString = (value: unknown): value is string => typeof value === 'string' && value !== '';

/** The view tabs in kept text, or null when it holds none that can be read. */
export function parseViews(text: string | null): ServerViewTabs | null {
  if (text === null) return null;
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  if (!data || typeof data !== 'object') return null;
  const { v, tabs, front } = data as { v?: unknown; tabs?: unknown; front?: unknown };
  if (v !== 1 || !Array.isArray(tabs)) return null;
  const seen = new Set<string>();
  const read: ServerView[] = [];
  for (const tab of tabs as unknown[]) {
    const entry = tab as { kind?: unknown; projectId?: unknown } | null;
    const view = entry?.kind === 'projects' ? OVERVIEW : entry?.kind === 'project' && isString(entry.projectId) ? projectView(entry.projectId) : null;
    if (!view || seen.has(viewKey(view))) continue;
    seen.add(viewKey(view));
    read.push(view);
  }
  if (!read.length) return null;
  const inFront = typeof front === 'string' && seen.has(front) ? front : null;
  return { tabs: read, front: inFront, recent: inFront };
}

/**
 * `views` without the project views of projects not in `projects`, or that the person is not a
 * member of (they cannot be opened). With the one in front gone, none is in front.
 */
export function viewsOfProjects(views: ServerViewTabs, projects: readonly { id: string; role?: string | null }[]): ServerViewTabs {
  const open = new Set(projects.filter((p) => p.role).map((p) => p.id));
  const tabs = views.tabs.filter((v) => v.kind === 'projects' || open.has(v.projectId));
  if (tabs.length === views.tabs.length) return views;
  const keys = new Set(tabs.map(viewKey));
  const front = views.front !== null && keys.has(views.front) ? views.front : null;
  return tabs.length ? { tabs, front, recent: front } : NO_SERVER_VIEWS;
}

/**
 * `kept` first, then what has been opened since that it does not already hold. With a document in
 * front (`documentInFront`), a kept front view stays behind it rather than covering what was opened since.
 */
export function mergeViews(kept: ServerViewTabs, current: ServerViewTabs, documentInFront = false): ServerViewTabs {
  const keys = new Set(kept.tabs.map(viewKey));
  const tabs = [...kept.tabs, ...current.tabs.filter((v) => !keys.has(viewKey(v)))];
  // A view brought to the front since is the one in front.
  const front = documentInFront ? current.front : (current.front ?? kept.front);
  return { tabs, front, recent: current.recent ?? kept.front ?? front };
}

/** Browser `localStorage`, under keys naming the server's storage key. Failures are not thrown. */
export function localViewStore(server: string, storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>): ViewStore {
  const keyOf = (userId: string) => `redcolumn.serverViews:${server}:${userId}`;
  const area = () => storage ?? globalThis.localStorage;
  return {
    load: (userId) => area().getItem(keyOf(userId)),
    save: (userId, text) => (text === null ? area().removeItem(keyOf(userId)) : area().setItem(keyOf(userId), text)),
  };
}
