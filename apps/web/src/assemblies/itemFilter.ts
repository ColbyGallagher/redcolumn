import type { Item, ItemCategory } from '@nb/markup';

/** What the Items list is narrowed to. An empty field means "any". */
export interface ItemFilter {
  category: ItemCategory | '';
  /** Matched ignoring case. */
  unit: string;
  itemNo: 'any' | 'has' | 'missing';
}

export const NO_FILTER: ItemFilter = { category: '', unit: '', itemNo: 'any' };

/** How many fields narrow the list. */
export function activeFilterCount(f: ItemFilter): number {
  return (f.category ? 1 : 0) + (f.unit ? 1 : 0) + (f.itemNo !== 'any' ? 1 : 0);
}

export function matchesFilter(i: Item, f: ItemFilter): boolean {
  if (f.category && i.category !== f.category) return false;
  if (f.unit && i.unit.trim().toLowerCase() !== f.unit.trim().toLowerCase()) return false;
  const has = !!(i.itemNo ?? '').trim();
  if (f.itemNo === 'has' && !has) return false;
  if (f.itemNo === 'missing' && has) return false;
  return true;
}

/** The units in use, each once (first spelling wins), in alphabetical order, for the unit filter. */
export function unitsInUse(items: readonly Item[]): string[] {
  const seen = new Map<string, string>();
  for (const i of items) {
    const u = i.unit.trim();
    if (u && !seen.has(u.toLowerCase())) seen.set(u.toLowerCase(), u);
  }
  return [...seen.values()].sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
}
