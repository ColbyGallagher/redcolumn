/** Minimal store surface needed to invalidate cached extracted PDFs on any document edit. */
export interface SubscribableStore {
  subscribe(listener: () => void): () => void;
}

export interface ExtractedPdfCacheKey {
  fileHash: string;
  settingsKey: string;
  pages: readonly number[];
}

export interface ExtractedPdfCacheHit {
  promise: Promise<Uint8Array>;
  /** True when the cached promise has already resolved (no progress job needed). */
  ready: boolean;
}

interface Entry {
  key: string;
  promise: Promise<Uint8Array>;
  ready: boolean;
}

interface StoreState {
  version: number;
  cached: Entry | null;
}

/**
 * Caches the latest extracted PDF per open document store, invalidated immediately on any store
 * change (`subscribe`), file hash change, export-setting change, or different page selection.
 * Failed builds are never kept in the cache.
 */
export function createExtractedPdfCache() {
  const stores = new WeakMap<SubscribableStore, StoreState>();

  const stateOf = (store: SubscribableStore): StoreState => {
    let state = stores.get(store);
    if (!state) {
      state = { version: 0, cached: null };
      stores.set(store, state);
      store.subscribe(() => {
        state!.version += 1;
        state!.cached = null;
      });
    }
    return state;
  };

  const makeKey = (version: number, parts: ExtractedPdfCacheKey) => `${parts.fileHash}|${version}|${parts.settingsKey}|${parts.pages.join(',')}`;

  const get = (store: SubscribableStore, parts: ExtractedPdfCacheKey, build: () => Promise<Uint8Array>): ExtractedPdfCacheHit => {
    const state = stateOf(store);
    const key = makeKey(state.version, parts);
    if (state.cached && state.cached.key === key) {
      return { promise: state.cached.promise, ready: state.cached.ready };
    }
    const promise = build();
    const entry: Entry = { key, promise, ready: false };
    state.cached = entry;
    // Mark ready on resolve; evict on reject (also prevents unhandledRejection during prewarm).
    promise.then(
      () => {
        if (state.cached === entry) entry.ready = true;
      },
      () => {
        if (state.cached === entry) state.cached = null;
      },
    );
    return { promise, ready: false };
  };

  const prewarm = (store: SubscribableStore, parts: ExtractedPdfCacheKey, build: () => Promise<Uint8Array>): void => {
    void get(store, parts, build);
  };

  const clear = (store: SubscribableStore): void => {
    const state = stores.get(store);
    if (state) state.cached = null;
  };

  return { get, prewarm, clear };
}
