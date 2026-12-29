// A runner over fictional data, with the database dump stood in for, for the backup runner's tests.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import type { Dump } from '../src/host/backup-dump';
import { BackupRunner, type RunnerDeps, type RunRequest } from '../src/host/backup-runner';
import { stateStore } from '../src/host/backup-state';
import { BLOBS, makeSource, RECOVERY_KEY, tempFolder } from './backup-helpers';

export const BACKUP_KEY = Buffer.alloc(32, 7);

export const request = (changes: Partial<RunRequest> = {}): RunRequest => ({
  backupKey: BACKUP_KEY,
  databaseUrl: 'postgres://redcolumn:fictional@127.0.0.1:1/redcolumn',
  pgBinDir: join(process.cwd(), 'no-such-tools'),
  settings: { tlsPrivateKey: 'fictional-key', totpEncryptionKey: 'fictional-secret' },
  kind: 'scheduled',
  retention: { keepDaily: 7, keepWeekly: 4 },
  ...changes,
});

/** What `backupInPlace` writes: a dump and a manifest that lists the files of `blobDir`. */
export const fakeDump = (text: () => string): Dump => async ({ outDir }) => void (await makeSource(outDir, text(), BLOBS));

export async function layout(root: string) {
  const data = join(root, 'data');
  const paths = { dataDir: data, stateFile: join(data, 'backup-state.json'), blobDir: join(data, 'blobs'), staging: join(data, 'staging') };
  const drive = join(root, 'drive');
  await mkdir(drive, { recursive: true });
  for (const [path, data] of Object.entries(BLOBS)) {
    await mkdir(dirname(join(paths.blobDir, path)), { recursive: true });
    await writeFile(join(paths.blobDir, path), data);
  }
  return { paths, drive };
}

/** A runner with a folder set up. `day` sets the date its next backups are made on. */
export async function ready(t: TestContext, deps: Partial<RunnerDeps> = {}) {
  const root = tempFolder(t);
  const { paths, drive } = await layout(root);
  const clock = { time: Date.UTC(2030, 0, 1, 12) };
  let dumps = 0;
  const make = (extra: Partial<RunnerDeps> = {}) =>
    new BackupRunner({ paths, dump: fakeDump(() => `dump ${++dumps}`), now: () => new Date(clock.time), ...deps, ...extra });
  const runner = make();
  await runner.setUp({ parent: drive, backupKey: BACKUP_KEY, recoveryKey: RECOVERY_KEY });
  const day = (n: number) => (clock.time = Date.UTC(2030, 0, n, 12));
  const state = () => stateStore(paths.stateFile).load();
  const repoDir = (await state()).repo!.dir;
  const readState = async () => readFile(paths.stateFile, 'utf8');
  return { root, paths, drive, runner, make, day, state, readState, repoDir };
}
