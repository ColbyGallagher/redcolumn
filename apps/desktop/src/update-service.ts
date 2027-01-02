import { t } from './i18n';
import { parseReleaseNotes, type RawReleaseNotes, type UpdateNoteSection } from './release-notes';
import { isNewer } from './version';

export type { UpdateNoteSection };

/**
 * Where the app stands on updates. `available` means a newer version exists that the app cannot
 * install by itself (the person opens `url`); `downloading` and `ready` are the in-app path.
 */
export interface UpdateState {
  status: 'idle' | 'checking' | 'latest' | 'available' | 'downloading' | 'ready' | 'unavailable';
  current: string;
  latest?: string;
  /** The release page, for `available`. */
  url?: string;
  /** Whole percent, for `downloading`. */
  percent?: number;
  /** Fixes and features in `latest`, parsed from the release notes. */
  notes?: UpdateNoteSection[];
}

/** The part of electron-updater's AppUpdater this service uses, so a test can stand in for it. */
export interface NativeUpdater {
  on(event: 'update-available' | 'update-downloaded', listener: (info: { version: string; releaseNotes?: RawReleaseNotes }) => void): unknown;
  on(event: 'update-not-available', listener: () => void): unknown;
  on(event: 'download-progress', listener: (progress: { percent: number }) => void): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
  /**
   * With autoDownload, the result carries the download and the token that cancels it. A check made
   * while a download is running returns that same download, so only cancelling it starts a new one.
   */
  checkForUpdates(): Promise<{ cancellationToken?: { cancel(): void }; downloadPromise?: Promise<unknown> | null } | null>;
  quitAndInstall(isSilent: boolean, isForceRunAfter: boolean): void;
  /** Whether a downloaded update installs when the app quits. */
  autoInstallOnAppQuit?: boolean;
}

export interface UpdateServiceOptions {
  current: string;
  /** Downloads and installs by itself (Windows installer builds). Null: only tell the person. */
  native: NativeUpdater | null;
  /** The newest published release (tag, page and optional release notes body), or null when it cannot be read. */
  fetchLatest: () => Promise<{ tag: string; url: string; body?: string } | null>;
  /** Documents have unsaved changes, so the app must not restart on its own. */
  hasUnsavedChanges: () => boolean;
  /**
   * When the native updater fails (the Mac's, which cannot always replace the app), offer the
   * release page as an update without a native updater does, instead of saying nothing.
   */
  releasePageOnError?: boolean;
  /**
   * Run before the installer is started by hand, which replaces files that a hosted server runs
   * from, and starts before the app begins to quit: stops hosting. Resolves to what starts it again
   * if the install is called off after all, `declined` if the person would not have it stopped, or
   * `null` if it would not stop.
   */
  beforeInstall?: () => Promise<(() => void) | 'declined' | null>;
  /** A download with no progress for this long counts as stalled, so a check can start over. Default 10 minutes. */
  stallMs?: number;
  /** How long to wait for a cancelled download to stop before giving up until the next launch. Default 10 seconds. */
  stopWaitMs?: number;
  now?: () => number;
}

export type InstallResult = { ok: true } | { ok: false; reason: string };

/** Whether this build updates itself: the packaged Windows app, on x64 or on Arm. */
export function canSelfUpdate(opts: { packaged: boolean; platform: string; arch: string }): boolean {
  return opts.packaged && opts.platform === 'win32' && (opts.arch === 'x64' || opts.arch === 'arm64');
}

/** Whether the Mac app updates itself (mac-update.ts): the packaged app, on Apple Silicon or Intel. */
export function canSelfUpdateMac(opts: { packaged: boolean; platform: string; arch: string }): boolean {
  return opts.packaged && opts.platform === 'darwin' && (opts.arch === 'x64' || opts.arch === 'arm64');
}

/**
 * The update file electron-updater reads from the release, without the .yml. Null is the default,
 * latest.yml, which describes the x64 installer. Windows on Arm reads latest-arm64.yml instead:
 * following latest.yml would replace a native arm64 install with the x64 build. The arm64 package
 * script sets the same name as the channel, so the release workflow uploads that file.
 */
export function updateChannel(arch: string): string | null {
  return arch === 'arm64' ? 'latest-arm64' : null;
}

/**
 * Checks for a newer release and, where the platform allows, downloads it in the background and
 * waits until the person clicks Restart to update.
 */
export class UpdateService {
  state: UpdateState;
  /** Called whenever `state` changes. */
  onChange: (state: UpdateState) => void = () => undefined;
  private pending: Promise<UpdateState> | null = null;
  private readonly opts: UpdateServiceOptions;
  /** When the download last made progress. */
  private progressAt = 0;
  /** The running download: cancelling it is the only way to start over (see NativeUpdater.checkForUpdates). */
  private download: { cancel(): void; done: Promise<void> } | null = null;
  private fallback: Promise<void> | null = null;
  private installing: Promise<InstallResult> | null = null;
  /** How often the native updater has reported a failure. */
  private failures = 0;
  /** Parsed release notes cached for a version being downloaded or ready. */
  private releaseNotes: { version: string; notes: UpdateNoteSection[] } | null = null;
  /** Version whose release notes are currently being fetched from GitHub. */
  private fetchingNotesFor: string | null = null;

  constructor(opts: UpdateServiceOptions) {
    this.opts = opts;
    this.state = { status: 'idle', current: opts.current };
    const native = opts.native;
    if (!native) return;
    native.on('update-available', (info) => {
      this.progressAt = this.now();
      this.applyNotes(info.version, info.releaseNotes);
      const notes = this.notesFor(info.version);
      this.set({ status: 'downloading', latest: info.version, percent: 0, ...(notes ? { notes } : {}) });
    });
    native.on('update-not-available', () => this.set({ status: 'latest' }));
    native.on('download-progress', (progress) => {
      const percent = Math.max(0, Math.min(100, Math.floor(progress.percent)));
      this.progressAt = this.now();
      if (this.state.status === 'downloading' && this.state.percent !== percent) {
        const notes = this.notesFor(this.state.latest);
        this.set({ status: 'downloading', latest: this.state.latest, percent, ...(notes ? { notes } : {}) });
      }
    });
    native.on('update-downloaded', (info) => {
      this.applyNotes(info.version, info.releaseNotes);
      const notes = this.notesFor(info.version);
      this.set({ status: 'ready', latest: info.version, ...(notes ? { notes } : {}) });
    });
    native.on('error', () => {
      this.failures++;
      // A failed download is retried at the next launch; the person is not told twice.
      if (this.state.status === 'ready') return;
      if (opts.releasePageOnError) void this.fallBack();
      else this.set({ status: 'unavailable' });
    });
  }

  /** Looks for a newer version. A download or a finished download is not disturbed, unless the download stalled. */
  check(): Promise<UpdateState> {
    const stalled = this.state.status === 'downloading' && this.now() - this.progressAt > (this.opts.stallMs ?? 10 * 60_000);
    if ((this.state.status === 'downloading' && !stalled) || this.state.status === 'ready') return Promise.resolve(this.state);
    this.pending ??= (stalled ? this.restartStalled() : this.run()).finally(() => (this.pending = null));
    return this.pending;
  }

  /** Restarts into a downloaded update, unless that would lose unsaved work. */
  install(): InstallResult | Promise<InstallResult> {
    const native = this.opts.native;
    if (!native || this.state.status !== 'ready') return { ok: false, reason: 'There is no update ready to install.' };
    if (this.opts.hasUnsavedChanges()) return { ok: false, reason: 'Save or close the documents with unsaved changes first.' };
    const { beforeInstall } = this.opts;
    if (!beforeInstall) return this.restartInto(native);
    // Asked again while hosting stops, it is the same install.
    this.installing ??= beforeInstall()
      .catch(() => null)
      .then((resume): InstallResult => {
        // Their own answer: there is nothing to tell them.
        if (resume === 'declined') return { ok: false, reason: '' };
        if (!resume) return { ok: false, reason: t('Hosting could not be stopped, so the update was not installed. Quit redcolumn and open it again.') };
        // Looked at again: stopping takes a while, and the windows were open for it.
        if (this.opts.hasUnsavedChanges()) {
          resume();
          return { ok: false, reason: 'Save or close the documents with unsaved changes first.' };
        }
        const result = this.restartInto(native);
        if (!result.ok) resume();
        return result;
      })
      .finally(() => (this.installing = null));
    return this.installing;
  }

  /** Whether quitting now runs the installer. */
  installsOnQuit(): boolean {
    return this.state.status === 'ready' && this.opts.native?.autoInstallOnAppQuit === true;
  }

  /** Leaves a downloaded update for another time: something its installer would replace may still be running. */
  holdInstallOnQuit(): void {
    if (this.opts.native) this.opts.native.autoInstallOnAppQuit = false;
  }

  private restartInto(native: NativeUpdater): InstallResult {
    const before = this.failures;
    native.quitAndInstall(true, true);
    // electron-updater says why before it returns, and does not quit, where it has nothing to run.
    if (this.failures !== before) return { ok: false, reason: t('The update could not be installed.') };
    return { ok: true };
  }

  private async run(): Promise<UpdateState> {
    this.set({ status: 'checking' });
    try {
      if (this.opts.native) {
        const result = await this.opts.native.checkForUpdates();
        if (result?.downloadPromise && result.cancellationToken) {
          const download = { cancel: () => result.cancellationToken!.cancel(), done: result.downloadPromise.then(() => undefined, () => undefined) };
          this.download = download;
          void download.done.then(() => {
            if (this.download === download) this.download = null;
          });
        }
      } else await this.checkRelease();
    } catch {
      if (this.opts.releasePageOnError) await this.fallBack();
      else this.set({ status: 'unavailable' });
    }
    if (this.fallback) await this.fallback;
    // The native updater reports through its events; one that said nothing leaves the check unanswered.
    if (this.state.status === 'checking') this.set({ status: 'unavailable' });
    return this.state;
  }

  /**
   * A download that made no progress for a while: cancel it, wait for electron-updater to let go of
   * it, then check again so a fresh download starts. A download that will not stop is left to the
   * next launch.
   */
  private async restartStalled(): Promise<UpdateState> {
    const download = this.download;
    this.download = null;
    if (download) {
      download.cancel();
      const stopped = await Promise.race([download.done.then(() => true), new Promise<boolean>((r) => setTimeout(r, this.opts.stopWaitMs ?? 10_000, false))]);
      // It finished after all.
      if (this.state.status === 'ready') return this.state;
      if (!stopped) {
        this.set({ status: 'unavailable' });
        return this.state;
      }
    }
    return this.run();
  }

  /** The release page instead of the in-app update (releasePageOnError). Overlapping failures share one look. */
  private fallBack(): Promise<void> {
    this.fallback ??= this.checkRelease()
      .catch(() => this.set({ status: 'unavailable' }))
      .finally(() => (this.fallback = null));
    return this.fallback;
  }

  private async checkRelease() {
    const release = await this.opts.fetchLatest();
    if (!release) this.set({ status: 'unavailable' });
    else if (isNewer(release.tag, this.opts.current)) {
      const latest = release.tag.replace(/^v/, '');
      const notes = parseReleaseNotes(release.body);
      this.set({ status: 'available', latest, url: release.url, ...(notes.length > 0 ? { notes } : {}) });
    } else this.set({ status: 'latest' });
  }

  private notesFor(version: string | undefined): UpdateNoteSection[] | undefined {
    return version && this.releaseNotes?.version === version && this.releaseNotes.notes.length > 0 ? this.releaseNotes.notes : undefined;
  }

  private applyNotes(version: string, raw?: RawReleaseNotes) {
    const parsed = parseReleaseNotes(raw);
    if (parsed.length > 0) {
      this.releaseNotes = { version, notes: parsed };
      return;
    }
    if (this.notesFor(version) || this.fetchingNotesFor === version) return;
    this.fetchingNotesFor = version;
    void this.opts
      .fetchLatest()
      .then((release) => {
        if (!release?.body) return;
        if (release.tag.replace(/^v/, '') !== version) return;
        const notes = parseReleaseNotes(release.body);
        if (notes.length === 0) return;
        this.releaseNotes = { version, notes };
        if ((this.state.status === 'downloading' || this.state.status === 'ready') && this.state.latest === version) {
          const { current: _current, ...rest } = this.state;
          this.set({ ...rest, notes });
        }
      })
      .catch(() => undefined)
      .finally(() => {
        if (this.fetchingNotesFor === version) this.fetchingNotesFor = null;
      });
  }

  private now() {
    return (this.opts.now ?? Date.now)();
  }

  private set(next: Omit<UpdateState, 'current'>) {
    this.state = { ...next, current: this.opts.current };
    this.onChange(this.state);
  }
}
