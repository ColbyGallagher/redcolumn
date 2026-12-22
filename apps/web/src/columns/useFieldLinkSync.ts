import { useEffect } from 'react';
import { MarkupStore, type Markup } from '@nb/markup';
import { planLinkUpdates } from './fieldLinks';
import type { CellContext } from './listColumns';

/** What a linked value is worked out with in one document. */
export function linkContext(store: MarkupStore): CellContext {
  const set = store.columnSet();
  return {
    scaleOf: (m: Markup) => store.scaleOf(m),
    sheets: store.allSheets(),
    spaces: store.all().filter((m) => m.type === 'space'),
    statuses: set.statuses,
    columns: set.columns,
    assemblies: store.assemblies(),
  };
}

/**
 * Brings one document's linked fields up to date. The writes join the undo step of the edit that
 * caused them (moving or deleting a linked markup), so Undo takes back both; they are never an
 * undo step of their own.
 */
export function syncFieldLinks(store: MarkupStore): void {
  if (store.readOnly) return;
  const updates = planLinkUpdates(store.all(), linkContext(store));
  if (!updates.length) return;
  store.followLatest(() => {
    for (const u of updates) store.update(u.id, { fields: u.fields, fieldLinks: u.fieldLinks });
  });
}

const numbers = new WeakMap<MarkupStore, number>();
let lastNumber = 0;
/** A number for each store object, so the effect restarts when a document's store is replaced. */
const storeNumber = (s: MarkupStore): number => {
  let n = numbers.get(s);
  if (n === undefined) numbers.set(s, (n = ++lastNumber));
  return n;
};

/** Keeps the linked custom column fields of the open documents up to date as their markups change. */
export function useFieldLinkSync(stores: readonly unknown[]): void {
  const list = [...new Set(stores.filter((s): s is MarkupStore => s instanceof MarkupStore))];
  const key = list.map(storeNumber).join('|');
  useEffect(() => {
    const offs = list.map((store) => {
      let timer = 0;
      const run = () => {
        timer = 0;
        syncFieldLinks(store);
      };
      const schedule = () => {
        if (!timer) timer = window.setTimeout(run, 30);
      };
      schedule();
      const off = store.subscribe(schedule);
      return () => {
        clearTimeout(timer);
        off();
      };
    });
    return () => offs.forEach((off) => off());
    // The stores are the same while their numbers are.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
}
