/**
 * Makes one backup of a hosted workspace (plan 7.2) and looks after the store: clean-up, the daily
 * check, listing and a person's decisions. It runs in the backup process (backup-process.ts), never in
 * Electron's main process. Every step that a later one relies on is saved first (backup-state.ts).
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rm } from 'node:fs/promises';
import { hostname } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import type { Dump } from './backup-dump';
import { BackupError } from './backup-error';
import { parseRepoFile, unwrapBackupKey } from './backup-format';
import { defaultIo, lstatOrNull, type BackupIo } from './backup-io';
import {
  DUMP_FILE, isSnapshotName, manifestFiles, MANIFEST_FILE, PART_BYTES, type BackupKind, type LeftOutReason, type ManifestFile, type Part,
} from './backup-manifest';
import { DEFAULT_RETENTION, neededObjects, pruneBackups, removeLeftovers, removeSnapshot } from './backup-prune';
import {
  fileProblem, isWithin, listBackups, readFileParts, readSnapshot, restoreBackup, snapshotEntries, verifyBackups,
  type BackupInfo, type VerifyResult,
} from './backup-read';
import { explainReason, reasonOf, RunnerError, type Reason } from './backup-reason';
import { checkRepo, createRepository, findRepositories, objectFolder, openRepository, openWithRecoveryKey, REPO_FILE, type BackupRepo } from './backup-repo';
import { verifyShare } from './backup-rotate';
import { emptyState, isFileUses, reconcile, stateStore, type BackupState, type FileUse, type LeftOutFile, type ShownFile, type StateStore } from './backup-state';
import { writeBackup, type WriteOptions } from './backup-write';

/** How near the store's limits a backup may come before the person is warned. */
export const LIMIT_WARNING = 0.8;

/** Left free on the data disk beside the dump, which the database itself is on. */
export const SPACE_RESERVE = 1024 * 1024 * 1024;
/** How much larger a database is than its compressed dump, erring high. */
const DATABASE_PER_DUMP_BYTE = 8;

/** How long a temporary file of this host's must have been left alone before it is taken as left over. */
const LEFTOVER_AGE_MS = 60 * 60_000;
const STARTED_MS = Date.now() - process.uptime() * 1000;

const CRASHED: Reason = { code: 'process_crashed', at: 'data' };
/** What the dump names when files are bad (`BAD_FILES_FILENAME` in services/server/src/admin.ts). */
export const BAD_FILES = 'bad-files.json';

interface BadFile {
  path: string;
  sha256: string;
  /** Another path has this content, good, so the backup is complete without looking further. */
  goodCopy?: true;
  /** Where the database uses it, in the words a person knows. */
  uses?: FileUse[];
}

export interface RunnerPaths {
  /** The whole of the host's data: no backup folder may be in it or hold it. */
  dataDir: string;
  stateFile: string;
  /** `instance/blobs` */
  blobDir: string;
  /** `instance/staging`: folders named `backup-…` in it are this runner's, and are removed. */
  staging: string;
}

export interface RunnerDeps {
  paths: RunnerPaths;
  dump: Dump;
  io?: BackupIo;
  store?: StateStore;
  now?: () => Date;
  explain?: typeof explainReason;
  write?: typeof writeBackup;
  /** The size of the database, to check for room before dumping it. */
  databaseSize?: (databaseUrl: string) => Promise<number>;
}

export interface RunRequest {
  backupKey: Buffer;
  databaseUrl: string;
  pgBinDir: string;
  /** Kept in the snapshot for a restore: the TLS key and TOTP_ENCRYPTION_KEY at least (plan 7.1). */
  settings: Record<string, string>;
  kind: BackupKind;
  retention: { keepDaily: number; keepWeekly: number };
  /** The backup folder the host's settings name, if any: without a record of it, that is `state_lost`. */
  expectedFolder?: string;
}

export interface SetUpRequest {
  /** The folder the person chose. */
  parent: string;
  backupKey: Buffer;
  recoveryKey: Buffer;
  /** The person asked to start again because the record of the backups cannot be read. */
  replaceDamagedState?: boolean;
  /** The backup folder the host's settings name, if any: what is there is reported if the record lost it. */
  expectedFolder?: string;
}

export type SetUpResult = BackupStatus & {
  /**
   * Other stores of backups where the person chose, or where the settings said they were: older backups
   * may be in them. For the main process only, as `folder` is.
   */
  otherStores: string[];
};

/** To restore from: the folder a person chose, and the recovery key they typed. Nothing in it is changed. */
export interface RestoreSource {
  folder: string;
  recoveryKey: Buffer;
}

/** One host's backups among those in the chosen folder, known by its folder's name. */
export interface RestorableStore {
  id: string;
  backups: BackupInfo[];
}

export interface ExtractRequest extends RestoreSource {
  store: string;
  /** The backup's name. */
  name: string;
  /** A new folder, which gets what `runRestore` takes. */
  outDir: string;
}

export interface Extracted {
  createdAt: string;
  settings: Record<string, string>;
}

export interface NewStoreRequest extends RestoreSource {
  /** The one restored from: the new one goes beside it. */
  store: string;
  backupKey: Buffer;
  /** The record of backups of the restored host, which is not yet the one in use. */
  stateFile: string;
  /** Files the restored data lacks. */
  leftOut?: LeftOutFile[];
}

export type Step = 'preparing' | 'dumping' | 'encrypting' | 'cleaning' | 'checking';

export interface Progress {
  step: Step;
  /** New objects written, of how many: only while encrypting. */
  done?: number;
  total?: number;
}

export interface Controls {
  signal?: AbortSignal;
  onProgress?: (progress: Progress) => void;
}

export interface BackupStatus {
  /** The repository's folder. For the main process only: the page never sees a path. */
  folder: string | null;
  since: string | null;
  lastAttempt: string | null;
  failures: number;
  lastSuccess: string | null;
  lastError: Reason | null;
  cleanupError: Reason | null;
  cleanupFailures: number;
  checkFailures: number;
  /** Stored files that a backup needs, which a check found damaged or gone and no backup has put right. */
  damaged: number;
  /**
   * Stored files the last backup found missing or damaged, whether or not their content was to be had from
   * another stored file or an earlier backup.
   */
  badFiles: number;
  /** Of those, the ones with no good copy anywhere: the backup was made without them. */
  lostFiles: number;
  /** What those were, by content. A backup before an update waits until each is accepted. */
  leftOut: LeftOutFile[];
  unreadableFiles: number;
  /** Why the folder could not be read just now. */
  folderProblem: Reason | null;
  /** While either has a name in it, nothing is cleaned up until `decide`. */
  unknown: string[];
  missing: string[];
  incomplete: string[];
  unreadable: string[];
  limitUsed: number;
  nearLimit: boolean;
}

/** `active`: a backup is running now, so that the one marked as running has not crashed. */
export const statusOfState = (state: BackupState, folderProblem: Reason | null = null, active = false): BackupStatus => ({
  folder: state.repo?.dir ?? null,
  since: state.repo?.createdAt ?? null,
  lastAttempt: state.lastAttempt,
  // The one that is running has been counted, and has not failed.
  failures: state.failures - (state.running && active ? 1 : 0),
  lastSuccess: state.lastSuccess,
  lastError: state.running && !active ? CRASHED : state.lastError,
  cleanupError: state.cleanupError,
  cleanupFailures: state.cleanupFailures,
  checkFailures: state.checkFailures,
  damaged: without(state.damaged, state.unneeded).length,
  badFiles: state.badFiles,
  lostFiles: state.lostFiles,
  // What was said yes to is the record's own affair.
  leftOut: state.leftOut.map(({ acceptedAs: _, ...file }) => file),
  unreadableFiles: state.unreadableFiles,
  folderProblem,
  unknown: state.unknown,
  missing: state.missing,
  incomplete: state.incomplete,
  unreadable: state.unreadable,
  limitUsed: state.limitUsed,
  nearLimit: state.limitUsed >= LIMIT_WARNING,
});

const samePath = (a: string, b: string) => {
  const form = (path: string) => (process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path));
  return form(a) === form(b);
};

/** The folder the host's settings name has to be the one in the record. */
function expectState(state: BackupState, expectedFolder?: string) {
  if (!expectedFolder) return;
  if (!state.repo) throw new RunnerError('state_lost', 'data');
  if (!samePath(expectedFolder, state.repo.dir)) throw new RunnerError('folder_mismatch', 'data');
}

/**
 * What is saved, without looking at the backup folder. Small enough to read in the main process, which
 * says with `active` whether it has a backup running: without one, a backup marked as running crashed.
 */
export async function savedStatus(store: StateStore, expectedFolder?: string, active = false): Promise<BackupStatus> {
  const state = await store.load();
  expectState(state, expectedFolder);
  return statusOfState(state, null, active);
}

const union = (a: readonly string[], b: readonly string[]) => [...new Set([...a, ...b])];
const without = (a: readonly string[], b: readonly string[]) => a.filter((item) => !b.includes(item));

async function badFilesIn(source: string): Promise<BadFile[]> {
  let text: string;
  try {
    text = await readFile(join(source, BAD_FILES), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new RunnerError('io_error', 'data');
  }
  try {
    const list = JSON.parse(text) as BadFile[];
    const isBadFile = ({ path, sha256, goodCopy, uses }: BadFile) =>
      typeof path === 'string' && /^[0-9a-f]{64}$/.test(sha256) && (goodCopy === undefined || goodCopy === true) &&
      (uses === undefined || isFileUses(uses));
    if (list.every(isBadFile)) return list;
  } catch {
    // Reported below.
  }
  throw new RunnerError('dump_failed', 'data');
}

/** The manifest's entry for the content of each bad file. */
export function wantedFiles(bad: BadFile[], manifest: ManifestFile[]): Map<string, ManifestFile | undefined> {
  const listed = new Map(manifest.map((entry) => [entry.path, entry]));
  return new Map(bad.map((file) => [file.sha256, listed.get(`blobs/${file.path}`)]));
}

/** Errors of a file on disk that say it is there and may be read later. */
const HELD = new Set(['EACCES', 'EPERM', 'EBUSY', 'UNKNOWN', 'EIO']);
/** Errors that say it is not there. A disk that cannot read it now may yet. */
const GONE = new Set(['ENOENT', 'ENOTDIR', 'EISDIR']);
/** The longest wait before a last look at files that are held: about 3 seconds in all, however many. */
const LAST_WAIT_MS = 1600;

const sameUse = (a: FileUse, b: FileUse) => a.project === b.project && a.document === b.document;
/** Whether what a person said yes to still says all there is. */
const covers = (yes: LeftOutFile['acceptedAs'], reason: LeftOutReason, uses: FileUse[]) =>
  !!yes && (reason === 'unreadable' || yes.reason === 'missing') && uses.every((use) => yes.uses.some((old) => sameUse(old, use)));

/** A copy that is wrong or not there. Any other failure, such as a newer version, says nothing of whether there is one. */
const NO_COPY = new Set(['damaged', 'missing']);

/** Why these parts do not read back now as the file, or null if they do. Objects that do not are noted. */
async function readsAs(repo: BackupRepo, file: ManifestFile, parts: Part[], damaged: Set<string>, signal?: AbortSignal) {
  if (parts.reduce((sum, part) => sum + part.size, 0) !== file.sizeBytes) return 'damaged';
  let failed: string | undefined;
  try {
    await readFileParts(repo, file, parts, async () => {}, signal, (object) => (failed = object));
    return null;
  } catch (err) {
    const code = await fileProblem(repo, err);
    if (code !== 'missing' && failed) damaged.add(failed);
    return code;
  }
}

export class BackupRunner {
  private readonly deps: RunnerDeps;
  private readonly io: BackupIo;
  private readonly store: StateStore;
  private readonly now: () => Date;
  private state: BackupState = emptyState();
  private busy = false;
  private swept: Promise<void> = Promise.resolve();
  /** A backup is running. */
  private active = false;
  /** One save at a time: a cancel saves while the backup it stops may be saving. */
  private saving: Promise<unknown> = Promise.resolve();
  private readonly writer: string;

  constructor(deps: RunnerDeps) {
    this.deps = deps;
    this.io = deps.io ?? defaultIo;
    this.store = deps.store ?? stateStore(deps.paths.stateFile);
    this.now = deps.now ?? (() => new Date());
    // Which computer and which data: a copy of the data on another computer is another writer.
    this.writer = createHash('sha256').update(JSON.stringify([hostname(), resolve(deps.paths.dataDir)])).digest('hex').slice(0, 16);
  }

  /**
   * Looks which of the damaged objects a backup still needs. One that none needs is not reported, and is
   * forgotten only once its file has gone as well: a later backup with the same content would else trust it.
   */
  private async settleDamaged(repo: BackupRepo) {
    const { damaged } = this.state;
    if (damaged.length === 0) return;
    const needed = await neededObjects(repo, new Set(damaged));
    const unneeded: string[] = [];
    const gone: string[] = [];
    for (const object of damaged.filter((name) => !needed.has(name))) {
      const there = await lstatOrNull(this.io, join(objectFolder(repo, object), object));
      (there ? unneeded : gone).push(object);
    }
    // A drive pulled out looks like every object gone.
    await checkRepo(repo);
    await this.save({ damaged: without(damaged, gone), unneeded });
  }

  /** For when the process starts: a run that ended it can have left a dump, which is not encrypted. */
  clearStaging(): Promise<void> {
    return (this.swept = this.removeStaging());
  }

  /** One thing at a time, each from the state as it is on disk. */
  private async exclusive<T>(action: () => Promise<T>, load = () => this.store.load()): Promise<T> {
    if (this.busy) throw new RunnerError('busy');
    this.busy = true;
    try {
      await this.swept;
      this.state = await load();
      return await action();
    } finally {
      this.busy = false;
    }
  }

  private save(changes: Partial<BackupState>): Promise<void> {
    const saved = this.saving.then(async () => {
      const next = { ...this.state, ...changes };
      // One that is found again later is reported until it has been looked for.
      next.unneeded = next.unneeded.filter((object) => next.damaged.includes(object));
      await this.store.save(next);
      this.state = next;
    });
    this.saving = saved.catch(() => undefined);
    return saved;
  }

  private async explain(err: unknown, folder: string, repo?: BackupRepo): Promise<Reason> {
    let reason = reasonOf(err);
    // A drive pulled out can look like one file missing or in the way: ask whether it is all there.
    if (repo && reason.at === 'backup' && reason.code !== 'cancelled') {
      await checkRepo(repo).catch((gone) => (reason = reasonOf(gone)));
    }
    return (this.deps.explain ?? explainReason)(reason, folder);
  }

  private async open(backupKey: Buffer): Promise<BackupRepo> {
    const { repo } = this.state;
    if (!repo) throw new RunnerError('not_set_up');
    return openRepository(repo.dir, backupKey, { hostCopy: repo.repoFile, io: this.io, writer: this.writer });
  }

  /** Opens the repository and settles what a crash left. If it cannot be read, nothing changes. */
  private async openAndSettle(backupKey: Buffer) {
    const repo = await this.open(backupKey);
    const entries = await snapshotEntries(repo);
    const settled = reconcile(this.state, entries);
    await this.save({ ...settled, ...this.compared(settled, entries) });
    return { repo, entries };
  }

  /**
   * Which backups in the folder are not this host's, which stay so until a person decides, and which of
   * its own are not there now.
   */
  private compared({ known, unknown }: BackupState, entries: readonly string[]) {
    const names = entries.filter(isSnapshotName);
    return { unknown: union(unknown, without(names, known)), missing: without(known, names) };
  }

  /** Does something with the repository, and reports a failure as a reason. */
  private async withRepo<T>(backupKey: Buffer, action: (repo: BackupRepo, entries: string[]) => Promise<T>): Promise<T> {
    try {
      const { repo, entries } = await this.openAndSettle(backupKey);
      return await action(repo, entries);
    } catch (err) {
      if (!this.state.repo) throw err;
      const { code, at, needed, entries } = await this.explain(err, this.state.repo.dir);
      throw new RunnerError(code, at, needed, entries);
    }
  }

  /** What is saved, also while something is running; with the key, after looking at the folder. */
  async status(backupKey?: Buffer, expectedFolder?: string): Promise<BackupStatus> {
    if (!backupKey) return savedStatus(this.store, expectedFolder, this.active);
    return this.exclusive(async () => {
      expectState(this.state, expectedFolder);
      let problem: Reason | null = null;
      if (this.state.repo) {
        try {
          await this.openAndSettle(backupKey);
        } catch (err) {
          problem = await this.explain(err, this.state.repo.dir);
        }
      }
      return statusOfState(this.state, problem);
    });
  }

  /** A failure as a reason, about the folder the person chose. */
  private async fromFolder<T>(folder: string, action: () => Promise<T>): Promise<T> {
    try {
      return await action();
    } catch (err) {
      let reason = reasonOf(err);
      // A folder that is not there, or a drive pulled out, is not one that holds no backups.
      if (reason.code === 'missing' && !(await lstatOrNull(this.io, folder).catch(() => null))) reason = { code: 'folder_unreachable', at: 'backup' };
      const { code, at } = await this.explain(reason.at === 'data' ? new RunnerError(reason.code, 'data') : new RunnerError(reason.code), folder);
      const { needed, entries } = reasonOf(err);
      throw new RunnerError(code, err instanceof BackupError && err.at === 'destination' ? 'data' : at, needed, entries);
    }
  }

  private async openStore({ folder, recoveryKey }: RestoreSource, store: string): Promise<BackupRepo> {
    // Found by name among what the folder holds: the name is never made into a path.
    const dir = (await findRepositories(folder, this.io)).find((found) => basename(found) === store);
    if (!dir) throw new BackupError('missing');
    return openWithRecoveryKey(dir, recoveryKey, this.io);
  }

  /** The backups in the folder that the recovery key opens. */
  restorable({ folder, recoveryKey }: RestoreSource): Promise<{ stores: RestorableStore[] }> {
    return this.exclusive(
      () =>
        this.fromFolder(folder, async () => {
          const stores: RestorableStore[] = [];
          const problems: unknown[] = [];
          for (const dir of await findRepositories(folder, this.io)) {
            try {
              const repo = await openWithRecoveryKey(dir, recoveryKey, this.io);
              stores.push({ id: basename(dir), backups: await listBackups(repo) });
            } catch (err) {
              problems.push(err);
            }
          }
          // Another host's backups in the same folder are locked with its own key.
          if (stores.length === 0) throw problems.find((err) => reasonOf(err).code !== 'wrong_recovery_key') ?? problems[0] ?? new BackupError('missing');
          return { stores };
        }),
      async () => emptyState(),
    );
  }

  /** Writes one backup out, checking every byte of it. On a failure nothing is left of it. */
  extract(request: ExtractRequest, { signal }: Controls = {}): Promise<Extracted> {
    return this.exclusive(
      () =>
        this.fromFolder(request.folder, async () => {
          const repo = await this.openStore(request, request.store);
          await this.roomToRestore(repo, request.name, request.outDir);
          const { createdAt, settings } = await restoreBackup(repo, request.name, request.outDir, signal);
          return { createdAt, settings };
        }),
      async () => emptyState(),
    );
  }

  /**
   * A restore keeps, on the disk of the host's data, the backup written out and a database made from its
   * dump. The stored files are moved from the one into the new workspace, so they are there once. Looked
   * at before any of it is written.
   */
  private async roomToRestore(repo: BackupRepo, name: string, outDir: string): Promise<void> {
    const { files } = await readSnapshot(repo, name);
    const needed = files.reduce(
      (sum, file) => sum + file.sizeBytes * (file.path === DUMP_FILE ? 1 + DATABASE_PER_DUMP_BYTE : 1),
      SPACE_RESERVE,
    );
    const space = await this.io.statfs(dirname(outDir)).catch(() => null);
    if (space && space.blocks > 0 && space.bavail * space.bsize < needed) throw new RunnerError('disk_full', 'data', needed);
  }

  /**
   * The store a restored host writes to (plan 7.3): a new one, never the one it came from, which the
   * old computer may still be writing to. Its record goes where the restored host will look for it.
   */
  newStore({ folder, store, recoveryKey, backupKey, stateFile, leftOut = [] }: NewStoreRequest): Promise<{ folder: string }> {
    return this.exclusive(
      () =>
        this.fromFolder(folder, async () => {
          const parent = dirname((await this.openStore({ folder, recoveryKey }, store)).dir);
          await this.refuseDataFolder(parent);
          const repo = await createRepository({ parent, recoveryKey, backupKey, io: this.io, writer: this.writer });
          const createdAt = this.now().toISOString();
          // What the restored data is known to lack, so that it is said before the first backup of it.
          const many = (reason: LeftOutReason) => leftOut.filter((file) => file.reason === reason).length;
          const filled = { leftOut, lostFiles: many('missing'), unreadableFiles: many('unreadable'), badFiles: leftOut.length };
          await stateStore(stateFile).save({ ...emptyState(), repo: { dir: repo.dir, repoFile: repo.repoFile, createdAt }, ...filled });
          return { folder: repo.dir };
        }),
      async () => emptyState(),
    );
  }

  /** Removes a store that \`newStore\` made and a restore has no use for, only while nothing has been put in it. */
  discardStore({ folder, store, recoveryKey }: RestoreSource & { store: string }): Promise<{ removed: boolean }> {
    return this.exclusive(
      () =>
        this.fromFolder(folder, async () => {
          const repo = await this.openStore({ folder, recoveryKey }, store);
          const inside = await readdir(repo.dir, { withFileTypes: true, recursive: true });
          // The copies of its description are all the files a new store holds.
          if (inside.some((entry) => !entry.isDirectory() && entry.name !== REPO_FILE)) return { removed: false };
          await rm(repo.dir, { recursive: true, force: true });
          return { removed: true };
        }),
      async () => emptyState(),
    );
  }

  /** A folder in the host's data would be lost with it, and one that holds the data would back it up beside it. */
  private async refuseDataFolder(parent: string) {
    const { dataDir } = this.deps.paths;
    // A folder that is not there holds nothing: making the repository in it reports that.
    if ((await isWithin(this.io, parent, dataDir)) || (await isWithin(this.io, dataDir, parent).catch(() => false))) {
      throw new RunnerError('folder_in_data');
    }
  }

  /**
   * Whether the repository in use can stay: it is there and both keys open it. It is replaced only when
   * it is known to be no good: any other fault is reported, so that a second one is not made for it.
   */
  private async reusable(parent: string, backupKey: Buffer, recoveryKey: Buffer): Promise<boolean> {
    try {
      const { repoFile } = await this.open(backupKey);
      // The key the person wrote down has to open it: one that does not would be found out at a restore.
      return unwrapBackupKey(parseRepoFile(repoFile), recoveryKey).equals(backupKey);
    } catch (err) {
      const { code } = reasonOf(err);
      if (['missing', 'repo_damaged', 'damaged', 'wrong_key', 'wrong_recovery_key'].includes(code)) return false;
      // Deleted, from a folder that can still be listed: that is missing, not out of reach.
      const name = basename(this.state.repo!.dir);
      if (code === 'folder_unreachable' && (await this.io.readdir(parent).then((all) => !all.includes(name), () => false))) return false;
      throw err;
    }
  }

  /** The stores of backups in these folders, apart from the one in use. */
  private async otherStores(folders: (string | undefined)[], inUse: string): Promise<string[]> {
    const found = new Set<string>();
    for (const folder of folders) {
      // Only a report: a folder that cannot be looked at has nothing to add to it.
      if (folder) for (const dir of await findRepositories(folder, this.io).catch(() => [])) found.add(dir);
    }
    return [...found].filter((dir) => !samePath(dir, inUse)).sort();
  }

  /**
   * Starts using a folder the person chose. The repository in use stays if it is in that folder and both
   * keys open it; otherwise a new one is made, even if the folder has one from earlier, and what was known
   * of the earlier one is forgotten. Nothing is deleted, and `otherStores` names what else is there.
   */
  setUp({ parent, backupKey, recoveryKey, replaceDamagedState, expectedFolder }: SetUpRequest): Promise<SetUpResult> {
    let damaged = false;
    const load = () =>
      this.store.load().catch((err) => {
        if (!replaceDamagedState || reasonOf(err).code !== 'state_unreadable') throw err;
        damaged = true;
        return emptyState();
      });
    const result = async () => ({
      ...statusOfState(this.state),
      otherStores: await this.otherStores([parent, expectedFolder], this.state.repo!.dir),
    });
    return this.exclusive(async () => {
      try {
        await this.refuseDataFolder(parent);
        const current = this.state.repo;
        if (current && resolve(dirname(current.dir)) === resolve(parent) && (await this.reusable(parent, backupKey, recoveryKey))) {
          return await result();
        }
        const repo = await createRepository({ parent, recoveryKey, backupKey, io: this.io, writer: this.writer });
        // Only once there is something to put in its place.
        if (damaged) await this.store.putAside();
        await this.save({ ...emptyState(), repo: { dir: repo.dir, repoFile: repo.repoFile, createdAt: this.now().toISOString() } });
        return await result();
      } catch (err) {
        const { code, at } = await this.explain(err, parent);
        throw new RunnerError(code, at);
      }
    }, load);
  }

  private async removeStaging() {
    const { staging } = this.deps.paths;
    const names = await readdir(staging).catch(() => []);
    for (const name of names.filter((n) => n.startsWith('backup-'))) {
      // Antivirus can hold a new file for a moment. What still stays is tried again next time.
      await rm(join(staging, name), { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => undefined);
    }
  }

  backUp(request: RunRequest, { signal, onProgress }: Controls = {}): Promise<{ name: string; status: BackupStatus }> {
    return this.exclusive(async () => {
      expectState(this.state, request.expectedFolder);
      if (!this.state.repo) throw new RunnerError('not_set_up');
      const folder = this.state.repo.dir;
      this.active = true;
      // Saved first, so that a backup which ends the process counts as a failure, says so and waits its turn.
      await this.save({
        lastAttempt: this.now().toISOString(),
        failures: this.state.failures + 1,
        lastError: this.state.running ? CRASHED : this.state.lastError,
        running: true,
      });
      // Why it was stopped from outside: the process may be ended before the backup gets as far as failing,
      // on a folder that hangs, so this is saved as soon as it is asked to stop.
      const stopReason = (): Reason =>
        signal?.reason instanceof RunnerError ? signal.reason.reason : { code: 'cancelled', at: 'backup' };
      const stopped = () => void this.save({ lastError: stopReason(), running: false }).catch(() => undefined);
      signal?.addEventListener('abort', stopped, { once: true });
      if (signal?.aborted) stopped();
      let opened: BackupRepo | undefined;
      try {
        onProgress?.({ step: 'preparing' });
        await this.removeStaging();
        const { repo } = await this.openAndSettle(request.backupKey);
        opened = repo;
        // Before the drive is written to, as these may be what fills it. One that stays does no harm.
        await removeLeftovers(repo, Math.min(STARTED_MS, Date.now() - LEFTOVER_AGE_MS)).catch(() => undefined);
        const { name, dumpedAt } = await this.write(repo, request, { signal, onProgress });
        if (request.kind === 'before-update') await this.readInFull(repo, name, signal);
        // Made: stopping what comes after does not fail it.
        signal?.removeEventListener('abort', stopped);
        // What a restore of it gets is the data as it was then.
        await this.save({ lastSuccess: dumpedAt, failures: 0, lastError: null, running: false });
        await this.afterBackup(repo, request, { signal, onProgress });
        return { name, status: statusOfState(this.state) };
      } catch (err) {
        const reason = signal?.reason instanceof RunnerError ? signal.reason.reason : await this.explain(err, folder, opened);
        // If even this cannot be saved, the reason the backup failed is what matters.
        await this.save({ lastError: reason, running: false }).catch(() => undefined);
        throw new RunnerError(reason.code, reason.at, reason.needed, reason.entries);
      } finally {
        signal?.removeEventListener('abort', stopped);
        this.active = false;
      }
    });
  }

  private async checkRoom(databaseUrl: string, staging: string) {
    if (!this.deps.databaseSize) return;
    const size = await this.deps.databaseSize(databaseUrl).catch(() => Promise.reject(new RunnerError('database_unavailable', 'data')));
    const space = await this.io.statfs(staging).catch(() => null);
    if (space && space.blocks > 0 && space.bavail * space.bsize < size + SPACE_RESERVE) throw new RunnerError('disk_full', 'data');
  }

  private async write(repo: BackupRepo, request: RunRequest, { signal, onProgress }: Controls) {
    const { staging, blobDir } = this.deps.paths;
    const source = join(staging, `backup-${randomBytes(8).toString('hex')}`);
    try {
      await mkdir(source, { recursive: true }).catch(() => Promise.reject(new RunnerError('io_error', 'data')));
      const { databaseUrl, pgBinDir } = request;
      await this.checkRoom(databaseUrl, source);
      onProgress?.({ step: 'dumping' });
      const dumpedAt = new Date(this.now());
      // As the snapshot writes it.
      dumpedAt.setUTCMilliseconds(0);
      await this.deps.dump({ databaseUrl, pgBinDir, blobDir, outDir: source, listBadFiles: true }, signal);
      onProgress?.({ step: 'encrypting' });
      const { stored, leftOut } = await this.copiesOfBadFiles(repo, source, signal);
      // What an update is undone with leaves nothing out that a person has not said to.
      const waiting = this.state.leftOut.filter((file) => !file.accepted);
      if (request.kind === 'before-update' && waiting.length > 0) {
        throw new RunnerError(waiting.some((file) => file.reason === 'missing') ? 'files_lost' : 'files_unreadable', 'data');
      }
      const options: WriteOptions = {
        source,
        blobsDir: blobDir,
        stored,
        leftOut,
        settings: request.settings,
        kind: request.kind,
        now: () => new Date(dumpedAt),
        signal,
        rewrite: new Set(this.state.damaged),
        beforeSnapshot: (name) => this.save({ pending: name }),
        onProgress: (done, total) => onProgress?.({ step: 'encrypting', done, total }),
      };
      const result = await (this.deps.write ?? writeBackup)(repo, options);
      await this.save({
        known: union(this.state.known, [result.name]),
        pending: null,
        damaged: without(this.state.damaged, result.rewritten),
        limitUsed: result.limitUsed,
      });
      return { name: result.name, dumpedAt: dumpedAt.toISOString() };
    } finally {
      await this.removeStaging();
    }
  }

  /**
   * For each stored file the dump found bad, and no good copy of, the parts of a backup in the store that
   * hold its content and read back good: the new backup is then complete. One with no such copy, and none
   * to be read on the disk, is left out: `missing` when it is known that there is none, and `unreadable` when
   * the disk or the store holds something that cannot be read now. The backup is made without it and names it.
   * A store that is away fails the backup.
   */
  private async copiesOfBadFiles(repo: BackupRepo, source: string, signal?: AbortSignal) {
    const stored = new Map<string, Part[]>();
    const leftOut = new Map<string, LeftOutReason>();
    const bad = await badFilesIn(source);
    const sought = bad.filter((file) => !file.goodCopy);
    // What is no longer bad is forgotten at once, with any yes given to it: this run may yet fail.
    const still = new Set(sought.map((file) => file.sha256));
    await this.save({ leftOut: this.state.leftOut.filter((file) => still.has(file.sha256)) });
    if (bad.length === 0) {
      await this.save({ badFiles: 0, lostFiles: 0, unreadableFiles: 0 });
      return { stored, leftOut };
    }
    const manifest = manifestFiles(await readFile(join(source, MANIFEST_FILE), 'utf8'));
    const wanted = wantedFiles(sought, manifest);
    const damaged = new Set<string>();
    const good = new Set<string>();
    const tried = new Set<string>();
    /** Content that something in the store may hold and could not be read. */
    const unread = new Set<string>();
    let unreadBackup = false;
    const look = async (file: ManifestFile, parts: Part[]) => {
      // Most backups name the same objects, which are read once.
      const key = `${file.sha256} ${parts.map((part) => part.object).join()}`;
      if (tried.has(key)) return;
      tried.add(key);
      // fileProblem in here throws for a folder that does not answer.
      const problem = await readsAs(repo, file, parts, damaged, signal);
      if (problem === null) {
        stored.set(file.sha256, parts);
        for (const part of parts) good.add(part.object);
      } else if (!NO_COPY.has(problem)) unread.add(file.sha256);
    };

    // The store names a small file's object by its content, whether or not a backup still lists it.
    for (const [sha256, file] of wanted) {
      if (!file) throw new RunnerError('dump_failed', 'data');
      if (file.sizeBytes > PART_BYTES) continue;
      await look(file, [{ object: repo.keys.objectName(Buffer.from(sha256, 'hex')), size: file.sizeBytes }]);
    }
    // Every backup there, also one this host does not list: what is read is checked against its own hash.
    for (const name of (await snapshotEntries(repo)).filter(isSnapshotName).sort().reverse()) {
      if (stored.size === wanted.size) break;
      try {
        const { snapshot } = await readSnapshot(repo, name);
        for (const [sha256, file] of wanted) {
          if (!stored.has(sha256) && Object.hasOwn(snapshot.parts, sha256)) await look(file!, snapshot.parts[sha256]!);
        }
      } catch (err) {
        if (!NO_COPY.has(await fileProblem(repo, err))) unreadBackup = true;
      }
    }
    await this.save({ damaged: without(union(this.state.damaged, [...damaged]), [...good]) });

    const files = sought.filter((file) => !stored.has(file.sha256));
    const onDisk = await this.onDisk(
      [...new Set(files.map((file) => file.sha256))].map((sha256) => ({
        file: wanted.get(sha256)!,
        paths: files.filter((file) => file.sha256 === sha256).map((file) => file.path),
      })),
      signal,
    );
    for (const [sha256, found] of onDisk) {
      leftOut.set(sha256, found === 'held' || unreadBackup || unread.has(sha256) ? 'unreadable' : 'missing');
    }

    const before = new Map(this.state.leftOut.map((file) => [file.sha256, file]));
    const listed = [...leftOut].map(([sha256, reason]): LeftOutFile => {
      const all = bad.filter((file) => file.sha256 === sha256).flatMap((file) => file.uses ?? []);
      const uses = [...new Map(all.map((use) => [JSON.stringify([use.project, use.document]), use])).values()];
      const acceptedAs = before.get(sha256)?.acceptedAs;
      return { sha256, reason, uses, accepted: covers(acceptedAs, reason, uses), ...(acceptedAs && { acceptedAs }) };
    });
    const paths = (reason: LeftOutReason) => bad.filter((file) => leftOut.get(file.sha256) === reason).length;
    await this.save({ badFiles: bad.length, lostFiles: paths('missing'), unreadableFiles: paths('unreadable'), leftOut: listed });
    return { stored, leftOut };
  }

  /**
   * The content the disk does not give: `held` where a file of it is there and cannot be read now, `gone`
   * otherwise. Content it does give is not listed. Held files are looked at again after a wait, all together.
   * Throws where nothing can be told: the folder of the stored files cannot be listed, or an error says
   * nothing of the file.
   */
  private async onDisk(sought: { file: ManifestFile; paths: string[] }[], signal?: AbortSignal) {
    const found = new Map<string, 'held' | 'gone'>();
    await this.io.readdir(this.deps.paths.blobDir).catch(() => Promise.reject(new RunnerError('io_error', 'data')));
    if (sought.length === 0) return found;
    let pending = sought;
    for (let wait = 50; pending.length > 0; wait *= 2) {
      const held: typeof sought = [];
      for (const entry of pending) {
        const result = await this.lookOnDisk(entry.paths, entry.file, signal);
        if (result === 'held') held.push(entry);
        if (result !== 'good') found.set(entry.file.sha256, result);
        else found.delete(entry.file.sha256);
      }
      if (wait > LAST_WAIT_MS) break;
      if (held.length > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      pending = held;
    }
    return found;
  }

  private async lookOnDisk(paths: string[], file: ManifestFile, signal?: AbortSignal): Promise<'good' | 'held' | 'gone'> {
    const buffer = Buffer.alloc(1024 * 1024);
    let held = false;
    for (const path of paths) {
      let handle: Awaited<ReturnType<BackupIo['open']>> | undefined;
      try {
        handle = await this.io.open(join(this.deps.paths.blobDir, ...path.split('/')), 'r');
        const hash = createHash('sha256');
        let size = 0;
        for (;;) {
          if (signal?.aborted) throw new RunnerError('cancelled', 'data');
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, size);
          if (bytesRead === 0) break;
          hash.update(buffer.subarray(0, bytesRead));
          size += bytesRead;
        }
        if (size === file.sizeBytes && hash.digest('hex') === file.sha256) return 'good';
      } catch (err) {
        if (err instanceof RunnerError) throw err;
        const code = (err as NodeJS.ErrnoException).code ?? '';
        if (HELD.has(code)) held = true;
        else if (!GONE.has(code)) throw new RunnerError('io_error', 'data');
      } finally {
        await handle?.close().catch(() => undefined);
      }
    }
    return held ? 'held' : 'gone';
  }

  /** A backup made before an update is what the update is undone with: all of it is read. */
  private async readInFull(repo: BackupRepo, name: string, signal?: AbortSignal) {
    const { backups, damaged } = await verifyBackups(repo, [name], signal);
    await this.save({ damaged: union(this.state.damaged, damaged) });
    const problem = backups[0]?.problem;
    if (problem) throw new BackupError(problem);
  }

  /** The backup is made by now, so what fails here is recorded and does not fail it. */
  private async afterBackup(repo: BackupRepo, request: RunRequest, { signal, onProgress }: Controls) {
    let failed: Reason | null = null;
    try {
      onProgress?.({ step: 'cleaning' });
      await this.cleanUp(repo, request.retention);
      await this.save({ cleanupFailures: 0 });
    } catch (err) {
      failed = await this.explain(err, repo.dir);
      await this.save({ cleanupFailures: this.state.cleanupFailures + 1 });
    }
    if (request.kind === 'scheduled' && !signal?.aborted) {
      try {
        onProgress?.({ step: 'checking' });
        const share = await verifyShare(repo, { from: this.state.checkFrom, signal });
        const damaged = union(this.state.damaged, [...share.damaged, ...share.missing]);
        await this.save({ damaged, checkFrom: share.next, checkFailures: 0 });
      } catch (err) {
        failed ??= await this.explain(err, repo.dir);
        await this.save({ checkFailures: this.state.checkFailures + 1 });
      }
    }
    // After both: the one removes backups, and the other finds damage, also in what none needs.
    await this.settleDamaged(repo).catch(async (err) => (failed ??= await this.explain(err, repo.dir)));
    await this.save({ cleanupError: failed });
  }

  private async cleanUp(repo: BackupRepo, retention: RunRequest['retention']) {
    const names = (await snapshotEntries(repo)).filter(isSnapshotName);
    // Saved before anything is removed.
    const { unknown, missing } = this.compared(this.state, names);
    await this.save({ unknown, missing });
    const result = await pruneBackups(repo, {
      known: this.state.known,
      retention: { ...DEFAULT_RETENTION, ...retention },
      now: this.now(),
      damaged: new Set(this.state.damaged),
      protect: new Set(this.state.leftOut.map((file) => file.sha256)),
      reportOnly: unknown.length > 0 || missing.length > 0,
      onRemove: (going) => this.save({ removing: going }),
    });
    await this.save({
      known: without(this.state.known, result.snapshotsRemoved),
      removing: [],
      unknown: union(this.state.unknown, result.unknown),
      missing: union(this.state.missing, result.gone),
      incomplete: result.incomplete,
      unreadable: result.unreadable,
    });
  }

  list(backupKey: Buffer): Promise<BackupInfo[]> {
    return this.exclusive(() => this.withRepo(backupKey, (repo) => listBackups(repo, new Set(this.state.damaged))));
  }

  /** Reads everything that every backup needs. */
  verify(backupKey: Buffer, { signal }: Controls = {}): Promise<VerifyResult> {
    return this.exclusive(() =>
      this.withRepo(backupKey, async (repo) => {
        const good = new Set<string>();
        const result = await verifyBackups(repo, undefined, signal, (object) => good.add(object));
        await this.save({ damaged: union(without(this.state.damaged, [...good]), [...result.damaged, ...result.missing]) });
        await this.settleDamaged(repo);
        return result;
      }),
    );
  }

  /**
   * The person has seen these `unknown` or `missing` names and accepts the folder as it is: an unknown
   * backup that is there counts as this host's, and a missing one that is not there is forgotten.
   */
  decide(backupKey: Buffer, names: string[]): Promise<BackupStatus> {
    return this.exclusive(() =>
      this.withRepo(backupKey, async (_, entries) => {
        const decided = names.filter((name) => this.state.unknown.includes(name) || this.state.missing.includes(name));
        const gone = decided.filter((name) => !entries.includes(name));
        // At the front, as the oldest: this host's newest are the ones a clean-up always keeps.
        const adopted = without(decided, [...gone, ...this.state.known]).sort();
        await this.save({
          known: [...adopted, ...without(this.state.known, gone)],
          unknown: without(this.state.unknown, decided),
          missing: without(this.state.missing, decided),
        });
        return statusOfState(this.state);
      }),
    );
  }

  /**
   * The person says to go on without these files, given as they were shown. If one is now worse than
   * that, or used somewhere more, nothing is accepted: `files_changed`. Those no longer left out are
   * ignored, and one that is found again is forgotten, acceptance and all.
   */
  accept(shown: ShownFile[]): Promise<BackupStatus> {
    return this.exclusive(async () => {
      const yes = new Map(shown.map(({ sha256, reason, uses }) => [sha256, { reason, uses }]));
      const changed = this.state.leftOut.some((file) => yes.has(file.sha256) && !covers(yes.get(file.sha256), file.reason, file.uses));
      if (changed) throw new RunnerError('files_changed', 'data');
      const leftOut = this.state.leftOut.map((file) =>
        yes.has(file.sha256) ? { ...file, accepted: true, acceptedAs: yes.get(file.sha256)! } : file,
      );
      // Why an update was refused is put right: it is not warned about until the next one.
      const code = this.state.lastError?.code;
      const settled = (code === 'files_lost' || code === 'files_unreadable') && leftOut.every((file) => file.accepted);
      await this.save({ leftOut, ...(settled && { lastError: null }) });
      return statusOfState(this.state);
    });
  }

  /** Removes one backup because the person asked, such as one that cannot be read. */
  remove(backupKey: Buffer, name: string): Promise<BackupStatus> {
    return this.exclusive(() =>
      this.withRepo(backupKey, async (repo) => {
        await this.save({ removing: [name] });
        await removeSnapshot(repo, name);
        // The backup is removed by now: what cannot be settled here is at the next backup.
        await this.settleDamaged(repo).catch(() => undefined);
        const rest = (list: string[]) => without(list, [name]);
        await this.save({
          removing: [],
          known: rest(this.state.known),
          unknown: rest(this.state.unknown),
          missing: rest(this.state.missing),
          incomplete: rest(this.state.incomplete),
          unreadable: rest(this.state.unreadable),
        });
        return statusOfState(this.state);
      }),
    );
  }
}
