/**
 * The `host` block a hosted server puts in /config.json (services/server/src/hostIdentity.ts), and
 * the rules for any text of its own that is shown. It all comes from another computer: it is shown,
 * never trusted to say who that computer is, which only its key does.
 */
import { parseHostAddress } from './pins';

/** Control, format (which includes the direction overrides), surrogate and line separator characters. */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;
export const MAX_HOST_NAME = 64;
const MAX_ADDRESSES = 8;

/** `value` without the spaces around it, or null when it cannot be shown or is over `max` characters. */
export function shownText(value: unknown, max: number): string | null {
  if (typeof value !== 'string' || value.length > 4 * max || UNSEEN.test(value)) return null;
  const text = value.trim();
  return text && [...text].length <= max ? text : null;
}

export const shownHostName = (value: unknown): string | null => shownText(value, MAX_HOST_NAME);

export interface HostBlock {
  name: string | null;
  /** `host:port`, lower case, without repeats, loopback left out. */
  addresses: string[];
}

/** The block, or null when it is not one for the server with this key, which then counts as none. */
export function parseHostBlock(value: unknown, hostId: string): HostBlock | null {
  if (!value || typeof value !== 'object') return null;
  const { id, name, addresses } = value as Record<string, unknown>;
  if (id !== hostId) return null;
  const usable = (Array.isArray(addresses) ? addresses.slice(0, 64) : []).flatMap((text) => {
    const address = parseHostAddress(text);
    return address && address.host !== '127.0.0.1' ? [`${address.host}:${address.port}`] : [];
  });
  return { name: shownHostName(name), addresses: [...new Set(usable)].slice(0, MAX_ADDRESSES) };
}
