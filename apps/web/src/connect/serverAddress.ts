import type { DesktopAccessTokenResult, DesktopServersBridge } from '../desktop/host.ts';

/*
 * Where the desktop app reaches a server, and what this device keeps its data under. For an ordinary
 * server both are its origin. A workspace hosted on someone's computer is known by its key: its
 * address, and so its origin, can change while the app is running, and another computer can have the
 * one it left. So the main process is told which server is meant by that key, never by an address.
 */

export interface ServerAddress {
  /** What is kept on this device for the server is stored under this, and the main process is given it to name the server. */
  readonly storageKey: string;
  /** Where it is reached now. */
  readonly origin: string;
  /** Hosted servers only. For a request that got no answer: looks for the server at its other addresses. */
  readonly relocate?: () => Promise<void>;
  /**
   * Hosted servers only. Brings `origin` up to date with the main process, without touching the
   * network. Rejects when it no longer lists the server: what is at the address may be anything.
   */
  readonly refresh?: () => Promise<void>;
}

/** A token for `server`, with its address brought up to date after, so both are for the same computer. */
export async function serverToken(
  server: ServerAddress,
  bridge: Pick<DesktopServersBridge, 'accessToken'>,
  forceRefresh?: boolean,
): Promise<DesktopAccessTokenResult | null> {
  const token = await bridge.accessToken(server.storageKey, forceRefresh);
  await server.refresh?.();
  return token;
}

export const storageKeyOf = (origin: string, hostId: string | null | undefined): string => (hostId ? `host:${hostId}` : origin);

interface Hosted extends ServerAddress {
  moveTo(origin: string): void;
}

/** One for each hosted server, so what was opened before it moved and what is opened after agree. */
const hosted = new Map<string, Hosted>();

export function serverAddress(
  origin: string,
  hostId: string | null | undefined,
  bridge: Pick<DesktopServersBridge, 'locate' | 'list'>,
): ServerAddress {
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
        const found = await bridge.locate(storageKey).catch(() => null);
        if (found) current = found.origin;
      },
      refresh: async () => {
        const listed = (await bridge.list()).servers.find((s) => s.hostId === hostId);
        // As no answer (see createDesktopServerFetch): nothing is sent.
        if (!listed) throw new TypeError('The server cannot be reached');
        current = listed.origin;
      },
    };
    hosted.set(storageKey, server);
  }
  server.moveTo(origin);
  return server;
}
