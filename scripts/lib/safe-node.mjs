// The safe way to do things that scripts/check-unsafe.mjs bans, for Node code outside the desktop
// app: scripts, e2e, and the Node-only tests of packages and services. Plain JavaScript (types in
// safe-node.d.mts), so .mjs scripts, .cjs scripts and TypeScript tests can all import it.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Creates a new, empty folder that only this user can read (mode 0700), with a unique name under the
 * system temp folder, and returns its path. Never a fixed or guessable path: another user on the
 * machine cannot create it first or put a symlink in its place.
 * @param {string} prefix a short name for what the folder is for, e.g. 'nb-export-'
 * @returns {string}
 */
export function makeTempDir(prefix = 'nb-') {
  if (/[\\/]/.test(prefix)) throw new Error(`makeTempDir: the prefix is a name, not a path: ${prefix}`);
  return mkdtempSync(join(tmpdir(), prefix));
}

/**
 * Deletes a folder made by makeTempDir and everything in it. Does nothing if it is already gone.
 * @param {string} dir
 */
export function removeTempDir(dir) {
  rmSync(dir, { recursive: true, force: true });
}

/**
 * The text with every character that is special in a regular expression escaped, so
 * `new RegExp(escapeRegExp(s))` matches exactly `s`.
 * @param {string} text
 * @returns {string}
 */
export function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
