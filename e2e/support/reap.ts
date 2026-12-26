// Cleans up after a run that was killed: a hosting test starts an app, a server and a database, and
// none of them end because Playwright did. A small watcher of its own waits for the test's process
// to go, then ends whatever still names the test's temp folders, and removes them.
import { spawn } from 'node:child_process';
import { join } from 'node:path';

const REAPER = join(import.meta.dirname, 'reaper.mjs');

/**
 * `dirs` are the test's own temp folders, which every process it started names on its command line.
 * The watcher goes once the folders do, so a test that cleans up after itself needs nothing more.
 */
export function reapIfKilled(dirs: string[], pgBin: string): void {
  // Through a middle process that ends at once, so that ending the test run's process tree, which
  // goes from parent to child, does not take the watcher with it.
  spawn(process.execPath, [REAPER, 'launch'], {
    env: { ...process.env, RC_REAP_PID: String(process.pid), RC_REAP_DIRS: JSON.stringify(dirs), RC_REAP_PG_BIN: pgBin },
    stdio: 'ignore',
    windowsHide: true,
  }).unref();
}
