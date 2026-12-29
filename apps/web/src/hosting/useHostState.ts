import { useEffect, useState } from 'react';
import type { DesktopHostBridge, DesktopHostState } from '../desktop/host';

/** The hosting state, kept current. `set` takes the answer of a request. */
export function useHostState(bridge: DesktopHostBridge): [DesktopHostState | null, (state: DesktopHostState) => void] {
  const [state, setState] = useState<DesktopHostState | null>(null);
  useEffect(() => {
    let live = true;
    let changed = false;
    const off = bridge.onChange((next) => {
      changed = true;
      setState(next);
    });
    // A change that arrives first is newer than this answer.
    void bridge.state().then((first) => live && !changed && setState(first));
    return () => {
      live = false;
      off();
    };
  }, [bridge]);
  return [state, setState];
}
