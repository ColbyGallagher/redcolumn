// What a server hosted on someone's computer says about itself in /config.json: the key it is pinned
// by, the computer's name and the addresses it is reached at. It comes from the app that starts the
// server, never from the environment, so no other install can say it. This file imports nothing, so
// that the app, which may not import the server, can hold a test to the same rules.
//
// The app that starts the server sends it, and again whenever the name or the addresses change, as
//   { type: 'identity', id, name, addresses }
// and may also put { id, name, addresses } as `identity` in its `start` message. The entry that
// reads those messages passes each to `set`.

export interface HostIdentity {
  /** base64url(SHA-256(SubjectPublicKeyInfo)) of the server's TLS key: 43 characters. */
  id: string;
  /** The computer's name as people know it. Shown, never trusted. */
  name: string;
  /** `host:port`, best first: local host names or private IPv4 addresses, 1 to 8. */
  addresses: string[];
}

const HOST_ID = /^[A-Za-z0-9_-]{43}$/;
const LABEL = /^[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?$/;
/** Control, format (which includes the direction overrides), surrogate and line separator characters. */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;
export const MAX_HOST_NAME = 64;
const MAX_ADDRESSES = 8;

/** The name without the spaces around it, or null when it cannot be shown. */
export function hostName(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 4 * MAX_HOST_NAME || UNSEEN.test(value)) return null;
  const name = value.trim();
  return name && [...name].length <= MAX_HOST_NAME ? name : null;
}

/** `host:port` in lower case, or null. What an invite link may hold. */
export function hostAddress(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const match = /^([A-Za-z0-9._-]{1,253}):([1-9]\d{3,4})$/.exec(value);
  if (!match) return null;
  const host = match[1]!.toLowerCase();
  const port = Number(match[2]);
  if (port < 1024 || port > 65535) return null;
  const labels = host.split('.');
  if (/^(\d+|0x[0-9a-f]*)$/.test(labels.at(-1)!)) {
    // Ends in a number: only a private IPv4 address, written plainly.
    const parts = labels.map((l) => (/^(0|[1-9]\d{0,2})$/.test(l) ? Number(l) : 256));
    const [a, b] = parts;
    const isPrivate = a === 10 || (a === 172 && b! >= 16 && b! <= 31) || (a === 192 && b === 168);
    return parts.length === 4 && parts.every((p) => p <= 255) && isPrivate ? `${host}:${port}` : null;
  }
  const local = labels.length === 1 || labels.at(-1) === 'local';
  return local && labels.at(-1) !== 'localhost' && labels.every((l) => LABEL.test(l)) ? `${host}:${port}` : null;
}

/**
 * The identity in `value`, or null when its key or name is wrong or no address is usable. An address
 * an app would refuse is left out, as are repeats and any beyond the eighth.
 */
export function parseHostIdentity(value: unknown): HostIdentity | null {
  if (!value || typeof value !== 'object') return null;
  const { id, name, addresses } = value as Record<string, unknown>;
  const shown = hostName(name);
  if (typeof id !== 'string' || !HOST_ID.test(id) || !shown || !Array.isArray(addresses)) return null;
  const usable = [...new Set(addresses.slice(0, 64).map(hostAddress).filter((a) => a !== null))];
  return usable.length ? { id, name: shown, addresses: usable.slice(0, MAX_ADDRESSES) } : null;
}

/** An identity whose key and name are right, whatever its addresses are. */
function isWellNamed(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const { id, name, addresses } = value as Record<string, unknown>;
  return typeof id === 'string' && HOST_ID.test(id) && hostName(name) !== null && Array.isArray(addresses);
}

/** The identity in force, replaced while the server runs. */
export function createHostIdentity(): { set(value: unknown): boolean; get(): HostIdentity | null } {
  let current: HostIdentity | null = null;
  return {
    /**
     * False when `value` is not an identity. What there was is kept, unless the computer itself says
     * that it has no usable address any more: an old one would be given out for good.
     */
    set(value) {
      const next = parseHostIdentity(value);
      if (next) current = next;
      else if (isWellNamed(value)) current = null;
      return next !== null;
    },
    get: () => current,
  };
}
