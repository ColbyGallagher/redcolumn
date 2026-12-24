/**
 * Which host names are pinned to which keys, and the decision for Electron's
 * `session.setCertificateVerifyProc`. No Electron imports, so it runs under node --test.
 *
 * A pin is a host's `hostId` (`spkiPin` in host/certificate.ts). It replaces the whole certificate
 * check: the key is the host's identity, and its name and dates may change. So a pinned host fails
 * closed, and only names that mean a computer on the local network can be pinned.
 *
 * Chromium asks about a host name and certificate once and keeps the answer for about 30 minutes,
 * refusals too. A pin must be added before Chromium first contacts the host.
 */
import { isIPv4 } from 'node:net';
import { isHostName, spkiPin } from './host/certificate';

/** Chromium's own answer, as if no verify function were set. */
const USE_CHROMIUM = -3;
const ACCEPT = 0;
const REFUSE = -2;

const HOST_ID = /^[A-Za-z0-9_-]{43}$/;
const PORT = /^[1-9]\d{3,4}$/;

export function isHostId(value: unknown): value is string {
  return typeof value === 'string' && HOST_ID.test(value);
}

/** The form host names are compared in: lower case, without a trailing dot. */
export function normalizeHostName(host: string): string {
  let end = host.length;
  while (end > 0 && host[end - 1] === '.') end--;
  return host.slice(0, end).toLowerCase();
}

/**
 * Whether a key may be pinned to this host: a private IPv4 address, 127.0.0.1 (the host's own app),
 * a name without a dot, or a `.local` name. Anything else could be a website or a service on the
 * internet, whose certificate an invite link must never be able to replace.
 */
export function isPinnableHost(host: string): boolean {
  if (isIPv4(host)) {
    const [a, b] = host.split('.').map(Number) as [number, number];
    return host === '127.0.0.1' || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  if (!isHostName(host)) return false;
  const name = host.toLowerCase();
  if (name === 'localhost' || name.endsWith('.localhost')) return false;
  return !name.includes('.') || name.endsWith('.local');
}

export interface HostAddress {
  /** Lower case. */
  host: string;
  port: number;
}

/** `host:port` of a hosted server: a pinnable host and a port from 1024 to 65535. Otherwise null. */
export function parseHostAddress(value: unknown): HostAddress | null {
  if (typeof value !== 'string') return null;
  const colon = value.lastIndexOf(':');
  if (colon < 1) return null;
  const host = value.slice(0, colon);
  const digits = value.slice(colon + 1);
  const port = Number(digits);
  if (!PORT.test(digits) || port < 1024 || port > 65535 || !isPinnableHost(host)) return null;
  return { host: host.toLowerCase(), port };
}

/** The https origin of a valid `host:port`. */
export function pinnedAddressOrigin(address: string): string {
  return new URL(`https://${address}`).origin;
}

export interface HostPins {
  hostId: string;
  hosts: readonly string[];
}

/** The pins in force. Held in memory; servers.ts fills it from what it has stored. */
export class PinStore {
  private byHost = new Map<string, Set<string>>();

  /** Replaces every pin. A host named by two servers accepts either key: the check has no port. */
  replace(servers: readonly HostPins[]): void {
    const next = new Map<string, Set<string>>();
    for (const { hostId, hosts } of servers) {
      if (!isHostId(hostId)) throw new Error('That is not a host ID.');
      for (const host of hosts) {
        if (!isPinnableHost(host)) throw new Error('A key cannot be pinned to that host.');
        const name = normalizeHostName(host);
        next.set(name, (next.get(name) ?? new Set()).add(hostId));
      }
    }
    this.byHost = next;
  }

  /** The keys accepted for this host, or null when it is not pinned. */
  pinsFor(host: string): ReadonlySet<string> | null {
    return this.byHost.get(normalizeHostName(host)) ?? null;
  }
}

/** The part of Electron's verify request that is read. */
export interface VerifyRequest {
  hostname: string;
  certificate: { data: string };
}

/**
 * The function to give `setCertificateVerifyProc`. It accepts a pinned host with a pinned key,
 * refuses a pinned host otherwise, and leaves every other host to Chromium. It never throws.
 */
export function createCertificateVerifier(pins: Pick<PinStore, 'pinsFor'>) {
  return (request: VerifyRequest, callback: (result: number) => void): void => {
    // Until the host is known not to be pinned, an error refuses.
    let result = REFUSE;
    try {
      const accepted = pins.pinsFor(request.hostname);
      if (!accepted) result = USE_CHROMIUM;
      else if (accepted.has(spkiPin(request.certificate.data))) result = ACCEPT;
    } catch {
      // `result` stays REFUSE: the certificate could not be read, or the host could not be looked up.
    }
    callback(result);
  };
}
