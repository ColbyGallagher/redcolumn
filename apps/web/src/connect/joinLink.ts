/*
 * The invite link to a workspace hosted on someone's computer. The desktop app reads it
 * (apps/desktop/src/joinLink.ts), which is strict: whatever is built here must pass there, and
 * apps/desktop/src/joinLink.test.ts holds the two together.
 */
import { SAFE_INVITE_TOKEN_RE } from './config.ts';

const HOST_ID = /^[A-Za-z0-9_-]{43}$/;
const LABEL = /^[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?$/;
const MAX_ADDRESSES = 8;
const MAX_URL = 2000;

/**
 * `host:port` in lower case, or null. The same rule as the desktop app's `parseHostAddress`
 * (pins.ts), which this package cannot import, without loopback.
 */
function localAddress(value: string): string | null {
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

export interface JoinLinkParts {
  /** The host's key pin, as `/config.json` gives it. */
  hostId: string;
  /** `host:port`, best first, as `/config.json` lists them. */
  addresses: readonly string[];
  /** The invite token. A secret: the link holds it, so never log the link. */
  token: string;
}

/**
 * The link to send to the person invited. Addresses the desktop app would refuse are left out, as
 * are repeats and any beyond the eighth, or beyond the longest link it reads. Null when no link can
 * be made.
 */
export function buildJoinLink({ hostId, addresses, token }: JoinLinkParts): string | null {
  const usable = [...new Set(addresses.map(localAddress).filter((a) => a !== null))].slice(0, MAX_ADDRESSES);
  if (!usable.length || !HOST_ID.test(hostId) || !SAFE_INVITE_TOKEN_RE.test(token)) return null;
  const link = () => `redcolumn://join/?v=1&k=${hostId}&a=${usable.join(',')}&t=${token}`;
  // Only very long names come to this; the last are the least wanted.
  while (usable.length > 1 && link().length > MAX_URL) usable.pop();
  return link();
}
