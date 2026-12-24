// Which new connections the hosted server keeps (hosted.ts).
import type { Socket } from 'node:net';

export interface ConnectionLimit {
  /** The most connections from one address that is not this machine (for IPv6, one /64). */
  perAddress: number;
  /**
   * The most held at once, `perAddress` of them kept for this machine, so that the app that runs the
   * server always gets in.
   */
  total: number;
  /** Told the address of a connection that is closed for being over. */
  onRefused: (address: string) => void;
}

const LOOPBACK = /^(::1$|(::ffff:)?127\.)/;

/**
 * What an address is counted as. One machine picks among the addresses of its IPv6 /64 as it likes, so
 * a global or private one counts as that /64. An IPv4 address mapped into IPv6 counts as itself.
 * Link-local addresses, which every machine on a network has in the same /64, count one by one.
 */
function countedAs(address: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return mapped[1]!;
  if (!address.includes(':') || /^fe[89ab]/i.test(address)) return address;
  const [head, tail] = address.split('%')[0]!.split('::');
  const groups = head ? head.split(':') : [];
  if (tail !== undefined) {
    const after = tail ? tail.split(':') : [];
    // An IPv4 address at the end stands for two groups.
    const written = groups.length + after.length + (tail.includes('.') ? 1 : 0);
    groups.push(...Array<string>(Math.max(0, 8 - written)).fill('0'), ...after);
  }
  return `${groups.slice(0, 4).map((group) => parseInt(group, 16).toString(16)).join(':')}::/64`;
}

/** Returns whether a connection may stay, and counts it until it closes if so. */
export function connectionLimit({ perAddress, total, onRefused }: ConnectionLimit): (socket: Socket) => boolean {
  const byAddress = new Map<string, number>();
  let local = 0;
  let remote = 0;
  return (socket) => {
    const address = socket.remoteAddress ?? '';
    const isLocal = LOOPBACK.test(address);
    const counted = countedAs(address);
    const held = byAddress.get(counted) ?? 0;
    // This machine's own share is all that is kept from the others, so it needs no limit of its own.
    if (isLocal ? local + remote >= total : held >= perAddress || remote >= total - perAddress) {
      onRefused(address);
      return false;
    }
    if (isLocal) local++;
    else {
      remote++;
      byAddress.set(counted, held + 1);
    }
    socket.once('close', () => {
      if (isLocal) return void local--;
      remote--;
      const left = byAddress.get(counted)! - 1;
      if (left) byAddress.set(counted, left);
      else byAddress.delete(counted);
    });
    return true;
  };
}

/** `run`, at most once in `everyMs` however often it is asked for. */
export function throttled<Args extends unknown[]>(
  everyMs: number,
  run: (...args: Args) => void,
  now: () => number = () => performance.now(),
): (...args: Args) => void {
  let last = -Infinity;
  return (...args) => {
    if (now() - last < everyMs) return;
    last = now();
    run(...args);
  };
}
