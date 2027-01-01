/*
 * Which documents of a list are ticked. `order` is the ids as they are shown, which is what a range
 * and "all" go by.
 */

export interface Selection {
  ids: ReadonlySet<string>;
  /** The box last pressed without Shift: where a range starts. */
  anchor: string | null;
}

export const NOTHING: Selection = { ids: new Set(), anchor: null };

/** After a box is pressed. With Shift, every box from the anchor to this one takes the state this one took. */
export function press(selection: Selection, order: readonly string[], id: string, shift: boolean): Selection {
  const on = !selection.ids.has(id);
  const from = shift && selection.anchor !== null ? order.indexOf(selection.anchor) : -1;
  const to = order.indexOf(id);
  const range = from >= 0 && to >= 0 ? order.slice(Math.min(from, to), Math.max(from, to) + 1) : [id];
  const ids = new Set(selection.ids);
  for (const each of range) {
    if (on) ids.add(each);
    else ids.delete(each);
  }
  return { ids, anchor: from >= 0 ? selection.anchor : id };
}

export type AllState = 'none' | 'some' | 'all';

export function allState(selection: Selection, order: readonly string[]): AllState {
  const ticked = order.filter((id) => selection.ids.has(id)).length;
  return ticked === 0 ? 'none' : ticked === order.length ? 'all' : 'some';
}

/** The header's box: ticks every document shown, or with all of them ticked, none. */
export const pressAll = (selection: Selection, order: readonly string[]): Selection =>
  allState(selection, order) === 'all' ? NOTHING : { ids: new Set(order), anchor: selection.anchor };

/** Forgets documents that are no longer listed. The same object where there is nothing to forget. */
export function prune(selection: Selection, listed: readonly string[]): Selection {
  const known = new Set(listed);
  const ids = [...selection.ids].filter((id) => known.has(id));
  const anchor = selection.anchor !== null && known.has(selection.anchor) ? selection.anchor : null;
  return ids.length === selection.ids.size && anchor === selection.anchor ? selection : { ids: new Set(ids), anchor };
}
