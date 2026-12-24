/**
 * The recovery key: 160 random bits that a person writes down, shown as eight groups of four in
 * Crockford base32 with a ninth group that catches typing mistakes. See docs/host-backup-format.md.
 */
import { createHash, randomBytes } from 'node:crypto';

export const RECOVERY_KEY_BYTES = 20;
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const CHECK_LABEL = 'redcolumn recovery key check v1';
const GROUPS = 9;
const GROUP = 4;
/** Letters that people read or type in place of a digit. */
const LOOKALIKES: Record<string, string> = { O: '0', I: '1', L: '1' };

export function makeRecoveryKey(): Buffer {
  return randomBytes(RECOVERY_KEY_BYTES);
}

/** The first `count` characters of the bytes read as a bit stream, most significant bit first. */
function base32(bytes: Buffer, count: number): string {
  let out = '';
  for (let i = 0; i < count; i++) {
    let value = 0;
    for (let bit = i * 5; bit < i * 5 + 5; bit++) value = (value << 1) | ((bytes[bit >> 3]! >> (7 - (bit & 7))) & 1);
    out += ALPHABET[value];
  }
  return out;
}

const checkGroup = (key: Buffer) => base32(createHash('sha256').update(CHECK_LABEL).update(key).digest(), GROUP);

/** The nine groups to show. The last one is the check group. */
export function recoveryKeyGroups(key: Buffer): string[] {
  if (key.length !== RECOVERY_KEY_BYTES) throw new RangeError('A recovery key is 20 bytes.');
  const text = base32(key, (GROUPS - 1) * GROUP) + checkGroup(key);
  return Array.from({ length: GROUPS }, (_, i) => text.slice(i * GROUP, (i + 1) * GROUP));
}

export type TypedRecoveryKey =
  | { ok: true; key: Buffer }
  /** `position` counts the characters that matter from 1, without spaces and hyphens. */
  | { ok: false; problem: 'bad_character'; position: number }
  | { ok: false; problem: 'wrong_length' | 'wrong_check' };

/** Spaces and dashes of any kind are ignored: word processors change hyphens into other dashes. */
const SEPARATOR = /^[\s\-‐-―−]$/;

/** The characters that matter, upper case and with lookalikes replaced. */
function typed(text: string): string[] {
  return [...text.slice(0, 500)]
    .filter((c) => !SEPARATOR.test(c))
    .map((c) => (/^[a-z]$/.test(c) ? c.toUpperCase() : c))
    .map((c) => LOOKALIKES[c] ?? c);
}

export function parseRecoveryKey(text: string): TypedRecoveryKey {
  const chars = typed(text);
  const bad = chars.findIndex((c) => !ALPHABET.includes(c));
  if (bad >= 0) return { ok: false, problem: 'bad_character', position: bad + 1 };
  if (chars.length !== GROUPS * GROUP) return { ok: false, problem: 'wrong_length' };

  const key = Buffer.alloc(RECOVERY_KEY_BYTES);
  for (let i = 0; i < RECOVERY_KEY_BYTES * 8; i++) {
    const bit = (ALPHABET.indexOf(chars[Math.floor(i / 5)]!) >> (4 - (i % 5))) & 1;
    key[i >> 3]! |= bit << (7 - (i & 7));
  }
  if (chars.slice((GROUPS - 1) * GROUP).join('') !== checkGroup(key)) return { ok: false, problem: 'wrong_check' };
  return { ok: true, key };
}

/** For "type the last group to show you have written the key down". */
export function isLastGroup(key: Buffer, text: string): boolean {
  return typed(text).join('') === recoveryKeyGroups(key)[GROUPS - 1];
}
