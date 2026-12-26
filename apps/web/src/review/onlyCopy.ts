/**
 * Whether this window holds changes that are nowhere else: in a server document that could not save
 * them on this device, shown or put away (heldDocuments.ts). The desktop app must not load such a
 * window again.
 */
export interface OnlyCopyDocument {
  readonly holdsOnlyCopy: boolean;
  subscribe(listener: () => void): () => void;
  sync: { subscribe(listener: () => void): () => void };
}

export interface OnlyCopyHeld {
  readonly holdsChanges: boolean;
  subscribe(listener: () => void): () => void;
}

/** Tells `report` now, and again whenever the answer changes, until the returned stop is called. */
export function watchOnlyCopy(open: readonly OnlyCopyDocument[], held: OnlyCopyHeld, report: (on: boolean) => void): () => void {
  let last: boolean | null = null;
  const look = () => {
    const on = held.holdsChanges || open.some((doc) => doc.holdsOnlyCopy);
    if (on !== last) report((last = on));
  };
  look();
  const offs = [held.subscribe(look), ...open.flatMap((doc) => [doc.subscribe(look), doc.sync.subscribe(look)])];
  return () => offs.forEach((off) => off());
}
