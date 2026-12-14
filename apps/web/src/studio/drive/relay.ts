import { readLocal, writeLocal } from '../local';
import { toB64url } from '../crypto/keys';

/**
 * Live Sessions through a redcolumn relay (services/relay): a small server a team runs on its own
 * network or host, so nobody needs a Microsoft account. To the session it is just another drive:
 * a folder of files reached by a capability in the invite link. The relay also says the moment
 * anything in the folder changes (Server-Sent Events), so attendees see each other's markups at
 * once instead of at the next poll.
 *
 * Sessions on a relay are always end-to-end encrypted by DriveSession: the relay keeps ciphertext,
 * file names and the few plain properties the app finds files by.
 *
 * A session's ID carries the relay's address: `rl!<capability>.<base64url origin>`, so an invite
 * link (`?relay=<id>#rk=<key>`) is all anyone needs to join.
 */

/** The relay API path, under the relay origin. */
export const RELAY_API = '/relay/v1';
const KEYS = 'nb.relay.keys';
const LAST = 'nb.relay.last';
const ID = /^rl!([\w-]{22})\.([\w-]+)$/;

export const isRelayId = (id: string) => ID.test(id);

function fromB64urlText(text: string): string | null {
  try {
    const b64 = text.replace(/-/g, '+').replace(/_/g, '/');
    const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
    return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
}

/**
 * A relay's origin from what someone typed: `https://review.example`, `localhost:8787` or
 * `192.168.1.20:8787`. Only http(s), with no user name or path. Null when it is not an address.
 */
export function relayOrigin(text: string): string | null {
  const t = text.trim();
  if (!t) return null;
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(t) ? t : `http://${t}`);
  } catch {
    return null;
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password || !url.hostname) return null;
  return url.origin;
}

export function relaySessionId(origin: string, cap: string): string {
  return `rl!${cap}.${toB64url(new TextEncoder().encode(origin))}`;
}

/** The relay and capability inside a session ID, or null when it is not one. */
export function parseRelayId(id: string): { origin: string; cap: string } | null {
  const m = ID.exec(id.trim());
  if (!m) return null;
  const origin = relayOrigin(fromB64urlText(m[2]!) ?? '');
  return origin ? { origin, cap: m[1]! } : null;
}

/** The relay's host name and port from a session ID, to show where a session is. */
export function relayHost(id: string): string {
  const at = parseRelayId(id);
  return at ? new URL(at.origin).host : '';
}

/** A relay session from what someone pasted: this app's `?relay=` link or the bare session ID. */
export function parseRelayInvite(text: string): string | null {
  const t = text.trim();
  if (parseRelayId(t)) return t;
  try {
    const param = new URL(t).searchParams.get('relay');
    if (param && parseRelayId(param)) return param;
  } catch {
    // Not a link.
  }
  return null;
}

/**
 * This browser's private key for a relay, made on first use. The relay keeps only its hash, as who
 * made each file, so only this browser (and the host) can change the files it wrote.
 */
export function relayKey(origin: string): string {
  const all = readLocal<Record<string, string>>(KEYS, {});
  let key = all[origin] ?? keysThisVisit.get(origin);
  if (!key) {
    key = toB64url(crypto.getRandomValues(new Uint8Array(32)));
    writeLocal(KEYS, { ...all, [origin]: key });
  }
  // Where storage is blocked, the key lasts for this visit (and files made with it can be changed until then).
  keysThisVisit.set(origin, key);
  return key;
}
const keysThisVisit = new Map<string, string>();

/** The relay last used to start a session here, to offer it again. */
export const lastRelay = (): string => readLocal<string>(LAST, '');
export const rememberRelay = (origin: string) => writeLocal(LAST, origin);

/** Whether a redcolumn relay answers at an origin (the page's own, when the relay serves the app). */
export async function isRelay(origin: string, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  try {
    const res = await fetchImpl(`${origin}${RELAY_API}/info`, { cache: 'no-store' });
    if (!res.ok) return false;
    return ((await res.json()) as { relay?: string }).relay === 'redcolumn';
  } catch {
    return false;
  }
}

/**
 * Browsers only give pages their encryption (and the locks that keep two tabs off one seat) on
 * https or this computer: a relay reached over plain http on a network cannot carry a session.
 */
export function relayNeedsHttps(origin: string): boolean {
  const { protocol, hostname } = new URL(origin);
  return protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(hostname);
}
