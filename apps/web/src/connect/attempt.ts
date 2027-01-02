// One press of Reconnect, Refresh or Try again, as the person sees it: busy at once and long enough
// to be seen, over by a time limit whatever the server does, and with a result every time. Kept by
// server, so every such button for one server is busy together, and a result outlives a redraw.

/** So that an instant answer is seen, and two failures in a row have different times to the second. */
export const ATTEMPT_MIN_MS = 1000;
export const ATTEMPT_LIMIT_MS = 15_000;
export const ATTEMPT_OK_SHOWN_MS = 5000;

/** What came of a try: got through, never reached the server, was answered with an error, or nobody is signed in. */
export type Outcome = 'connected' | 'unreached' | 'error' | 'signed-out';

export interface Attempt {
  readonly phase: 'busy' | 'ok' | 'failed';
  /** When it began, or for a result, when it ended. */
  readonly at: number;
  /** For a failure. */
  readonly why?: Exclude<Outcome, 'connected'>;
}

export interface AttemptClock {
  now(): number;
  set(run: () => void, ms: number): unknown;
  clear(id: unknown): void;
}

const browserClock: AttemptClock = {
  now: () => Date.now(),
  set: (run, ms) => setTimeout(run, ms),
  clear: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
};

export function createAttempts(clock: AttemptClock = browserClock) {
  const states = new Map<string, Attempt>();
  const listeners = new Set<() => void>();
  const put = (key: string, state: Attempt | null) => {
    if (state) states.set(key, state);
    else states.delete(key);
    for (const listener of [...listeners]) listener();
  };

  return {
    get: (key: string): Attempt | null => states.get(key) ?? null,

    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },

    forget(key: string): void {
      if (states.has(key)) put(key, null);
    },

    /** What came of it; null when one is already under way, and nothing was done. */
    async run(key: string, work: () => Promise<Outcome>): Promise<Outcome | null> {
      if (states.get(key)?.phase === 'busy') return null;
      const began = clock.now();
      put(key, { phase: 'busy', at: began });
      let limit: unknown;
      const outcome = await Promise.race([
        new Promise<Outcome>((resolve) => {
          limit = clock.set(() => resolve('unreached'), ATTEMPT_LIMIT_MS);
        }),
        Promise.resolve()
          .then(work)
          .catch((): Outcome => 'unreached'),
      ]);
      clock.clear(limit);
      // Never longer than the whole of it, also where the clock was set back meanwhile.
      const short = Math.min(ATTEMPT_MIN_MS, ATTEMPT_MIN_MS - (clock.now() - began));
      if (short > 0) await new Promise<void>((resolve) => void clock.set(resolve, short));
      const done: Attempt = outcome === 'connected' ? { phase: 'ok', at: clock.now() } : { phase: 'failed', at: clock.now(), why: outcome };
      put(key, done);
      if (outcome === 'connected') {
        clock.set(() => {
          if (states.get(key) === done) put(key, null);
        }, ATTEMPT_OK_SHOWN_MS);
      }
      return outcome;
    },
  };
}

export const attempts = createAttempts();
