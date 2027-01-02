import type http from 'node:http';
import net from 'node:net';

/**
 * How many sessions one address may start: a token bucket per address that holds `burst` starts and
 * refills `perHour` an hour. The map of buckets is bounded: past `maxClients` addresses the one used
 * least recently is forgotten (it starts again with a full bucket).
 */
export interface SessionRateOptions {
  /** Sessions one address may start at once; 0 turns the limit off. */
  burst: number;
  /** Starts given back to each address per hour. */
  perHour: number;
  /** Addresses remembered at most. */
  maxClients?: number;
  /** The clock, in milliseconds (tests pass their own). */
  now?: () => number;
}

export const DEFAULT_SESSION_BURST = 20;
export const DEFAULT_SESSIONS_PER_HOUR = 60;
const DEFAULT_MAX_CLIENTS = 10_000;

export class SessionRateLimiter {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();
  private readonly burst: number;
  private readonly perHour: number;
  private readonly maxClients: number;
  private readonly now: () => number;

  constructor(opts: SessionRateOptions) {
    // A NaN or a fraction of a start would silently turn the limit off or refuse everyone for ever.
    if (!Number.isFinite(opts.burst) || opts.burst < 0 || (opts.burst > 0 && opts.burst < 1)) throw new RangeError('burst must be 0 (no limit) or a number of starts, 1 or more');
    if (!Number.isFinite(opts.perHour) || opts.perHour < 0) throw new RangeError('perHour must be 0 or more');
    if (opts.maxClients !== undefined && (!Number.isFinite(opts.maxClients) || opts.maxClients < 1)) throw new RangeError('maxClients must be 1 or more');
    this.burst = opts.burst;
    this.perHour = opts.perHour;
    this.maxClients = Math.max(1, opts.maxClients ?? DEFAULT_MAX_CLIENTS);
    this.now = opts.now ?? Date.now;
  }

  get size(): number {
    return this.buckets.size;
  }

  /** Takes one start for `client`: 0 when allowed, otherwise the seconds until the next one is. */
  take(client: string): number {
    if (!this.burst) return 0;
    const now = this.now();
    const old = this.buckets.get(client);
    let tokens = old ? Math.min(this.burst, old.tokens + (Math.max(0, now - old.at) * this.perHour) / 3_600_000) : this.burst;
    // Most recently used last, so the first entry is the one to forget.
    this.buckets.delete(client);
    if (this.buckets.size >= this.maxClients) this.buckets.delete(this.buckets.keys().next().value!);
    if (tokens >= 1) {
      tokens -= 1;
      this.buckets.set(client, { tokens, at: now });
      return 0;
    }
    this.buckets.set(client, { tokens, at: now });
    // Less a hair, so rounding error does not add a second.
    return this.perHour ? Math.max(1, Math.ceil(((1 - tokens) * 3600) / this.perHour - 1e-9)) : 3600;
  }
}

/**
 * The address a request counts against. IPv4 carried in IPv6 counts as that IPv4 address; IPv6 by its
 * /64, since one home or server is usually handed a whole /64. With `trustProxy` (the relay is only
 * reachable through a proxy) the last address the proxy added to X-Forwarded-For.
 */
export function clientAddress(req: http.IncomingMessage, trustProxy = false): string {
  let addr = req.socket.remoteAddress ?? '';
  if (trustProxy) {
    const fwd = req.headers['x-forwarded-for'];
    const last = (Array.isArray(fwd) ? fwd.join(',') : (fwd ?? '')).split(',').map((s) => s.trim()).filter(Boolean).pop();
    if (last && net.isIP(last)) addr = last;
  }
  if (!net.isIPv6(addr)) return addr;
  const groups = expandIPv6(addr);
  // IPv4 carried in IPv6 (::ffff:a.b.c.d, however it is spelled) is that IPv4 address.
  if (groups.slice(0, 5).every((g) => g === '0') && groups[5] === 'ffff') {
    const hi = parseInt(groups[6]!, 16);
    const lo = parseInt(groups[7]!, 16);
    return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  }
  return `${groups.slice(0, 4).join(':')}::/64`;
}

/** The eight groups of an IPv6 address (zone dropped), `::` filled in and a trailing dotted IPv4 turned into its two groups. */
function expandIPv6(addr: string): string[] {
  const [head, tail] = addr.split('%')[0]!.toLowerCase().split('::') as [string, string | undefined];
  const groupsOf = (part: string | undefined) => {
    const out = part ? part.split(':') : [];
    const last = out[out.length - 1];
    if (last?.includes('.')) {
      const [a, b, c, d] = last.split('.').map(Number) as [number, number, number, number];
      out.splice(-1, 1, ((a << 8) | b).toString(16), ((c << 8) | d).toString(16));
    }
    return out;
  };
  const a = groupsOf(head);
  const b = groupsOf(tail);
  const fill = tail === undefined ? [] : Array(Math.max(0, 8 - a.length - b.length)).fill('0');
  return [...a, ...fill, ...b].map((g) => g.replace(/^0+(?=.)/, ''));
}
