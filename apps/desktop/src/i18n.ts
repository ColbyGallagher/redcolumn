/**
 * Interface text the main process shows (dialog titles, file type names, the sign-in page), in the
 * interface language. The page translates these (apps/web/src/desktop/mainStrings.ts, keyed by the
 * English) and sends them once it has chosen its language; until then, and for anything missing,
 * the English is used.
 */

import fs from 'node:fs/promises';
import { writeAtomic } from './atomic';

const MAX_STRINGS = 500;
const MAX_LENGTH = 2000;

let strings = new Map<string, string>();

/** The English text in the interface language. */
export function t(english: string): string {
  return strings.get(english) || english;
}

/** Takes the page's translations. Anything that is not a short string-to-string table is ignored. */
export function setStrings(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > MAX_STRINGS) return false;
  const next = new Map<string, string>();
  for (const [k, v] of entries) {
    if (typeof v !== 'string' || k.length > MAX_LENGTH || v.length > MAX_LENGTH) return false;
    next.set(k, v);
  }
  strings = next;
  return true;
}

/** The table is a few kilobytes; anything much larger is not one. */
const MAX_FILE_BYTES = 256 * 1024;

/**
 * Keeps the last table on disk, for text shown while there is no window to send one: a start at
 * sign-in has none.
 */
export async function saveStrings(file: string, value: unknown): Promise<void> {
  if (!setStrings(value)) return;
  const text = JSON.stringify(value);
  // What could not be read back is not written: the last table that can be stays.
  if (Buffer.byteLength(text) <= MAX_FILE_BYTES) await writeAtomic(file, text);
}

/** English where there is no file, or it is not a table. */
export async function loadStrings(file: string): Promise<void> {
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(file, 'r');
    if ((await handle.stat()).size <= MAX_FILE_BYTES) setStrings(JSON.parse(await handle.readFile('utf8')));
  } catch {
    // Not kept yet, or damaged.
  } finally {
    await handle?.close().catch(() => undefined);
  }
}
