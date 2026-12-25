/**
 * Makes one backup of a hosted workspace (plan 7.2) and looks after the store: clean-up, the daily
 * check, listing and a person's decisions. It runs in the backup process (backup-process.ts), never in
 * Electron's main process. Every step that a later one relies on is saved first (backup-state.ts).
 */
import { randomBytes } from 'node:crypto';
import { mkdir, readdir, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { Dump } from './backup-dump';
import { BackupError } from './backup-error';
import { defaultIo, type BackupIo } from './backup-io';
import { isSnapshotName, type BackupKind } from './backup-manifest';
import { DEFAULT_RETENTION, pruneBackups, removeSnapshot } from './backup-prune';
import { listBackups, snapshotEntries, verifyBackups, type BackupInfo, type VerifyResult } from './backup-read';
import { explainReason, reasonOf, RunnerError, type Reason } from './backup-reason';
import { checkRepo, createRepository, openRepository, type BackupRepo } from './backup-repo';
import { verifyShare } from './backup-rotate';
import { emptyState, reconcile, stateStore, type BackupState, type StateStore } from './backup-state';
import { writeBackup, type WriteOptions } from './backup-write';

/** How near the store's limits a backup may come before the person is warned. */
export const LIMIT_WARNING = 0.8;

export interface RunnerPaths {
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
}

export interface RunRequest {
  backupKey: Buffer;
  databaseUrl: string;
  pgBinDir: string;
  /** Kept in the snapshot for a restore: the TLS key and TOTP_ENCRYPTION_KEY at least (plan 7.1). */
  settings: Record<string, string>;
  kind: BackupKind;
  retention: { keepDaily: number; keepWeekly: number };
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
  folderProblem,
  unknown: state.unknown,
  missing: state.missing,
  incomplete: state.incomplete,
  unreadable: state.unreadable,
  limitUsed: state.limitUsed,
  nearLimit: state.limitUsed >= LIMIT_WARNING,
});

const union = (a: readonly string[], b: readonly string[]) => [...new Set([...a, ...b])];
const without = (a: readonly string[], b: readonly string[]) => a.filter((item) => !b.includes(item));

export class BackupRunner {
  private readonly deps: RunnerDeps;
  private readonly io: BackupIo;
  private readonly store: StateStore;
  private readonly now: () => Date;
  private state: BackupState = emptyState();
  private busy = false;

  constructor(deps: RunnerDeps) {
    this.deps = deps;
    this.io = deps.io ?? defaultIo;
    this.store = deps.store ?? stateStore(deps.paths.stateFile);
    this.now = deps.now ?? (() => new Date());
  }

  /** One thing at a time, each from the state as it is on disk. */
  private async exclusive<T>(action: () => Promise<T>): Promise<T> {
    if (this.busy) throw new RunnerError('busy');
    this.busy = true;
    try {
      this.state = await this.store.load();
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
  status(backupKey?: Buffer): Promise<BackupStatus> {
    if (!backupKey) return this.store.load().then((state) => statusOfState(state));
    return this.exclusive(async () => {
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

  /**
   * Starts using a folder the person chose: the repository already there for this host, or a new one.
   * What was known of an earlier folder is forgotten.
   */
  setUp({ parent, backupKey, recoveryKey }: { parent: string; backupKey: Buffer; recoveryKey: Buffer }): Promise<BackupStatus> {
    return this.exclusive(async () => {
      try {
        const current = this.state.repo;
        if (current && resolve(dirname(current.dir)) === resolve(parent) && (await this.open(backupKey).catch(() => null))) {
          return statusOfState(this.state);
        }
        const repo = await createRepository({ parent, recoveryKey, backupKey, io: this.io });
        await this.save({ ...emptyState(), repo: { dir: repo.dir, repoFile: repo.repoFile, createdAt: this.now().toISOString() } });
        return statusOfState(this.state);
      } catch (err) {
        const { code, at } = await this.explain(err, parent);
        throw new RunnerError(code, at);
      }
    });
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
      if (!this.state.repo) throw new RunnerError('not_set_up');
      const folder = this.state.repo.dir;
      // Saved first, so that a backup which ends the process counts as a failure and waits its turn.
      await this.save({ lastAttempt: this.now().toISOString(), failures: this.state.failures + 1 });
      let opened: BackupRepo | undefined;
      try {
        onProgress?.({ step: 'preparing' });
        await this.removeStaging();
        const { repo } = await this.openAndSettle(request.backupKey);
        opened = repo;
        const name = await this.write(repo, request, { signal, onProgress });
        if (request.kind === 'before-update') await this.readInFull(repo, name, signal);
        await this.save({ lastSuccess: this.now().toISOString(), failures: 0, lastError: null });
        await this.afterBackup(repo, request, { signal, onProgress });
        return { name, status: statusOfState(this.state) };
      } catch (err) {
        const reason = await this.explain(err, folder, opened);
        // If even this cannot be saved, the reason the backup failed is what matters.
        await this.save({ lastError: reason }).catch(() => undefined);
        throw new RunnerError(reason.code, reason.at);
      }
    });
  }

  private async write(repo: BackupRepo, request: RunRequest, { signal, onProgress }: Controls): Promise<string> {
    const { staging, blobDir } = this.deps.paths;
    const source = join(staging, `backup-${randomBytes(8).toString('hex')}`);
    try {
      await mkdir(source, { recursive: true }).catch(() => Promise.reject(new RunnerError('io_error', 'data')));
      onProgress?.({ step: 'dumping' });
      const { databaseUrl, pgBinDir } = request;
      await this.deps.dump({ databaseUrl, pgBinDir, blobDir, outDir: source }, signal);
      onProgress?.({ step: 'encrypting' });
      const options: WriteOptions = {
        source,
        blobsDir: blobDir,
        settings: request.settings,
        kind: request.kind,
        now: this.now,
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
      return result.name;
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
    try {
      onProgress?.({ step: 'cleaning' });
      await this.cleanUp(repo, request.retention);
      if (request.kind === 'scheduled' && !signal?.aborted) {
        onProgress?.({ step: 'checking' });
        const share = await verifyShare(repo, { from: this.state.checkFrom, signal });
        await this.save({ damaged: union(this.state.damaged, share.damaged), checkFrom: share.next });
      }
      await this.save({ cleanupError: null });
    } catch (err) {
      await this.save({ cleanupError: await this.explain(err, repo.dir) });
    }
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
