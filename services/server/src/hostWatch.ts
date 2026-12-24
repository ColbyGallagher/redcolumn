// The hosted server's watch over its database (hosted.ts).

export interface WatchOptions {
  everyMs?: number;
  /** Failures in a row before the database counts as lost. */
  misses?: number;
  /** Failures in a row after which it does, even if the event loop was held up during them. */
  atMost?: number;
  /** How often a check under way looks whether the event loop is running, and how late is too late. */
  beatMs?: number;
  lateMs?: number;
}

/**
 * Runs `check` again and again, and calls `onLost` once it has failed several times in a row. A
 * failure while the event loop was held up (reading a large PDF) is not counted: the check's own time
 * limit can then run out before the answer that is waiting is read. So many failures in a row count
 * whatever the loop was doing, so that a server that is always busy still notices. Returns what ends
 * the watch.
 */
export function watchDatabase(
  check: () => Promise<void>,
  onLost: (err: unknown) => void,
  { everyMs = 5000, misses = 3, atMost = 6, beatMs = 250, lateMs = 1000 }: WatchOptions = {},
): () => void {
  let missed = 0;
  let failed = 0;
  let checking = false;
  const timer = setInterval(async () => {
    if (checking) return;
    checking = true;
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
      missed = 0;
      failed = 0;
    } catch (err) {
      look();
      if (!late) missed++;
      if (++failed >= atMost || missed >= misses) onLost(err);
    } finally {
      clearInterval(beat);
      checking = false;
    }
  }, everyMs);
  return () => clearInterval(timer);
}
