import type { Markup } from '@nb/markup';
import type { QuantityFilter, QuantityResult, QuantityTotal } from '@nb/markup/quantityLink';
import type { LinkTarget } from './linkify';
import type { Mentionable } from './mentions';
import type { UndoableStore } from './messageUndo';

/** One open document as the chat sees it: for links, mentions and per-message undo. */
export interface ChatDocument {
  id: string;
  /** Identifies its markups across sessions (the store's key), for checkpoints. */
  key: string;
  name: string;
  active: boolean;
  pageCount: number;
  pageIndex: number;
  pageLabels: readonly (string | null)[];
  sheets: readonly (string | null)[];
  store: UndoableStore & { subscribe(listener: () => void): () => void; undoHistory(): { label: string; at: number }[] };
}

/** What the chat needs from the app, beyond running tools. */
export interface ChatHost {
  documents(): ChatDocument[];
  /** Everything "@" offers: documents, sheets, pictures, attachments, 3D models. */
  mentionables(): Mentionable[];
  /** Calls `listener` when documents open or close, or any of their markups change. */
  subscribe(listener: () => void): () => void;
  /** Goes to a link's target in the active pane. */
  go(documentId: string, target: LinkTarget): void;
  /** A Quantity Link total over the active document's markups (the Markups list's values). */
  quantity(filter: QuantityFilter, total: QuantityTotal): QuantityResult;
  /** Shows the assistant's edits as they land (a brief glow), following them when asked. */
  showEdits(documentId: string, changes: readonly { before: Markup | null; after: Markup | null }[], follow: boolean): void;
}
