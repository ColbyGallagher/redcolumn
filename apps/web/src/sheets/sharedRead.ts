/**
 * Long reads (a document's text, page by page) that several jobs may ask for at once: a second job
 * asking for the same key waits for the read already under way instead of starting another beside
 * it, and hears its progress from then on. The read is stopped only once every job waiting for it
 * has stopped (its signal aborted); a job that stops gets its signal's reason, as if it had read
 * alone.
 */
export class SharedReads<T, P> {
  private reads = new Map<string, { version: number; result: Promise<T>; listeners: Set<(p: P) => void>; users: number; stop: AbortController; settled: boolean }>();

  /**
   * The result of `start` for `key`, shared with any read of the same key and `version` already
   * under way. `start` is given a signal that aborts when every caller has stopped, and a function
   * that passes progress on to every caller's `onProgress`.
   */
  async run(key: string, version: number, start: (signal: AbortSignal, report: (p: P) => void) => Promise<T>, onProgress: (p: P) => void, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    let read = this.reads.get(key);
    if (!read || read.version !== version) {
      const stop = new AbortController();
      const listeners = new Set<(p: P) => void>();
      const result = start(stop.signal, (p) => {
        for (const l of listeners) l(p);
      });
      const started = { version, result, listeners, users: 0, stop, settled: false };
      this.reads.set(key, started);
      const done = () => {
        started.settled = true;
        if (this.reads.get(key) === started) this.reads.delete(key);
      };
      result.then(done, done);
      read = started;
    }
    const shared = read;
    shared.users++;
    shared.listeners.add(onProgress);
    let left = false;
    const leave = () => {
      if (left) return;
      left = true;
      shared.listeners.delete(onProgress);
      if (--shared.users > 0) return;
      // Nobody waits for it any more: a later caller starts afresh rather than join a stopped read.
      if (this.reads.get(key) === shared) this.reads.delete(key);
      // A read that has already finished needs no stop signal: only stop one still under way.
      if (!shared.settled) shared.stop.abort(signal?.reason);
    };
    try {
      if (!signal) return await shared.result;
      return await new Promise<T>((resolve, reject) => {
        const onAbort = () => {
          leave();
          reject(signal.reason);
        };
        signal.addEventListener('abort', onAbort, { once: true });
        shared.result.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
      });
    } finally {
      leave();
    }
  }

  /** Whether a read of `key` is under way. */
  busy(key: string): boolean {
    return this.reads.has(key);
  }
}
