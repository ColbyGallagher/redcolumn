// Time, passed in so that tests can move it by hand.
export interface Clock {
  now(): number;
  /** Also resolves, without an error, as soon as the signal aborts: look at it afterwards. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

const system = (keepsAlive: boolean): Clock => ({
  now: () => Date.now(),
  sleep: (ms, signal) =>
    new Promise((resolve) => {
      if (signal?.aborted) return resolve();
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      if (!keepsAlive) timer.unref();
      signal?.addEventListener('abort', done);
    }),
});

export const systemClock: Clock = system(true);
/** For a wait that is not a reason for the app to stay open. */
export const idleClock: Clock = system(false);
