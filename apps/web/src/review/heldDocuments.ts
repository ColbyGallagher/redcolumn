import type { ReviewDocument } from './ReviewDocument.ts';

/*
 * A server document put out of view because someone else signed in. Closing it is enough when its
 * unsent changes are saved on this device: they are under its author's key, and are sent once
 * they open the revision again. When they are only in memory (no free window slot, a browser
 * without locks, storage that failed), the document itself is held, shown to nobody and locked. It
 * follows the session as an open one does (review/openRevision.ts), so it sends them when its
 * author is signed in here again, and is closed once the server has them.
 */

export class HeldDocuments {
  /** Each held document, with how to stop watching it. */
  private readonly held = new Map<ReviewDocument, () => void>();
  private readonly listeners = new Set<() => void>();

  /** Told whenever a document is taken in or let go. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  private changed(): void {
    for (const listener of [...this.listeners]) listener();
  }

  /** Whether any changes would go with the window. */
  get holdsChanges(): boolean {
    return this.held.size > 0;
  }

  /** Closes a document no longer to be shown, or holds it when closing would lose changes. */
  async retire(doc: ReviewDocument): Promise<'closed' | 'held'> {
    doc.endSession();
    if (!(await doc.wouldLoseChanges())) {
      await doc.destroy();
      return 'closed';
    }
    const settle = () => {
      const { connection, pendingCount, inbox } = doc.sync;
      // Refused changes stay, for their author to see on opening the revision again.
      if (doc.sessionEnded || connection !== 'connected' || pendingCount || inbox.length) return;
      queueMicrotask(() => {
        if (this.release(doc)) void doc.destroy();
      });
    };
    this.held.set(doc, doc.sync.subscribe(settle));
    this.changed();
    // Its author may have come back, and it may have sent everything, while the save was waited for.
    settle();
    return 'held';
  }

  /**
   * A document held under `key`, which names the server, the user and the revision. It is then the
   * caller's to show or close.
   */
  take(key: string): ReviewDocument | null {
    for (const doc of this.held.keys()) {
      if (doc.key === key && this.release(doc)) return doc;
    }
    return null;
  }

  /** Stops holding `doc`: false when it was not held. */
  private release(doc: ReviewDocument): boolean {
    const stop = this.held.get(doc);
    if (!stop) return false;
    this.held.delete(doc);
    stop();
    this.changed();
    return true;
  }
}

export const heldDocuments = new HeldDocuments();

if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', (e) => {
    if (!heldDocuments.holdsChanges) return;
    e.preventDefault();
    // Older browsers show the prompt only when returnValue is set.
    e.returnValue = '';
  });
}
