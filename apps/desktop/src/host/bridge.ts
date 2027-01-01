// What the page may ask of hosting, and what it is told (plan 5.3). No Electron imports, so it runs
// under node --test; ipc.ts puts it behind the channels.
//
// The page gets codes and numbers only: never a path, a password, a key, a token or an error's text.
// A password is passed on to setup and is not kept or logged.
import type { ProjectCreation } from './config';
import type { HostController, HostState, SetUpInput } from './controller';
import { HostControlError } from './controller';
import { computerNameOk, CONTROL_CHARACTERS, LIMITS } from './limits';
import type { LoginItem } from './startup';
import type { FolderBlock, FolderCheck } from './windows';

/** Plan 6.2: hosting needs this much free space. */
export const REQUIRED_FREE_BYTES = 5 * 1024 ** 3;
/** Quitting waits this long for the server and the database to stop: 15 s for one, 60 s for the other. */
export const QUIT_LIMIT_MS = 90_000;
/** Signing this app in to its own server is given up on after this. */
export const CONNECT_LIMIT_MS = 30_000;

/** Why the data folder cannot be used; `check_failed` when that could not be found out. */
export type HostBlock = FolderBlock | 'unsupported_path' | 'check_failed';
export type HostRefusal = HostControlError['code'] | HostBlock | 'not_enough_space' | 'unexpected';

/** `address_in_use` and `not_allowed` are failures the person can do something about. */
export type ConnectResult = 'connected' | 'needs_sign_in' | 'failed' | 'address_in_use' | 'not_allowed';

/**
 * How things stand with others, where hosting runs: only this computer is served, Windows may be
 * keeping others out (`unsure`: it would not say), no other device has connected yet, or one has (network.ts).
 */
export type HostOthers = 'local' | 'shut' | 'unsure' | 'waiting' | 'nobody';

export type HostView = Pick<HostState, 'phase' | 'progress' | 'step' | 'people' | 'connections' | 'failure'> & {
  /** Why the request this answers was not carried out. */
  refused?: HostRefusal;
  /** How signing this app in to its own server went. Absent where that was never tried. */
  ownHost?: 'connecting' | ConnectResult;
  /** `host:<hostId>` of this computer's own server, once signing in to it has been tried. */
  server?: string;
  /** While running: whether other computers are told where it is, so that an invitation can work. */
  reachable?: boolean;
  /** Once set up: who may create projects. */
  projectCreation?: ProjectCreation;
  /** Only while the running server still does something else than the saved choice. */
  activeProjectCreation?: ProjectCreation;
};

/** What the hosting window lets the person choose. */
export interface HostSettings {
  keepAwake: boolean;
  /** Whether Windows starts hosting at sign-in; `null` where it cannot (a run from source). */
  startAtSignIn: boolean | null;
}

export interface HostCheck {
  freeBytes: number | null;
  requiredBytes: number;
  downloadBytes: number;
  blocked: HostBlock | null;
  /** To suggest as the name others see. */
  computerName: string;
}

/** This computer's own server, as the app on it reaches it: on the loopback, pinned to its key. */
export interface OwnHost {
  hostId: string;
  /** `127.0.0.1:<port>`: the server listens nowhere else until the firewall step (plan 4.8). */
  addresses: string[];
}

export interface HostBridgeOptions {
  controller: Pick<HostController, 'initialize' | 'state' | 'onChange' | 'setUp' | 'start' | 'stop' | 'retry' | 'shutdown' | 'mayStillRun' | 'config' | 'updateConfig' | 'reachable' | 'projectCreation' | 'activeProjectCreation' | 'setProjectCreation'>;
  checkFolder: () => Promise<FolderCheck>;
  openLogs: () => Promise<void>;
  /** Rejects with `unsupported_path` where the database programs cannot use the folders' names. */
  checkPaths?: () => Promise<void>;
  computerName: string;
  downloadBytes: number;
  /**
   * The seam for signing this app in to its own server. After first setup it is given the account
   * just made and must not keep the password; asked for again, it is given none. It should stop when
   * `signal` aborts (ownSignIn.ts).
   */
  connectOwnHost?: (host: OwnHost, account: { email: string; password: string } | null, signal: AbortSignal) => Promise<ConnectResult>;
  /** Whether this app is signed in to its own server now, which the person can change elsewhere. */
  signedIn?: () => boolean;
  connectLimitMs?: number;
  log?: (event: string) => void;
  loginItem?: Pick<LoginItem, 'read' | 'write'>;
}

const isText = (v: unknown, max: number): v is string => typeof v === 'string' && v.trim().length > 0 && v.trim().length <= max && !CONTROL_CHARACTERS.test(v.trim());

/** The rules of the controller and of making the account, so that a bad value is refused before anything is made. */
export function parseSetUpInput(value: unknown): SetUpInput | null {
  if (typeof value !== 'object' || value === null) return null;
  const { displayName, name, email, password, termsAccepted } = value as Record<string, unknown>;
  // Microsoft's files may only be handed to someone who has agreed to their terms.
  if (termsAccepted !== true) return null;
  if (typeof displayName !== 'string' || !computerNameOk(displayName)) return null;
  if (!isText(name, LIMITS.name) || !isText(email, LIMITS.email) || !/^[^\s@]+@[^\s@]+$/.test(email.trim())) return null;
  if (typeof password !== 'string' || password.length < LIMITS.passwordMin || password.length > LIMITS.passwordMax || /[\u0000]/.test(password)) return null;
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
  private asks = 0;
  /** Setup and the first start are one piece of work: between them the controller says `stopped`. */
  private firstStart = false;
  private ownHost: HostView['ownHost'];
  private ownServer: string | undefined;
  /** The sign-in under way. One that was given up on says nothing more. */
  private signingIn: AbortController | undefined;
  private readonly listeners = new Set<(view: HostView) => void>();
  private asked: 'invite' | null = null;
  private readonly askedListeners = new Set<() => void>();

  constructor(options: HostBridgeOptions) {
    this.options = options;
    options.controller.onChange(() => this.changed());
    this.ready = options.controller.initialize().catch(() => undefined);
  }

  onChange(listener: (view: HostView) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** The notification area asks the page for something; the page takes it when it can. */
  request(what: 'invite'): void {
    this.asked = what;
    for (const listener of this.askedListeners) listener();
  }

  onRequest(listener: () => void): void {
    this.askedListeners.add(listener);
  }

  /** Once: a page loaded again is not asked twice. */
  takeRequest(): 'invite' | null {
    const asked = this.asked;
    this.asked = null;
    return asked;
  }

  private changed(): void {
    const view = this.view(this.options.controller.state());
    for (const listener of this.listeners) listener(view);
  }

  private view(state: HostState, refused?: HostRefusal): HostView {
    const view = hostView(state, refused);
    if (this.firstStart && view.phase === 'stopped') view.phase = 'starting';
    if (view.phase === 'running') view.reachable = this.options.controller.reachable();
    const creation = this.options.controller.projectCreation?.();
    if (creation && view.phase !== 'not-set-up') view.projectCreation = creation;
    const active = this.options.controller.activeProjectCreation?.();
    if (active && (view.phase === 'running' || view.phase === 'backing-up')) view.activeProjectCreation = active;
    // Nothing is said of a sign-in while there is no server to be signed in to.
    if (this.ownHost && (view.phase === 'running' || view.phase === 'backing-up' || this.firstStart)) {
      view.ownHost = this.signedInNow(this.ownHost);
      if (this.ownServer) view.server = this.ownServer;
    }
    return view;
  }

  private signedInNow(tried: NonNullable<HostView['ownHost']>): NonNullable<HostView['ownHost']> {
    const { signedIn } = this.options;
    if (!signedIn || tried === 'connecting') return tried;
    // Not after a failure: the sign-in kept here may be one that could not be checked.
    if (signedIn()) return tried === 'needs_sign_in' ? 'connected' : tried;
    return tried === 'connected' ? 'needs_sign_in' : tried;
  }

  /** The state as it is, without waiting. */
  current(): HostView {
    return this.view(this.options.controller.state());
  }

  /** As host.json has it; on where there is none yet, which is what setup writes. */
  async settings(): Promise<HostSettings> {
    await this.ready;
    const config = await this.options.controller.config().catch(() => null);
    return { keepAwake: config?.keepAwake ?? true, startAtSignIn: this.readLoginItem() };
  }

  private readLoginItem(): boolean | null {
    try {
      return this.options.loginItem?.read() ?? null;
    } catch {
      this.options.log?.('login_item_unreadable');
      return null;
    }
  }

  /** Windows holds the answer; host.json keeps a record of it. */
  async setStartAtSignIn(value: unknown): Promise<HostSettings> {
    await this.ready;
    // Only for a host that is set up: there would be nothing to start.
    if (typeof value === 'boolean' && (await this.options.controller.config().catch(() => null))) {
      try {
        const now = this.options.loginItem?.write(value);
        if (typeof now === 'boolean') await this.options.controller.updateConfig((config) => ({ ...config, startWithWindows: now }));
      } catch {
        this.options.log?.('setting_not_saved');
      }
    }
    return this.settings();
  }

  /** True the first time it is asked for this host, which is then kept. */
  async firstStillHosting(): Promise<boolean> {
    const config = await this.options.controller.config().catch(() => null);
    if (!config || config.saidStillHosting) return false;
    await this.options.controller.updateConfig((c) => ({ ...c, saidStillHosting: true as const })).catch(() => this.options.log?.('setting_not_saved'));
    return true;
  }

  async setKeepAwake(value: unknown): Promise<HostSettings> {
    await this.ready;
    if (typeof value === 'boolean') {
      await this.options.controller.updateConfig((config) => ({ ...config, keepAwake: value })).catch(() => this.options.log?.('setting_not_saved'));
      this.changed();
    }
    return this.settings();
  }

  async state(): Promise<HostView> {
    await this.ready;
    return this.view(this.options.controller.state());
  }

  private async answer(work: () => Promise<HostState>): Promise<HostView> {
    try {
      await this.ready;
      return this.view(await work());
    } catch (err) {
      const refused = err instanceof HostControlError ? err.code : 'unexpected';
      if (refused === 'unexpected') this.options.log?.('request_failed');
      return this.view(this.options.controller.state(), refused);
    }
  }

  async check(): Promise<HostCheck> {
    const { computerName, downloadBytes } = this.options;
    const folder = await this.options.checkFolder().catch(() => {
      this.options.log?.('folder_check_failed');
      return { freeBytes: null, blocked: 'check_failed' as const };
    });
    let blocked: HostBlock | null = folder.blocked;
    if (!blocked) {
      await this.options.checkPaths?.().catch((err: unknown) => {
        blocked = (err as { code?: unknown } | null)?.code === 'unsupported_path' ? 'unsupported_path' : 'check_failed';
        this.options.log?.('path_check_failed');
      });
    }
    return { freeBytes: folder.freeBytes, blocked, requiredBytes: REQUIRED_FREE_BYTES, downloadBytes, computerName };
  }

  /** First setup, then the first start. */
  async setUp(value: unknown): Promise<HostView> {
    const { controller } = this.options;
    this.asks++;
    const input = parseSetUpInput(value);
    if (!input) return this.view(controller.state(), 'invalid_input');
    const stops = this.stops;
    let folder: FolderCheck;
    try {
      await this.ready;
      folder = await this.options.checkFolder();
    } catch {
      this.options.log?.('folder_check_failed');
      return this.view(controller.state(), 'unexpected');
    }
    if (folder.blocked) return this.view(controller.state(), folder.blocked);
    if (folder.freeBytes !== null && folder.freeBytes < REQUIRED_FREE_BYTES) return this.view(controller.state(), 'not_enough_space');
    if (stops !== this.stops) return this.view(controller.state());
    return this.answer(async () => {
      this.firstStart = true;
      try {
        const made = await controller.setUp(input);
        if (made.phase !== 'stopped' || stops !== this.stops) return controller.state();
        const started = await controller.start();
        // Not waited for: hosting is ready whether or not this app is signed in to it.
        if (started.phase === 'running') void this.signIn({ email: input.email, password: input.password });
        return controller.state();
      } finally {
        this.firstStart = false;
      }
    });
  }

  private giveUpSignIn(): void {
    this.signingIn?.abort();
    this.signingIn = undefined;
    this.ownHost = undefined;
  }

  private async signIn(account: { email: string; password: string } | null): Promise<void> {
    const { connectOwnHost, controller, connectLimitMs = CONNECT_LIMIT_MS } = this.options;
    if (!connectOwnHost || this.ownHost === 'connecting') return;
    this.ownHost = 'connecting';
    this.changed();
    const limit = new AbortController();
    this.signingIn = limit;
    const timer = setTimeout(() => limit.abort(), connectLimitMs);
    const late = new Promise<ConnectResult>((resolve) => limit.signal.addEventListener('abort', () => resolve('failed')));
    const attempt = async (): Promise<ConnectResult> => {
      const config = await controller.config();
      if (config) this.ownServer = `host:${config.hostId}`;
      return config ? connectOwnHost({ hostId: config.hostId, addresses: [`127.0.0.1:${config.port}`] }, account, limit.signal) : 'failed';
    };
    const result = await Promise.race([attempt(), late]).catch(() => 'failed' as const);
    clearTimeout(timer);
    if (this.signingIn !== limit) return;
    this.ownHost = result;
    // The host runs either way, and the person can sign in from Preferences.
    if (this.ownHost === 'failed') this.options.log?.('own_host_sign_in_failed');
    this.changed();
  }

  /** Signing this app in to its own server, asked for again. */
  async connect(): Promise<HostView> {
    await this.ready;
    if (this.options.controller.state().phase === 'running') void this.signIn(null);
    return this.view(this.options.controller.state());
  }

  /** Once running again, this app looks whether it is still signed in. Not waited for. */
  private async signBackIn(view: Promise<HostView>): Promise<HostView> {
    const answered = await view;
    if (this.firstStart || this.options.controller.state().phase !== 'running') return answered;
    void this.signIn(null);
    return this.view(this.options.controller.state(), answered.refused);
  }

  /** How many times hosting has been asked to start or stop. Quitting is not one. */
  askCount(): number {
    return this.asks;
  }

  start(): Promise<HostView> {
    this.asks++;
    return this.signBackIn(this.answer(() => this.options.controller.start()));
  }

  /** Starts a host that is set up and not running; anything else is left as it is. */
  async startIfStopped(): Promise<void> {
    await this.ready;
    if (!this.firstStart && this.options.controller.state().phase === 'stopped') await this.start();
  }

  /** Also how a setup that is under way is cancelled. */
  stop(): Promise<HostView> {
    this.asks++;
    this.stops++;
    this.firstStart = false;
    this.giveUpSignIn();
    return this.answer(() => this.options.controller.stop());
  }

  /** "Try again". With no finished setup it only looks again, and setup is begun by the person. */
  retry(): Promise<HostView> {
    const { controller } = this.options;
    this.asks++;
    return this.signBackIn(
      this.answer(async () => {
        const config = await controller.config().catch(() => null);
        return config ? controller.retry() : controller.initialize();
      }),
    );
  }

  async setProjectCreation(value: unknown): Promise<HostView> {
    if (value !== 'everyone' && value !== 'admins') return this.view(this.options.controller.state(), 'invalid_input');
    return this.answer(() => this.options.controller.setProjectCreation(value));
  }

  async openLogs(): Promise<void> {
    await this.options.openLogs().catch(() => this.options.log?.('open_logs_failed'));
  }

  /** Whether a server or database of this app may be running. */
  async mayStillRun(): Promise<boolean> {
    return this.options.controller.mayStillRun().catch(() => true);
  }

  /** For quitting. Never rejects, and gives up after `limitMs` so that the app can always quit. */
  async shutdown(limitMs = QUIT_LIMIT_MS): Promise<'stopped' | 'may_still_run' | 'timed_out'> {
    this.stops++;
    this.giveUpSignIn();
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
