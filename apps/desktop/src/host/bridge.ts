// What the page may ask of hosting, and what it is told (plan 5.3). No Electron imports, so it runs
// under node --test; ipc.ts puts it behind the channels.
//
// The page gets codes and numbers only: never a path, a password, a key, a token or an error's text.
// A password is passed on to setup and is not kept or logged.
import type { HostBackups, HostWork, UpdateRefusal } from './backup-service';
import { idleClock, type Clock } from './clock';
import type { HostConfig, ProjectCreation } from './config';
import type { RemovalLeft } from './removal';
import type { HostController, HostState, SetUpInput } from './controller';
import { HostControlError } from './controller';
import { computerNameOk, CONTROL_CHARACTERS, LIMITS } from './limits';
import { StartRun, type HostRun } from './progress';
import type { LoginItem } from './startup';
import type { FolderBlock, FolderCheck } from './windows';

/** Plan 6.2: hosting needs this much free space. */
export const REQUIRED_FREE_BYTES = 5 * 1024 ** 3;
/** Quitting waits this long for the server and the database to stop: 15 s for one, 60 s for the other. */
export const QUIT_LIMIT_MS = 90_000;
/** A typed account waits this long, all told, for a start that needs a backup folder. */
export const HELD_ACCOUNT_MS = 15 * 60_000;
/** Signing this app in to its own server is given up on after this. */
export const CONNECT_LIMIT_MS = 30_000;

/** Why the data folder cannot be used; `check_failed` when that could not be found out. */
export type HostBlock = FolderBlock | 'unsupported_path' | 'check_failed';
export type HostRefusal = HostControlError['code'] | HostBlock | 'not_enough_space' | 'startup_refused' | 'wrong_name' | 'not_removed' | 'not_taken_up' | 'take_up_blocked' | 'recovery_key_unconfirmed' | 'unexpected';

/** What the question before removing hosting shows. */
export interface HostRemovalInfo {
  /** The computer's name, which has to be typed to delete everything. */
  name: string | null;
  /** `host:<hostId>`: this app's own entry for the server, to be removed with it. */
  server: string | null;
  /** When the last backup that succeeded was made; `null` where there is none. */
  lastBackup: string | null;
  /** What a removal that was begun could not delete yet. */
  left: RemovalLeft[];
  /** Of the recovery key for the backups of what is hosted. `unconfirmed`: its only copy is here. */
  key: 'none' | 'unconfirmed' | 'confirmed';
  /** A workspace set aside holds the only copy of the key for its backups. */
  asideKey: boolean;
  /** The backup folder cannot be reached now, so nothing says the backups are still there. */
  folderAway: boolean;
}

/**
 * How signing this app in went. All but `connected` and `failed` are things the person can do
 * something about.
 */
export type ConnectResult =
  | 'connected'
  | 'needs_sign_in'
  | 'failed'
  | 'address_in_use'
  | 'not_allowed'
  | 'wrong_password'
  | 'locked'
  | 'disabled'
  | 'provider'
  | 'code_needed'
  | 'wrong_code'
  | 'too_many'
  | 'email_used';

/** An account the person typed. With a `name` it is to be made first, as an admin of the server. */
export interface TypedAccount {
  email: string;
  password: string;
  name?: string;
}

/** An account on this computer's server, as the hosting window lists it. */
export interface HostAccount {
  name: string;
  email: string;
  admin: boolean;
  disabled: boolean;
  locked: boolean;
  twoFactor: boolean;
  /** It signs in through a provider only, and has no password here. */
  provider: boolean;
}

export type AccountsRefusal = 'invalid_input' | 'not_running' | 'busy' | 'no_account' | 'account_disabled' | 'account_provider' | 'failed';
export type HostAccounts = { ok: true; accounts: HostAccount[]; count: number } | { ok: false; code: AccountsRefusal };
export type ResetResult = { ok: true } | { ok: false; code: AccountsRefusal };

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
  /** While hosted data is being restored, or a workspace set aside is put back or deleted. */
  busy?: HostWork;
  /** Only while the running server still does something else than the saved choice. */
  activeProjectCreation?: ProjectCreation;
  /** While running: how things stand with others, where known. */
  others?: HostOthers;
  /** The steps of the setup or start that is under way, or was last. */
  run?: HostRun;
  /** After a start that stopped because the data was not backed up before its update: why not. */
  updateRefused?: UpdateRefusal;
};

/** What the hosting window lets the person choose. */
export interface HostSettings {
  keepAwake: boolean;
  /** Whether Windows starts hosting at sign-in; `null` where it cannot (a run from source). */
  startAtSignIn: boolean | null;
  /** Why the change this answers was not made. */
  refused?: HostRefusal;
}

export interface HostCheck {
  freeBytes: number | null;
  requiredBytes: number;
  downloadBytes: number;
  blocked: HostBlock | null;
  /** To suggest as the name others see. */
  computerName: string;
  /** Data kept here when hosting was removed, which can be taken up again. */
  kept?: { name: string | null; date: string | null };
}

/** This computer's own server, as the app on it reaches it: on the loopback, pinned to its key. */
export interface OwnHost {
  hostId: string;
  /** What it was called at setup. */
  name: string;
  /** `127.0.0.1:<port>`: the server listens nowhere else until the firewall step (plan 4.8). */
  addresses: string[];
}

export interface HostBridgeOptions {
  controller: Pick<HostController, 'initialize' | 'state' | 'onChange' | 'setUp' | 'start' | 'stop' | 'retry' | 'shutdown' | 'mayStillRun' | 'idle' | 'config' | 'updateConfig' | 'reachable' | 'projectCreation' | 'activeProjectCreation' | 'setProjectCreation' | 'accounts'>;
  /**
   * Hosting with its backups, which the app has: the start, the stops and the question of what may still
   * run go through it, so that a restore is seen. Without it, the controller alone.
   */
  backups?: Pick<HostBackups, 'initialize' | 'stop' | 'shutdown' | 'mayStillRun' | 'working' | 'onActivity' | 'onReplaced' | 'wake' | 'status' | 'setAside' | 'removeHosting' | 'kept' | 'takeUp' | 'updateRefused'>;
  /** What a removal that was begun has not deleted. */
  removalLeft?: () => Promise<RemovalLeft[]>;
  checkFolder: () => Promise<FolderCheck>;
  /** `HostView.others` as it is now. */
  others?: () => HostOthers | undefined;
  openLogs: () => Promise<void>;
  /** Rejects with `unsupported_path` where the database programs cannot use the folders' names. */
  checkPaths?: () => Promise<void>;
  computerName: string;
  downloadBytes: number;
  /**
   * The seam for signing this app in to its own server. It is given the account just made or typed,
   * and must not keep the password; asked to look again, it is given none. `typed`: what is wrong with
   * the account is to be said. It should stop when `signal` aborts (ownSignIn.ts).
   */
  connectOwnHost?: (host: OwnHost, account: { email: string; password: string } | null, signal: AbortSignal, typed?: boolean) => Promise<ConnectResult>;
  /** The second step of a sign-in that asked for a two-factor code. */
  connectCode?: (code: string, signal: AbortSignal) => Promise<ConnectResult>;
  /** Whether a sign-in is kept for that host. */
  signedInTo?: (hostId: string) => boolean;
  /** The email address this app is signed in to its own server with. */
  ownEmail?: () => string | null;
  /** Whether this app is signed in to its own server now, which the person can change elsewhere. */
  signedIn?: () => boolean;
  connectLimitMs?: number;
  /** Times how long a typed account waits. */
  clock?: Clock;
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
  if (!isText(name, LIMITS.name) || !emailOk(email) || !passwordOk(password)) return null;
  return { displayName: displayName.trim(), name: name.trim(), email: email.trim(), password };
}

const passwordOk = (v: unknown): v is string => typeof v === 'string' && v.length >= LIMITS.passwordMin && v.length <= LIMITS.passwordMax && !/[\u0000]/.test(v);
const emailOk = (v: unknown): v is string => isText(v, LIMITS.email) && /^[^\s@]+@[^\s@]+$/.test(v.trim());

/** An account to sign in with; with a `name`, one to make, under the rules of first setup. */
export function parseAccount(value: unknown): TypedAccount | null {
  if (typeof value !== 'object' || value === null) return null;
  const { name, email, password } = value as Record<string, unknown>;
  if (!emailOk(email)) return null;
  if (name !== undefined) {
    return isText(name, LIMITS.name) && passwordOk(password) ? { name: name.trim(), email: email.trim(), password } : null;
  }
  // A password to sign in with may be older than the rules for a new one.
  return typeof password === 'string' && password.length > 0 && password.length <= LIMITS.passwordMax && !/[\u0000]/.test(password)
    ? { email: email.trim(), password }
    : null;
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
  /** A restart is between its stop and the end of its start: that is hosting, to whoever asks. */
  private restarting = false;
  private ownHost: HostView['ownHost'];
  private ownServer: string | undefined;
  /** The sign-in under way. One that was given up on says nothing more. */
  private signingIn: AbortController | undefined;
  private readonly listeners = new Set<(view: HostView) => void>();
  private asked: 'invite' | null = null;
  private readonly askedListeners = new Set<() => void>();
  private busy: HostWork | null = null;
  /** How many restores and workspace changes have been begun, by anyone. */
  private works = 0;
  private readonly run: StartRun;
  /** Typed before a start, for signing in once the server is up. Held here and nowhere else, until then. */
  private pending: TypedAccount | null = null;
  /** What is left of the time it may wait, and the wait under way. A start at work uses none. */
  private heldLeft = HELD_ACCOUNT_MS;
  private held: { since: number; end: AbortController } | undefined;
  /** The start or "Try again" not yet answered, with what was typed for it until the controller has the work. */
  private starting: { typed: TypedAccount | null } | null = null;

  constructor(options: HostBridgeOptions) {
    this.options = options;
    this.run = new StartRun(Boolean(options.connectOwnHost));
    options.controller.onChange(() => this.changed());
    options.backups?.onActivity(() => {
      const busy = options.backups!.working();
      if (busy === this.busy) return;
      if (busy) this.works++;
      this.busy = busy;
      this.changed();
    });
    options.backups?.onReplaced(() => this.replaced());
    this.ready = this.whole().initialize().catch(() => undefined);
  }

  private whole(): Pick<HostController, 'initialize' | 'stop' | 'shutdown' | 'mayStillRun'> {
    return this.options.backups ?? this.options.controller;
  }

  /** As the computer goes to sleep: a typed account does not wait through it. */
  suspend(): void {
    this.dropPending();
  }

  /** When the computer wakes: a backup may be due. */
  async wake(): Promise<void> {
    // Also here, for a sleep that was not announced.
    this.dropPending();
    await this.ready;
    await this.options.backups?.wake();
  }

  /**
   * Another workspace is in place: what was known of signing in to the old one says nothing of it, and
   * Windows starts at sign-in what its host.json says.
   */
  private async replaced(): Promise<void> {
    this.giveUpSignIn();
    this.ownServer = undefined;
    // Typed for the workspace that left.
    this.dropPending();
    const config = await this.options.controller.config().catch(() => undefined);
    const now = this.readLoginItem();
    // What cannot be read says nothing.
    if (config === undefined || now === null || now === (config?.startWithWindows ?? false)) return;
    try {
      this.options.loginItem!.write(!now);
    } catch {
      this.options.log?.('setting_not_saved');
    }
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

  /** Says the state again: something in it that is not the controller's has changed. */
  redraw(): void {
    this.changed();
  }

  private changed(): void {
    const view = this.view(this.options.controller.state());
    for (const listener of this.listeners) listener(view);
  }

  private view(state: HostState, refused?: HostRefusal): HostView {
    const view = hostView(state, refused);
    const busy = this.options.backups?.working();
    if (busy) view.busy = busy;
    const unmade = state.failure?.code === 'update_backup_failed' ? this.options.backups?.updateRefused() : null;
    if (view.phase === 'failed' && unmade) view.updateRefused = unmade;
    if (this.firstStart && view.phase === 'stopped') view.phase = 'starting';
    if (this.restarting && (view.phase === 'stopping' || view.phase === 'stopped')) view.phase = 'starting';
    if (view.phase === 'running') view.reachable = this.options.controller.reachable();
    const others = view.phase === 'running' || view.phase === 'backing-up' ? this.options.others?.() : undefined;
    if (others) view.others = others;
    const creation = this.options.controller.projectCreation?.();
    if (creation && view.phase !== 'not-set-up') view.projectCreation = creation;
    const active = this.options.controller.activeProjectCreation?.();
    if (active && (view.phase === 'running' || view.phase === 'backing-up')) view.activeProjectCreation = active;
    // Nothing is said of a sign-in while there is no server to be signed in to.
    if (this.ownHost && (view.phase === 'running' || view.phase === 'backing-up' || this.firstStart)) {
      view.ownHost = this.signedInNow(this.ownHost);
      if (this.ownServer) view.server = this.ownServer;
    }
    const run = this.run.observe(view);
    if (run) view.run = run;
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

  /** Saves a setting; why not, where host.json would not take it. */
  private async save(change: Parameters<HostController['updateConfig']>[0]): Promise<HostRefusal | undefined> {
    try {
      await this.options.controller.updateConfig(change);
      return undefined;
    } catch (err) {
      this.options.log?.('setting_not_saved');
      return err instanceof HostControlError ? err.code : 'not_saved';
    }
  }

  private async settingsAfter(refused: HostRefusal | undefined): Promise<HostSettings> {
    const settings = await this.settings();
    return refused ? { ...settings, refused } : settings;
  }

  /**
   * host.json first, so that Windows is not changed where it refuses; then Windows, which holds the
   * answer, and host.json is put back where Windows would not.
   */
  async setStartAtSignIn(value: unknown): Promise<HostSettings> {
    await this.ready;
    let refused: HostRefusal | undefined;
    // Only for a host that is set up: there would be nothing to start.
    const config = typeof value === 'boolean' ? await this.options.controller.config().catch(() => null) : null;
    const was = this.readLoginItem();
    if (typeof value === 'boolean' && config && was !== null) {
      refused = await this.save((c) => ({ ...c, startWithWindows: value }));
      if (!refused) {
        let now: boolean | null = null;
        try {
          now = this.options.loginItem!.write(value);
        } catch {
          this.options.log?.('setting_not_saved');
        }
        if (now !== value) {
          await this.save((c) => ({ ...c, startWithWindows: now ?? was }));
          refused = 'startup_refused';
        }
      }
    }
    return this.settingsAfter(refused);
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
    let refused: HostRefusal | undefined;
    if (typeof value === 'boolean') {
      refused = await this.save((config) => ({ ...config, keepAwake: value }));
      this.changed();
    }
    return this.settingsAfter(refused);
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
    await this.ready;
    const found = await this.options.backups?.kept().catch(() => null);
    const kept = found ? { name: found.label, date: found.date } : undefined;
    return { freeBytes: folder.freeBytes, blocked, requiredBytes: REQUIRED_FREE_BYTES, downloadBytes, computerName, ...(kept && { kept }) };
  }

  async removalInfo(): Promise<HostRemovalInfo> {
    await this.ready;
    const config = await this.options.controller.config().catch(() => null);
    const status = await this.options.backups?.status().catch(() => null);
    return {
      name: config?.displayName ?? null,
      server: config ? `host:${config.hostId}` : null,
      lastBackup: status?.lastSuccess ?? null,
      left: (await this.options.removalLeft?.().catch(() => [])) ?? [],
      // What cannot be found out is taken for the worse. With no folder there are no backups to lose.
      key: !status ? (config ? 'unconfirmed' : 'none') : status.folder ? status.recoveryKey : 'none',
      asideKey: (await this.options.backups?.setAside().then((all) => all.some((w) => w.unconfirmedKey), () => true)) ?? false,
      folderAway: status?.folderAway ?? false,
    };
  }

  private refuse(refused: HostRefusal): HostView {
    return this.view(this.options.controller.state(), refused);
  }

  /**
   * Takes hosting off this computer. Deleting everything needs the computer's name, checked here and not
   * only by the page. Backups in the chosen folder are left alone.
   */
  async removeHosting(value: unknown): Promise<HostView> {
    await this.ready;
    const { data, name, loseKey } = (typeof value === 'object' && value !== null ? value : {}) as { data?: unknown; name?: unknown; loseKey?: unknown };
    if (data !== 'keep' && !(data === 'delete' && typeof name === 'string')) return this.refuse('invalid_input');
    const { backups, controller } = this.options;
    if (!backups) return this.refuse('not_removed');
    if (data === 'delete') {
      const config = await controller.config().catch(() => null);
      const same = (text: string) => text.trim().normalize('NFC').toLocaleLowerCase();
      if (!config || same(name as string) !== same(config.displayName)) return this.refuse('wrong_name');
      const info = await this.removalInfo();
      if (loseKey !== true && (info.key === 'unconfirmed' || info.asideKey)) return this.refuse('recovery_key_unconfirmed');
    }
    const wasOn = ['running', 'backing-up', 'starting', 'updating'].includes(this.current().phase);
    this.asks++;
    const result = await backups.removeHosting(data).catch(() => ({ ok: false, code: 'unexpected' }) as const);
    // Counted before the answer, for a shutdown that is called off meanwhile; one refused as busy did nothing.
    if (!result.ok && result.code === 'busy') this.asks--;
    if (!result.ok && result.code !== 'removal_unfinished') {
      // Stopped for the move, which did not happen.
      // Answered busy, it stopped nothing: whatever has is another's, which is still at work.
      if (result.code !== 'busy' && wasOn && controller.state().phase === 'stopped') await this.start();
      return this.refuse(result.code === 'busy' ? 'busy' : 'not_removed');
    }
    this.stops++;
    this.firstStart = false;
    this.dropPending();
    this.run.clear();
    this.giveUpSignIn();
    this.ownServer = undefined;
    try {
      if (this.readLoginItem() !== null) this.options.loginItem!.write(false);
    } catch {
      this.options.log?.('setting_not_saved');
    }
    this.changed();
    return this.view(controller.state());
  }

  /** Hosts the data kept here when hosting was removed. */
  async takeUp(account?: unknown): Promise<HostView> {
    await this.ready;
    if (account !== undefined && !parseAccount(account)) return this.refuse('invalid_input');
    const result = await this.options.backups?.takeUp().catch(() => ({ ok: false, code: 'unexpected' }) as const);
    if (!result?.ok) {
      const code = result?.code;
      return this.refuse(code === 'busy' || code === 'already_set_up' || code === 'take_up_blocked' ? code : 'not_taken_up');
    }
    return this.start(account);
  }

  /** First setup, then the first start. */
  async setUp(value: unknown): Promise<HostView> {
    const { controller } = this.options;
    if (this.underWay()) return this.refuse('busy');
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
      // Looked at again, with nothing awaited before it is marked as under way.
      if (this.underWay()) throw new HostControlError('busy');
      // Counted once it is taken: one that is refused has asked nothing of hosting.
      this.asks++;
      this.firstStart = true;
      this.dropPending();
      this.run.begin('setup');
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

  /** Whether hosting is being set up, started, stopped or changed. */
  private underWay(): boolean {
    const { phase } = this.options.controller.state();
    return this.starting !== null || this.firstStart || this.restarting || Boolean(this.options.backups?.working()) || ['downloading', 'setting-up', 'starting', 'updating', 'stopping'].includes(phase);
  }

  private giveUpSignIn(): void {
    this.signingIn?.abort();
    this.signingIn = undefined;
    this.ownHost = undefined;
  }

  private async signIn(account: TypedAccount | null, typed = false): Promise<void> {
    const { connectOwnHost, controller } = this.options;
    if (!connectOwnHost) return;
    await this.signInBy(async (signal) => {
      const config = await controller.config();
      if (!config) return 'failed';
      this.ownServer = `host:${config.hostId}`;
      const host = { hostId: config.hostId, name: config.displayName, addresses: [`127.0.0.1:${config.port}`] };
      if (!account) return connectOwnHost(host, null, signal);
      const { name, email, password } = account;
      if (name !== undefined) {
        const made = await controller.accounts({ task: 'addAdmin', email, name, password });
        if (!made.ok) return made.error.code === 'user_exists' ? 'email_used' : 'failed';
        if (signal.aborted) return 'failed';
      }
      const result = await connectOwnHost(host, { email, password }, signal, typed);
      // The server answers a locked or disabled account as it does a wrong password; this computer may know.
      return result === 'wrong_password' ? this.whyRefused(email) : result;
    });
  }

  private async whyRefused(email: string): Promise<ConnectResult> {
    const found = await this.accounts();
    const account = found.ok ? found.accounts.find((a) => a.email.toLowerCase() === email.toLowerCase()) : undefined;
    if (account?.disabled) return 'disabled';
    if (account?.provider) return 'provider';
    return account?.locked ? 'locked' : 'wrong_password';
  }

  /** One sign-in at a time, with a time limit. */
  private async signInBy(attempt: (signal: AbortSignal) => Promise<ConnectResult>): Promise<void> {
    const { connectLimitMs = CONNECT_LIMIT_MS } = this.options;
    if (this.ownHost === 'connecting') return;
    this.ownHost = 'connecting';
    this.changed();
    const limit = new AbortController();
    this.signingIn = limit;
    const timer = setTimeout(() => limit.abort(), connectLimitMs);
    const late = new Promise<ConnectResult>((resolve) => limit.signal.addEventListener('abort', () => resolve('failed')));
    const result = await Promise.race([attempt(limit.signal), late]).catch(() => 'failed' as const);
    clearTimeout(timer);
    if (this.signingIn !== limit) return;
    this.ownHost = result;
    // The host runs either way, and the person can sign in from the hosting window.
    if (this.ownHost === 'failed') this.options.log?.('own_host_sign_in_failed');
    this.changed();
  }

  /** Signing this app in to its own server, asked for again. */
  async connect(): Promise<HostView> {
    await this.ready;
    if (this.options.controller.state().phase === 'running') void this.signIn(null);
    return this.view(this.options.controller.state());
  }

  /** Signing in with an account the person typed, which is made first where it has a name. */
  async signInWith(value: unknown): Promise<HostView> {
    await this.ready;
    const account = parseAccount(value);
    if (!account) return this.refuse('invalid_input');
    if (this.options.backups?.working()) return this.refuse('busy');
    if (this.options.controller.state().phase !== 'running') return this.refuse('not_running');
    void this.signIn(account, true);
    return this.view(this.options.controller.state());
  }

  /** The two-factor code that a sign-in asked for. */
  async signInCode(value: unknown): Promise<HostView> {
    await this.ready;
    const { connectCode, controller } = this.options;
    if (!isText(value, 64)) return this.refuse('invalid_input');
    if (connectCode && controller.state().phase === 'running' && (this.ownHost === 'code_needed' || this.ownHost === 'wrong_code')) {
      void this.signInBy((signal) => connectCode(value.trim(), signal));
    }
    return this.view(controller.state());
  }

  /** This computer's own server, and whether this app holds a sign-in to it. What cannot be told is taken for no. */
  async accountState(): Promise<{ signedIn: boolean; server?: string }> {
    await this.ready;
    try {
      const config = await this.options.controller.config();
      if (!config) return { signedIn: false };
      return { signedIn: Boolean(this.options.signedInTo?.(config.hostId)), server: `host:${config.hostId}` };
    } catch {
      return { signedIn: false };
    }
  }

  private accountsRefusal(err: unknown): { ok: false; code: AccountsRefusal } {
    const code = err instanceof HostControlError ? err.code : null;
    return { ok: false, code: code === 'busy' || code === 'not_running' ? code : 'failed' };
  }

  async accounts(): Promise<HostAccounts> {
    await this.ready;
    try {
      const result = await this.options.controller.accounts({ task: 'listAccounts' });
      if (!result.ok || !Array.isArray(result.accounts)) return { ok: false, code: 'failed' };
      const listed = result.accounts as HostAccount[];
      // Only the fields the page may have, whatever else a task comes to say.
      const accounts = listed.map(({ name, email, admin, disabled, locked, twoFactor, provider }) => ({ name, email, admin, disabled, locked, twoFactor, provider }));
      return { ok: true, accounts, count: typeof result.count === 'number' ? result.count : accounts.length };
    } catch (err) {
      return this.accountsRefusal(err);
    }
  }

  /**
   * Sets an account's password, which signs it out everywhere. This app signs in with the new one where
   * that was its account, or where `signIn` says so.
   */
  async resetPassword(value: unknown): Promise<ResetResult> {
    await this.ready;
    const { email, password, signIn } = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>;
    if (!emailOk(email) || !passwordOk(password) || (signIn !== undefined && typeof signIn !== 'boolean')) return { ok: false, code: 'invalid_input' };
    const account = { email: email.trim(), password };
    const own = this.options.ownEmail?.()?.toLowerCase() === account.email.toLowerCase();
    try {
      const result = await this.options.controller.accounts({ task: 'resetPassword', ...account });
      if (!result.ok) {
        const code = result.error.code;
        return { ok: false, code: code === 'no_account' || code === 'account_disabled' || code === 'account_provider' ? code : 'failed' };
      }
    } catch (err) {
      return this.accountsRefusal(err);
    }
    if (signIn || own) void this.signIn(account, true);
    return { ok: true };
  }

  private dropPending(): void {
    this.pauseHeld();
    this.pending = null;
    this.heldLeft = HELD_ACCOUNT_MS;
    if (this.starting) this.starting.typed = null;
  }

  /** The start waits for the person: the typed account's time runs, and ends it. */
  private waitHeld(): void {
    if (!this.pending || this.held) return;
    const { clock = idleClock } = this.options;
    const end = new AbortController();
    this.held = { since: clock.now(), end };
    void clock.sleep(this.heldLeft, end.signal).then(() => {
      if (!end.signal.aborted) this.dropPending();
    });
  }

  private pauseHeld(): void {
    if (!this.held) return;
    // By the wall clock: a timer may not run while the computer sleeps. A clock that was set back says
    // nothing of how long it has been, so the account does not wait on.
    const waited = (this.options.clock ?? idleClock).now() - this.held.since;
    this.held.end.abort();
    this.held = undefined;
    if (waited >= 0 && waited < this.heldLeft) {
      this.heldLeft -= waited;
    } else {
      this.pending = null;
      this.heldLeft = HELD_ACCOUNT_MS;
    }
  }

  /** Once running again, this app looks whether it is still signed in. Not waited for. */
  private async signBackIn(view: Promise<HostView>): Promise<HostView> {
    const answered = await view;
    // Used once, or dropped with the start that did not happen. A start that waits for a backup folder
    // has not happened yet: it is carried on from there, given up with “Not now”, which is a stop, or
    // dropped when it has waited too long, so that the sign-in step asks for the account.
    const account = this.pending;
    if (answered.updateRefused === 'no_folder') this.waitHeld();
    else this.dropPending();
    if (this.firstStart || this.options.controller.state().phase !== 'running') return answered;
    void this.signIn(account, account !== null);
    return this.view(this.options.controller.state(), answered.refused);
  }

  /** How many times hosting has been asked to start or stop. Quitting is not one. */
  askCount(): number {
    return this.asks;
  }

  /** `account`: what to sign this app in with once the server is up. */
  start(account?: unknown): Promise<HostView> {
    const typed = account === undefined ? null : parseAccount(account);
    if (account !== undefined && !typed) return Promise.resolve(this.refuse('invalid_input'));
    // One that waits for a backup folder is not under way, and is carried on by this.
    if (this.underWay()) return Promise.resolve(this.refuse('busy'));
    this.asks++;
    const { controller } = this.options;
    return this.carry(typed, () => {
      const { phase } = controller.state();
      if (phase === 'stopped' || phase === 'failed') this.run.begin('start');
      return controller.start();
    });
  }

  /**
   * A start or "Try again". What was typed for it stays with it, and nothing is changed, until the
   * controller takes the work: `work` is called in the same turn as that is looked at.
   */
  private async carry(typed: TypedAccount | null, work: () => Promise<HostState>, first?: Promise<void>): Promise<HostView> {
    const starting = { typed };
    this.starting = starting;
    let taken = false;
    // No turn is given away where there is nothing to wait for: a Stop pressed next must come after.
    if (first) await first;
    const answered = await this.answer(async () => {
      // Stopped or quit since it was asked for: that is the last word.
      if (this.starting !== starting) return this.options.controller.state();
      if (!this.options.controller.idle()) throw new HostControlError('busy');
      taken = true;
      // The wait stops: a start at work uses none of its time.
      this.pauseHeld();
      if (starting.typed) {
        this.pending = starting.typed;
        this.heldLeft = HELD_ACCOUNT_MS;
        starting.typed = null;
      }
      return work();
    });
    if (this.starting === starting) this.starting = null;
    return taken ? this.signBackIn(Promise.resolve(answered)) : answered;
  }

  /** Starts a host that is set up and not running; anything else is left as it is. */
  async startIfStopped(): Promise<void> {
    await this.ready;
    if (!this.firstStart && !this.restarting && this.options.controller.state().phase === 'stopped') await this.start();
  }

  /** Also how a setup that is under way is cancelled. */
  stop(): Promise<HostView> {
    this.asks++;
    this.stops++;
    this.firstStart = false;
    this.restarting = false;
    this.dropPending();
    this.starting = null;
    this.run.clear();
    this.giveUpSignIn();
    return this.answer(() => this.whole().stop());
  }

  /**
   * Stops and starts hosting, unless `asWanted`. It waits first for this app's own sign-in, for a
   * backup, and for a start or an update under way, which has been told where to listen already.
   * Until the start has succeeded or failed it is shown as `starting`, so that closing the window,
   * quitting, an update, the installer and a Windows shutdown all take it for hosting. A Stop or a
   * quit meanwhile is the last word.
   */
  async restart(asWanted: () => boolean): Promise<void> {
    const busy = () => this.current().ownHost === 'connecting' || ['backing-up', 'starting', 'updating'].includes(this.current().phase);
    if (busy()) {
      await new Promise<void>((resolve) => {
        const unsubscribe = this.onChange(() => {
          if (busy()) return;
          unsubscribe();
          resolve();
        });
      });
    }
    // Stopped meanwhile by the person: that is the last word. Hosted data that is being restored or moved
    // is left alone; the choice is taken at the next start.
    if (this.current().phase !== 'running' || this.options.backups?.working() || asWanted()) return;
    const { controller } = this.options;
    this.asks++;
    const stops = this.stops;
    const works = this.works;
    this.restarting = true;
    this.dropPending();
    this.run.begin('start');
    this.giveUpSignIn();
    try {
      await this.answer(() => this.whole().stop());
      // Also not beside a server that would not stop, nor over hosted data that was changed meanwhile,
      // which is left stopped.
      if (stops === this.stops && works === this.works && controller.state().phase === 'stopped') await this.signBackIn(this.answer(() => controller.start()));
    } finally {
      this.restarting = false;
      this.changed();
    }
  }

  /** "Try again". With no finished setup it only looks again, and setup is begun by the person. */
  retry(): Promise<HostView> {
    const { controller } = this.options;
    if (this.underWay()) return Promise.resolve(this.refuse('busy'));
    this.asks++;
    // Read while nothing is taken yet, so that what follows is looked at and begun in one turn.
    const config = this.ready.then(() => controller.config()).catch(() => null);
    let set: HostConfig | null = null;
    return this.carry(null, () => {
      const removing = controller.state().failure?.code === 'removal_unfinished';
      return set && !removing ? controller.retry() : this.whole().initialize();
    }, config.then((found) => void (set = found)));
  }

  async setProjectCreation(value: unknown): Promise<HostView> {
    if (value !== 'everyone' && value !== 'admins') return this.view(this.options.controller.state(), 'invalid_input');
    return this.answer(() => this.options.controller.setProjectCreation(value));
  }

  async openLogs(): Promise<void> {
    await this.options.openLogs().catch(() => this.options.log?.('open_logs_failed'));
  }

  /**
   * Whether a server or database of this app may be running, or its hosted data is being changed. A
   * restart is hosting also between its stop and its start, as the state says.
   */
  async mayStillRun(): Promise<boolean> {
    return this.restarting || this.whole().mayStillRun().catch(() => true);
  }

  /** For quitting. Never rejects, and gives up after `limitMs` so that the app can always quit. */
  async shutdown(limitMs = QUIT_LIMIT_MS): Promise<'stopped' | 'may_still_run' | 'timed_out'> {
    this.stops++;
    this.restarting = false;
    this.dropPending();
    this.starting = null;
    this.giveUpSignIn();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<'timed_out'>((resolve) => (timer = setTimeout(() => resolve('timed_out'), limitMs)));
    const stopped = this.whole().shutdown().then(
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
