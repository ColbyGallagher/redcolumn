// The safe way to do things that scripts/check-unsafe.mjs bans, for the desktop app and its tests
// (the desktop app cannot import workspace packages or scripts/, so it has its own copy;
// scripts/check-unsafe.test.mjs checks that every copy behaves the same).
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Creates a new, empty folder that only this user can read (mode 0700), with a unique name under the
 * system temp folder, and returns its path. Never a fixed or guessable path: another user on the
 * machine cannot create it first or put a symlink in its place.
 */
export function makeTempDir(prefix = 'redcolumn-'): string {
  if (/[\\/]/.test(prefix)) throw new Error(`makeTempDir: the prefix is a name, not a path: ${prefix}`);
  return mkdtempSync(join(tmpdir(), prefix));
}

/** Deletes a folder made by makeTempDir and everything in it. Does nothing if it is already gone. */
export function removeTempDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

/** The text with every character that is special in a regular expression escaped, so `new RegExp(escapeRegExp(s))` matches exactly `s`. */
export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
