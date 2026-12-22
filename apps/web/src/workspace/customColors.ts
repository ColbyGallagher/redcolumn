/** How many user-saved colors the color pickers keep. */
export const MAX_CUSTOM_COLORS = 10;

/** A `#rrggbb` color (the only form the hex field accepts). */
export const HEX_COLOR = /^#[0-9a-f]{6}$/i;

/** The list with `color` first (lower-cased), any earlier copy removed and the list capped. */
export function addCustomColor(list: readonly string[], color: string): string[] {
  const c = color.toLowerCase();
  return [c, ...list.filter((x) => x.toLowerCase() !== c)].slice(0, MAX_CUSTOM_COLORS);
}

/** The list without `color`. */
export function removeCustomColor(list: readonly string[], color: string): string[] {
  const c = color.toLowerCase();
  return list.filter((x) => x.toLowerCase() !== c);
}

/** A saved `customColors` value made safe: only `#rrggbb` strings survive (profiles can come from shared files). */
export function cleanCustomColors(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const clean = value.filter((c): c is string => typeof c === 'string' && HEX_COLOR.test(c)).map((c) => c.toLowerCase());
  return [...new Set(clean)].slice(0, MAX_CUSTOM_COLORS);
}

/** What the hex field holds as a color: `123456` and `#123456` both give `#123456`; null if not a hex color. */
export function parseHex(text: string): string | null {
  const t = text.trim();
  const c = t.startsWith('#') ? t : `#${t}`;
  return HEX_COLOR.test(c) ? c.toLowerCase() : null;
}

/** The colours menu's grid: a row of recent colours above the saved colours. */
export const RECENT_COLORS = 5;
export const SAVED_COLOR_SLOTS = 20;

/** `color` first in the recent colours (lower-cased), any earlier copy removed and the list capped at a row. */
export function addRecentColor(list: readonly string[], color: string): string[] {
  const c = color.toLowerCase();
  return [c, ...list.filter((x) => x.toLowerCase() !== c)].slice(0, RECENT_COLORS);
}

/** The saved colours as exactly SAVED_COLOR_SLOTS slots, empty ones null. */
export function savedSlots(list: readonly (string | null)[] | undefined): (string | null)[] {
  return Array.from({ length: SAVED_COLOR_SLOTS }, (_, i) => list?.[i] ?? null);
}

/**
 * The saved colours after a colour is dropped on a slot. From another slot (`from`) it moves there and
 * what was in the slot goes back to where it came from; from the recent colours it fills the slot and
 * any other slot holding the same colour is emptied, so a colour is saved once.
 */
export function dropOnSlot(list: readonly (string | null)[] | undefined, slot: number, color: string, from?: number): (string | null)[] {
  const next = savedSlots(list);
  if (slot < 0 || slot >= SAVED_COLOR_SLOTS) return next;
  const c = color.toLowerCase();
  if (from !== undefined && from >= 0 && from < SAVED_COLOR_SLOTS) {
    next[from] = next[slot] ?? null;
    next[slot] = c;
    return next;
  }
  return next.map((x, i) => (i === slot ? c : x?.toLowerCase() === c ? null : x));
}

/** A saved colour taken out of its slot. */
export function clearSlot(list: readonly (string | null)[] | undefined, slot: number): (string | null)[] {
  return savedSlots(list).map((x, i) => (i === slot ? null : x));
}

/** Saved colour slots made safe: only `#rrggbb` strings survive, in their slots. Undefined stays undefined. */
export function cleanSavedColors(value: unknown): (string | null)[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return savedSlots(value.map((c) => (typeof c === 'string' && HEX_COLOR.test(c) ? c.toLowerCase() : null)));
}

/** Recent colours made safe. Undefined stays undefined. */
export function cleanRecentColors(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const clean = value.filter((c): c is string => typeof c === 'string' && HEX_COLOR.test(c)).map((c) => c.toLowerCase());
  return [...new Set(clean)].slice(0, RECENT_COLORS);
}
