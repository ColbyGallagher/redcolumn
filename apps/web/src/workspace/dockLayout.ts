/**
 * Where each panel is docked: a small tree of zones (left, right, bottom), each holding stacks of
 * panels shown as tabs. Kept in the workspace profile, so a profile brings its own arrangement.
 *
 * - `left[0]` and `right[0]` are each side's main stack: the panels on that side's rail, one shown at a time.
 * - `left[1..]` and `right[1..]` are stacks shown below the main panel, each with its own tabs.
 * - `bottom[0]` is the bottom dock (the Markups list's home); the bottom has one stack.
 * - `floating` panels are shown in their own window. They keep their place in the tree, which is
 *   where they go back to when the window closes.
 *
 * Panel ids are plain strings here; the app passes the ids it knows.
 */

export type DockZone = 'left' | 'right' | 'bottom';
export type DockSide = 'left' | 'right';

export interface DockStack {
  /** The panels, in tab order. */
  tabs: string[];
  /** The tab shown (stacks below a side's main panel and the bottom stack; the main stacks follow the rail). */
  active?: string;
  /** Folded to its tab strip. */
  collapsed?: boolean;
  /** A stack below the main panel: its share of the side's height (0..1). */
  size?: number;
}

export interface DockLayout {
  version: 1;
  left: DockStack[];
  right: DockStack[];
  bottom: DockStack[];
  floating: string[];
}

/** Where a panel is: its zone, the stack's index in it, and its index among the stack's tabs. */
export interface DockPlace {
  zone: DockZone;
  stack: number;
  index: number;
}

/** Where to put a panel: a zone's stack (`'new'` starts a stack below the main one), before a tab or at the end. */
export interface DockTarget {
  zone: DockZone;
  stack?: number | 'new';
  before?: string;
}

/** The fields profiles kept before the dock tree, still written so older code and profiles agree. */
export interface LegacyDock {
  panelOrder: string[];
  rightPanels: string[];
  markupsDocked: boolean;
}

export const ZONES: readonly DockZone[] = ['left', 'right', 'bottom'];
export const STACK_SIZE = { min: 0.15, max: 0.85, initial: 0.4 } as const;
/** The panel that lives in the bottom dock unless moved. */
export const BOTTOM_PANEL = 'markups';

const emptyStack = (): DockStack => ({ tabs: [] });

export function emptyDock(): DockLayout {
  return { version: 1, left: [emptyStack()], right: [emptyStack()], bottom: [emptyStack()], floating: [] };
}

const clone = (d: DockLayout): DockLayout => ({
  version: 1,
  left: d.left.map((s) => ({ ...s, tabs: [...s.tabs] })),
  right: d.right.map((s) => ({ ...s, tabs: [...s.tabs] })),
  bottom: d.bottom.map((s) => ({ ...s, tabs: [...s.tabs] })),
  floating: [...d.floating],
});

export function findPanel(d: DockLayout, id: string): DockPlace | null {
  for (const zone of ZONES) {
    const stacks = d[zone];
    for (let stack = 0; stack < stacks.length; stack++) {
      const index = stacks[stack]!.tabs.indexOf(id);
      if (index >= 0) return { zone, stack, index };
    }
  }
  return null;
}

/** Where a panel is, in the words Arrange Panels uses: a side's rail, a stack below a side's panel, or the bottom dock. */
export type DockSpot = 'left' | 'right' | 'bottom' | 'belowLeft' | 'belowRight';

export function spotOf(d: DockLayout, id: string): DockSpot | null {
  const place = findPanel(d, id);
  if (!place) return null;
  if (place.zone === 'bottom') return 'bottom';
  if (place.stack === 0) return place.zone;
  return place.zone === 'left' ? 'belowLeft' : 'belowRight';
}

/** The stack a panel joins when stacked below a side's panel: the lowest one there, or a new one. */
export const belowStack = (d: DockLayout, side: DockSide): number | 'new' => (d[side].length > 1 ? d[side].length - 1 : 'new');

/** Puts a panel at a spot. Stacked below a side, it joins the lowest stack there as a tab (or starts one). */
export function moveToSpot(d: DockLayout, id: string, spot: DockSpot): DockLayout {
  if (spotOf(d, id) === spot) return d;
  if (spot === 'belowLeft' || spot === 'belowRight') {
    const side: DockSide = spot === 'belowLeft' ? 'left' : 'right';
    return movePanel(d, id, { zone: side, stack: belowStack(d, side) });
  }
  return movePanel(d, id, { zone: spot, stack: 0 });
}

/** Moves a panel one place along its stack (Arrange Panels' Up and Down). */
export function shiftPanel(d: DockLayout, id: string, delta: -1 | 1): DockLayout {
  const place = findPanel(d, id);
  if (!place) return d;
  const tabs = d[place.zone][place.stack]!.tabs;
  const to = place.index + delta;
  if (to < 0 || to >= tabs.length) return d;
  const next = clone(d);
  const list = next[place.zone][place.stack]!.tabs;
  list.splice(place.index, 1);
  list.splice(to, 0, id);
  return next;
}

/** Every panel in a zone, stack by stack. */
export const zonePanels = (d: DockLayout, zone: DockZone): string[] => d[zone].flatMap((s) => s.tabs);

/** The panels on a side's rail (its main stack). */
export const railPanels = (d: DockLayout, side: DockSide): string[] => d[side][0]?.tabs ?? [];

/** Keeps a stack's active tab one of its tabs. */
function fixActive(s: DockStack, near = 0): DockStack {
  if (s.active !== undefined && s.tabs.includes(s.active)) return s;
  const { active: _, ...rest } = s;
  const next = s.tabs[Math.min(near, s.tabs.length - 1)];
  return next === undefined ? rest : { ...rest, active: next };
}

/** Takes a panel out of the tree (not out of `floating`). Stacks below a main panel that are left empty go. */
function take(d: DockLayout, id: string): DockLayout {
  const place = findPanel(d, id);
  if (!place) return d;
  const next = clone(d);
  const stacks = next[place.zone];
  const s = stacks[place.stack]!;
  s.tabs.splice(place.index, 1);
  stacks[place.stack] = fixActive(s, place.index);
  if (place.stack > 0 && !s.tabs.length) stacks.splice(place.stack, 1);
  return next;
}

/** Moves a panel to `to` (taking it from wherever it was) and makes it the tab shown there. */
export function movePanel(d: DockLayout, id: string, to: DockTarget): DockLayout {
  if (to.before === id) return d;
  const from = findPanel(d, id);
  // An unknown panel is not added, and `d` is never changed in place (callers may cache it).
  if (!from) return d;
  // The only tab of a lower stack moved onto that same stack is already there.
  if (to.zone === from.zone && to.stack === from.stack && from.stack > 0 && d[from.zone][from.stack]!.tabs.length === 1) return d;
  let target = to.stack;
  // Leaving a stack below the main panel empty removes it, so a later stack moves up one.
  if (typeof target === 'number' && from.zone === to.zone && from.stack > 0 && from.stack < target && d[from.zone][from.stack]!.tabs.length === 1) target -= 1;
  const next = take(d, id);
  const stacks = next[to.zone];
  let index: number;
  if (target === 'new' && to.zone !== 'bottom') {
    stacks.push({ tabs: [], size: STACK_SIZE.initial });
    index = stacks.length - 1;
  } else {
    // The bottom has one stack; an index past the end means the last stack.
    index = to.zone === 'bottom' || typeof target !== 'number' ? 0 : Math.max(0, Math.min(target, stacks.length - 1));
  }
  const { collapsed: _, ...s } = stacks[index]!;
  const at = to.before ? s.tabs.indexOf(to.before) : -1;
  if (at >= 0) s.tabs.splice(at, 0, id);
  else s.tabs.push(id);
  stacks[index] = { ...s, active: id };
  return next;
}

/** Shows `id` in its stack (unfolding the stack). */
export function setActive(d: DockLayout, id: string): DockLayout {
  const place = findPanel(d, id);
  if (!place) return d;
  const next = clone(d);
  const s = next[place.zone][place.stack]!;
  s.active = id;
  delete s.collapsed;
  return next;
}

export function setCollapsed(d: DockLayout, zone: DockZone, stack: number, collapsed: boolean): DockLayout {
  if (!d[zone][stack]) return d;
  const next = clone(d);
  const s = next[zone][stack]!;
  if (collapsed) s.collapsed = true;
  else delete s.collapsed;
  return next;
}

/** Sets the share of the side's height a stack below the main panel takes. */
export function resizeStack(d: DockLayout, side: DockSide, stack: number, size: number): DockLayout {
  if (stack < 1 || !d[side][stack] || !Number.isFinite(size)) return d;
  const next = clone(d);
  next[side][stack]!.size = Math.max(STACK_SIZE.min, Math.min(STACK_SIZE.max, size));
  return next;
}

/** Shows a panel in its own window, or (`on` false) back in its dock. */
export function setFloating(d: DockLayout, id: string, on: boolean): DockLayout {
  if (on === d.floating.includes(id) || (on && !findPanel(d, id))) return d;
  const next = clone(d);
  next.floating = on ? [...next.floating, id] : next.floating.filter((x) => x !== id);
  return next;
}

/** Dock All Panels on the Left (or Right): every panel of the other side, and every stack below this side's main panel, joins this side's rail. The bottom dock stays. */
export function dockAllOn(d: DockLayout, side: DockSide): DockLayout {
  const other: DockSide = side === 'left' ? 'right' : 'left';
  let next = d;
  for (const id of [...zonePanels(d, side).filter((x) => !railPanels(d, side).includes(x)), ...zonePanels(d, other)]) next = movePanel(next, id, { zone: side, stack: 0 });
  return next;
}

/** Reset Panel Order: every stack's tabs in the standard order (`known`), each panel staying where it is docked. */
export function resetOrder(d: DockLayout, known: readonly string[]): DockLayout {
  const next = clone(d);
  const rank = (id: string) => known.indexOf(id);
  for (const z of ZONES) for (const s of next[z]) s.tabs.sort((a, b) => rank(a) - rank(b));
  return next;
}

/** Where a panel goes when the tree has no place for it: the right for panels that start there, the bottom for the Markups list, else the left. */
function homeOf(id: string, rightByDefault: readonly string[]): DockZone {
  if (id === BOTTOM_PANEL) return 'bottom';
  return rightByDefault.includes(id) ? 'right' : 'left';
}

/**
 * Makes any stored tree safe to use: unknown and repeated panels are dropped (the first place wins),
 * each zone keeps its main stack, empty stacks below a main panel go, the bottom has one stack,
 * sizes are clamped, active tabs are tabs, and every known panel missing from the tree is added
 * where it starts (in `known` order).
 */
export function normalizeDock(raw: DockLayout, known: readonly string[], rightByDefault: readonly string[] = []): DockLayout {
  const seen = new Set<string>();
  const knownSet = new Set(known);
  const cleanStack = (s: DockStack | undefined): DockStack => {
    const tabs = (Array.isArray(s?.tabs) ? s.tabs : []).filter((id): id is string => typeof id === 'string' && knownSet.has(id) && !seen.has(id) && !!seen.add(id));
    const out: DockStack = { tabs };
    if (typeof s?.active === 'string') out.active = s.active;
    if (s?.collapsed === true) out.collapsed = true;
    if (typeof s?.size === 'number' && Number.isFinite(s.size)) out.size = Math.max(STACK_SIZE.min, Math.min(STACK_SIZE.max, s.size));
    return fixActive(out);
  };
  const side = (stacks: DockStack[] | undefined): DockStack[] => {
    const list = Array.isArray(stacks) ? stacks : [];
    const main = cleanStack(list[0]);
    const below = list.slice(1).map(cleanStack).filter((s) => s.tabs.length).map((s) => ({ ...s, size: s.size ?? STACK_SIZE.initial }));
    return [main, ...below];
  };
  const left = side(raw.left);
  const right = side(raw.right);
  const bottomList = Array.isArray(raw.bottom) ? raw.bottom : [];
  const bottomStacks = bottomList.map(cleanStack);
  const first = bottomStacks[0] ?? emptyStack();
  const bottom = [fixActive({ ...first, tabs: bottomStacks.flatMap((s) => s.tabs) })];
  const d: DockLayout = { version: 1, left, right, bottom, floating: [] };
  for (const id of known) {
    if (seen.has(id)) continue;
    const zone = homeOf(id, rightByDefault);
    d[zone][0]!.tabs.push(id);
    seen.add(id);
  }
  for (const z of ZONES) d[z][0] = fixActive(d[z][0]!);
  d.floating = [...new Set((Array.isArray(raw.floating) ? raw.floating : []).filter((id) => typeof id === 'string' && seen.has(id)))];
  return d;
}

/**
 * The tree for a profile saved before it existed: the rail order (`panelOrder`, then the rest in
 * `known` order), the right side's panels, and the Markups list at the bottom unless it was docked in a side.
 */
export function migrateDock(legacy: Partial<LegacyDock>, known: readonly string[], rightByDefault: readonly string[] = []): DockLayout {
  const order = Array.isArray(legacy.panelOrder) ? legacy.panelOrder : [];
  // No saved sides: the panels that start on the right are there.
  const right = new Set(Array.isArray(legacy.rightPanels) ? legacy.rightPanels : rightByDefault);
  const rank = (id: string) => {
    const i = order.indexOf(id);
    return i < 0 ? order.length + known.indexOf(id) : i;
  };
  const sorted = [...known].sort((a, b) => rank(a) - rank(b));
  const d = emptyDock();
  for (const id of sorted) {
    if (id === BOTTOM_PANEL && !legacy.markupsDocked) d.bottom[0]!.tabs.push(id);
    else (right.has(id) ? d.right : d.left)[0]!.tabs.push(id);
  }
  return normalizeDock(d, known, rightByDefault);
}

/** The older fields, worked out from the tree: rail order, the right side's panels, and whether the Markups list is in a side. */
export function legacyFields(d: DockLayout): LegacyDock {
  const markups = findPanel(d, BOTTOM_PANEL);
  return {
    panelOrder: [...railPanels(d, 'left'), ...railPanels(d, 'right')],
    rightPanels: zonePanels(d, 'right'),
    markupsDocked: !!markups && markups.zone !== 'bottom',
  };
}

/** Reads a stored tree's shape; null when it is not one (the caller then migrates). */
export function parseDock(raw: unknown, known: readonly string[], rightByDefault: readonly string[] = []): DockLayout | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Partial<DockLayout>;
  if (o.version !== 1) return null;
  return normalizeDock({ version: 1, left: o.left ?? [], right: o.right ?? [], bottom: o.bottom ?? [], floating: o.floating ?? [] }, known, rightByDefault);
}

/**
 * Reset Layout: every panel back on its side's rail in the standard order, nothing stacked below,
 * nothing in its own window. Panels keep their side; panels in the bottom dock other than the
 * Markups list go back where they start, and the Markups list stays where it is.
 */
export function resetDock(d: DockLayout, known: readonly string[], rightByDefault: readonly string[] = []): DockLayout {
  const next = emptyDock();
  for (const id of known) {
    const place = findPanel(d, id);
    const zone: DockZone = !place ? homeOf(id, rightByDefault) : place.zone === 'bottom' && id !== BOTTOM_PANEL ? homeOf(id, rightByDefault) : place.zone;
    next[zone][0]!.tabs.push(id);
  }
  return normalizeDock(next, known, rightByDefault);
}

/** The window name a floating panel opens under: lower-case letters and hyphens, which the desktop app allows for pop-out windows. */
export function panelWindowName(id: string): string {
  const DIGITS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
  const slug = id
    .replace(/[0-9]/g, (n) => `-${DIGITS[Number(n)]}-`)
    .replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)
    .replace(/[^a-z-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return `redcolumn-panel-${slug}`;
}
