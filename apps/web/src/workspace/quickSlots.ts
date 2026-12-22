import type { ToolChestItem } from './profiles';

/** Keys for Quick Tools slots, in order: the backtick, then 1 to 9, then 0. */
export const QUICK_KEYS: readonly string[] = ['`', '1', '2', '3', '4', '5', '6', '7', '8', '9', '0'];

/**
 * The Quick Tools set laid out by key: `slots[i]` is the tool that runs from QUICK_KEYS[i], and may be
 * empty. A tool says which slot it wants in `quickSlot`; tools with none (older sets, or ones just added)
 * take the first free slots in list order, and a tool whose wanted slot is taken does the same. Tools
 * that find no free slot are left over: they stay in the set but have no key.
 */
export function quickLayout(items: ToolChestItem[]): { slots: (ToolChestItem | undefined)[]; extra: ToolChestItem[] } {
  const slots: (ToolChestItem | undefined)[] = QUICK_KEYS.map(() => undefined);
  const waiting: ToolChestItem[] = [];
  for (const item of items) {
    const want = item.quickSlot;
    if (want !== undefined && Number.isInteger(want) && want >= 0 && want < slots.length && !slots[want]) slots[want] = item;
    else waiting.push(item);
  }
  const extra: ToolChestItem[] = [];
  for (const item of waiting) {
    const free = slots.indexOf(undefined);
    if (free < 0) extra.push(item);
    else slots[free] = item;
  }
  return { slots, extra };
}

/** The set's tools in key order, each with its slot (-1 for a tool with no key). */
export function quickEntries(items: ToolChestItem[]): { item: ToolChestItem; slot: number }[] {
  const { slots, extra } = quickLayout(items);
  return [...slots.flatMap((item, slot) => (item ? [{ item, slot }] : [])), ...extra.map((item) => ({ item, slot: -1 }))];
}

/**
 * Puts `item` (already in the set, or new) on `slot`, or on the first free slot when `slot` is null. A tool
 * already on that slot swaps into the one `item` left, or takes the first free slot when `item` is new.
 * The result is in key order, with every keyed tool's `quickSlot` set.
 */
export function quickPlace(items: ToolChestItem[], item: ToolChestItem, slot: number | null): ToolChestItem[] {
  const { slots, extra } = quickLayout(items);
  const from = slots.findIndex((s) => s?.id === item.id);
  if (from >= 0) slots[from] = undefined;
  const left = extra.filter((e) => e.id !== item.id);
  const free = slots.indexOf(undefined);
  const to = slot !== null && slot >= 0 && slot < slots.length ? slot : free;
  if (to < 0) return [...slots.flatMap((s, i) => (s ? [{ ...s, quickSlot: i }] : [])), ...left, item];
  const occupant = slots[to];
  slots[to] = item;
  if (occupant) {
    const spare = from >= 0 ? from : slots.indexOf(undefined);
    if (spare >= 0) slots[spare] = occupant;
    else left.unshift(occupant);
  }
  return [...slots.flatMap((s, i) => (s ? [{ ...s, quickSlot: i }] : [])), ...left];
}
