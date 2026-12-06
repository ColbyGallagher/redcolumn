/**
 * Where each tool group of the simplified toolbar is docked: in the top toolbar, or in a rail down the left
 * or right of the drawing. Pure logic (no DOM), so it is tested without a browser.
 */
export type ToolDock = 'top' | 'left' | 'right';

export interface ToolDockLayout {
  /** Group id → where it is docked (a group not listed is on top). */
  docks: Record<string, ToolDock>;
  /** Every group id in display order; each dock shows its own groups in this order. */
  order: string[];
  /** Groups locked in place: no grip, so they cannot be dragged. */
  locked: string[];
}

const DOCKS: readonly ToolDock[] = ['top', 'left', 'right'];

/** Fills in missing groups (on top, in their default place) and drops ones that no longer exist. */
export function normalizeDockLayout(layout: Partial<ToolDockLayout> | null | undefined, ids: readonly string[]): ToolDockLayout {
  const known = new Set(ids);
  const order = (layout?.order ?? []).filter((id, i, all) => known.has(id) && all.indexOf(id) === i);
  for (const id of ids) if (!order.includes(id)) order.push(id);
  const docks: Record<string, ToolDock> = {};
  for (const id of order) {
    const d = layout?.docks?.[id];
    docks[id] = d && DOCKS.includes(d) ? d : 'top';
  }
  const locked = (layout?.locked ?? []).filter((id, i, all) => known.has(id) && all.indexOf(id) === i);
  return { docks, order, locked };
}

/** The ids docked in `dock`, in display order. */
export function groupsInDock(layout: ToolDockLayout, dock: ToolDock): string[] {
  return layout.order.filter((id) => layout.docks[id] === dock);
}

/**
 * Moves group `id` into `dock`, just before (or, with `after`, just after) `targetId`, or to the end of the
 * dock when there is no target. Dropping a group on itself changes nothing.
 */
export function moveToolGroup(layout: ToolDockLayout, id: string, dock: ToolDock, targetId: string | null = null, after = false): ToolDockLayout {
  if (!(id in layout.docks) || id === targetId || layout.locked.includes(id)) return layout;
  const order = layout.order.filter((g) => g !== id);
  const at = targetId === null ? -1 : order.indexOf(targetId);
  if (at < 0) {
    // After the last group already in that dock, so the order within the other docks stays as it was.
    const last = order.map((g, i) => (layout.docks[g] === dock ? i : -1)).reduce((a, b) => Math.max(a, b), -1);
    order.splice(last + 1, 0, id);
  } else order.splice(at + (after ? 1 : 0), 0, id);
  return { ...layout, docks: { ...layout.docks, [id]: dock }, order };
}

/** Locks group `id` where it is (or unlocks it). */
export function setToolGroupLocked(layout: ToolDockLayout, id: string, locked: boolean): ToolDockLayout {
  if (!(id in layout.docks) || layout.locked.includes(id) === locked) return layout;
  return { ...layout, locked: locked ? [...layout.locked, id] : layout.locked.filter((g) => g !== id) };
}

export function parseDockLayout(text: string | null, ids: readonly string[]): ToolDockLayout {
  try {
    return normalizeDockLayout(text ? (JSON.parse(text) as Partial<ToolDockLayout>) : null, ids);
  } catch {
    return normalizeDockLayout(null, ids);
  }
}
