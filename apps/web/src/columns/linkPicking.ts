import type { CustomColumn, FieldLinkSource, MarkupStore } from '@nb/markup';

/**
 * Linking to markup values on the drawing: while a session is open, clicking markups adds them to
 * (or takes them from) one field's link. Started from Properties › Custom Columns, shown and ended
 * by the bar over the page (`LinkPickBar`). One session at a time.
 */
export interface LinkPickSession {
  store: MarkupStore;
  /** The markup whose field is linked. */
  markupId: string;
  column: CustomColumn;
  /** The markups picked so far, in the order picked, with the value each gives. */
  picked: FieldLinkSource[];
}

let session: LinkPickSession | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

export const linkPicking = (): LinkPickSession | null => session;

export function subscribeLinkPicking(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Opens a session for one field, starting from the markups it is linked to now. */
export function startLinkPicking(store: MarkupStore, markupId: string, column: CustomColumn): void {
  const sources = store.get(markupId)?.fieldLinks?.[column.id]?.sources ?? [];
  session = { store, markupId, column, picked: sources.map(({ id, key }) => ({ id, key })) };
  emit();
}

export function endLinkPicking(): void {
  if (!session) return;
  session = null;
  emit();
}

/** A markup clicked: it leaves the link if it was in it, else joins with `key` (its measurement, say). */
export function togglePicked(id: string, key: string): void {
  if (!session) return;
  const has = session.picked.some((s) => s.id === id);
  session = { ...session, picked: has ? session.picked.filter((s) => s.id !== id) : [...session.picked, { id, key }] };
  emit();
}

/** Replaces the picked markups and their values (from the list of markups). */
export function setPicked(picked: FieldLinkSource[]): void {
  if (!session) return;
  session = { ...session, picked };
  emit();
}
