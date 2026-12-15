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
  members: ItemRef[];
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

/** Groups items that are the same catalog item, with how they were matched. */
function groupItems(targets: readonly SyncTarget[]): { members: (ItemRef & { item: Item; label: string })[]; by: MatchedBy }[] {
  const all = targets.flatMap((t) => t.items.map((item) => ({ targetId: t.id, itemId: item.id, item, label: t.label })));
  const parent = all.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i]!)));
  const idLinked = new Set<number>();
  const link = (a: number, b: number, byId: boolean) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
    if (byId) {
      idLinked.add(a);
      idLinked.add(b);
    }
  };
  const byId = new Map<string, number>();
  const bySpec = new Map<string, number>();
  all.forEach((m, i) => {
    const sameId = byId.get(m.item.id);
    if (sameId !== undefined) link(sameId, i, true);
    else byId.set(m.item.id, i);
  });
  all.forEach((m, i) => {
    const key = specKey(m.item);
    const same = bySpec.get(key);
    if (same !== undefined) link(same, i, false);
    else bySpec.set(key, i);
  });
  const groups = new Map<number, number[]>();
  all.forEach((_, i) => groups.set(find(i), [...(groups.get(find(i)) ?? []), i]));
  return [...groups.values()]
    .filter((g) => g.length > 1)
    .map((g) => ({ members: g.map((i) => all[i]!), by: g.some((i) => idLinked.has(i)) ? 'id' : 'spec' }));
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
        members: g.members.map(({ targetId, itemId }) => ({ targetId, itemId })),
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
    for (const m of c.members) out.push({ ...m, name: c.name, itemNo, by: c.by });
  }
  return out;
}

/** The items with the new numbers written in; nothing else about an item changes. Returns the same array when nothing applies. */
export function applyItemNumbers(items: readonly Item[], targetId: string, changes: readonly SyncFill[]): Item[] {
  const mine = new Map(changes.filter((c) => c.targetId === targetId).map((c) => [c.itemId, c.itemNo]));
  if (!mine.size) return items as Item[];
  return items.map((i) => (mine.has(i.id) && noOf(i) !== mine.get(i.id) ? { ...i, itemNo: mine.get(i.id)! } : i));
}
