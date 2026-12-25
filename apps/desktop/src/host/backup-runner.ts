/**
 * Makes one backup of a hosted workspace (plan 7.2) and looks after the store: clean-up, the daily
 * check, listing and a person's decisions. It runs in the backup process (backup-process.ts), never in
 * Electron's main process. Every step that a later one relies on is saved first (backup-state.ts).
 */
import { randomBytes } from 'node:crypto';
import { mkdir, readdir, rm } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import type { Dump } from './backup-dump';
import { BackupError } from './backup-error';
import { parseRepoFile, unwrapBackupKey } from './backup-format';
import { defaultIo, type BackupIo } from './backup-io';
import { isSnapshotName, type BackupKind } from './backup-manifest';
import { DEFAULT_RETENTION, pruneBackups, removeSnapshot } from './backup-prune';
import { isWithin, listBackups, snapshotEntries, verifyBackups, type BackupInfo, type VerifyResult } from './backup-read';
import { explainReason, reasonOf, RunnerError, type Reason } from './backup-reason';
import { checkRepo, createRepository, openRepository, type BackupRepo } from './backup-repo';
import { verifyShare } from './backup-rotate';
import { emptyState, reconcile, stateStore, type BackupState, type StateStore } from './backup-state';
import { writeBackup, type WriteOptions } from './backup-write';

/** How near the store's limits a backup may come before the person is warned. */
export const LIMIT_WARNING = 0.8;

/** Left free on the data disk beside the dump, which the database itself is on. */
export const SPACE_RESERVE = 1024 * 1024 * 1024;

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

export const statusOfState = (state: BackupState, folderProblem: Reason | null = null): BackupStatus => ({
  folder: state.repo?.dir ?? null,
  since: state.repo?.createdAt ?? null,
  lastAttempt: state.lastAttempt,
  failures: state.failures,
  lastSuccess: state.lastSuccess,
  lastError: state.lastError,
  cleanupError: state.cleanupError,
  cleanupFailures: state.cleanupFailures,
  checkFailures: state.checkFailures,
  folderProblem,
  unknown: state.unknown,
  missing: state.missing,
  incomplete: state.incomplete,
  unreadable: state.unreadable,
  limitUsed: state.limitUsed,
  nearLimit: state.limitUsed >= LIMIT_WARNING,
});

function expectState(state: BackupState, expectedFolder?: string) {
  if (expectedFolder && !state.repo) throw new RunnerError('state_lost', 'data');
}

/** What is saved, without looking at the backup folder. Small enough to read in the main process. */
export async function savedStatus(store: StateStore, expectedFolder?: string): Promise<BackupStatus> {
  const state = await store.load();
  expectState(state, expectedFolder);
  return statusOfState(state);
}

const union = (a: readonly string[], b: readonly string[]) => [...new Set([...a, ...b])];
const without = (a: readonly string[], b: readonly string[]) => a.filter((item) => !b.includes(item));

export class BackupRunner {
  private readonly deps: RunnerDeps;
  private readonly io: BackupIo;
  private readonly store: StateStore;
  private readonly now: () => Date;
  private state: BackupState = emptyState();
  private busy = false;
  private swept: Promise<void> = Promise.resolve();
  /** While a backup runs: how the one before it ended. What is saved says that this one crashed. */
  private errorBefore: Reason | null | undefined;

  constructor(deps: RunnerDeps) {
    this.deps = deps;
    this.io = deps.io ?? defaultIo;
    this.store = deps.store ?? stateStore(deps.paths.stateFile);
    this.now = deps.now ?? (() => new Date());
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

  private async save(changes: Partial<BackupState>) {
    const next = { ...this.state, ...changes };
    await this.store.save(next);
    this.state = next;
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
    return openRepository(repo.dir, backupKey, { hostCopy: repo.repoFile, io: this.io });
  }

  /** Opens the repository and settles what a crash left. If it cannot be read, nothing changes. */
  private async openAndSettle(backupKey: Buffer) {
    const repo = await this.open(backupKey);
    const entries = await snapshotEntries(repo);
    await this.save(reconcile(this.state, entries));
    return { repo, entries };
  }

  /** Does something with the repository, and reports a failure as a reason. */
  private async withRepo<T>(backupKey: Buffer, action: (repo: BackupRepo, entries: string[]) => Promise<T>): Promise<T> {
    try {
      const { repo, entries } = await this.openAndSettle(backupKey);
      return await action(repo, entries);
    } catch (err) {
      if (!this.state.repo) throw err;
      const { code, at } = await this.explain(err, this.state.repo.dir);
      throw new RunnerError(code, at);
    }
  }

  /** What is saved, also while something is running; with the key, after looking at the folder. */
  async status(backupKey?: Buffer, expectedFolder?: string): Promise<BackupStatus> {
    if (!backupKey) {
      const saved = await savedStatus(this.store, expectedFolder);
      return this.errorBefore === undefined ? saved : { ...saved, lastError: this.errorBefore };
    }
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

  /**
   * Starts using a folder the person chose: the repository already there for this host, or a new one.
   * What was known of an earlier folder is forgotten.
   */
  setUp({ parent, backupKey, recoveryKey, replaceDamagedState }: SetUpRequest): Promise<BackupStatus> {
    let damaged = false;
    const load = () =>
      this.store.load().catch((err) => {
        if (!replaceDamagedState || reasonOf(err).code !== 'state_unreadable') throw err;
        damaged = true;
        return emptyState();
      });
    return this.exclusive(async () => {
      try {
        await this.refuseDataFolder(parent);
        const current = this.state.repo;
        if (current && resolve(dirname(current.dir)) === resolve(parent) && (await this.reusable(parent, backupKey, recoveryKey))) {
          return statusOfState(this.state);
        }
        const repo = await createRepository({ parent, recoveryKey, backupKey, io: this.io });
        // Only once there is something to put in its place.
        if (damaged) await this.store.putAside();
        await this.save({ ...emptyState(), repo: { dir: repo.dir, repoFile: repo.repoFile, createdAt: this.now().toISOString() } });
        return statusOfState(this.state);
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
      this.errorBefore = this.state.lastError;
      // Saved first, so that a backup which ends the process counts as a failure, says so and waits its turn.
      await this.save({
        lastAttempt: this.now().toISOString(),
        failures: this.state.failures + 1,
        lastError: { code: 'process_crashed', at: 'data' },
      });
      let opened: BackupRepo | undefined;
      try {
        onProgress?.({ step: 'preparing' });
        await this.removeStaging();
        const { repo } = await this.openAndSettle(request.backupKey);
        opened = repo;
        const { name, dumpedAt } = await this.write(repo, request, { signal, onProgress });
        if (request.kind === 'before-update') await this.readInFull(repo, name, signal);
        // What a restore of it gets is the data as it was then.
        await this.save({ lastSuccess: dumpedAt, failures: 0, lastError: null });
        await this.afterBackup(repo, request, { signal, onProgress });
        return { name, status: statusOfState(this.state) };
      } catch (err) {
        const reason = await this.explain(err, folder, opened);
        // If even this cannot be saved, the reason the backup failed is what matters.
        await this.save({ lastError: reason }).catch(() => undefined);
        throw new RunnerError(reason.code, reason.at);
      }
    }).finally(() => (this.errorBefore = undefined));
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
      await this.deps.dump({ databaseUrl, pgBinDir, blobDir, outDir: source }, signal);
      onProgress?.({ step: 'encrypting' });
      const options: WriteOptions = {
        source,
        blobsDir: blobDir,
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
    await this.save({ cleanupError: failed });
  }

  private async cleanUp(repo: BackupRepo, retention: RunRequest['retention']) {
    const names = (await snapshotEntries(repo)).filter(isSnapshotName);
    // Saved before anything is removed, and kept until a person decides, even if the folder changes back.
    const unknown = union(this.state.unknown, without(names, this.state.known));
    const missing = union(this.state.missing, without(this.state.known, names));
    await this.save({ unknown, missing });
    const result = await pruneBackups(repo, {
      known: this.state.known,
      retention: { ...DEFAULT_RETENTION, ...retention },
      now: this.now(),
      damaged: new Set(this.state.damaged),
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
    return this.exclusive(() => this.withRepo(backupKey, (repo) => listBackups(repo)));
  }

  /** Reads everything that every backup needs. */
  verify(backupKey: Buffer, { signal }: Controls = {}): Promise<VerifyResult> {
    return this.exclusive(() =>
      this.withRepo(backupKey, async (repo) => {
        const result = await verifyBackups(repo, undefined, signal);
        await this.save({ damaged: union(this.state.damaged, result.damaged) });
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

  /** Removes one backup because the person asked, such as one that cannot be read. */
  remove(backupKey: Buffer, name: string): Promise<BackupStatus> {
    return this.exclusive(() =>
      this.withRepo(backupKey, async (repo) => {
        await this.save({ removing: [name] });
        await removeSnapshot(repo, name);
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
