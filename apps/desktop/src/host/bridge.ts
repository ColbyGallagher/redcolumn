// What the page may ask of hosting, and what it is told (plan 5.3). No Electron imports, so it runs
// under node --test; ipc.ts puts it behind the channels.
//
// The page gets codes and numbers only: never a path, a password, a key, a token or an error's text.
// A password is passed on to setup and is not kept or logged.
import type { HostController, HostState, SetUpInput } from './controller';
import { HostControlError } from './controller';
import type { FolderBlock, FolderCheck } from './windows';

/** Plan 6.2: hosting needs this much free space. */
export const REQUIRED_FREE_BYTES = 5 * 1024 ** 3;
/** Quitting waits this long for the server and the database to stop: 15 s for one, 60 s for the other. */
export const QUIT_LIMIT_MS = 90_000;

export type HostRefusal = HostControlError['code'] | FolderBlock | 'not_enough_space' | 'unexpected';

export type HostView = Pick<HostState, 'phase' | 'progress' | 'step' | 'people' | 'connections' | 'failure'> & {
  /** Why the request this answers was not carried out. */
  refused?: HostRefusal;
};

export interface HostCheck {
  freeBytes: number | null;
  requiredBytes: number;
  downloadBytes: number;
  blocked: FolderBlock | null;
  /** To suggest as the name others see. */
  computerName: string;
}

/** This computer's own server, as the app on it reaches it: on the loopback, pinned to its key. */
export interface OwnHost {
  hostId: string;
  /** `127.0.0.1:<port>`: the server listens nowhere else until the firewall step (plan 4.8). */
  address: string;
}

export interface HostBridgeOptions {
  controller: Pick<HostController, 'initialize' | 'state' | 'onChange' | 'setUp' | 'start' | 'stop' | 'retry' | 'shutdown' | 'config'>;
  checkFolder: () => Promise<FolderCheck>;
  openLogs: () => Promise<void>;
  computerName: string;
  downloadBytes: number;
  /**
   * The seam for signing this app in to its own server, called once after first setup has the server
   * running. It is given the account just made and must not keep the password. Nothing is wired to
   * it yet: it needs `DesktopServers.signInDirect`.
   */
  connectOwnHost?: (host: OwnHost, account: { email: string; password: string }) => Promise<void>;
  log?: (event: string) => void;
}

const isText = (v: unknown, max: number): v is string => typeof v === 'string' && v.trim().length > 0 && v.length <= max && !/[\u0000-\u001f]/.test(v);

/** The rules of the controller and of making the account, so that a bad value is refused before anything is made. */
export function parseSetUpInput(value: unknown): SetUpInput | null {
  if (typeof value !== 'object' || value === null) return null;
  const { displayName, name, email, password } = value as Record<string, unknown>;
  if (!isText(displayName, 100) || !isText(name, 200) || !isText(email, 254) || !/^[^\s@]+@[^\s@]+$/.test(email.trim())) return null;
  if (typeof password !== 'string' || password.length < 8 || password.length > 1000 || /[\u0000]/.test(password)) return null;
  return { displayName: displayName.trim(), name: name.trim(), email: email.trim(), password };
}

/** Only the fields the page may have, whatever else the state comes to hold. */
export function hostView(state: HostState, refused?: HostRefusal): HostView {
  const view: HostView = { phase: state.phase };
  if (state.progress) view.progress = { phase: state.progress.phase, received: state.progress.received, total: state.progress.total };
  if (state.step) view.step = state.step;
  if (state.people !== undefined) view.people = state.people;
  if (state.connections !== undefined) view.connections = state.connections;
  if (state.failure) view.failure = { code: state.failure.code, canRetry: state.failure.canRetry };
  if (refused) view.refused = refused;
  return view;
}

export class HostBridge {
  private readonly options: HostBridgeOptions;
  private readonly ready: Promise<unknown>;
  /** Counts the requests to stop, so that a setup that was cancelled does not go on to start. */
  private stops = 0;

  constructor(options: HostBridgeOptions) {
    this.options = options;
    this.ready = options.controller.initialize().catch(() => undefined);
  }

  onChange(listener: (view: HostView) => void): () => void {
    return this.options.controller.onChange((state) => listener(hostView(state)));
  }

  async state(): Promise<HostView> {
    await this.ready;
    return hostView(this.options.controller.state());
  }

  private async answer(work: () => Promise<HostState>): Promise<HostView> {
    try {
      await this.ready;
      return hostView(await work());
    } catch (err) {
      const refused = err instanceof HostControlError ? err.code : 'unexpected';
      if (refused === 'unexpected') this.options.log?.('request_failed');
      return hostView(this.options.controller.state(), refused);
    }
  }

  async check(): Promise<HostCheck> {
    const { computerName, downloadBytes } = this.options;
    const folder = await this.options.checkFolder().catch(() => {
      this.options.log?.('folder_check_failed');
      return { freeBytes: null, blocked: null };
    });
    return { ...folder, requiredBytes: REQUIRED_FREE_BYTES, downloadBytes, computerName };
  }

  /** First setup, then the first start. */
  async setUp(value: unknown): Promise<HostView> {
    const { controller } = this.options;
    const input = parseSetUpInput(value);
    if (!input) return hostView(controller.state(), 'invalid_input');
    const stops = this.stops;
    let folder: FolderCheck;
    try {
      await this.ready;
      folder = await this.options.checkFolder();
    } catch {
      this.options.log?.('folder_check_failed');
      return hostView(controller.state(), 'unexpected');
    }
    if (folder.blocked) return hostView(controller.state(), folder.blocked);
    if (folder.freeBytes !== null && folder.freeBytes < REQUIRED_FREE_BYTES) return hostView(controller.state(), 'not_enough_space');
    if (stops !== this.stops) return hostView(controller.state());
    return this.answer(async () => {
      const made = await controller.setUp(input);
      if (made.phase !== 'stopped' || stops !== this.stops) return controller.state();
      const started = await controller.start();
      if (started.phase === 'running') await this.connect(input);
      return controller.state();
    });
  }

  private async connect({ email, password }: SetUpInput): Promise<void> {
    const { connectOwnHost, controller } = this.options;
    if (!connectOwnHost) return;
    try {
      const config = await controller.config();
      if (config) await connectOwnHost({ hostId: config.hostId, address: `127.0.0.1:${config.port}` }, { email, password });
    } catch {
      // The host runs either way, and the person can sign in from Preferences.
      this.options.log?.('own_host_sign_in_failed');
    }
  }

  start(): Promise<HostView> {
    return this.answer(() => this.options.controller.start());
  }

  /** Also how a setup that is under way is cancelled. */
  stop(): Promise<HostView> {
    this.stops++;
    return this.answer(() => this.options.controller.stop());
  }

  /** "Try again". With no finished setup it only looks again, and setup is begun by the person. */
  retry(): Promise<HostView> {
    const { controller } = this.options;
    return this.answer(async () => {
      const config = await controller.config().catch(() => null);
      return config ? controller.retry() : controller.initialize();
    });
  }

  async openLogs(): Promise<void> {
    await this.options.openLogs().catch(() => this.options.log?.('open_logs_failed'));
  }

  /** For quitting. Never rejects, and gives up after `limitMs` so that the app can always quit. */
  async shutdown(limitMs = QUIT_LIMIT_MS): Promise<'stopped' | 'may_still_run' | 'timed_out'> {
    this.stops++;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<'timed_out'>((resolve) => (timer = setTimeout(() => resolve('timed_out'), limitMs)));
    const stopped = this.options.controller.shutdown().then(
      (state) => (state.mayStillRun ? ('may_still_run' as const) : ('stopped' as const)),
      () => 'may_still_run' as const,
    );
    try {
      return await Promise.race([stopped, limit]);
    } finally {
      clearTimeout(timer);
    }
  }
}
