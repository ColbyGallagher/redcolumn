import type { Item } from '@nb/markup';

/**
 * Sync item numbers: the same catalog item kept in the shared library and in several documents
 * should carry the same item number. Items are matched by stable id first, then by specification
 * (name and description), unit and category. Only `itemNo` is ever changed: rates, formulas,
 * product list links and assembly links stay as they are.
 */

/** One place items live: the shared library or an open document. */
export interface SyncTarget {
  id: string;
  label: string;
  items: readonly Item[];
}

export type MatchedBy = 'id' | 'spec';

export interface ItemRef {
  targetId: string;
  itemId: string;
}

/** A blank item number that will take the number the rest of its group agrees on. */
export interface SyncFill extends ItemRef {
  name: string;
  itemNo: string;
  by: MatchedBy;
}

/** Matching items that carry different numbers; left alone unless the user picks one. */
export interface SyncConflict {
  key: string;
  name: string;
  by: MatchedBy;
  /** Each distinct number and where it is used. */
  numbers: { itemNo: string; targets: string[] }[];
  /** Each item in the conflict, with the number it has now. */
  members: (ItemRef & { itemNo: string })[];
}

export interface SyncPlan {
  fills: SyncFill[];
  conflicts: SyncConflict[];
}

const norm = (s: string | undefined) => (s ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
const noOf = (i: Item) => (i.itemNo ?? '').trim();

/** What makes two items the same thing when their ids differ: specification, unit and category. */
export function specKey(i: Item): string {
  return [norm(i.name), norm(i.description), norm(i.unit), i.category].join('\u0000');
}

/** One item and where it lives. */
interface Entry extends ItemRef {
  item: Item;
  label: string;
}

/**
 * Groups items that are the same catalog item, strictly. Items with the same id (in different
 * places) are one group. Only items whose id appears nowhere else are matched by specification, and
 * only with each other: the two ways of matching never join into one group, so a renamed item does
 * not pull a differently named one into its group. A specification group with two items from the
 * same place is ambiguous and is left out.
 */
function groupItems(targets: readonly SyncTarget[]): { members: Entry[]; by: MatchedBy }[] {
  const all: Entry[] = targets.flatMap((t) => t.items.map((item) => ({ targetId: t.id, itemId: item.id, item, label: t.label })));
  const byId = new Map<string, Entry[]>();
  for (const e of all) byId.set(e.item.id, [...(byId.get(e.item.id) ?? []), e]);
  const groups: { members: Entry[]; by: MatchedBy }[] = [];
  const unmatched: Entry[] = [];
  for (const members of byId.values()) {
    const places = new Set(members.map((m) => m.targetId));
    if (places.size > 1 && places.size === members.length) groups.push({ members, by: 'id' });
    else if (members.length === 1) unmatched.push(members[0]!);
  }
  const bySpec = new Map<string, Entry[]>();
  for (const e of unmatched) bySpec.set(specKey(e.item), [...(bySpec.get(specKey(e.item)) ?? []), e]);
  for (const members of bySpec.values()) {
    if (members.length > 1 && new Set(members.map((m) => m.targetId)).size === members.length) groups.push({ members, by: 'spec' });
  }
  return groups;
}

/**
 * What syncing would do. A group whose numbers all agree fills its blanks with that number. A group
 * with different numbers is a conflict and nothing in it changes until the user picks a number
 * (see `resolveConflicts`).
 */
export function planSync(targets: readonly SyncTarget[]): SyncPlan {
  const fills: SyncFill[] = [];
  const conflicts: SyncConflict[] = [];
  for (const g of groupItems(targets)) {
    const used = new Map<string, Set<string>>();
    for (const m of g.members) {
      const no = noOf(m.item);
      if (no) used.set(no, (used.get(no) ?? new Set()).add(m.label));
    }
    if (used.size === 0) continue;
    if (used.size === 1) {
      const itemNo = [...used.keys()][0]!;
      for (const m of g.members) if (!noOf(m.item)) fills.push({ targetId: m.targetId, itemId: m.itemId, name: m.item.name, itemNo, by: g.by });
    } else {
      conflicts.push({
        key: `${g.members[0]!.targetId}:${g.members[0]!.itemId}`,
        name: g.members[0]!.item.name,
        by: g.by,
        numbers: [...used].map(([itemNo, labels]) => ({ itemNo, targets: [...labels] })),
        members: g.members.map((m) => ({ targetId: m.targetId, itemId: m.itemId, itemNo: noOf(m.item) })),
      });
    }
  }
  return { fills, conflicts };
}

/** The changes a chosen number makes for each conflict (`chosen` maps a conflict's key to one of its numbers). Blanks and differing numbers both take it. */
export function resolveConflicts(plan: SyncPlan, chosen: ReadonlyMap<string, string>): SyncFill[] {
  const out: SyncFill[] = [];
  for (const c of plan.conflicts) {
    const itemNo = chosen.get(c.key);
    if (!itemNo || !c.numbers.some((n) => n.itemNo === itemNo)) continue;
    for (const m of c.members) if (m.itemNo !== itemNo) out.push({ targetId: m.targetId, itemId: m.itemId, name: c.name, itemNo, by: c.by });
  }
  return out;
}

/** The items with the new numbers written in; nothing else about an item changes. Returns the same array when no number would change. */
export function applyItemNumbers(items: readonly Item[], targetId: string, changes: readonly SyncFill[]): Item[] {
  const mine = new Map(changes.filter((c) => c.targetId === targetId).map((c) => [c.itemId, c.itemNo]));
  let changed = false;
  const out = items.map((i) => {
    const no = mine.get(i.id);
    if (no === undefined || noOf(i) === no) return i;
    changed = true;
    return { ...i, itemNo: no };
  });
  return changed ? out : (items as Item[]);
}
