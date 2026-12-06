import { parseDockLayout, setToolGroupLocked, type ToolDockLayout } from './toolbarDock';

/**
 * The tool groups' dock layout, shared by the toolbar (which draws and drags the groups) and the right-click
 * menu (which locks them), and kept in this browser's storage.
 */
const KEY = 'nb.toolbarDock';

/** Every group id, set by the toolbar before it first reads the layout. */
let groupIds: readonly string[] = [];
let layout: ToolDockLayout | null = null;
const listeners = new Set<() => void>();

export function configureDockGroups(ids: readonly string[]) {
  groupIds = ids;
}

export function getDockLayout(): ToolDockLayout {
  if (!layout) {
    let text: string | null = null;
    try {
      text = localStorage.getItem(KEY);
    } catch {
      // Storage unavailable: the default layout.
    }
    layout = parseDockLayout(text, groupIds);
  }
  return layout;
}

export function setDockLayout(next: ToolDockLayout) {
  layout = next;
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    // Not saved: the layout holds until the page reloads.
  }
  for (const l of listeners) l();
}

export function subscribeDockLayout(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export function isToolGroupLocked(id: string) {
  return getDockLayout().locked.includes(id);
}

export function lockToolGroup(id: string, locked: boolean) {
  setDockLayout(setToolGroupLocked(getDockLayout(), id, locked));
}
