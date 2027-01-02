// Runs hosting in the main process (plan 3.3): first setup, start, stop, restart after a crash and
// the state the screens and the tray show. No Electron imports: everything it uses is in `HostParts`
// (parts.ts has the real ones), so it runs under node --test.
//
// One transition runs at a time. A second request for the same one joins it, another is refused
// with `busy`, and stop() and shutdown() call off what is under way. State holds codes only; no
// error or log line holds a password, a key or a path.
import path from 'node:path';
import type { Clock } from './clock';
import { issueCertificate, needsReissue, spkiPin } from './certificate';
import { HostError, type HostConfig, type HostErrorCode, type HostPaths, type ProjectCreation, type HostSecrets, type InstanceLock } from './config';
import type { ComponentErrorCode, InstallProgress } from './component';
import { computerNameOk } from './limits';
import { DATABASE_USER } from './pgClient';
import { DATABASE_NAME, type StartOptions } from './postgres';
import type { AdminRequest, AdminResult, HostIdentity, HostTls, ServerFailureCode, ServerHandle } from './server';
import type { ServerCheck } from './serverProcess';

export interface Database {
  inspect(): Promise<'missing' | 'ready' | 'unknown'>;
  init(): Promise<void>;
  start(options?: StartOptions): Promise<unknown>;
  stop(): Promise<unknown>;
}

export interface HostParts {
  clock: Clock;
  paths: HostPaths;
  /** Taking it finishes, or clears away, what a restore was doing when the app ended. */
  lock(): Promise<InstanceLock>;
  /** A restore's switch is not finished: `instance` may be missing, the old workspace or the new one. */
  restoreUnfinished(): Promise<boolean>;
  /** Deleting everything was begun and is not finished: nothing is hosted or set up until it is. */
  removalUnfinished(): Promise<boolean>;
  readConfig(): Promise<HostConfig | null>;
  writeConfig(config: HostConfig): Promise<void>;
  /** host.json, a database or stored files. */
  instanceExists(): Promise<boolean>;
  /** Whether setup.json is there: setup was begun, and the server has never run. */
  setupPending(): Promise<boolean>;
  beginSetup(): Promise<void>;
  /** Rejects unless the record is gone. */
  endSetup(): Promise<void>;
  loadOrCreateSecrets(): Promise<HostSecrets>;
  /** An unfinished setup's database whose secrets are gone or cannot be read (config.ts). */
  databaseUnopenable(): Promise<boolean>;
  /** Renames such a database aside, never deleting it. */
  setAsideDatabase(): Promise<void>;
  readSecrets(): Promise<HostSecrets>;
  /** `unsupported_path` for a folder PostgreSQL cannot work in. Creates nothing. */
  checkFolders(): Promise<void>;
  /** The PostgreSQL build this app runs on. */
  build: string;
  /** Downloads it, or checks and repairs what is there. Returns its `bin`. */
  install(options: { full: boolean; signal: AbortSignal; onProgress: (progress: InstallProgress) => void }): Promise<string>;
  /** Its `bin` if it is installed and passes the check, without downloading anything. */
  installed(): Promise<string | null>;
  /** `at`: of a workspace other than the live one, as a restore builds. */
  database(binDir: string, password: string, port: number, at?: HostPaths): Database;
  readDatabasePort(): Promise<number | null>;
  writeDatabasePort(port: number): Promise<void>;
  chooseDatabasePort(): Promise<number>;
  serverPortFree(port: number): Promise<boolean>;
  /** Development only: where the search for a server port starts, instead of SERVER_PORT. */
  firstServerPort?: number;
  /** The number on the first line of postmaster.pid, `null` only if there is none, and whether a process still has it. */
  postmasterPid(): Promise<number | null>;
  processAlive(pid: number): boolean;
  /** Whether that process is the server that wrote the file (serverProcess.ts). */
  checkPostmaster(pid: number): Promise<ServerCheck>;
  startServer(binDir: string, settings: Record<string, string>, tls: HostTls, identity?: HostIdentity, projectCreation?: ProjectCreation): Promise<ServerHandle>;
  runAdmin(binDir: string, request: AdminRequest, options: { signal: AbortSignal; timeoutMs: number }): Promise<AdminResult>;
  /** Signs nothing in: asks `/readyz` of the server that has this certificate. Rejects unless it says ready. */
  probe(port: number, certificate: string, signal: AbortSignal): Promise<void>;
  /**
   * `candidates` as addresses.ts gives them; `listen` once the firewall allows it (plan 4.8).
   * `reachable`: give the addresses out without listening (development only).
   */
  network(starting?: boolean): Promise<{ candidates: string[]; listen: boolean; reachable?: boolean }>;
}

export type HostFailureCode =
  | HostErrorCode
  | ComponentErrorCode
  | Exclude<ServerFailureCode, 'port_in_use'>
  /** The server's own port; `port_in_use` is the database's. */
  | 'server_port_in_use'
  | 'no_free_port'
  | 'server_exited'
  | 'server_timeout'
  | 'server_unreachable'
  | 'database_stopped'
  | 'identity_mismatch'
  | 'update_backup_failed'
  /** Nothing is hosted or set up until a restore's switch is finished. */
  | 'restore_unfinished'
  | 'admin_failed'
  | 'unexpected';

export type HostPhase = 'not-set-up' | 'downloading' | 'setting-up' | 'stopped' | 'starting' | 'updating' | 'running' | 'backing-up' | 'stopping' | 'failed';

export interface HostState {
  phase: HostPhase;
  /** `downloading`. */
  progress?: InstallProgress;
  /** `recovering`: after an unexpected stop. `waiting`: before trying again after a crash. */
  step?: 'installing' | 'database' | 'account' | 'checking' | 'server' | 'recovering' | 'waiting';
  /** `running` and `backing-up`. */
  people?: number;
  connections?: number;
  /** Another device is connected. */
  elsewhere?: true;
  port?: number;
  /** `failed`. */
  failure?: { code: HostFailureCode; canRetry: boolean };
}

export class HostControlError extends Error {
  /** `not_saved`: host.json could not be written. `not_applied`: it was, and the running server did not take the change. */
  readonly code: 'busy' | 'already_set_up' | 'not_set_up' | 'not_running' | 'invalid_input' | 'shut_down' | 'not_saved' | 'not_applied';
  constructor(code: HostControlError['code']) {
    super(code);
    this.name = 'HostControlError';
    this.code = code;
  }
}

class Failure extends Error {
  readonly code: HostFailureCode;
  constructor(code: HostFailureCode) {
    super(code);
    this.code = code;
  }
}

/** Making accounts and restoring are not for code that works on a running or migrating database. */
export type HostAccessRequest = Extract<AdminRequest, { task: 'backup' | 'verify' | 'migrationStatus' }>;
const ACCESS_TASKS: ReadonlySet<string> = new Set<HostAccessRequest['task']>(['backup', 'verify', 'migrationStatus']);

export type AccountRequest =
  | { task: 'listAccounts' }
  | { task: 'resetPassword'; email: string; password: string }
  | { task: 'addAdmin'; email: string; name: string; password: string };

/** What a backup, or anything else done to the running database, is given. Holds secrets: never log it. */
export interface HostAccess {
  databaseUrl: string;
  blobDir: string;
  pgBinDir: string;
  hostId: string;
  secrets: HostSecrets;
  signal: AbortSignal;
  runAdmin(request: HostAccessRequest, timeoutMs: number): Promise<AdminResult>;
}

export interface HostHooks {
  /**
   * Called when the database needs migrating, before anything is changed: the server has not
   * listened. It is migrated only if this resolves, so this is where the backup goes (H4.4). It must end when `access.signal` aborts, which stop() and
   * shutdown() do: they wait for it.
   */
  beforeMigrate(access: HostAccess & { pending: number }): Promise<void>;
  /** A code and nothing else. */
  log?: (event: string, code?: string) => void;
}

export interface SetUpInput {
  displayName: string;
  name: string;
  email: string;
  password: string;
}

/** Waits before the first, second and third try after a crash; one more failure in the window gives up. */
export const RESTART_DELAYS_MS = [1000, 5000, 15_000];
export const RESTART_WINDOW_MS = 10 * 60_000;
export const SERVER_PORT = 47321;
const SERVER_PORTS_TRIED = 21;
/** Another process holding the migration lock keeps a start waiting in silence. */
const START_LIMIT_MS = 2 * 60_000;
const MIGRATE_LIMIT_MS = 10 * 60_000;
const ADMIN_LIMIT_MS = 5 * 60_000;
const DATABASE_WATCH_MS = 1000;
const STATUS_EVERY_MS = 5000;
const ADDRESSES_EVERY_MS = 60_000;

/** Trying again would only find the same. */
const NO_RESTART = new Set<HostFailureCode>([
  'instance_exists', 'server_port_in_use', 'newer_database', 'config', 'database_sign_in_refused', 'identity_mismatch', 'update_backup_failed',
  'config_damaged', 'config_unknown_version', 'secrets_missing', 'secrets_damaged', 'secrets_unknown_version', 'secrets_undecryptable',
  'encryption_unavailable', 'unsupported_path', 'instance_locked', 'version_mismatch', 'pgdata_unknown', 'not_initialized', 'restore_unfinished',
]);
/**
 * Not even by hand, without something changing outside this app. `pgdata_unknown` and
 * `pgdata_exists` are left out: a file that could not be looked at once, or two copies of a start,
 * can give them, and trying again then helps.
 */
const NO_RETRY = new Set<HostFailureCode>([
  'instance_exists', 'config_unknown_version', 'secrets_unknown_version', 'newer_database', 'unsupported_path', 'path_too_long',
  'config_damaged', 'secrets_missing', 'secrets_damaged', 'secrets_undecryptable', 'version_mismatch', 'not_our_database',
  'not_initialized', 'identity_mismatch',
]);

const codeOf = (err: unknown): HostFailureCode =>
  err instanceof Failure || err instanceof HostError ? err.code : (err as Error | null)?.name === 'ComponentError' ? (err as { code: ComponentErrorCode }).code : 'unexpected';

interface Operation {
  kind: 'setup' | 'start' | 'restart' | 'stop';
  abort: AbortController;
  done: Promise<HostState>;
}

interface Running {
  server: ServerHandle;
  binDir: string;
  secrets: HostSecrets;
  config: HostConfig;
  tls: HostTls;
  /** Whether other computers are told where this one is: as at the start, like what it listens on. */
  reachable: boolean;
  /** Ends the watches. */
  watch: AbortController;
}

export class HostController {
  private readonly parts: HostParts;
  private readonly hooks: HostHooks;
  private current: HostState = { phase: 'not-set-up' };
  private readonly listeners = new Set<(state: HostState) => void>();
  private operation: Operation | null = null;
  private lock: InstanceLock | null = null;
  private database: Database | null = null;
  private server: ServerHandle | null = null;
  private running: Running | null = null;
  private backup: { abort: AbortController; done: Promise<unknown> } | null = null;
  private failures: number[] = [];
  /** Set by any failure: the next install check reads every file (plan 4.6). */
  private fullCheck = false;
  private closed = false;
  private held = 0;
  private writing: Promise<unknown> = Promise.resolve();
  /** As host.json last had it. */
  private creation: ProjectCreation | undefined;
  /** What the server was started with or has since said it took, and whether it then missed a change. */
  private serverCreation: ProjectCreation | undefined;
  private creationMissed = false;
  /** Counts the changes made here, so that a read begun before one does not undo it. */
  private creationChanges = 0;

  constructor(parts: HostParts, hooks: HostHooks) {
    this.parts = parts;
    this.hooks = hooks;
  }

  state(): HostState {
    return this.current;
  }

  onChange(listener: (state: HostState) => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  private set(state: HostState): void {
    this.current = state;
    for (const listener of this.listeners) {
      // A screen that fails to draw must not stop the server.
      try {
        listener(state);
      } catch {
        this.hooks.log?.('listener_failed');
      }
    }
  }

  private fail(code: HostFailureCode): void {
    this.fullCheck = true;
    this.hooks.log?.('failed', code);
    this.set({ phase: 'failed', failure: { code, canRetry: !NO_RETRY.has(code) } });
  }

  private begin(kind: Operation['kind'], work: (signal: AbortSignal) => Promise<void>): Promise<HostState> {
    const abort = new AbortController();
    const operation = { kind, abort } as Operation;
    this.operation = operation;
    // A turn later, so that `operation` is complete before anything looks at it.
    operation.done = Promise.resolve()
      .then(() => work(abort.signal))
      .then(
        () => this.finished(operation),
        (err: unknown) => {
          this.finished(operation);
          throw err;
        },
      );
    return operation.done;
  }

  private finished(operation: Operation): HostState {
    if (this.operation === operation) {
      this.operation = null;
      // Only now, so that a server that has already gone is not missed.
      if (this.current.phase === 'running') this.watch();
    }
    return this.current;
  }

  /**
   * Finishes a restore's switch that was cut off, by taking the lock afresh. Throws `restore_unfinished`
   * while it cannot be. The lock is kept, for the caller's own work.
   */
  private async finishLeft(): Promise<void> {
    if (!(await this.leftUnfinished())) return;
    await this.lock?.release();
    this.lock = null;
    await this.takeLock().catch((err) => this.hooks.log?.('restore_left', codeOf(err)));
    const left = await this.leftUnfinished();
    if (left) throw new Failure(left);
  }

  /** A removal comes first: it takes the record of a restore with it. */
  private async leftUnfinished(): Promise<'removal_unfinished' | 'restore_unfinished' | null> {
    if (await this.parts.removalUnfinished()) return 'removal_unfinished';
    return (await this.parts.restoreUnfinished()) ? 'restore_unfinished' : null;
  }

  /**
   * For work on folders beside the live workspace: under the lock this app holds, or one taken for it.
   * While one is taken for it, hosting is held: a start would find the lock gone.
   */
  async locked<T>(work: () => Promise<T>): Promise<T> {
    // What host.json is still being told goes to the workspace that is there now.
    if (this.lock) return this.writing.then(work);
    if (this.operation) throw new HostControlError('busy');
    const release = this.hold();
    try {
      await this.writing;
      const lock = await this.parts.lock();
      try {
        return await work();
      } finally {
        await lock.release();
      }
    } finally {
      release();
    }
  }

  /** Only finishes what a restore was doing, and reads what is there now. Starts nothing. */
  async finishRestore(): Promise<HostState> {
    this.refuseIfClosed();
    this.refuseIfHeld();
    if (this.operation || this.running) throw new HostControlError('busy');
    return this.begin('stop', async () => {
      try {
        // Taking the lock does it.
        await this.lock?.release();
        this.lock = null;
        await this.takeLock();
        await this.lock!.release();
        this.lock = null;
        this.set({ phase: await this.phaseOnDisk() });
      } catch (err) {
        this.hooks.log?.('restore_left', codeOf(err));
        await this.lock?.release();
        this.lock = null;
        this.fail((await this.leftUnfinished()) ?? codeOf(err));
      }
    });
  }

  private refuseIfClosed(): void {
    if (this.closed) throw new HostControlError('shut_down');
  }

  private refuseIfHeld(): void {
    if (this.held > 0) throw new HostControlError('busy');
  }

  /** Whether a start would be taken now as a piece of work of its own: nothing is under way or held. */
  idle(): boolean {
    return this.held === 0 && !this.operation;
  }

  /** While the files are being replaced: nothing may start hosting or change its settings. */
  hold(): () => void {
    this.held++;
    let released = false;
    return () => {
      if (!released) this.held--;
      released = true;
    };
  }

  /** For the start of the app: reads what is there and starts nothing. */
  async initialize(): Promise<HostState> {
    this.refuseIfClosed();
    if (this.operation || this.running) return this.current;
    const before = this.current;
    // Whatever began or happened while the files were read knows more than they did.
    const late = () => this.operation !== null || this.running !== null || this.current !== before;
    try {
      const phase = await this.phaseOnDisk();
      if (!late()) this.set({ phase });
    } catch (err) {
      if (!late()) this.fail(codeOf(err));
    }
    return this.current;
  }

  /** A database or stored files that neither host.json nor an unfinished setup accounts for. */
  private async orphaned(): Promise<boolean> {
    return !(await this.parts.setupPending()) && (await this.parts.instanceExists());
  }

  /** What the files say when nothing is running. Throws `instance_exists` for a lost host.json. */
  private async phaseOnDisk(): Promise<'stopped' | 'not-set-up'> {
    const left = await this.leftUnfinished();
    if (left) throw new Failure(left);
    if (await this.readSaved()) return 'stopped';
    if (await this.orphaned()) throw new Failure('instance_exists');
    return 'not-set-up';
  }

  async config(): Promise<HostConfig | null> {
    return this.parts.readConfig();
  }

  /** Who may create projects; undefined before there is a host.json. */
  projectCreation(): ProjectCreation | undefined {
    return this.creation;
  }

  /** What the running server still does, when that is not the saved choice. */
  activeProjectCreation(): ProjectCreation | undefined {
    return this.running && this.creationMissed && this.serverCreation !== this.creation ? this.serverCreation : undefined;
  }

  private async readSaved(): Promise<HostConfig | null> {
    const changes = this.creationChanges;
    const config = await this.parts.readConfig();
    if (config && changes === this.creationChanges) this.creation = config.projectCreation;
    return config;
  }

  private async tellServer(server: ServerHandle, value: ProjectCreation): Promise<boolean> {
    const taken = await server.setProjectCreation(value);
    if (this.server !== server) return true;
    if (taken) this.serverCreation = value;
    else this.creationMissed = true;
    this.set(this.current);
    // One that is stopping has no need of it: the next start reads it.
    return taken || this.operation?.kind === 'stop';
  }

  /** Saved first, then told to a running server, which takes it at once. */
  async setProjectCreation(value: ProjectCreation): Promise<HostState> {
    this.refuseIfClosed();
    try {
      await this.updateConfig((config) => ({ ...config, projectCreation: value }));
    } catch (err) {
      if (err instanceof HostControlError) throw err;
      this.hooks.log?.('project_creation_not_saved', codeOf(err));
      throw new HostControlError('not_saved');
    }
    this.creation = value;
    this.creationChanges++;
    this.set(this.current);
    // One still starting is told too: it may have been given the choice before.
    if (this.server && this.operation?.kind !== 'stop' && !(await this.tellServer(this.server, value))) throw new HostControlError('not_applied');
    return this.current;
  }

  /** The one way to change host.json, so that two changes never lose one another. */
  updateConfig(change: (config: HostConfig) => HostConfig): Promise<HostConfig> {
    if (this.held > 0) return Promise.reject(new HostControlError('busy'));
    const next = this.writing.then(async () => {
      // Part way through a restore's switch, the workspace at this path is about to be another one.
      // Nor into a workspace that is being deleted.
      if (await this.leftUnfinished()) throw new HostControlError('busy');
      const config = await this.parts.readConfig();
      if (!config) throw new HostControlError('not_set_up');
      const changed = change(config);
      await this.parts.writeConfig(changed);
      return changed;
    });
    this.writing = next.catch(() => undefined);
    return next;
  }

  /**
   * First setup, safe to repeat after a crash or a failure at any step. Ends `stopped`. A failure is
   * the returned state, not a rejection. A later try's name, address and password are the ones that
   * stand.
   */
  async setUp(input: SetUpInput): Promise<HostState> {
    this.refuseIfClosed();
    this.refuseIfHeld();
    if (this.operation) throw new HostControlError('busy');
    const text = (v: string) => v.trim().length > 0 && v.length <= 1000 && !/[\u0000-\u001f]/.test(v);
    if (!computerNameOk(input.displayName) || !text(input.name) || !input.email.includes('@') || input.password.length < 8) {
      throw new HostControlError('invalid_input');
    }
    if (this.running || this.current.phase === 'stopped') throw new HostControlError('already_set_up');
    return this.begin('setup', async (signal) => {
      // Looked at before anything is touched: an existing host is never set up again.
      try {
        await this.finishLeft();
        if (await this.parts.readConfig()) {
          if (this.current.phase !== 'stopped') this.set({ phase: 'stopped' });
          throw new HostControlError('already_set_up');
        }
        this.set({ phase: 'setting-up', step: 'installing' });
        await this.setUpSteps(input, signal);
        await this.tearDown();
        this.set({ phase: 'stopped' });
      } catch (err) {
        if (err instanceof HostControlError) {
          // Found once the lock was held: it goes again.
          await this.tearDown();
          this.set({ phase: 'stopped' });
          throw err;
        }
        await this.abandon(err, signal);
      }
    });
  }

  /** Stops what a setup left of a database nobody can open any more, and puts it aside. */
  private async setAsideDatabase(signal: AbortSignal): Promise<void> {
    const binDir = await this.install(signal);
    const port = await this.parts.readDatabasePort().catch(() => null);
    let failure: { error: unknown } | undefined;
    // Without its password, the process alone proves the server ours.
    if (port) await this.parts.database(binDir, '', port).stop().catch((error: unknown) => (failure = { error }));
    signal.throwIfAborted();
    if (await this.maybeRunning()) throw failure ? failure.error : new HostError('stop_failed');
    await this.parts.setAsideDatabase();
    signal.throwIfAborted();
  }

  private async setUpSteps(input: SetUpInput, signal: AbortSignal): Promise<void> {
    const { parts } = this;
    const step = async <T>(work: () => Promise<T>): Promise<T> => {
      signal.throwIfAborted();
      const result = await work();
      signal.throwIfAborted();
      return result;
    };
    await step(() => this.takeLock());
    // Again: another copy of the app can have finished a setup while this one waited for the lock.
    if (await step(() => parts.readConfig())) throw new HostControlError('already_set_up');
    // Before anything is made: what no record accounts for is never set up again.
    if (await step(() => this.orphaned())) throw new Failure('instance_exists');
    await step(() => parts.checkFolders());
    await step(() => parts.beginSetup());
    if (await step(() => parts.databaseUnopenable())) await this.setAsideDatabase(signal);
    const secrets = await step(() => parts.loadOrCreateSecrets());
    const binDir = await this.install(signal);
    this.set({ phase: 'setting-up', step: 'database' });
    const existing = await step(() => parts.readDatabasePort());
    const port = existing ?? (await step(() => parts.chooseDatabasePort()));
    this.database = parts.database(binDir, secrets.postgresPassword, port);
    if ((await step(() => this.database!.inspect())) !== 'ready') await step(() => this.database!.init());
    const databasePort = await this.startDatabase(binDir, secrets.postgresPassword, port, signal);

    this.set({ phase: 'setting-up', step: 'account' });
    const { email, name, password } = input;
    const databaseUrl = this.databaseUrl(secrets, databasePort);
    // The record is there and host.json is not, so the server has never run.
    const made = await step(() =>
      parts.runAdmin(binDir, { task: 'createAdmin', databaseUrl, email, name, password, setupUnfinished: true }, { signal, timeoutMs: ADMIN_LIMIT_MS }),
    );
    if (!made.ok) {
      // Someone's database after all: trying again would only be refused again.
      if (made.error.code === 'account_in_use') throw new Failure('instance_exists');
      throw new Failure(made.error.code === 'database_sign_in_refused' ? 'database_sign_in_refused' : 'admin_failed');
    }

    let serverPort: number | undefined;
    const first = parts.firstServerPort ?? SERVER_PORT;
    for (let candidate = first; candidate < first + SERVER_PORTS_TRIED && serverPort === undefined; candidate++) {
      if (await step(() => parts.serverPortFree(candidate))) serverPort = candidate;
    }
    if (serverPort === undefined) throw new Failure('no_free_port');
    const { certificate } = await this.certificate(secrets);
    // Last: a host.json means setup is finished.
    await step(() =>
      parts.writeConfig({
        version: 1,
        projectCreation: 'admins',
        hostId: spkiPin(certificate),
        displayName: input.displayName.trim(),
        createdAt: new Date(parts.clock.now()).toISOString(),
        port: serverPort,
        postgres: { build: parts.build, port: databasePort },
        startWithWindows: false,
        keepAwake: true,
        backup: { folder: null, time: '12:30', keepDaily: 7, keepWeekly: 4, lastSuccess: null, lastError: null, recoveryKeyConfirmed: false },
      }),
    );
    this.creation = 'admins';
    // Setup has finished whether or not this works; the next start tries again before the server runs.
    await step(() => parts.endSetup().catch((err: unknown) => this.hooks.log?.('setup_record_left', codeOf(err))));
  }

  async start(): Promise<HostState> {
    this.refuseIfClosed();
    this.refuseIfHeld();
    const { operation } = this;
    if (operation) {
      if (operation.kind === 'start' || operation.kind === 'restart') return operation.done;
      throw new HostControlError('busy');
    }
    if (this.running) return this.current;
    this.failures = [];
    return this.begin('start', async (signal) => {
      try {
        await this.bringUp(signal);
      } catch (err) {
        if (err instanceof HostControlError) {
          await this.tearDown().catch(() => undefined);
          this.set({ phase: 'not-set-up' });
          throw err;
        }
        await this.abandon(err, signal);
      }
    });
  }

  /** "Try again": the package is read in full before it starts. */
  async retry(): Promise<HostState> {
    this.fullCheck = true;
    return this.start();
  }

  /** Ends a failed or called-off setup or start, leaving no process where that can be done. */
  private async abandon(err: unknown, signal: AbortSignal): Promise<void> {
    // Called off: stop() does the rest.
    if (signal.aborted) return;
    const code = codeOf(err);
    await this.tearDown().catch((stopping: unknown) => this.hooks.log?.('stop_failed', codeOf(stopping)));
    this.fail(code);
  }

  private async takeLock(): Promise<void> {
    this.lock ??= await this.parts.lock();
  }

  private async install(signal: AbortSignal): Promise<string> {
    const binDir = await this.parts.install({
      full: this.fullCheck,
      signal,
      onProgress: (progress) => {
        if (!signal.aborted && progress.phase === 'download') this.set({ phase: 'downloading', progress });
      },
    });
    signal.throwIfAborted();
    this.fullCheck = false;
    return binDir;
  }

  private databaseUrl(secrets: HostSecrets, port: number): string {
    return `postgres://${DATABASE_USER}:${encodeURIComponent(secrets.postgresPassword)}@127.0.0.1:${port}/${DATABASE_NAME}`;
  }

  /** Starts `this.database`, on another port if something else now has its own (plan 4.5). */
  private async startDatabase(binDir: string, password: string, port: number, signal: AbortSignal): Promise<number> {
    const options: StartOptions = { signal, onRecovering: () => this.set({ ...this.current, step: 'recovering' }) };
    try {
      await this.database!.start(options);
    } catch (err) {
      if (codeOf(err) !== 'port_in_use') throw err;
      signal.throwIfAborted();
      await this.database!.stop();
      port = await this.parts.chooseDatabasePort();
      await this.parts.writeDatabasePort(port);
      this.database = this.parts.database(binDir, password, port);
      await this.database.start(options);
    }
    signal.throwIfAborted();
    return port;
  }

  private async certificate(secrets: HostSecrets, starting = false): Promise<{ certificate: string; candidates: string[]; listen: boolean; reachable: boolean }> {
    const { candidates, listen, reachable = listen } = await this.parts.network(starting);
    const { names, addresses } = certificateHosts(candidates);
    return { certificate: issueCertificate({ privateKey: secrets.tlsPrivateKey, names, addresses, now: new Date(this.parts.clock.now()) }), candidates, listen, reachable };
  }

  /** Everything from the lock to `running` (plan 3.3, "Starting"). */
  private async bringUp(signal: AbortSignal): Promise<void> {
    const { parts } = this;
    const check = () => signal.throwIfAborted();
    await this.finishLeft();
    check();
    let config = await this.readSaved();
    if (!config) {
      if (await this.orphaned()) throw new Failure('instance_exists');
      throw new HostControlError('not_set_up');
    }
    check();
    this.set({ phase: 'starting' });
    await this.takeLock();
    check();
    const secrets = await parts.readSecrets();
    check();
    this.set({ phase: 'starting', step: 'installing' });
    const binDir = await this.install(signal);
    this.set({ phase: 'starting', step: 'database' });
    const current = await parts.readDatabasePort();
    check();
    if (current === null) throw new Failure('not_initialized');
    this.database = parts.database(binDir, secrets.postgresPassword, current);
    const port = await this.startDatabase(binDir, secrets.postgresPassword, current, signal);
    // redcolumn.conf is the truth; a crash between the two writes is mended here.
    if (port !== config.postgres.port || parts.build !== config.postgres.build) {
      config = await this.updateConfig((c) => ({ ...c, postgres: { build: parts.build, port } }));
      check();
    }

    this.set({ phase: 'starting', step: 'checking' });
    // A crash can have left it after host.json was written. The server never runs beside it.
    await parts.endSetup();
    check();
    const { certificate, candidates, listen, reachable } = await this.certificate(secrets, true);
    check();
    if (spkiPin(certificate) !== config.hostId) throw new Failure('identity_mismatch');
    const tls: HostTls = { key: secrets.tlsPrivateKey, cert: certificate };
    const settings = {
      DATABASE_URL: this.databaseUrl(secrets, port),
      HOST: listen ? '0.0.0.0' : '127.0.0.1',
      PORT: String(config.port),
      BLOB_DIR: parts.paths.blobs,
      COOKIE_SECURE: 'true',
      TRUST_PROXY: 'false',
      TOTP_ENCRYPTION_KEY: secrets.totpEncryptionKey,
      PUBLIC_ORIGIN: `https://${candidates[0] ?? '127.0.0.1'}:${config.port}`,
      AUTO_MIGRATE: 'false',
      DESKTOP_DIRECT_AUTH: 'true',
    };
    const identity = reachable ? identityOf(config, candidates) : undefined;
    let server = await this.listen(binDir, settings, tls, START_LIMIT_MS, signal, identity);
    if (typeof server === 'number') {
      this.set({ phase: 'updating' });
      const access = this.access(binDir, secrets, config, port, signal);
      try {
        await this.hooks.beforeMigrate({ ...access, pending: server });
      } catch {
        check();
        throw new Failure('update_backup_failed');
      }
      check();
      server = await this.listen(binDir, { ...settings, AUTO_MIGRATE: 'true' }, tls, MIGRATE_LIMIT_MS, signal, identity);
      if (typeof server === 'number') throw new Failure('unknown');
    }
    try {
      await parts.probe(config.port, tls.cert, signal);
    } catch {
      check();
      throw new Failure('server_unreachable');
    }
    check();
    this.running = { server, binDir, secrets, config, tls, reachable, watch: new AbortController() };
    this.set({ phase: 'running', port: config.port, people: 0, connections: 0 });
  }

  /** The listening server, or the number of migrations it waits for. */
  private async listen(binDir: string, settings: Record<string, string>, tls: HostTls, limit: number, signal: AbortSignal, identity?: HostIdentity): Promise<ServerHandle | number> {
    signal.throwIfAborted();
    const given = this.creation;
    const server = await this.parts.startServer(binDir, settings, tls, identity, given);
    // Kept at once, so that whatever happens next it is stopped.
    this.server = server;
    void server.checked?.then(() => {
      const { phase } = this.current;
      // An update stays one, which quitting waits for, while its server starts.
      if (!signal.aborted && this.server === server && (phase === 'starting' || phase === 'updating')) this.set({ phase, step: 'server' });
    });
    this.serverCreation = given;
    this.creationMissed = false;
    // Changed while the process was being started. Not waited for: it answers when it can.
    if (this.creation && this.creation !== given) void this.tellServer(server, this.creation);
    signal.throwIfAborted();
    const waited = new AbortController();
    const waiting = AbortSignal.any([signal, waited.signal]);
    const outcome = await Promise.race([server.ready, this.parts.clock.sleep(limit, waiting).then(() => null)]);
    waited.abort();
    signal.throwIfAborted();
    if (outcome) return server;
    if (outcome === null) throw new Failure('server_timeout');
    const end = await server.ended;
    this.server = null;
    if (end.kind === 'migrations-pending') return end.count;
    if (end.kind === 'failed') throw new Failure(end.code === 'port_in_use' ? 'server_port_in_use' : end.code);
    throw new Failure('server_exited');
  }

  /** Watches a running host: the server ending, PostgreSQL ending, the people and the addresses. */
  private watch(): void {
    const running = this.running;
    if (!running || running.watch.signal.aborted) return;
    const { parts } = this;
    const { signal } = running.watch;
    const live = () => !signal.aborted && this.running === running;
    void running.server.ended.then((end) => {
      if (!live()) return;
      // A failed server ends by itself; this is how it says why.
      const code = end.kind === 'failed' ? (end.code === 'port_in_use' ? 'server_port_in_use' : end.code) : 'server_exited';
      this.crashed(code, code === 'database');
    });
    const every = async (ms: number, work: () => Promise<void>) => {
      for (;;) {
        await parts.clock.sleep(ms, signal);
        if (!live()) return;
        await work().catch((err: unknown) => this.hooks.log?.('watch_failed', codeOf(err)));
      }
    };
    void (async () => {
      const pid = await parts.postmasterPid().catch(() => null);
      if (pid === null || !live()) return;
      // As soon as it ends, the server goes: another program could take the port (plan 3.3).
      await every(DATABASE_WATCH_MS, async () => {
        if (!parts.processAlive(pid)) this.crashed('database_stopped', true);
      });
    })();
    void every(STATUS_EVERY_MS, async () => {
      const status = await running.server.status();
      if (!status || !live()) return;
      const { elsewhere, ...before } = this.current;
      if (status.people !== before.people || status.connections !== before.connections || status.elsewhere !== elsewhere) this.set({ ...before, ...status });
    });
    void every(ADDRESSES_EVERY_MS, () => this.refreshAddresses());
  }

  /** Whether the running server says where it is to other computers. */
  reachable(): boolean {
    return this.running?.reachable ?? false;
  }

  /** Reissues the certificate, without a restart, when the addresses change or it nears its end. */
  async refreshAddresses(): Promise<void> {
    const running = this.running;
    if (!running) return;
    const { candidates } = await this.parts.network();
    const { names, addresses } = certificateHosts(candidates);
    // Before the return below, which is about the certificate only.
    if (this.running === running && running.reachable) running.server.setIdentity(identityOf(running.config, candidates));
    if (this.running !== running || !needsReissue(running.tls.cert, running.config.hostId, names, addresses, new Date(this.parts.clock.now()))) return;
    const { certificate } = await this.certificate(running.secrets);
    if (this.running !== running) return;
    running.tls = { key: running.tls.key, cert: certificate };
    running.server.setTls(running.tls);
    this.hooks.log?.('certificate_reissued');
  }

  private crashed(code: HostFailureCode, databaseLost: boolean): void {
    if (this.closed || this.operation || !this.running) return;
    this.running.watch.abort();
    this.running = null;
    this.fullCheck = true;
    this.hooks.log?.('crashed', code);
    this.backup?.abort.abort();
    void this.begin('restart', (signal) => this.restart(code, databaseLost, signal));
  }

  /** Tries again after 1, 5 and 15 seconds; three failed tries within ten minutes are enough. */
  private async restart(code: HostFailureCode, databaseLost: boolean, signal: AbortSignal): Promise<void> {
    const { clock } = this.parts;
    for (;;) {
      this.failures = this.failures.filter((at) => clock.now() - at < RESTART_WINDOW_MS);
      this.failures.push(clock.now());
      const delay = RESTART_DELAYS_MS[this.failures.length - 1];
      const giveUp = NO_RESTART.has(code) || delay === undefined;
      if (!giveUp) this.set({ phase: 'starting', step: 'waiting' });
      try {
        // First: with PostgreSQL gone, another program could take its port while a backup ends.
        await this.stopServer();
        await this.backup?.done.catch(() => undefined);
        // A database that was lost, or a start that failed, is stopped too: start() takes over a good one.
        if (databaseLost || giveUp) await this.tearDown();
      } catch (err) {
        this.hooks.log?.('stop_failed', codeOf(err));
      }
      if (signal.aborted) return;
      if (giveUp) return this.fail(code);
      await clock.sleep(delay, signal);
      if (signal.aborted) return;
      try {
        return await this.bringUp(signal);
      } catch (err) {
        if (signal.aborted) return;
        code = codeOf(err);
        databaseLost = true;
        this.hooks.log?.('restart_failed', code);
      }
    }
  }

  private access(binDir: string, secrets: HostSecrets, config: HostConfig, databasePort: number, signal: AbortSignal): HostAccess {
    return {
      databaseUrl: this.databaseUrl(secrets, databasePort),
      blobDir: this.parts.paths.blobs,
      pgBinDir: binDir,
      hostId: config.hostId,
      secrets,
      signal,
      runAdmin: async (request, timeoutMs) =>
        ACCESS_TASKS.has(request.task) ? this.parts.runAdmin(binDir, request, { signal, timeoutMs }) : { ok: false, error: { code: 'invalid_request' } },
    };
  }

  /** A task on the accounts of the running host. Refused while there is none, or its data is being changed. */
  async accounts(request: AccountRequest): Promise<AdminResult> {
    this.refuseIfClosed();
    this.refuseIfHeld();
    const running = this.running;
    if (!running || (this.current.phase !== 'running' && this.current.phase !== 'backing-up')) throw new HostControlError('not_running');
    const databaseUrl = this.databaseUrl(running.secrets, running.config.postgres.port);
    return this.parts.runAdmin(running.binDir, { ...request, databaseUrl }, { signal: running.watch.signal, timeoutMs: ADMIN_LIMIT_MS });
  }

  /**
   * `running → backing-up → running`, still serving. `work` must end when its signal aborts, which
   * stop(), shutdown() and a crash do. Its own result and errors are the caller's.
   */
  async backUp<T>(work: (access: HostAccess) => Promise<T>): Promise<T> {
    this.refuseIfClosed();
    if (this.backup || this.operation) throw new HostControlError('busy');
    const running = this.running;
    if (!running || this.current.phase !== 'running') throw new HostControlError('not_running');
    const abort = new AbortController();
    const access = this.access(running.binDir, running.secrets, running.config, running.config.postgres.port, abort.signal);
    this.set({ ...this.current, phase: 'backing-up' });
    const done = Promise.resolve().then(() => work(access));
    this.backup = { abort, done };
    try {
      return await done;
    } finally {
      this.backup = null;
      if (this.running === running && this.state().phase === 'backing-up') this.set({ ...this.current, phase: 'running' });
    }
  }

  private async stopServer(): Promise<void> {
    await this.server?.stop();
    this.server = null;
  }

  /** The server first, then PostgreSQL, then the lock, which is kept if something would not stop. */
  private async tearDown(): Promise<void> {
    this.running?.watch.abort();
    this.running = null;
    await this.stopServer();
    try {
      await this.database?.stop();
    } catch (err) {
      // Such as a pg_ctl that has gone: no failure when there is nothing left to stop.
      if (await this.maybeRunning()) throw err;
      this.hooks.log?.('stop_failed', codeOf(err));
    }
    this.database = null;
    await this.lock?.release();
    this.lock = null;
  }

  /**
   * Whether a PostgreSQL of ours may still be running: a live process has the number in
   * postmaster.pid, and it is not clearly another's. What cannot be told counts as running.
   */
  private async maybeRunning(): Promise<boolean> {
    try {
      const pid = await this.parts.postmasterPid();
      return pid !== null && this.parts.processAlive(pid) && (await this.parts.checkPostmaster(pid)) !== 'no';
    } catch {
      return true;
    }
  }

  /**
   * A PostgreSQL that an earlier run of the app left behind, which this one has not started. Also
   * after a setup that a crash cut off, which has no host.json yet.
   */
  private async stopLeftover(): Promise<void> {
    const { parts } = this;
    let binDirs: string[];
    const installed = await parts.installed();
    if (installed) binDirs = [installed];
    else {
      // The package fails its check, but its pg_ctl may still run: of the build that was last
      // started, then of this one. The database proves the server is ours before it stops it.
      const named = await parts.readConfig().then((config) => config?.postgres.build, () => undefined);
      const builds = new Set([named ?? parts.build, parts.build]);
      binDirs = [...builds].map((build) => path.join(parts.paths.postgresBuild(build), 'bin'));
    }
    let failure: { error: unknown } | undefined;
    for (const binDir of binDirs) {
      try {
        const port = await parts.readDatabasePort();
        if (!port) return;
        await this.takeLock();
        const database = parts.database(binDir, (await parts.readSecrets()).postgresPassword, port);
        await database.stop();
        return;
      } catch (error) {
        failure ??= { error };
      }
    }
    // Not stopped while something may still be running. It is never ended by its number alone.
    if (failure && (await this.maybeRunning())) throw failure.error;
  }

  async stop(): Promise<HostState> {
    this.refuseIfClosed();
    return this.halt();
  }

  private halt(): Promise<HostState> {
    const previous = this.operation;
    if (previous?.kind === 'stop') return previous.done;
    previous?.abort.abort();
    this.backup?.abort.abort();
    this.running?.watch.abort();
    return this.begin('stop', async () => {
      await previous?.done.catch(() => undefined);
      // A restore moves the workspace once this answers.
      await this.writing;
      if (this.current.phase !== 'not-set-up') this.set({ phase: 'stopping' });
      await this.backup?.done.catch(() => undefined);
      try {
        if (!this.database) await this.stopLeftover();
        await this.tearDown();
        this.set({ phase: await this.phaseOnDisk() });
      } catch (err) {
        this.fail(codeOf(err));
      }
    });
  }

  /**
   * For quitting: calls off whatever is under way, stops everything and refuses what comes after.
   * The app quits whatever this says. `mayStillRun`: a server or PostgreSQL of this app may be left
   * running, which is worth telling the person; the next start takes it over. A failure with nothing
   * running, such as a damaged host.json, is not that, and neither is another copy of the app's host.
   */
  async shutdown(): Promise<HostState & { mayStillRun: boolean }> {
    this.closed = true;
    const state = await this.halt();
    return { ...state, mayStillRun: await this.mayStillRun() };
  }

  /** The `mayStillRun` of shutdown(), for after a stop(). */
  async mayStillRun(): Promise<boolean> {
    if (this.current.failure?.code === 'instance_locked') return false;
    return this.server !== null || (await this.maybeRunning());
  }
}

/** What other computers are told: the key, the name and where to find it, each address with the port. */
function identityOf(config: HostConfig, candidates: readonly string[]): HostIdentity {
  return { id: config.hostId, name: config.displayName, addresses: candidates.map((host) => `${host}:${config.port}`) };
}

/** Certificate names and addresses for the candidates, with the loopback the host's probe uses. */
function certificateHosts(candidates: readonly string[]): { names: string[]; addresses: string[] } {
  const ipv4 = (host: string) => /^\d+\.\d+\.\d+\.\d+$/.test(host);
  return { names: candidates.filter((c) => !ipv4(c)), addresses: ['127.0.0.1', ...candidates.filter(ipv4)] };
}
