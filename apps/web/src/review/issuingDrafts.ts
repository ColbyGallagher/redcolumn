import type { DerivedDraft, DraftContents } from './derivedDrafts';

/*
 * Working copies being issued right now. Kept outside the bar that started it, which goes when
 * another document comes to the front: the upload carries on, and both the next bar and signing
 * out need to know of it. Editing is not blocked meanwhile, so before the working copy is deleted
 * it is checked against what it was when it was sent.
 */

/** What of a working copy's store a change made by the person shows in. */
export interface IssuingStore extends DraftContents {
  undoHistory(): readonly { label: string; at: number }[];
}

export interface DraftSnapshot {
  /** The content hash of the library entry, or null when there is none. */
  hash: string | null;
  /**
   * The person's work in the store. Detected links and sheet numbers are left out, as they arrive
   * on their own; a change the person makes to one is in the undo history.
   */
  work: string;
}

export function draftSnapshot(hash: string | null, store: IssuingStore): DraftSnapshot {
  return {
    hash,
    work: JSON.stringify([
      store.all(),
      store.undoHistory().map((step) => [step.label, step.at]),
      store.bookmarks(),
      store.places(),
      store.allViewports(),
      store.allScales(),
      Object.entries(store.allSheets()).filter(([, sheet]) => sheet.source === 'manual'),
    ]),
  };
}

/** `deleted`, or why the copy is still here: it was changed after it was sent, or deleting it failed. */
export type IssuedCopy = 'deleted' | 'changed' | 'failed';

/**
 * What becomes of a working copy once its revision is on the server. It is deleted only if it is
 * still what was sent: anything done since is on this device alone.
 */
export async function tidyIssuedCopy(sent: DraftSnapshot, now: () => Promise<DraftSnapshot>, remove: () => Promise<void>): Promise<IssuedCopy> {
  try {
    const current = await now();
    if (current.hash !== sent.hash || current.work !== sent.work) return 'changed';
    await remove();
    return 'deleted';
  } catch (err) {
    console.warn('Could not delete the issued working copy:', err);
    return 'failed';
  }
}

type Owner = Pick<DerivedDraft, 'origin' | 'userId'>;

const running = new Map<string, { owner: Owner; store: IssuingStore }>();
const listeners = new Set<() => void>();
const changed = () => listeners.forEach((listener) => listener());

export function onIssuingChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export const isIssuing = (fileId: string): boolean => running.has(fileId);

/** Whether this person has a revision being sent. */
export const isIssuingFor = (of: Owner): boolean =>
  [...running.values()].some(({ owner }) => owner.origin === of.origin && owner.userId === of.userId);

/** The working copies that can be discarded: not one that is being sent. */
export const notBeingIssued = (fileIds: readonly string[]): string[] => fileIds.filter((id) => !isIssuing(id));

/** A working copy opened again while it is being sent has a new store, which is the one to check. */
export function watchIssuing(fileId: string, store: IssuingStore): void {
  const run = running.get(fileId);
  if (run) run.store = store;
}

/** Marks a working copy as being sent, until `done`. `store` gives the one it has by then. */
export function startIssuing(fileId: string, owner: Owner, store: IssuingStore): { store: () => IssuingStore; done: () => void } {
  const run = { owner, store };
  running.set(fileId, run);
  changed();
  return {
    store: () => run.store,
    done: () => {
      if (running.get(fileId) !== run) return;
      running.delete(fileId);
      changed();
    },
  };
}
