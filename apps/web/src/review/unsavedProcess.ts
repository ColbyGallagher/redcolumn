/*
 * Edits made on the Process page and not saved. Whatever would take the page away asks here first.
 * Only one such page can be on screen, so one is held.
 */

export interface Unsaved {
  /** Asks the person. True when the page may go: they saved, or chose to lose the edits. */
  mayLeave(): Promise<boolean>;
}

let held: Unsaved | null = null;
let asking = false;
let passing = false;
const listeners = new Set<() => void>();
const changed = () => listeners.forEach((listener) => listener());

export function holdUnsaved(unsaved: Unsaved): () => void {
  held = unsaved;
  changed();
  return () => {
    if (held !== unsaved) return;
    held = null;
    changed();
  };
}

export const holdsUnsaved = (): boolean => held !== null && !passing;

export function watchUnsaved(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** True at once with nothing to lose. A second request while the question is up is refused. */
export async function mayLeave(): Promise<boolean> {
  if (!holdsUnsaved()) return true;
  if (asking) return false;
  asking = true;
  try {
    return await held!.mayLeave();
  } finally {
    asking = false;
  }
}

/** Runs `go`, which takes the page away: at once with nothing to lose, else only once the person agrees. */
export function unlessUnsaved(go: () => void): void {
  if (!holdsUnsaved()) return go();
  void mayLeave().then((may) => {
    if (!may) return;
    // What `go` passes through on its way is not asked about again.
    passing = true;
    try {
      go();
    } finally {
      passing = false;
    }
  });
}
