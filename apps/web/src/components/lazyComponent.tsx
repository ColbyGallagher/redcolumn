import { msg } from '@nb/i18n';
import { createLoader } from './lazyLoader';
import { useEffect, useState, type ComponentType, type ReactNode } from 'react';

/**
 * A component whose code is fetched the first time it is shown, keeping features nobody needs at
 * start-up out of the main bundle (scripts/check-bundle.mjs). Until the code arrives it shows
 * `fallback`: nothing for a dialog, a light placeholder for a pane. Once loaded (or after
 * `preload()`), it renders straight away, so a feature opened a second time never flickers.
 */
export function lazyComponent<P extends object>(load: () => Promise<ComponentType<P>>, fallback: () => ReactNode = () => null): ComponentType<P> & { preload(): Promise<ComponentType<P>> } {
  const { preload, attempt, loaded } = createLoader(load);
  function Loaded(props: P) {
    const [Component, setComponent] = useState<ComponentType<P> | null>(() => loaded());
    // One attempt each time the dialog mounts: if the fetch failed (offline, a new version
    // deployed), it shows nothing instead of taking the whole app down, and opening it again
    // (a new mount) tries again. Not on every render, which would retry on each unrelated update.
    useEffect(() => {
      if (!Component) void attempt().then((c) => c && setComponent(() => c));
    }, [Component]);
    return Component ? <Component {...props} /> : <>{fallback()}</>;
  }
  return Object.assign(Loaded, { preload });
}

/** The placeholder of a pane whose code is still loading. */
export const loadingPane = () => (
  <div className="lazy-loading" role="status">
    {msg('Loading…')}
  </div>
);
