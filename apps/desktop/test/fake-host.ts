// HostParts in memory: the files, the programs and the clock, with what each was asked in `log`.
// A test makes a step fail with `failing`, or holds it with `holding`.
import { createHostKey } from '../src/host/certificate';
import { HostError, type HostConfig, type HostSecrets, type ProjectCreation } from '../src/host/config';
import type { HostParts } from '../src/host/controller';
import type { ServerCheck } from '../src/host/serverProcess';
import type { AdminRequest, AdminResult, HostTls, HostIdentity, ServerEnd, ServerHandle, ServerStatus } from '../src/host/server';
import { FakeClock } from './fake-clock';

export const SECRETS: HostSecrets = {
  postgresPassword: 'database-password-not-for-logs',
  tlsPrivateKey: createHostKey(),
  totpEncryptionKey: 'totp-key-not-for-logs-0000',
  backupKey: 'backup-key-not-for-logs-000',
};

/** What the server does once started. `hang` never says anything. */
export type ServerBehaviour = 'ready' | 'hang' | ServerEnd;

export class FakeServer implements ServerHandle {
  alive = true;
  tls: HostTls;
  /** What the start message said it is, and what it was told since. */
  identity: HostIdentity | undefined;
  identities: HostIdentity[] = [];
  people: ServerStatus = { people: 0, connections: 0 };
  /** Who the server lets create projects, and whether it takes a change. */
  projectCreation: ProjectCreation | undefined;
  takes = true;
  readonly settings: Record<string, string>;
  private readonly world: FakeHost;
  private listening!: (value: boolean) => void;
  private gone!: (end: ServerEnd) => void;
  readonly ready = new Promise<boolean>((resolve) => (this.listening = resolve));
  readonly ended = new Promise<ServerEnd>((resolve) => (this.gone = resolve));
  /** Says the data has been looked at. */
  check!: () => void;
  readonly checked = new Promise<void>((resolve) => (this.check = resolve));

  constructor(world: FakeHost, settings: Record<string, string>, tls: HostTls, behaviour: ServerBehaviour) {
    this.world = world;
    this.settings = settings;
    this.tls = tls;
    if (behaviour === 'ready') this.listening(true);
    else if (behaviour !== 'hang') this.end(behaviour);
  }
  end(how: ServerEnd = { kind: 'exited' }) {
    this.alive = false;
    this.listening(false);
    this.gone(how);
  }
  status() {
    return Promise.resolve(this.alive ? this.people : null);
  }
  setTls(tls: HostTls) {
    this.tls = tls;
  }
  setIdentity(identity: HostIdentity) {
    this.identities.push(identity);
  }
  async setProjectCreation(value: ProjectCreation) {
    if (!this.alive || !this.takes) return false;
    this.projectCreation = value;
    return true;
  }
  async stop() {
    if (!this.alive) return;
    this.world.log.push('server.stop');
    this.end({ kind: 'stopped' });
  }
}

export class FakeHost {
  readonly clock = new FakeClock();
  log: string[] = [];
  /** The files. */
  config: HostConfig | null = null;
  secrets: HostSecrets | null = null;
  database: { port: number } | null = null;
  installedBin: string | null = null;
  account: string | null = null;
  /** The database holds more than a setup's own account. */
  accountInUse = false;
  /** setup.json, and stored files. */
  record = false;
  files = false;
  /** The `bin` each database was made with. */
  binDirs: string[] = [];
  /** A live process under the number in postmaster.pid that is not our running PostgreSQL. */
  stranger: ServerCheck | null = null;
  /** How often a database was put aside. */
  setAside = 0;
  /** The `bin` folders whose pg_ctl cannot be run. */
  brokenBins: string[] = [];
  /** `installed()` finds nothing, as with a damaged package or one antivirus holds. */
  damaged = false;
  /** The processes. */
  postgresRunning = false;
  lockHeld = false;
  /** A restore cut off in its switch. Taking the lock finishes it if it `canFinish`, with this config. */
  restoring: { canFinish: boolean; config: HostConfig } | null = null;
  /** Deleting everything cut off. Taking the lock finishes it if it `canFinish`. */
  removing: { canFinish: boolean } | null = null;
  servers: FakeServer[] = [];
  /** What the next servers do; `ready` when it runs out. */
  behaviours: ServerBehaviour[] = [];
  candidates = ['studio-pc', '192.168.1.20'];
  listen = false;
  /** A test's addresses are given out while it listens on this computer only. */
  reachable = false;
  busyPorts = new Set<number>();
  databasePortTaken = false;
  private readonly fails = new Map<string, { error: unknown; times: number }>();
  private readonly holds = new Map<string, Promise<void>>();

  failing(step: string, error: unknown, times = 1) {
    this.fails.set(step, { error, times });
  }
  /** The step waits until the returned function is called, or its signal aborts. */
  holding(step: string): () => void {
    let release!: () => void;
    this.holds.set(step, new Promise((resolve) => (release = resolve)));
    return release;
  }
  get server(): FakeServer {
    return this.servers.at(-1)!;
  }
  get processes(): number {
    return Number(this.postgresRunning) + this.servers.filter((s) => s.alive).length;
  }

  private async step(name: string, signal?: AbortSignal) {
    this.log.push(name);
    const held = this.holds.get(name);
    if (held) {
      this.holds.delete(name);
      await Promise.race([held, new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve()))]);
      if (signal?.aborted) throw new HostError('cancelled');
    }
    const fail = this.fails.get(name);
    if (fail && fail.times-- > 0) throw fail.error;
  }

  readonly parts: HostParts = {
    clock: this.clock,
    paths: { blobs: '/host/blobs', postgresBuild: (build: string) => `/postgres/${build}` } as HostParts['paths'],
    build: '17.12-1',
    lock: async () => {
      await this.step('lock');
      if (this.lockHeld) throw new HostError('instance_locked');
      this.lockHeld = true;
      if (this.removing) {
        if (!this.removing.canFinish) {
          this.lockHeld = false;
          throw new HostError('removal_unfinished');
        }
        this.removing = null;
        this.config = null;
        this.secrets = null;
        this.database = null;
      }
      if (this.restoring?.canFinish) {
        this.config = this.restoring.config;
        this.restoring = null;
      }
      return {
        release: async () => {
          this.lockHeld = false;
        },
      };
    },
    restoreUnfinished: async () => this.restoring !== null,
    removalUnfinished: async () => this.removing !== null,
    readConfig: async () => {
      await this.step('readConfig');
      return this.config && structuredClone(this.config);
    },
    writeConfig: async (config) => {
      await this.step('writeConfig');
      this.config = structuredClone(config);
    },
    instanceExists: async () => Boolean(this.config || this.database || this.files),
    setupPending: async () => this.record,
    beginSetup: async () => {
      await this.step('beginSetup');
      this.record = true;
    },
    endSetup: async () => {
      await this.step('endSetup');
      this.record = false;
    },
    databaseUnopenable: async () => this.record && !this.config && !this.files && Boolean(this.database) && !this.secrets,
    setAsideDatabase: async () => {
      await this.step('setAsideDatabase');
      this.setAside++;
      this.database = null;
    },
    loadOrCreateSecrets: async () => {
      await this.step('loadOrCreateSecrets');
      if (!this.secrets && (this.database || this.files)) throw new HostError('secrets_missing');
      return (this.secrets ??= SECRETS);
    },
    readSecrets: async () => {
      await this.step('readSecrets');
      if (!this.secrets) throw new HostError('secrets_missing');
      return this.secrets;
    },
    checkFolders: () => this.step('checkFolders'),
    install: async ({ full, signal, onProgress }) => {
      if (full) this.log.push('install.full');
      if (!this.installedBin) onProgress({ phase: 'download', received: 1, total: 2 });
      await this.step('install', signal);
      return (this.installedBin = '/pg/bin');
    },
    installed: async () => (this.damaged ? null : this.installedBin),
    database: (binDir, password, port) => (this.binDirs.push(binDir), {
      inspect: async () => (this.database ? 'ready' : 'missing'),
      init: async () => {
        await this.step('init');
        this.database = { port };
      },
      start: async (options = {}) => {
        if (this.databasePortTaken) {
          this.databasePortTaken = false;
          throw new HostError('port_in_use');
        }
        // As the real one: it can be running although the start failed or was called off.
        this.postgresRunning = true;
        await this.step('postgres.start', options.signal);
        if (password !== this.secrets?.postgresPassword || port !== this.database?.port) throw new Error('wrong settings');
      },
      stop: async () => {
        if (this.brokenBins.includes(binDir)) throw new HostError('status_failed');
        await this.step('postgres.stop');
        this.postgresRunning = false;
      },
    }),
    readDatabasePort: async () => this.database?.port ?? null,
    writeDatabasePort: async (port) => {
      await this.step('writeDatabasePort');
      this.database!.port = port;
    },
    chooseDatabasePort: async () => (this.database ? 5002 : 5001),
    serverPortFree: async (port) => !this.busyPorts.has(port),
    postmasterPid: async () => {
      await this.step('postmasterPid');
      return 42;
    },
    processAlive: () => this.stranger !== null || this.postgresRunning,
    checkPostmaster: async () => this.stranger ?? 'yes',
    startServer: async (_binDir, settings, tls, identity, projectCreation) => {
      await this.step('startServer');
      const server = new FakeServer(this, settings, tls, this.behaviours.shift() ?? 'ready');
      server.identity = identity;
      server.projectCreation = projectCreation;
      this.servers.push(server);
      return server;
    },
    runAdmin: async (_binDir, request: AdminRequest, { signal }): Promise<AdminResult> => {
      await this.step(`admin.${request.task}`, signal);
      if (request.task !== 'createAdmin') return { ok: true };
      if (this.accountInUse) return { ok: false, error: { code: 'account_in_use' } };
      if (this.account && !request.setupUnfinished) return { ok: false, error: { code: 'user_exists' } };
      this.account = request.email;
      return { ok: true };
    },
    probe: (_port, _certificate, signal) => this.step('probe', signal),
    network: async () => ({ candidates: this.candidates, listen: this.listen, ...(this.reachable ? { reachable: true } : {}) }),
  };
}
