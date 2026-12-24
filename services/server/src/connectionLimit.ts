// Which new connections the hosted server keeps (hosted.ts).
import type { Socket } from 'node:net';

export interface ConnectionLimit {
  /** The most connections from one address that is not this machine. */
  perAddress: number;
  /**
   * The most held at once, `perAddress` of them kept for this machine, so that the app that runs the
   * server always gets in.
   */
  total: number;
  onRefused: () => void;
}

const LOOPBACK = /^(::1$|(::ffff:)?127\.)/;

/** Returns whether a connection may stay, and counts it until it closes if so. */
export function connectionLimit({ perAddress, total, onRefused }: ConnectionLimit): (socket: Socket) => boolean {
  const byAddress = new Map<string, number>();
  let local = 0;
  let remote = 0;
  return (socket) => {
    const address = socket.remoteAddress ?? '';
    const isLocal = LOOPBACK.test(address);
    const held = byAddress.get(address) ?? 0;
    // This machine's own share is all that is kept from the others, so it needs no limit of its own.
    if (isLocal ? local + remote >= total : held >= perAddress || remote >= total - perAddress) {
      onRefused();
      return false;
    }
    if (isLocal) local++;
    else {
      remote++;
      byAddress.set(address, held + 1);
    }
    socket.once('close', () => {
      if (isLocal) return void local--;
      remote--;
      const left = byAddress.get(address)! - 1;
      if (left) byAddress.set(address, left);
      else byAddress.delete(address);
    });
    return true;
  };
}

/** `run`, at most once in `everyMs` however often it is asked for. */
export function throttled(everyMs: number, run: () => void, now: () => number = () => performance.now()): () => void {
  let last = -Infinity;
  return () => {
    if (now() - last < everyMs) return;
    last = now();
    run();
  };
}
