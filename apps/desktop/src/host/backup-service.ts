// Hosting and its backups together (plan 7.2 and H4): the one place that owns the controller, the
// backup process's client, the daily schedule and the backup before an update. The screens will reach
// it through IPC. No Electron imports: the app passes what starts the backup process, and safeStorage.
//
// What it returns for the page holds codes and labels only: never a key, a password, a path or an
// error's own words. The recovery key is the one exception, and only until it has been confirmed.
//
// For the screens: which call gives what.
// - status: the folder's label, the recovery key's state, a running backup's progress, when the last one
//   was made and why the last failed, `filesLeftOut` with where each is used, and `warnings`. Ask again to
//   update; it never fails.
// - list: the backups in the folder in use, newest first, each with its status and how many files it lacks.
//   restorable: the same for any folder, with a typed recovery key, for a restore.
// - verify: reads every backup in full and says which have a problem.
// - backUpNow, remove, decide, acceptLeftOut, chooseFolder, confirmRecoveryKey, restore, putBack,
//   chooseRestore, deleteSetAside: what a person can do. `busy`: a backup is being made, or the workspace
//   or its folder is being changed; ask again later. A call made while a list or a check runs waits for it.
// - cancelVerify: stops a check, which answers `cancelled`, as it also does when an update, a restore or a
//   change of workspace stops it. It can be asked for again.
// - acceptLeftOut takes `filesLeftOut` entries as they were shown. `files_changed`: one is worse or used
//   somewhere more since; ask status again and show it.
//
// For the wiring: quitting, an update and a Windows shutdown must go through HostBackups.shutdown(), so
// that a running restore is stopped and waited for. controller.mayStillRun() alone does not see it.
//
// The ways out of each state:
// - warning no_folder, or updateRefused no_folder: chooseFolder.
// - warning recovery_key_unconfirmed: recoveryKey to show it, confirmRecoveryKey.
// - warning files_missing or files_unreadable, or updateRefused files_lost or files_unreadable: put the file
//   back, or close what holds it, and back up again; or acceptLeftOut, after which controller.retry updates.
// - warning files_missing_accepted: a reminder only. It goes when a backup finds the file again, or the
//   workspace no longer lists it.
// - warning files_repairable: nothing to do; the backups hold good copies, and a restore brings them back.
// - updateRefused folder_unreachable or disk_full: plug the drive in or make room, then controller.retry.
// - an unknown or missing backup reported by status problem or a warning: decide with those names.
// - problem state_lost or state_damaged: chooseFolder with replaceDamagedState.
// - restoreUnfinished: finishRestore, or restoreChoices and chooseRestore.
import path from 'node:path';
import type { Child } from '../token-ipc';
import { BackupClient } from './backup-client';
import type { AdminProgram } from './backup-dump';
import { parseRepoFile, unwrapBackupKey } from './backup-format';
import type { BackupInfo, VerifyResult } from './backup-read';
import { reasonOf, RunnerError, type ReasonCode } from './backup-reason';
import { savedStatus, type BackupStatus, type Progress, type RestorableStore, type RunRequest } from './backup-runner';
import { backupWarnings, BackupScheduler, type Warning } from './backup-schedule';
import { stateStore, type LeftOutFile, type ShownFile } from './backup-state';
import { HostError, type HostConfig, type HostErrorCode, type HostPaths, type SecretCipher } from './config';
import { HostControlError, HostController, type HostAccess, type HostHooks, type HostParts, type HostState } from './controller';
import { restoreWorkspace, type RestoreInput, type RestoreResult, type RestoreStep } from './restore';
import {
  chooseRestore, deleteSetAside, listSetAside, liveDatabaseRunning, putBack, readRecord, restoreChoices, type RestoreChoice, type SwitchOptions, type Workspace,
} from './restore-switch';
import { isEmptyHost } from './empty-database';
import { readPendingKey, removePendingKey, writePendingKey } from './pending-recovery-key';
import { isLastGroup, makeRecoveryKey, parseRecoveryKey, recoveryKeyGroups } from './recovery-key';

export interface HostBackupsOptions {
  parts: HostParts;
  /** Starts the backup process (backup-process.ts): a utility process in the app. */
  startProcess: () => Child;
  /** The bundled Node, and host-admin.mjs. */
  admin: AdminProgram;
  cipher: SecretCipher;
  log?: HostHooks['log'];
  now?: () => Date;
  isEmpty?: (databaseUrl: string, blobDir: string) => Promise<boolean>;
}

/** Why an update was refused: what has to be put right before the database may be changed. */
export type UpdateRefusal = 'no_folder' | 'folder_unreachable' | 'disk_full' | 'files_missing' | ReasonCode;

export type BackupActionCode =
  | ReasonCode
  | HostErrorCode
  | 'not_running'
  | 'recovery_key_needed'
  | 'recovery_key_typo'
  | 'wrong_recovery_key'
  | 'no_recovery_key'
  | 'wrong_group'
  | 'choose_folder_again'
  /** This computer is hosting, or another copy of the app is at work here. */
  | 'host_running';

export type BackupAction = { ok: true } | { ok: false; code: BackupActionCode };

/** A folder, said without its path. */
export interface FolderLabel {
  /** The last part of the folder the person chose; empty for a whole drive. */
  name: string;
  drive: string | null;
  network: boolean;
}

export interface HostBackupStatus {
  folder: FolderLabel | null;
  /** When the daily backup is made, HH:MM. */
  time: string;
  recoveryKey: 'none' | 'unconfirmed' | 'confirmed';
  running: boolean;
  progress: Progress | null;
  lastSuccess: string | null;
  lastError: ReasonCode | null;
  /**
   * Stored files with no good copy anywhere, with where each is used. Backups are made without them; a
   * backup before an update waits until each is accepted (`acceptLeftOut`).
   */
  filesLeftOut: LeftOutFile[];
  /** The record of the backups cannot be used (`state_lost`, `folder_mismatch` and so on), or host.json cannot be read. */
  problem: ReasonCode | HostErrorCode | null;
  updateRefused: UpdateRefusal | null;
  /** A restore was part way through its switch and could not be finished: hosting waits until it can. */
  restoreUnfinished: boolean;
  warnings: (Warning | 'no_folder' | 'recovery_key_unconfirmed')[];
}

export interface ChooseFolderOptions {
  /** The key the person wrote down, typed: needed to use another folder once the key is confirmed. */
  recoveryKey?: string;
  /** Make another one in place of it: older backups still need the old one. */
  newRecoveryKey?: boolean;
  /** The person asked to start again because the record of the backups cannot be read. */
  replaceDamagedState?: boolean;
}

const fail = (code: BackupActionCode): { ok: false; code: BackupActionCode } => ({ ok: false, code });

function codeOf(err: unknown): BackupActionCode {
  if (err instanceof HostError) return err.code;
  if (err instanceof HostControlError) return err.code === 'not_running' ? 'not_running' : err.code === 'shut_down' ? 'cancelled' : 'busy';
  return reasonOf(err).code;
}

export function folderLabel(repoDir: string): FolderLabel {
  const parent = path.dirname(repoDir);
  const drive = /^[A-Za-z]:/.exec(parent)?.[0].toUpperCase() ?? null;
  const network = parent.startsWith('\\\\');
  // A network folder at its share has the server and share for a root, which is not for the page.
  const name = parent === path.parse(parent).root ? '' : path.basename(parent);
  return { name, drive, network };
}

export type BackupList = { ok: true; backups: BackupInfo[] } | { ok: false; code: BackupActionCode };
export type BackupCheck = { ok: true; result: VerifyResult } | { ok: false; code: BackupActionCode };

export type Restorable = { ok: true; stores: RestorableStore[] } | { ok: false; code: BackupActionCode };

export class HostBackups {
  readonly controller: HostController;
  private readonly options: HostBackupsOptions;
  private readonly client: BackupClient;
  private readonly scheduler: BackupScheduler<object>;
  private readonly stateFile: string;
  private readonly now: () => Date;
  /** A folder or its key is being changed. */
  private changing = false;
  private progress: Progress | null = null;
  private refused: UpdateRefusal | null = null;
  private closed = false;
  private restoring: { abort: AbortController; done: Promise<unknown> } | null = null;
  /** A backup before an update is under way. */
  private updating = false;
  /** The checks asked for that have not ended. A check can be asked again, so what matters more stops it. */
  private readonly checks = new Set<AbortController>();

  constructor(options: HostBackupsOptions) {
    this.options = options;
    const { parts } = options;
    const { paths } = parts;
    this.now = options.now ?? (() => new Date());
    this.stateFile = path.join(paths.instance, 'backup-state.json');
    this.client = new BackupClient(options.startProcess, {
      paths: { dataDir: paths.root, stateFile: this.stateFile, blobDir: paths.blobs, staging: paths.staging },
      admin: options.admin,
    });
    this.controller = new HostController(parts, { beforeMigrate: (access) => this.beforeMigrate(access), log: options.log });
    this.controller.onChange((state) => {
      if (state.phase === 'running') this.refused = null;
    });
    this.scheduler = new BackupScheduler<object>({
      client: { backUp: () => this.backUpRunning('scheduled'), release: () => this.client.release() },
      status: async () => this.saved(await this.controller.config()),
      // Nothing while an update is under way: the server has not started again.
      request: async () => {
        if (this.changing || this.controller.state().phase !== 'running') return null;
        const config = await this.controller.config();
        return config?.backup.folder ? { time: config.backup.time } : null;
      },
      onProblem: (reason) => options.log?.('backup_failed', reason.code),
      now: this.now,
    });
  }

  private saved(config: HostConfig | null): Promise<BackupStatus> {
    return savedStatus(stateStore(this.stateFile), config?.backup.folder ?? undefined, this.client.backingUp);
  }

  /** For the start of the app. Starts no server. */
  async initialize(): Promise<HostState> {
    // A crash during a restore's switch can have left no workspace in place: before anything is read.
    // Nothing is made on a computer that was not restoring.
    if (await readRecord(this.options.parts.paths).then(Boolean, () => true)) await this.finishRestore();
    // Starts the backup process, which removes an unencrypted dump that a crash left.
    await this.client.status().catch((err) => this.options.log?.('backup_failed', reasonOf(err).code));
    const state = await this.controller.initialize();
    this.scheduler.start();
    return state;
  }

  /** Finishes, or clears away, what a restore was doing when the app ended. Starts nothing. */
  async finishRestore(): Promise<HostState> {
    return this.controller.finishRestore();
  }

  /** Workspaces that restores set aside, for the person to put back or delete. */
  setAside(): Promise<Workspace[]> {
    return listSetAside(this.options.parts.paths);
  }

  /** Hosts a set-aside workspace again and sets the current one aside. Hosting is stopped and stays so. */
  putBack(id: string): Promise<BackupAction> {
    return this.moveWorkspaces((paths, options) => putBack(paths, id, options));
  }

  /** Only on an explicit request that names it. */
  deleteSetAside(id: string): Promise<BackupAction> {
    return this.moveWorkspaces((paths) => deleteSetAside(paths, id), { stop: false });
  }

  /** What to choose between when the record of a restore cannot be read; otherwise empty. */
  restoreChoices(): Promise<RestoreChoice[]> {
    return restoreChoices(this.options.parts.paths);
  }

  chooseRestore(id: string): Promise<BackupAction> {
    return this.moveWorkspaces((paths, options) => chooseRestore(paths, id, options));
  }

  /** Under the instance lock, and for a move with nothing running. */
  private async moveWorkspaces(
    move: (paths: HostPaths, options: SwitchOptions) => Promise<void>,
    { stop = true }: { stop?: boolean } = {},
  ): Promise<BackupAction> {
    if (this.closed) return fail('cancelled');
    if (this.changing || (stop && this.client.backingUp)) return fail('busy');
    this.changing = true;
    const { parts, log } = this.options;
    let release: (() => void) | undefined;
    if (stop) this.cancelVerify();
    try {
      // Before the stop: a start that came after it would take the lock, and the move would run beside it.
      if (stop) release = this.controller.hold();
      // Also lets go of the lock that a set up or running host holds.
      if (stop) await this.controller.stop();
      // What the backup process still does would save the record of the workspace that leaves over the
      // record of the one that comes.
      if (stop) await this.client.close();
      const done = await this.controller.locked(async () => {
        if (stop && (await liveDatabaseRunning(parts))) return false;
        // Nothing here starts a database in a workspace it moves or deletes.
        await move(parts.paths, { stopStaging: async () => {} });
        return true;
      });
      release?.();
      // Why the workspace that left was refused an update says nothing about the one that came.
      if (stop && done) this.refused = null;
      if (stop) await this.controller.initialize();
      return done ? { ok: true } : fail('host_running');
    } catch (err) {
      log?.('restore_failed', codeOf(err));
      release?.();
      if (stop) await this.controller.initialize().catch(() => undefined);
      return fail(codeOf(err) === 'instance_locked' ? 'host_running' : codeOf(err));
    } finally {
      release?.();
      this.changing = false;
    }
  }

  /** When the computer wakes: a backup may be due. */
  wake(): Promise<void> {
    return this.scheduler.check();
  }

  private async request(access: HostAccess, kind: RunRequest['kind']): Promise<RunRequest> {
    const config = await this.controller.config();
    if (!config?.backup.folder) throw new RunnerError('not_set_up');
    const { secrets } = access;
    return {
      kind,
      backupKey: Buffer.from(secrets.backupKey, 'base64url'),
      databaseUrl: access.databaseUrl,
      pgBinDir: access.pgBinDir,
      // What a restore needs to be the same host: its key, and the port that invite links name.
      settings: {
        tlsPrivateKey: secrets.tlsPrivateKey,
        totpEncryptionKey: secrets.totpEncryptionKey,
        serverPort: String(config.port),
        displayName: config.displayName,
        createdAt: config.createdAt,
      },
      retention: { keepDaily: config.backup.keepDaily, keepWeekly: config.backup.keepWeekly },
      expectedFolder: config.backup.folder,
    };
  }

  private async make(request: RunRequest, signal: AbortSignal): Promise<void> {
    try {
      await this.client.backUp(request, { signal, onProgress: (progress) => (this.progress = progress) });
    } finally {
      this.progress = null;
    }
  }

  /** While the server runs: the controller cancels it, and waits for it, when hosting stops. */
  private async backUpRunning(kind: 'scheduled' | 'manual') {
    try {
      await this.controller.backUp(async (access) => this.make(await this.request(access, kind), access.signal));
    } catch (err) {
      // For the schedule, which tries again at its next look.
      if (err instanceof HostControlError) throw new RunnerError(err.code === 'busy' ? 'busy' : 'cancelled');
      throw err;
    }
  }

  async backUpNow(): Promise<BackupAction> {
    if (this.changing || this.client.backingUp) return fail('busy');
    try {
      await this.controller.backUp(async (access) => this.make(await this.request(access, 'manual'), access.signal));
      return { ok: true };
    } catch (err) {
      return fail(codeOf(err));
    } finally {
      this.client.release();
    }
  }

  /** The backups in the folder in use. */
  list(): Promise<BackupList> {
    return this.ask(async (key) => ({ ok: true, backups: await this.client.list(key) }));
  }

  /** Reads everything that every backup needs, which takes as long as that is large. */
  verify(): Promise<BackupCheck> {
    const abort = new AbortController();
    this.checks.add(abort);
    return this.ask<BackupCheck>(async (key) => ({ ok: true, result: await this.client.verify(key, { signal: abort.signal }) }))
      .finally(() => this.checks.delete(abort));
  }

  /** Stops the checks: they answer `cancelled`. */
  cancelVerify(): void {
    for (const check of this.checks) check.abort();
  }

  /** Only on an explicit request that names it. */
  remove(name: string): Promise<BackupAction> {
    return this.ask(async (key) => (await this.client.remove(key, name), { ok: true }));
  }

  /** The person accepts the folder as it is with these backups in it that are unknown, or gone. */
  decide(names: string[]): Promise<BackupAction> {
    return this.ask(async (key) => (await this.client.decide(key, names), { ok: true }));
  }

  private async ask<T>(work: (backupKey: Buffer) => Promise<T>): Promise<T | { ok: false; code: BackupActionCode }> {
    if (this.closed) return fail('cancelled');
    const busy = () => this.changing || this.updating || this.client.backingUp;
    if (busy()) return fail('busy');
    try {
      const key = await this.backupKey();
      // A workspace may have begun to move while the key was read.
      if (busy()) return fail('busy');
      return await work(key);
    } catch (err) {
      return fail(codeOf(err));
    } finally {
      this.client.release();
    }
  }

  /** The person says to go on without these files, named as `status` lists them. */
  async acceptLeftOut(shown: ShownFile[]): Promise<BackupAction> {
    if (this.closed) return fail('cancelled');
    if (this.changing || this.updating || this.client.backingUp) return fail('busy');
    try {
      const { leftOut } = await this.client.accept(shown.map(({ sha256, reason, uses }) => ({ sha256, reason, uses })));
      // An update that was refused for them may be tried again.
      const all = leftOut.every((file) => file.accepted);
      if (all && (this.refused === 'files_lost' || this.refused === 'files_unreadable')) this.refused = null;
      return { ok: true };
    } catch (err) {
      return fail(codeOf(err));
    } finally {
      this.client.release();
    }
  }

  /**
   * The controller's hook (plan 8, H4.4). The backup process reads a backup made before an update in
   * full, so one that resolves is one that can be restored.
   */
  private async beforeMigrate(access: HostAccess & { pending: number }): Promise<void> {
    this.refused = null;
    // An update does not wait for a check, and none is begun in front of its backup.
    this.updating = true;
    this.cancelVerify();
    try {
      const config = await this.controller.config();
      if (!config?.backup.folder) throw new RunnerError('not_set_up');
      await this.make(await this.request(access, 'before-update'), access.signal);
    } catch (err) {
      if (access.signal.aborted) throw err;
      // With nothing in it there is nothing to lose.
      if (await (this.options.isEmpty ?? isEmptyHost)(access.databaseUrl, access.blobDir)) return;
      const { code } = reasonOf(err);
      this.refused = code === 'not_set_up' ? 'no_folder' : code === 'missing' || code === 'share_sign_in' ? 'folder_unreachable' : code;
      this.options.log?.('update_refused', this.refused);
      throw err;
    } finally {
      this.updating = false;
      this.client.release();
    }
  }

  /** Whether this key opens the backups in use. `true` if there is no record of any to ask. */
  private async opensStore(recoveryKey: Buffer, backupKey: Buffer): Promise<boolean> {
    const state = await stateStore(this.stateFile).load().catch(() => null);
    if (!state?.repo) return true;
    try {
      return unwrapBackupKey(parseRepoFile(state.repo.repoFile), recoveryKey).equals(backupKey);
    } catch {
      return false;
    }
  }

  private async backupKey(): Promise<Buffer> {
    return Buffer.from((await this.options.parts.readSecrets()).backupKey, 'base64url');
  }

  /** `parent` comes from a dialog of the main process, never from the page. */
  async chooseFolder(parent: string, choices: ChooseFolderOptions = {}): Promise<BackupAction> {
    if (this.closed) return fail('cancelled');
    if (this.changing || this.client.backingUp) return fail('busy');
    this.changing = true;
    try {
      return await this.useFolder(parent, choices);
    } catch (err) {
      return fail(codeOf(err));
    } finally {
      this.changing = false;
      this.client.release();
    }
  }

  private async useFolder(parent: string, choices: ChooseFolderOptions): Promise<BackupAction> {
    const { parts, cipher } = this.options;
    const config = await this.controller.config();
    if (!config) return fail('not_set_up');
    const backupKey = await this.backupKey();
    let recoveryKey: Buffer;
    let typed = false;
    /** Made now to take the place of a confirmed one, which stays if the folder cannot be used. */
    let replacing = false;
    if (choices.recoveryKey !== undefined) {
      const parsed = parseRecoveryKey(choices.recoveryKey);
      if (!parsed.ok) return fail('recovery_key_typo');
      if (!(await this.opensStore(parsed.key, backupKey))) return fail('wrong_recovery_key');
      recoveryKey = parsed.key;
      typed = true;
    } else {
      const pending = choices.newRecoveryKey ? null : await readPendingKey(parts.paths, cipher);
      if (pending) recoveryKey = pending;
      else {
        const hadOne = config.backup.folder !== null || config.backup.recoveryKeyConfirmed;
        if (hadOne && !choices.newRecoveryKey) return fail('recovery_key_needed');
        replacing = config.backup.recoveryKeyConfirmed;
        recoveryKey = makeRecoveryKey();
        await writePendingKey(parts.paths, cipher, recoveryKey);
      }
    }

    let folder: string;
    try {
      const status = await this.client.setUp({
        parent,
        backupKey,
        recoveryKey,
        replaceDamagedState: choices.replaceDamagedState,
        expectedFolder: config.backup.folder ?? undefined,
      });
      folder = status.folder!;
    } catch (err) {
      if (replacing) await removePendingKey(parts.paths);
      throw err;
    }
    await this.controller.updateConfig((c) => ({ ...c, backup: { ...c.backup, folder, recoveryKeyConfirmed: typed } }));
    if (typed) await removePendingKey(parts.paths);
    return { ok: true };
  }

  /** What can be restored from a folder, with the key the person typed. Reads only. */
  async restorable(folder: string, recoveryKey: string): Promise<Restorable> {
    const parsed = parseRecoveryKey(recoveryKey);
    if (!parsed.ok) return fail('recovery_key_typo');
    if (this.closed) return fail('cancelled');
    if (this.changing || this.client.backingUp) return fail('busy');
    try {
      return { ok: true, ...(await this.client.restorable({ folder, recoveryKey: parsed.key })) };
    } catch (err) {
      return fail(codeOf(err));
    } finally {
      this.client.release();
    }
  }

  /**
   * Restores in place of what is here, which is set aside (restore.ts). Hosting is stopped first and
   * stays stopped. `cancelRestore` calls it off until the switch.
   */
  restore(input: RestoreInput, onProgress?: (step: RestoreStep) => void): Promise<RestoreResult> {
    if (this.closed) return Promise.resolve({ ok: false, code: 'cancelled' });
    if (this.changing) return Promise.resolve({ ok: false, code: 'busy' });
    this.changing = true;
    this.cancelVerify();
    const abort = new AbortController();
    const done = this.restoreStopped(input, abort.signal, onProgress).finally(() => {
      this.changing = false;
      this.restoring = null;
      this.client.release();
    });
    this.restoring = { abort, done };
    return done;
  }

  private async restoreStopped(input: RestoreInput, signal: AbortSignal, onProgress?: (step: RestoreStep) => void): Promise<RestoreResult> {
    const { parts, cipher, log } = this.options;
    // Before the stop, so that no start comes between it and the restore.
    const release = this.controller.hold();
    let result: RestoreResult;
    try {
      try {
        // Cancels a running backup and waits for it. A failed host, such as a damaged one, can be restored over.
        await this.controller.stop();
      } catch {
        return { ok: false, code: 'busy' };
      }
      result = await restoreWorkspace({ parts, client: this.client, cipher, log }, input, { signal, onProgress });
    } finally {
      release();
    }
    if (result.ok) this.refused = null;
    // What is on disk now, either way.
    await this.controller.initialize().catch((err) => log?.('restore_failed', codeOf(err)));
    return result;
  }

  cancelRestore(): void {
    this.restoring?.abort.abort();
  }

  /** The groups to show, joined with hyphens, or `null` once it has been confirmed. */
  async recoveryKey(): Promise<string | null> {
    const key = await readPendingKey(this.options.parts.paths, this.options.cipher);
    return key && recoveryKeyGroups(key).join('-');
  }

  async confirmRecoveryKey(lastGroup: string): Promise<BackupAction> {
    if (this.changing) return fail('busy');
    this.changing = true;
    try {
      const { parts, cipher } = this.options;
      const key = await readPendingKey(parts.paths, cipher);
      if (!key) return fail('no_recovery_key');
      if (!isLastGroup(key, lastGroup)) return fail('wrong_group');
      // A crash while the folder was being set up can have left backups locked with an earlier one.
      if (!(await this.opensStore(key, await this.backupKey()))) return fail('choose_folder_again');
      await this.controller.updateConfig((c) => ({ ...c, backup: { ...c.backup, recoveryKeyConfirmed: true } }));
      await removePendingKey(parts.paths);
      return { ok: true };
    } catch (err) {
      return fail(codeOf(err));
    } finally {
      this.changing = false;
    }
  }

  /** Always answers: the screen that offers a restore needs it most when the files are damaged. */
  async status(): Promise<HostBackupStatus> {
    let config: HostConfig | null = null;
    let saved: BackupStatus | null = null;
    let problem: ReasonCode | HostErrorCode | null = null;
    try {
      config = await this.controller.config();
      saved = await this.saved(config);
    } catch (err) {
      problem = err instanceof HostError ? err.code : reasonOf(err).code;
    }
    const folder = config?.backup.folder ?? null;
    const pending = await readPendingKey(this.options.parts.paths, this.options.cipher).then(Boolean, () => true);
    const recoveryKey = pending ? 'unconfirmed' : config?.backup.recoveryKeyConfirmed ? 'confirmed' : 'none';
    const warnings: HostBackupStatus['warnings'] = saved && folder ? backupWarnings(saved, this.now()) : [];
    if (config && !folder) warnings.push('no_folder');
    if (folder && recoveryKey !== 'confirmed') warnings.push('recovery_key_unconfirmed');
    return {
      folder: folder ? folderLabel(folder) : null,
      time: config?.backup.time ?? '12:30',
      recoveryKey,
      running: this.client.backingUp,
      progress: this.progress,
      lastSuccess: saved?.lastSuccess ?? null,
      lastError: saved?.lastError?.code ?? null,
      filesLeftOut: saved?.leftOut ?? [],
      problem,
      updateRefused: this.refused,
      restoreUnfinished: await this.options.parts.restoreUnfinished(),
      warnings,
    };
  }

  /** For quitting: a running backup is cancelled and waited for, then hosting stops. */
  async shutdown(): ReturnType<HostController['shutdown']> {
    this.closed = true;
    this.scheduler.stop();
    this.restoring?.abort.abort();
    await this.restoring?.done.catch(() => undefined);
    const state = await this.controller.shutdown();
    await this.client.close();
    return state;
  }
}
