/** Postgres error codes after which nothing was written and the same transaction may well succeed. */
const TRANSIENT_CODES: ReadonlySet<unknown> = new Set(['40001', '40P01']);

/** A serialization failure or a deadlock: Postgres rolled the transaction back to break it. */
export function isTransientTxError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && TRANSIENT_CODES.has((err as { code?: unknown }).code);
}

export const TX_MAX_RETRIES = 2;
const TX_BACKOFF_MS = 25;

/**
 * Runs `run`, and again up to `TX_MAX_RETRIES` times, a little later each time, when it fails on a
 * serialization failure or deadlock. Any other error is thrown at once. `run` must be a whole
 * transaction, and must reset whatever it collects for after the commit each time it starts.
 */
export async function retryTransient<T>(
  run: () => Promise<T>,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await run();
    } catch (err) {
      if (attempt >= TX_MAX_RETRIES || !isTransientTxError(err)) throw err;
      await sleep(TX_BACKOFF_MS * (attempt + 1));
    }
  }
}
