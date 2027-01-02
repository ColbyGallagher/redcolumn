/**
 * What the app asks before it goes away (the desktop window closing, or Restart Now), kept apart
 * from the React component so it can be tested without a browser.
 */

export interface LeaveDeps<T> {
  /** Asks about files still being added or exported, where there are any. False to stay. */
  settleFiles?(): Promise<boolean>;
  /** The documents with unsaved changes, in the order to ask about them. */
  unsaved(): readonly T[];
  /** Brings a document to the front, so the person sees which one is being asked about. */
  show(doc: T): void;
  /** Asks whether to save it. False on Cancel or when the save does not happen. */
  settle(doc: T): Promise<boolean>;
  /** Saves every Live Session on this device; rejects when one cannot be saved. */
  saveSessions(): Promise<unknown>;
  /** Tells the person a Live Session could not be saved. */
  sessionsNotSaved(): void;
}

/**
 * Asks about each document with unsaved changes, showing it first, then saves Live Sessions on this
 * device. False when the person cancels or a session could not be saved, and the app keeps running.
 */
export async function settleBeforeLeaving<T>(deps: LeaveDeps<T>): Promise<boolean> {
  if (deps.settleFiles && !(await deps.settleFiles())) return false;
  for (const doc of [...deps.unsaved()]) {
    deps.show(doc);
    if (!(await deps.settle(doc))) return false;
  }
  try {
    await deps.saveSessions();
  } catch {
    deps.sessionsNotSaved();
    return false;
  }
  return true;
}

/**
 * One guard for every way of leaving, so a close request while Restart Now is asking (or the
 * reverse) does not ask about the same documents twice. `leave` does nothing while another is running.
 */
export function createLeaveGuard(settle: () => Promise<boolean>, setError: (message: string) => void) {
  let leaving = false;
  return async function leave(go: () => void, failed: (error: string) => string): Promise<void> {
    if (leaving) return;
    leaving = true;
    try {
      if (await settle()) go();
    } catch (e) {
      setError(failed(e instanceof Error ? e.message : String(e)));
    } finally {
      leaving = false;
    }
  };
}
