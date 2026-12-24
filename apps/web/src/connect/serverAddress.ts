import type { DesktopServersBridge } from '../desktop/host.ts';

/*
 * Where the desktop app reaches a server, and what this device keeps its data under. For an ordinary
 * server both are its origin. A workspace hosted on someone's computer is known by its key: its
 * address, and so its origin, can change while the app is running.
 */

export interface ServerAddress {
  /** What is kept on this device for the server is stored under this. */
  readonly storageKey: string;
  /** Where it is reached now. */
  readonly origin: string;
  /** Hosted servers only. For a request that got no answer: looks for the server at its other addresses. */
  readonly relocate?: () => Promise<void>;
}

export const storageKeyOf = (origin: string, hostId: string | null | undefined): string => (hostId ? `host:${hostId}` : origin);

interface Hosted extends ServerAddress {
  moveTo(origin: string): void;
}

/** One for each hosted server, so what was opened before it moved and what is opened after agree. */
const hosted = new Map<string, Hosted>();

export function serverAddress(origin: string, hostId: string | null | undefined, bridge: Pick<DesktopServersBridge, 'locate'>): ServerAddress {
  const storageKey = storageKeyOf(origin, hostId);
  if (!hostId) return { storageKey, origin };
  let server = hosted.get(storageKey);
  if (!server) {
    let current = origin;
    server = {
      storageKey,
      get origin() {
        return current;
      },
      moveTo: (next) => (current = next),
      relocate: async () => {
        // The main process only asks each address for its key: nothing is sent before one matches.
        const found = await bridge.locate(current).catch(() => null);
        if (found) current = found.origin;
      },
    };
    hosted.set(storageKey, server);
  }
  server.moveTo(origin);
  return server;
}
