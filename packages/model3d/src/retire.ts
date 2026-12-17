/**
 * Frees models only once nothing may still ask the worker about them. A view's actions and
 * queries are tracked while they run; a model retired meanwhile (the other revision when a
 * comparison ends, a federated model removed) is freed when the work that was running at that
 * moment has settled, so a query that already took the model is not answered "Model not found".
 * Work started after retire() is not waited for: a retiring model is left out of what the view
 * lists (isRetiring), so later work does not take it, and a work item that never settled must not
 * keep the model alive for good.
 *
 * Work that is itself tracked must not await retire() or whenRetired(): retire() waits for the work
 * running when it was called, so that work would wait for itself.
 */
export class ModelRetirement {
  private readonly running = new Set<Promise<unknown>>();
  private readonly retiring = new Map<string, Promise<void>>();
  /** Ids whose free() failed: the model may still be loaded, but it stays out of the view. */
  private readonly failed = new Set<string>();

  /** Counts `work` as running until it settles; returns it unchanged. */
  track<T>(work: Promise<T>): Promise<T> {
    this.running.add(work);
    const done = () => this.running.delete(work);
    work.then(done, done);
    return work;
  }

  /** Whether a model is on its way out (to be left out of what the view lists and draws). */
  isRetiring(id: string): boolean {
    return this.retiring.has(id) || this.failed.has(id);
  }

  /** Settles when no retirement of `id` is under way (at once if there is none). A new model must wait for it before taking the id. */
  async whenRetired(id: string): Promise<void> {
    // Loop: another caller may start a new retirement of the id while this one waits.
    for (let pending = this.retiring.get(id); pending; pending = this.retiring.get(id)) await pending.catch(() => {});
  }

  /** The id is taken by a model that loaded: a failed free of an older model under it no longer hides it. */
  clearFailed(id: string): void {
    this.failed.delete(id);
  }

  /**
   * Frees a model with `free` once the tracked work running now has settled. Retiring an id that is
   * already retiring returns the same promise, so the model is freed once.
   */
  retire(id: string, free: (id: string) => Promise<void>): Promise<void> {
    const pending = this.retiring.get(id);
    if (pending) return pending;
    const waitFor = [...this.running];
    const done = (async () => {
      try {
        await Promise.allSettled(waitFor);
        await free(id);
        this.failed.delete(id);
      } catch (err) {
        this.failed.add(id);
        throw err;
      } finally {
        this.retiring.delete(id);
      }
    })();
    this.retiring.set(id, done);
    return done;
  }
}
