// Stands in for the app in restore.integration.test.ts, so that a restore with the real programs can be
// ended at a chosen point of its switch. It says "paused" there and waits to be killed.
import fs from 'node:fs/promises';
import path from 'node:path';
import { BackupClient } from '../src/host/backup-client';
import { createHostParts } from '../src/host/parts';
import { restoreWorkspace, type RestoreInput } from '../src/host/restore';
import { useOwnPorts } from './own-ports';
import { startBackupProcess } from './real-host';
import { testCipher } from './test-cipher';

const { RC_ROOT, RC_HOST_DIR, RC_PG_BIN, RC_PORT, RC_INPUT, RC_STOP_AT } = process.env;

async function pause(): Promise<never> {
  process.send!('paused');
  return new Promise<never>(() => {});
}

if (process.send) {
  const parts = createHostParts({
    localAppData: RC_ROOT!,
    nodePath: process.execPath,
    hostDir: RC_HOST_DIR!,
    cipher: testCipher,
    fetch: async () => Promise.reject(new Error('nothing is downloaded')),
  });
  useOwnPorts(parts, Number(RC_PORT));
  parts.install = async () => RC_PG_BIN!;
  parts.installed = async () => RC_PG_BIN!;
  const { paths } = parts;
  const client = new BackupClient(startBackupProcess, {
    paths: { dataDir: paths.root, stateFile: path.join(paths.instance, 'backup-state.json'), blobDir: paths.blobs, staging: paths.staging },
    admin: { node: process.execPath, args: [path.join(RC_HOST_DIR!, 'dist', 'host-admin.mjs')] },
  });
  /** The moves that undo a switch happen only after the new workspace could not be moved in. */
  const undoing = RC_STOP_AT!.startsWith('undo-');
  const rename = async (from: string, to: string) => {
    const movingIn = path.basename(from).startsWith('instance.restoring-');
    if (undoing && movingIn) throw Object.assign(new Error(), { code: 'EIO' });
    await fs.rename(from, to);
    if (RC_STOP_AT === 'moved-first' && from === paths.instance) await pause();
    if (RC_STOP_AT === 'moved-second' && movingIn) await pause();
    if (RC_STOP_AT === 'undo-moved-back' && to === paths.instance) await pause();
  };
  if (RC_STOP_AT === 'undo-deleting') {
    const { rm } = fs;
    // Part of the new workspace goes, and there the app ends.
    fs.rm = async (target, options) => {
      if (!path.basename(String(target)).startsWith('instance.restoring-')) return rm(target, options);
      await rm(path.join(String(target), 'pgdata'), { recursive: true, force: true });
      await pause();
    };
  }
  void restoreWorkspace({ parts, client, cipher: testCipher, rename }, JSON.parse(RC_INPUT!) as RestoreInput).then((result) => {
    process.send!(`ended ${JSON.stringify(result)}`);
  });
}
