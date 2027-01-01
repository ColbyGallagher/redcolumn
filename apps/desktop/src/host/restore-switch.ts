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
// them have to change with them. The old workspace is never deleted by a restore: it is set aside, to
// be listed, put back (by the same switch) or deleted when the person names it.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { writeAtomic } from '../atomic';
import { HostError, pathsOf, readSecrets, type HostPaths, type InstanceLock, type SecretCipher } from './config';
import type { HostParts } from './controller';
import { readDatabasePort } from './postgres';

export interface RestoreRecord {
  version: 1;
  phase: 'building' | 'switching';
  /** Names of folders in the hosting folder. `staging` is a set-aside one when it is being put back. */
  staging: string;
  aside: string;
  /** When the backup was made. */
  madeAt: string | null;
}

export interface SwitchOptions {
  /** Stops a PostgreSQL that the restore left running on its new database. Rejects if it may still run. */
  stopStaging(paths: HostPaths): Promise<void>;
  rename?: (from: string, to: string) => Promise<void>;
  /** Puts a file of the workspace moved in on disk, which carries the moves with it. */
  flush?: (file: string) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
}

const STAGING = /^instance\.restoring-[0-9a-f]{16}$/;
/** What a restore set aside, or what was kept when hosting was taken off this computer (removal.ts). */
const ASIDE = /^instance\.(?:before-restore|kept)-(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z-[0-9a-f]{8}(-[0-9a-f]{8})?$/;
const LIVE = 'instance';
/** What is left of a set-aside workspace that was being deleted. It is never listed or hosted. */
const DELETING = /^instance\.deleting-[0-9a-f]{16}$/;
const recordFile = (paths: HostPaths) => path.join(paths.root, 'restore.json');
const errorCode = (err: unknown) => (err as NodeJS.ErrnoException | null)?.code;

/** restore.json is there and does not say anything this app understands. */
class UnreadableRecord extends HostError {
  constructor() {
    super('files_failed', 'restore.json');
  }
}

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
  if (version !== 1 || (phase !== 'building' && phase !== 'switching') || !(STAGING.test(staging ?? '') || ASIDE.test(staging ?? '')) || !ASIDE.test(aside ?? '')) {
    throw new UnreadableRecord();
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
export async function renameHeld(from: string, to: string, { rename = fs.rename, sleep }: Partial<SwitchOptions>) {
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

/** Whether a PostgreSQL of the live workspace may be running. What cannot be told counts as running. */
export async function liveDatabaseRunning(parts: HostParts): Promise<boolean> {
  try {
    const pid = await parts.postmasterPid();
    return pid !== null && parts.processAlive(pid) && (await parts.checkPostmaster(pid)) !== 'no';
  } catch {
    return true;
  }
}

/** Removes a workspace that a restore was building, which holds nothing but copies, and its record. */
export async function discardRestore(paths: HostPaths, record: RestoreRecord, options: SwitchOptions): Promise<void> {
  const staging = pathsOf(paths.root, record.staging);
  // A set-aside workspace being put back is not a copy: it is never removed.
  if (STAGING.test(record.staging) && (await exists(staging.instance))) {
    await options.stopStaging(staging);
    await fs.rm(staging.instance, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch((err) => {
      throw new HostError('files_failed', errorCode(err));
    });
  }
  await fs.rm(recordFile(paths), { force: true });
}

/**
 * The switch itself, from wherever it got to. `record.phase` is `switching` and on disk. Returns the name
 * the live workspace was set aside under, if this call moved it.
 */
export async function switchWorkspaces(paths: HostPaths, record: RestoreRecord, options: SwitchOptions): Promise<string | null> {
  let setAside: string | null = null;
  const staging = path.join(paths.root, record.staging);
  // While the new one is still beside it, `instance` is the old one.
  if (await exists(staging)) {
    if (await exists(paths.instance)) {
      // Taking the lock makes an empty one where there is none.
      const empty = await fs.rmdir(paths.instance).then(() => true, () => false);
      if (!empty) {
        const aside = path.join(paths.root, record.aside);
        const taken = await exists(aside);
        setAside = taken ? `${record.aside}-${randomBytes(4).toString('hex')}` : record.aside;
        await renameHeld(paths.instance, path.join(paths.root, setAside), options);
      }
    }
    await renameHeld(staging, paths.instance, options);
  } else if (!(await exists(paths.hostJson))) {
    throw new HostError('files_failed', 'restore');
  }
  await (options.flush ?? flushFile)(paths.hostJson).catch((err) => {
    throw new HostError('files_failed', errorCode(err));
  });
  await fs.rm(recordFile(paths), { force: true });
  return setAside;
}

async function flushFile(file: string): Promise<void> {
  const handle = await fs.open(file, 'r+');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function removeFolder(dir: string): Promise<void> {
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch((err) => {
    throw new HostError('files_failed', errorCode(err));
  });
}

/** Deletes that were cut off. One that still cannot be finished waits for the next time. */
async function clearDeleted(paths: HostPaths): Promise<void> {
  for (const name of await folders(paths)) {
    if (DELETING.test(name)) await removeFolder(path.join(paths.root, name)).catch(() => undefined);
  }
}

/** For whoever takes the instance next: ends what a restore was doing when its app ended. */
export async function finishRestore(paths: HostPaths, options: SwitchOptions): Promise<'none' | 'discarded' | 'left' | 'switched' | 'choose'> {
  await clearDeleted(paths);
  let record: RestoreRecord | null;
  try {
    record = await readRecord(paths);
  } catch (err) {
    if (!(err instanceof UnreadableRecord)) throw err;
    return finishUnreadable(paths, options);
  }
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

/** A workspace in the hosting folder: the live one, one a restore built, or one set aside. */
export interface Workspace {
  /** The folder's name: no path. */
  id: string;
  /** Its host's name. */
  label: string | null;
  /** When it was set aside, or else when its host.json was written. */
  date: string | null;
  bytes: number;
  /** host.json and a database are there: it can be hosted. */
  whole: boolean;
  /** It holds the only copy of the recovery key for its backups, which was never confirmed. */
  unconfirmedKey?: true;
}

export type RestoreChoice = Workspace & { kind: 'current' | 'restored' | 'previous' };

async function isWhole(at: HostPaths): Promise<boolean> {
  return (await exists(at.hostJson)) && (await exists(path.join(at.pgdata, 'PG_VERSION')));
}

async function folderBytes(dir: string): Promise<number> {
  const entries = await fs.readdir(dir, { withFileTypes: true, recursive: true });
  const sizes = await Promise.all(
    entries.filter((e) => e.isFile()).map((e) => fs.stat(path.join(e.parentPath, e.name)).then((s) => s.size, () => 0)),
  );
  return sizes.reduce((total, size) => total + size, 0);
}

async function describeWorkspace(paths: HostPaths, id: string): Promise<Workspace> {
  const at = pathsOf(paths.root, id);
  const saved = await fs.readFile(at.hostJson, 'utf8').then(
    (text) => JSON.parse(text) as { displayName?: string; backup?: { folder?: string | null } },
  ).catch(() => null);
  const label = saved?.displayName ?? null;
  // The file pending-recovery-key.ts keeps.
  const unconfirmed = !!saved?.backup?.folder && (await exists(path.join(at.instance, 'recovery.bin')));
  const stamp = ASIDE.exec(id);
  const date = stamp
    ? `${stamp[1]}-${stamp[2]}-${stamp[3]}T${stamp[4]}:${stamp[5]}:${stamp[6]}.000Z`
    : await fs.stat(at.hostJson).then((s) => s.mtime.toISOString(), () => null);
  return { id, label, date, bytes: await folderBytes(at.instance), whole: await isWhole(at), ...(unconfirmed && { unconfirmedKey: true as const }) };
}

async function folders(paths: HostPaths): Promise<string[]> {
  const entries = await fs.readdir(paths.root, { withFileTypes: true }).catch((err) => {
    if (errorCode(err) === 'ENOENT') return [];
    throw new HostError('files_failed', errorCode(err));
  });
  return entries.filter((e) => e.isDirectory()).map((e) => e.name).sort();
}

/** The whole workspaces a person could mean when the record cannot say: newest of each kind. */
async function candidates(paths: HostPaths): Promise<{ id: string; kind: RestoreChoice['kind'] }[]> {
  const whole: string[] = [];
  for (const name of await folders(paths)) {
    if ((name === LIVE || STAGING.test(name) || ASIDE.test(name)) && (await isWhole(pathsOf(paths.root, name)))) whole.push(name);
  }
  const current = whole.includes(LIVE);
  const found: { id: string; kind: RestoreChoice['kind'] }[] = current ? [{ id: LIVE, kind: 'current' }] : [];
  for (const id of whole.filter((name) => STAGING.test(name))) found.push({ id, kind: 'restored' });
  // With a live one, the older ones are no part of the question.
  const previous = current ? undefined : whole.filter((name) => ASIDE.test(name)).at(-1);
  if (previous) found.push({ id: previous, kind: 'previous' });
  return found;
}

/** Keeps what could not be read, beside where it was. */
async function putRecordBy(paths: HostPaths): Promise<void> {
  const to = `${recordFile(paths)}.unread-${randomBytes(4).toString('hex')}`;
  await fs.rename(recordFile(paths), to).catch((err) => {
    throw new HostError('files_failed', errorCode(err));
  });
}

/** The same, leaving restore.json there to be replaced: a crash between never leaves no record. */
async function copyRecordBy(paths: HostPaths): Promise<void> {
  const to = `${recordFile(paths)}.unread-${randomBytes(4).toString('hex')}`;
  await fs.copyFile(recordFile(paths), to).catch((err) => {
    throw new HostError('files_failed', errorCode(err));
  });
}

/** With more than one workspace it could mean, nothing moves until the person chooses. */
async function finishUnreadable(paths: HostPaths, options: SwitchOptions): Promise<'discarded' | 'switched' | 'choose'> {
  const found = await candidates(paths);
  if (found.length > 1) return 'choose';
  const [only] = found;
  if (only && only.id !== LIVE) {
    await chooseRestore(paths, only.id, options);
    return 'switched';
  }
  await putRecordBy(paths);
  return 'discarded';
}

/** What to choose between, when a record cannot be read; otherwise nothing. Reads only. */
export async function restoreChoices(paths: HostPaths): Promise<RestoreChoice[]> {
  const readable = await readRecord(paths).then(() => true, () => false);
  if (readable) return [];
  return Promise.all((await candidates(paths)).map(async ({ id, kind }) => ({ kind, ...(await describeWorkspace(paths, id)) })));
}

/** Hosts the chosen one of `restoreChoices` from here on. Under the instance lock. */
export async function chooseRestore(paths: HostPaths, id: string, options: SwitchOptions): Promise<void> {
  if (!(await candidates(paths)).some((c) => c.id === id)) throw new HostError('files_failed', 'restore');
  await copyRecordBy(paths);
  if (id === LIVE) return fs.rm(recordFile(paths), { force: true });
  const record: RestoreRecord = { ...newRecord(new Date()), staging: id, phase: 'switching' };
  await writeRecord(paths, record);
  await switchWorkspaces(paths, record, options);
}

/** Every workspace beside the live one that no restore is working on, oldest first. */
export async function listSetAside(paths: HostPaths): Promise<Workspace[]> {
  const record = await readRecord(paths);
  const names = (await folders(paths)).filter((name) => (ASIDE.test(name) || STAGING.test(name)) && name !== record?.staging);
  return Promise.all(names.map((name) => describeWorkspace(paths, name)));
}

async function setAsideFolder(paths: HostPaths, id: string): Promise<HostPaths> {
  // Only a name this module makes, so that nothing else can be reached through it.
  if (!(ASIDE.test(id) || STAGING.test(id))) throw new HostError('files_failed', 'restore');
  if (await readRecord(paths)) throw new HostError('files_failed', 'restore');
  const at = pathsOf(paths.root, id);
  if (!(await exists(at.instance))) throw new HostError('files_failed', 'ENOENT');
  return at;
}

/**
 * Makes a set-aside workspace the live one again, and sets the live one aside in turn: the restore's
 * own switch, so a crash is finished forwards. Under the instance lock, with no database running.
 */
export async function putBack(paths: HostPaths, id: string, options: SwitchOptions): Promise<void> {
  const chosen = await setAsideFolder(paths, id);
  if (!(await isWhole(chosen))) throw new HostError('files_failed', 'restore');
  const record: RestoreRecord = { ...newRecord(new Date()), staging: id, phase: 'switching' };
  await writeRecord(paths, record);
  try {
    await switchWorkspaces(paths, record, options);
  } catch (err) {
    // Back as it was. If that fails too the record stays, and the next lock finishes the switch.
    await undoSwitch(paths, record, { ...options, rename: undefined });
    throw err;
  }
}

/**
 * Deletes one set-aside workspace, named by the person. Under the instance lock. It is renamed first,
 * so that one deleted in part is never taken for a whole one.
 */
export async function deleteSetAside(paths: HostPaths, id: string): Promise<void> {
  const at = await setAsideFolder(paths, id);
  const gone = path.join(paths.root, `instance.deleting-${randomBytes(8).toString('hex')}`);
  await renameHeld(at.instance, gone, {});
  await removeFolder(gone);
}
