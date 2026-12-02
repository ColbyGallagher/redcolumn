/*
 * The server's views in the main area: the overview of someone's projects, and one project's home.
 * Each has a tab in the left pane's row, before the document tabs. A pane shows one thing at a
 * time, so while a view is in front the left pane has no document in front: what acts on "the
 * document in front" cannot reach one that is out of sight.
 */

export type ServerView = { kind: 'projects' } | { kind: 'project'; projectId: string };

export interface ServerViewTabs {
  /** The views with a tab, in the order their tabs are shown. */
  tabs: readonly ServerView[];
  /** The key of the view in front, or null while none is. */
  front: string | null;
  /** The key of the view in front last, for when a view is wanted and none was named. */
  recent: string | null;
}

export const NO_SERVER_VIEWS: ServerViewTabs = { tabs: [], front: null, recent: null };

export const OVERVIEW: ServerView = { kind: 'projects' };

export const projectView = (projectId: string): ServerView => ({ kind: 'project', projectId });

/** A view's tab key: never a document's tab id. */
export const viewKey = (view: ServerView): string => (view.kind === 'projects' ? 'view:projects' : `view:project:${view.projectId}`);

const find = (state: ServerViewTabs, key: string | null): ServerView | null =>
  (key === null ? undefined : state.tabs.find((v) => viewKey(v) === key)) ?? null;

export const frontView = (state: ServerViewTabs): ServerView | null => find(state, state.front);

/** The view to go to when no particular one is asked for: the one in front last, or else the last tab. */
export const recentView = (state: ServerViewTabs): ServerView | null => find(state, state.recent) ?? state.tabs.at(-1) ?? null;

/** Brings a view to the front, giving it a tab at the end if it has none. */
export function showView(state: ServerViewTabs, view: ServerView): ServerViewTabs {
  const key = viewKey(view);
  if (state.front === key) return state;
  return { tabs: find(state, key) ? state.tabs : [...state.tabs, view], front: key, recent: key };
}

/** A document has come to the front, in the view's place. The tabs stay. */
export const leaveView = (state: ServerViewTabs): ServerViewTabs => (state.front === null ? state : { ...state, front: null });

/** Closes a view's tab. With it in front, nothing is in front afterwards. */
export function closeView(state: ServerViewTabs, key: string): ServerViewTabs {
  const index = state.tabs.findIndex((v) => viewKey(v) === key);
  if (index < 0) return state;
  const tabs = state.tabs.filter((_, i) => i !== index);
  const beside = tabs[Math.min(index, tabs.length - 1)];
  return {
    tabs,
    front: state.front === key ? null : state.front,
    recent: state.recent === key ? (beside ? viewKey(beside) : null) : state.recent,
  };
}

/** A tab in the left pane's row, which holds the views' tabs and then the documents'. */
export type PaneTab = { kind: 'view'; view: ServerView } | { kind: 'document'; id: string };

const row = (views: ServerViewTabs, documents: readonly string[]): PaneTab[] => [
  ...views.tabs.map((view): PaneTab => ({ kind: 'view', view })),
  ...documents.map((id): PaneTab => ({ kind: 'document', id })),
];

const isTab = (tab: PaneTab, key: string) => (tab.kind === 'view' ? viewKey(tab.view) === key : tab.id === key);

/**
 * What comes to the front when the view in front is closed: the tab that takes its place in the
 * row, or the one before it when it was the last, as with document tabs. Null when it was the only
 * tab. `views` is the state before closing.
 */
export function tabAfterClosing(views: ServerViewTabs, documents: readonly string[], key: string): PaneTab | null {
  const index = views.tabs.findIndex((v) => viewKey(v) === key);
  if (index < 0) return null;
  const rest = row(closeView(views, key), documents);
  return rest[Math.min(index, rest.length - 1)] ?? null;
}

/** The tab `step` places along the row from the one with `current`'s key, wrapping at the ends. */
export function tabAlong(views: ServerViewTabs, documents: readonly string[], current: string, step: 1 | -1): PaneTab | null {
  const tabs = row(views, documents);
  const index = tabs.findIndex((t) => isTab(t, current));
  return index < 0 || tabs.length < 2 ? null : tabs[(index + step + tabs.length) % tabs.length]!;
}

/**
 * What the left pane needs when a view has gone from the front and nothing has taken its place,
 * such as when its tab was closed for someone signing out: the document in front before it, or
 * else its last one. With none there and some in the right pane, the split closes, which brings
 * them across.
 */
export function afterViewGone(
  behind: string | null,
  documents: readonly string[],
  otherPane: readonly string[],
): { kind: 'document'; id: string } | { kind: 'unsplit' } | null {
  const id = behind !== null && documents.includes(behind) ? behind : documents.at(-1);
  if (id !== undefined) return { kind: 'document', id };
  return otherPane.length ? { kind: 'unsplit' } : null;
}
