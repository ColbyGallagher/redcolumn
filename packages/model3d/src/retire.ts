/**
 * Frees models only once nothing may still ask the worker about them. A view's actions and
 * queries are tracked while they run; a model retired meanwhile (the other revision when a
 * comparison ends, a federated model removed) is freed when all of them have settled, so a query
 * that already took the model is not answered "Model not found".
 *
 * Work that is itself tracked must not await retire(): it would wait for itself.
 */
export class ModelRetirement {
  private readonly running = new Set<Promise<unknown>>();
  private readonly retiring = new Set<string>();

  /** Counts `work` as running until it settles; returns it unchanged. */
  track<T>(work: Promise<T>): Promise<T> {
    this.running.add(work);
    const done = () => this.running.delete(work);
    work.then(done, done);
    return work;
  }

  /** Whether a model is on its way out (to be left out of what the view lists and draws). */
  isRetiring(id: string): boolean {
    return this.retiring.has(id);
  }

  /** Frees a model with `free` once no tracked work is running (work started meanwhile included). */
  async retire(id: string, free: (id: string) => Promise<void>): Promise<void> {
    this.retiring.add(id);
    try {
      while (this.running.size) await Promise.allSettled([...this.running]);
      await free(id);
    } finally {
      this.retiring.delete(id);
    }
  }
}
