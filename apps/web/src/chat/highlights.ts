import type { PageRegion } from '@nb/pdf-core';

/**
 * Highlights the chat puts over the drawing: an outline the assistant points with (highlight), and
 * a brief glow on markups it has just added or changed, so its edits show as they happen. Nothing
 * here touches the document; each highlight removes itself when its time is up.
 */

export type HighlightKind = 'point' | 'added' | 'changed' | 'removed';

export interface Highlight {
  id: number;
  documentId: string;
  pageIndex: number;
  regions: readonly PageRegion[];
  kind: HighlightKind;
  label?: string;
  /** How long it shows, in milliseconds. */
  ms: number;
}

type Listener = () => void;

let next = 0;
let list: readonly Highlight[] = [];
const listeners = new Set<Listener>();
const emit = () => listeners.forEach((l) => l());

export const highlights = {
  get: (): readonly Highlight[] => list,
  subscribe(listener: Listener): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  add(h: Omit<Highlight, 'id'>): number {
    const id = ++next;
    list = [...list, { ...h, id }];
    emit();
    setTimeout(() => highlights.remove(id), h.ms);
    return id;
  },
  remove(id: number) {
    if (!list.some((h) => h.id === id)) return;
    list = list.filter((h) => h.id !== id);
    emit();
  },
  clear() {
    list = [];
    emit();
  },
};
