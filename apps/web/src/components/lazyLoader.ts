/**
 * The load-once logic behind `lazyComponent`: concurrent callers share one load, a loaded module is
 * kept, and a failed load is forgotten so the next call tries again.
 */
export function createLoader<T>(load: () => Promise<T>) {
  let loaded: T | null = null;
  let loading: Promise<T> | null = null;
  const preload = () =>
    (loading ??= load().then(
      (c) => (loaded = c),
      (err: unknown) => {
        // A failed fetch (offline, a new version deployed) is tried again next time.
        loading = null;
        throw err;
      },
    ));
  /** Like preload(), but a failure resolves to null (and is logged) instead of rejecting. */
  const attempt = () =>
    preload().catch((err: unknown) => {
      console.error('Could not load part of the app', err);
      return null;
    });
  return { preload, attempt, loaded: () => loaded };
}
