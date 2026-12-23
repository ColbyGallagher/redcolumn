import type { Item, ProductList } from '@nb/markup';

/**
 * Picks a product list for an item. An item links to a record of the list, so a list with no
 * records yet gets one blank record to link to (the item keeps its own cost until it is filled in).
 * Returns the link, and the lists with that record added when one was needed.
 */
export function linkProductList(lists: readonly ProductList[], listId: string, newId: () => string = () => crypto.randomUUID()): { listRef: Item['listRef']; lists: readonly ProductList[] } {
  const list = lists.find((l) => l.id === listId);
  if (!list) return { listRef: undefined, lists };
  if (list.records[0]) return { listRef: { listId, recordId: list.records[0].id }, lists };
  const record = { id: newId(), values: {} };
  return { listRef: { listId, recordId: record.id }, lists: lists.map((l) => (l === list ? { ...l, records: [record] } : l)) };
}

/** The lists the Items dialog changed or added, compared with those the document had. */
export function editedLists(before: readonly ProductList[], after: readonly ProductList[]): ProductList[] {
  const old = new Map(before.map((l) => [l.id, JSON.stringify(l)]));
  return after.filter((l) => old.get(l.id) !== JSON.stringify(l));
}

/** The document's lists with edited ones replacing those of the same id, and new ones added at the end. */
export function mergeEditedLists(existing: readonly ProductList[], edited: readonly ProductList[]): ProductList[] {
  const byId = new Map(edited.map((l) => [l.id, l]));
  const known = new Set(existing.map((l) => l.id));
  return [...existing.map((l) => byId.get(l.id) ?? l), ...edited.filter((l) => !known.has(l.id))];
}

/**
 * The lists without the blank records added while picking and then abandoned: a record that was not
 * in the document's list, has no values, and that no item links to is dropped.
 */
export function withoutUnusedBlankRecords(before: readonly ProductList[], lists: readonly ProductList[], items: readonly Item[]): ProductList[] {
  const linked = new Set(items.flatMap((i) => (i.listRef ? [i.listRef.recordId] : [])));
  const had = new Set(before.flatMap((l) => l.records.map((r) => r.id)));
  return lists.map((l) => {
    const records = l.records.filter((r) => had.has(r.id) || linked.has(r.id) || Object.keys(r.values).length > 0);
    return records.length === l.records.length ? l : { ...l, records };
  });
}
