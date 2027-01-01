// A server this computer has just begun hosting cannot be connected to until the page is loaded
// again. That is done at once, and once, where nothing would be lost by it; where something would,
// the panel keeps its Reload button.
import { useEffect } from 'react';
import { markReloaded, wasReloadedFor } from '../connect/reloadMark';
import { desktop } from '../desktop/host';
import { useServerDirectory } from './serverDirectory';
import { keyOfServer } from './serverGroups';

export function useOwnServerReload(now: boolean): void {
  const { servers, own, hosting } = useServerDirectory();
  const waiting = hosting && servers.some((s) => keyOfServer(s) === own && s.needsReload);
  useEffect(() => {
    const join = desktop()?.join;
    if (!now || !waiting || !own || !join || wasReloadedFor(own)) return;
    markReloaded(own);
    // Joining's reload refuses while anything would be lost by it.
    void join.reload().catch(() => undefined);
  }, [now, waiting, own]);
}
