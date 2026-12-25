// The hosted server's watch over its database (hosted.ts).

export interface WatchOptions {
  everyMs?: number;
  /** Failures in a row before the database counts as lost. */
  misses?: number;
  /** How often a check under way looks whether the event loop is running, and how late is too late. */
  beatMs?: number;
  lateMs?: number;
}

/**
 * Runs `check` again and again, and calls `onLost` once it has failed several times in a row. A check
 * that fails while the event loop was held up may have failed for that reason alone: its time limit
 * can run out before the answer that is waiting is read. So it is asked again at once, and counts only
 * if that fails too, held up or not. Returns what ends the watch.
 */
export function watchDatabase(
  check: () => Promise<void>,
  onLost: (err: unknown) => void,
  { everyMs = 5000, misses = 3, beatMs = 250, lateMs = 1000 }: WatchOptions = {},
): () => void {
  let missed = 0;
  let checking = false;
  /** One check: null when it succeeds, or else how it failed and whether the loop was held up. */
  const ask = async (): Promise<{ err: unknown; late: boolean } | null> => {
    let last = performance.now();
    let late = false;
    const look = () => {
      const now = performance.now();
      late ||= now - last > beatMs + lateMs;
      last = now;
    };
    const beat = setInterval(look, beatMs);
    try {
      await check();
      return null;
    } catch (err) {
      look();
      return { err, late };
    } finally {
      clearInterval(beat);
    }
  };
  const timer = setInterval(async () => {
    if (checking) return;
    checking = true;
    try {
      let failure = await ask();
      if (failure?.late) failure = await ask();
      if (!failure) missed = 0;
      else if (++missed >= misses) onLost(failure.err);
    } finally {
      checking = false;
    }
  }, everyMs);
  return () => clearInterval(timer);
}
