// Puts a restored workspace in place of the live one, so that a crash at any point leaves one of the
// two, never a mixture (plan 7.3).
//
// A restore builds a whole workspace, `instance.restoring-<hex>`, beside `instance`. `restore.json`,
// next to both, says how far it got:
//
//   building    the live workspace is untouched. What is left of the new one is removed.
//   switching   the new one is complete and on disk. From here the switch is carried out, however
//               often it is interrupted: the live one is renamed to `instance.before-restore-…`, the
//               new one to `instance`, and restore.json is removed.
//
// The whole folder is switched, not the database and files alone: host.json and the secrets that open
// them have to change with them. The old workspace is never deleted.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { writeAtomic } from '../atomic';
import { HostError, pathsOf, readSecrets, type HostPaths, type InstanceLock, type SecretCipher } from './config';
import { readDatabasePort } from './postgres';

export interface RestoreRecord {
  version: 1;
  phase: 'building' | 'switching';
  /** Names of folders in the hosting folder. */
  staging: string;
  aside: string;
  /** When the backup was made. */
  madeAt: string | null;
}

export interface SwitchOptions {
  /** Stops a PostgreSQL that the restore left running on its new database. Rejects if it may still run. */
  stopStaging(paths: HostPaths): Promise<void>;
  rename?: (from: string, to: string) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
}

const STAGING = /^instance\.restoring-[0-9a-f]{16}$/;
const ASIDE = /^instance\.before-restore-\d{8}T\d{6}Z-[0-9a-f]{8}$/;
const recordFile = (paths: HostPaths) => path.join(paths.root, 'restore.json');
const errorCode = (err: unknown) => (err as NodeJS.ErrnoException | null)?.code;

export function newRecord(now: Date): RestoreRecord {
  const stamp = now.toISOString().replace(/\.\d+Z$/, 'Z').replace(/[-:]/g, '');
  return {
    version: 1,
    phase: 'building',
    staging: `instance.restoring-${randomBytes(8).toString('hex')}`,
    aside: `instance.before-restore-${stamp}-${randomBytes(4).toString('hex')}`,
    madeAt: null,
  };
}

/** `null` when there is none. One that cannot be understood throws: nothing is then moved or removed. */
export async function readRecord(paths: HostPaths): Promise<RestoreRecord | null> {
  let text: string;
  try {
    text = await fs.readFile(recordFile(paths), 'utf8');
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return null;
    throw new HostError('files_failed', errorCode(err));
  }
  let data: Partial<RestoreRecord> | null = null;
  try {
    data = JSON.parse(text);
  } catch {
    // Reported below.
  }
  const { version, phase, staging, aside, madeAt = null } = data ?? {};
  if (version !== 1 || (phase !== 'building' && phase !== 'switching') || !STAGING.test(staging ?? '') || !ASIDE.test(aside ?? '')) {
    throw new HostError('files_failed', 'restore.json');
  }
  return { version, phase, staging: staging!, aside: aside!, madeAt };
}

/** Whether a switch has been begun and not finished. A record that cannot be read counts as one. */
export async function restoreUnfinished(paths: HostPaths): Promise<boolean> {
  return readRecord(paths).then((record) => record?.phase === 'switching', () => true);
}

export async function writeRecord(paths: HostPaths, record: RestoreRecord): Promise<void> {
  try {
    await fs.mkdir(paths.root, { recursive: true });
    await writeAtomic(recordFile(paths), JSON.stringify(record), { mode: 0o600, flush: true });
  } catch (err) {
    throw new HostError('files_failed', errorCode(err));
  }
}

async function exists(file: string): Promise<boolean> {
  try {
    await fs.lstat(file);
    return true;
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return false;
    throw new HostError('files_failed', errorCode(err));
  }
}

/** Antivirus, or a file window, can hold a folder for a moment. */
async function renameHeld(from: string, to: string, { rename = fs.rename, sleep }: Partial<SwitchOptions>) {
  const wait = sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 1; ; attempt++) {
    try {
      return await rename(from, to);
    } catch (err) {
      if (attempt >= 20 || !['EPERM', 'EACCES', 'EBUSY'].includes(errorCode(err) ?? '')) throw new HostError('files_failed', errorCode(err));
      await wait(250);
    }
  }
}

/** Removes a workspace that a restore was building, which holds nothing but copies, and its record. */
export async function discardRestore(paths: HostPaths, record: RestoreRecord, options: SwitchOptions): Promise<void> {
  const staging = pathsOf(paths.root, record.staging);
  if (await exists(staging.instance)) {
    await options.stopStaging(staging);
    await fs.rm(staging.instance, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch((err) => {
      throw new HostError('files_failed', errorCode(err));
    });
  }
  await fs.rm(recordFile(paths), { force: true });
}

/** The switch itself, from wherever it got to. `record.phase` is `switching` and on disk. */
export async function switchWorkspaces(paths: HostPaths, record: RestoreRecord, options: SwitchOptions): Promise<void> {
  const staging = path.join(paths.root, record.staging);
  // While the new one is still beside it, `instance` is the old one.
  if (await exists(staging)) {
    if (await exists(paths.instance)) {
      // Taking the lock makes an empty one where there is none.
      const empty = await fs.rmdir(paths.instance).then(() => true, () => false);
      if (!empty) {
        const aside = path.join(paths.root, record.aside);
        const taken = await exists(aside);
        await renameHeld(paths.instance, taken ? `${aside}-${randomBytes(4).toString('hex')}` : aside, options);
      }
    }
    await renameHeld(staging, paths.instance, options);
  } else if (!(await exists(paths.hostJson))) {
    throw new HostError('files_failed', 'restore');
  }
  await fs.rm(recordFile(paths), { force: true });
}

/** For whoever takes the instance next: ends what a restore was doing when its app ended. */
export async function finishRestore(paths: HostPaths, options: SwitchOptions): Promise<'none' | 'discarded' | 'left' | 'switched'> {
  const record = await readRecord(paths);
  if (!record) return 'none';
  if (record.phase === 'switching') {
    await switchWorkspaces(paths, record, options);
    return 'switched';
  }
  // The live workspace is not held up by one that cannot be cleared away yet.
  return discardRestore(paths, record, options).then(() => 'discarded' as const, () => 'left' as const);
}

/** The lock, with anything a restore left dealt with first. */
export async function lockAndFinish(take: () => Promise<InstanceLock>, finish: () => Promise<unknown>): Promise<InstanceLock> {
  const lock = await take();
  try {
    await finish();
  } catch (err) {
    await lock.release();
    throw err;
  }
  return lock;
}

/** Whether a new database was made at all, and then stops it. Without secrets, none was started. */
export async function stopLeftStaging(paths: HostPaths, cipher: SecretCipher, stop: (password: string, port: number) => Promise<void>): Promise<void> {
  if (!(await exists(paths.secrets))) return;
  // PostgreSQL has this file for as long as it runs: without it there is nothing to stop.
  if (!(await exists(path.join(paths.pgdata, 'postmaster.pid')))) return;
  // One still being made has no port to ask about, and nothing runs on it.
  const port = await readDatabasePort(paths).catch(() => null);
  if (port === null) return;
  await stop((await readSecrets(paths, cipher)).postgresPassword, port);
}

/** Puts the old workspace back after a switch that failed part way. `false` if that could not be done. */
export async function undoSwitch(paths: HostPaths, record: RestoreRecord, options: SwitchOptions): Promise<boolean> {
  try {
    const staging = path.join(paths.root, record.staging);
    // The new one is in place: there is nothing to put back.
    if (!(await fs.stat(staging).then(() => true, () => false))) return false;
    const aside = path.join(paths.root, record.aside);
    const moved = await fs.stat(aside).then(() => true, () => false);
    if (moved) {
      await fs.rmdir(paths.instance).catch(() => undefined);
      await (options.rename ?? fs.rename)(aside, paths.instance);
    }
    // Written down before anything is deleted: while the record says `switching`, the next start would
    // move in whatever is left of the new one. If it cannot be written, nothing is deleted.
    const building: RestoreRecord = { ...record, phase: 'building' };
    await writeRecord(paths, building);
    await discardRestore(paths, building, options).catch(() => undefined);
    return true;
  } catch {
    return false;
  }
}
