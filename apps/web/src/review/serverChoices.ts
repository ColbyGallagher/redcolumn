// Where the Projects panel can lead while the server chosen cannot be reached.
import { storageKeyOf } from '../connect/serverAddress.ts';
import type { DesktopServersState } from '../desktop/host.ts';

export interface ServerChoice {
  /** What the app is told the server by. */
  name: string;
  label: string;
  /** Not to be connected to until the page is loaded again. */
  waiting: boolean;
}

/** The other servers listed, or null while the chosen one answers. */
export function serverChoices(
  now: { phase: string; offline: unknown; needsServer: boolean },
  list: (Pick<DesktopServersState, 'selectedOrigin'> & { servers: Pick<DesktopServersState['servers'][number], 'origin' | 'hostId' | 'name' | 'needsReload'>[] }) | null,
): ServerChoice[] | null {
  if (now.phase !== 'unreachable' && !now.offline && !now.needsServer) return null;
  return (list?.servers ?? [])
    .filter((s) => s.origin !== list!.selectedOrigin)
    .map((s) => ({ name: storageKeyOf(s.origin, s.hostId), label: s.name ?? s.origin, waiting: s.needsReload }));
}
