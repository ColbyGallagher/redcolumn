import { msg } from '@nb/i18n';
import { useEffect, useState, type ComponentType, type ReactNode } from 'react';

/**
 * A component whose code is fetched the first time it is shown, keeping features nobody needs at
 * start-up out of the main bundle (scripts/check-bundle.mjs). Until the code arrives it shows
 * `fallback`: nothing for a dialog, a light placeholder for a pane. Once loaded (or after
 * `preload()`), it renders straight away, so a feature opened a second time never flickers.
 */
export function lazyComponent<P extends object>(load: () => Promise<ComponentType<P>>, fallback: () => ReactNode = () => null): ComponentType<P> & { preload(): Promise<ComponentType<P>> } {
  let loaded: ComponentType<P> | null = null;
  let loading: Promise<ComponentType<P>> | null = null;
  const preload = () =>
    (loading ??= load().then(
      (c) => (loaded = c),
      (err: unknown) => {
        // A failed fetch (offline, a new version deployed) is tried again next time.
        loading = null;
        throw err;
      },
    ));
  function Loaded(props: P) {
    const [Component, setComponent] = useState<ComponentType<P> | null>(() => loaded);
    const [error, setError] = useState<unknown>(null);
    useEffect(() => {
      if (!Component) preload().then((c) => setComponent(() => c), setError);
    }, [Component]);
    if (error) throw error;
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
