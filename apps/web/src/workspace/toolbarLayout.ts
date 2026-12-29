/**
 * The customisable toolbars, kept in the workspace profile: the Quick Access Toolbar (a row of
 * commands chosen by the user) and the ribbon's arrangement (groups hidden, groups reordered, and
 * commands added to a tab's My Commands group). Commands and groups are named by id, so the
 * choices survive a change of interface language.
 */

/** The Quick Access Toolbar a profile starts with. */
export const DEFAULT_QUICK_ACCESS: readonly string[] = ['file.save', 'edit.undo', 'edit.redo', 'file.print'];

/** The ribbon group that holds a tab's added commands (its English name, as other groups' ids are). */
export const MY_COMMANDS_GROUP = 'My Commands';

export interface RibbonLayout {
  /** Hidden groups, as `tab/group`, and hidden tabs, as `tab`. */
  hidden: string[];
  /** Each tab's groups in the user's order (groups not listed keep their place after them). */
  order: Record<string, string[]>;
  /** Commands added to each tab, shown in its My Commands group. */
  added: Record<string, string[]>;
}

export const emptyRibbon = (): RibbonLayout => ({ hidden: [], order: {}, added: {} });

/** Stored lists and tab tables come from storage and imported profiles, so they are bounded. */
export const MAX_LIST_LENGTH = 500;
export const MAX_TABS = 100;
const MAX_ID_LENGTH = 200;

/** Keys that would reach Object.prototype if used to index or fill a plain object. */
const PROTOTYPE_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

const strings = (v: unknown): string[] =>
  Array.isArray(v) ? [...new Set(v.slice(0, MAX_LIST_LENGTH * 4).filter((x): x is string => typeof x === 'string' && x.length > 0 && x.length <= MAX_ID_LENGTH))].slice(0, MAX_LIST_LENGTH) : [];

/** A value the map holds itself: never one inherited from Object.prototype ('toString', 'constructor'). */
export const own = <T>(map: Readonly<Record<string, T>>, key: string): T | undefined => (Object.hasOwn(map, key) ? map[key] : undefined);

/** A tab's added commands that can be shown: the app has them and policy has not removed them. */
export function usableCommands(ids: readonly string[] | undefined, usable: (id: string) => boolean): string[] {
  return (ids ?? []).filter(usable);
}

/** A list selection that is still in the list; an item that is gone (other tab, reset, removed) selects nothing. */
export const validSelection = (selected: string, list: readonly string[]): string => (list.includes(selected) ? selected : '');

/** A stored command list made safe: strings only, no repeats, and (given `known`) only commands the app has. */
export function cleanCommands(raw: unknown, known?: (id: string) => boolean): string[] {
  const list = strings(raw);
  return known ? list.filter(known) : list;
}

/** Adds a command at `at` (the end by default). A command already there stays where it is. */
export function addCommand(list: readonly string[], id: string, at = list.length): string[] {
  if (list.includes(id)) return [...list];
  const i = Math.max(0, Math.min(at, list.length));
  return [...list.slice(0, i), id, ...list.slice(i)];
}

export const removeCommand = (list: readonly string[], id: string): string[] => list.filter((x) => x !== id);

/** Moves an item `delta` places along (negative: toward the start), stopping at the ends. */
export function moveItem(list: readonly string[], id: string, delta: number): string[] {
  const i = list.indexOf(id);
  if (i < 0) return [...list];
  const j = Math.max(0, Math.min(list.length - 1, i + delta));
  const next = [...list];
  next.splice(i, 1);
  next.splice(j, 0, id);
  return next;
}

/** Group ids in the order to show them: the saved order first (for groups that are there), then the rest as they come. */
export function orderGroups(ids: readonly string[], saved: readonly string[] | undefined): string[] {
  if (!saved?.length) return [...ids];
  const listed = saved.filter((id) => ids.includes(id));
  return [...listed, ...ids.filter((id) => !listed.includes(id))];
}

/**
 * A tab's items with its groups in the saved order: `items` holds each item's group id, or null for
 * an item that is not a group (it keeps its place). Returns each slot's index into `items`.
 */
export function arrangeSlots(items: readonly (string | null)[], saved: readonly string[] | undefined): number[] {
  const order = orderGroups(items.filter((id): id is string => id !== null), saved);
  let next = 0;
  return items.map((id, i) => (id === null ? i : items.indexOf(order[next++]!)));
}

/** Moves a tab's group along, given the groups the tab shows now (so the saved order covers them all). */
export function moveGroup(r: RibbonLayout, tab: string, ids: readonly string[], id: string, delta: number): RibbonLayout {
  return { ...r, order: { ...r.order, [tab]: moveItem(orderGroups(ids, r.order[tab]), id, delta) } };
}

export const groupKey = (tab: string, id: string) => `${tab}/${id}`;

export function setGroupShown(r: RibbonLayout, tab: string, id: string, shown: boolean): RibbonLayout {
  const key = groupKey(tab, id);
  const hidden = r.hidden.filter((k) => k !== key);
  return { ...r, hidden: shown ? hidden : [...hidden, key] };
}

/** Shows or hides a whole tab, kept in the hidden list by its id alone. */
export function setTabShown(r: RibbonLayout, tab: string, shown: boolean): RibbonLayout {
  const hidden = r.hidden.filter((k) => k !== tab);
  return { ...r, hidden: shown ? hidden : [...hidden, tab] };
}

/** Changes a tab's added commands. An empty list removes the tab's entry. */
export function setTabCommands(r: RibbonLayout, tab: string, list: readonly string[]): RibbonLayout {
  const added = { ...r.added };
  if (list.length) added[tab] = [...list];
  else delete added[tab];
  return { ...r, added };
}

/** Reads a stored ribbon arrangement, keeping only well-formed parts. */
export function parseRibbon(raw: unknown): RibbonLayout {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyRibbon();
  const o = raw as Record<string, unknown>;
  const byTab = (v: unknown): Record<string, string[]> => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
    const out: Record<string, string[]> = {};
    for (const [k, list] of Object.entries(v)) {
      if (!k || PROTOTYPE_KEYS.has(k) || k.length > MAX_ID_LENGTH) continue;
      if (Object.keys(out).length >= MAX_TABS) break;
      const clean = strings(list);
      if (clean.length) out[k] = clean;
    }
    return out;
  };
  return { hidden: strings(o.hidden), order: byTab(o.order), added: byTab(o.added) };
}

/**
 * A profile's ribbon arrangement. Profiles saved before it was kept with them have none: those
 * take the groups hidden in Preferences, where Customize Ribbon used to keep them.
 */
export function ribbonOf(saved: unknown, settingsHidden: readonly string[]): RibbonLayout {
  if (saved === undefined || saved === null) return { ...emptyRibbon(), hidden: strings(settingsHidden) };
  return parseRibbon(saved);
}

/** A profile's Quick Access Toolbar: the saved one, or the default for profiles from before it. */
export function quickAccessOf(saved: unknown): string[] {
  return Array.isArray(saved) ? cleanCommands(saved) : [...DEFAULT_QUICK_ACCESS];
}

/** Whether the ribbon arrangement differs from the standard one (for Reset). */
export const ribbonCustomized = (r: RibbonLayout) => r.hidden.length > 0 || Object.keys(r.order).length > 0 || Object.keys(r.added).length > 0;

/** Whether the Quick Access Toolbar differs from the default. */
export const quickAccessCustomized = (list: readonly string[]) => list.length !== DEFAULT_QUICK_ACCESS.length || list.some((id, i) => DEFAULT_QUICK_ACCESS[i] !== id);
