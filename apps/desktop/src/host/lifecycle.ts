// What the app does about hosting when it is closed, quit or the computer is left alone (plan 6.3).
// No Electron imports, so it runs under node --test; lifecycleGlue.ts gives it the real app.
import type { HostView } from './bridge';

export type HostPhase = HostView['phase'];

/** Whether others are served now. */
export const serving = (phase: HostPhase): boolean => phase === 'running' || phase === 'backing-up';

/** Whether there is something that quitting would stop. */
export const hostingOn = (phase: HostPhase): boolean => serving(phase) || phase === 'starting' || phase === 'updating';

export interface Question {
  message: string;
  detail: string;
  /** The first goes ahead, the second keeps things as they are. */
  buttons: [string, string];
}

/** While a restore runs, what going ahead stops is the restore: hosting is off for it. */
const restoreQuestion = (message: string, go: string, t: (english: string) => string): Question => ({
  message,
  detail: t('What is hosted on this computer stays as it was. If the restored copy is already being put in place, that is finished first.'),
  buttons: [go, t('Keep restoring')],
});

/** `people` leaves out this app's own sign-in. */
export function quitQuestion(people: number, t: (english: string) => string, restoring = false): Question {
  if (restoring) return restoreQuestion(t('Stop the restore and quit?'), t('Stop the restore and quit'), t);
  const who = people ? t('People connected: {count}').replace('{count}', String(people)) : t('Nobody else is connected.');
  return {
    message: t('Stop hosting and quit?'),
    detail: `${who}\n\n${t('Their changes are kept on their computers and sync when you host again.')}`,
    buttons: [t('Stop hosting and quit'), t('Cancel')],
  };
}

/** Asked before stopping from the notification area, where others are connected. */
export function stopQuestion(people: number, t: (english: string) => string, restoring = false): Question {
  if (restoring) return restoreQuestion(t('Stop the restore?'), t('Stop the restore'), t);
  return {
    message: t('Stop hosting?'),
    detail: `${t('People connected: {count}').replace('{count}', String(people))}\n\n${t('Their changes are kept on their computers and sync when you host again.')}`,
    buttons: [t('Stop hosting'), t('Keep hosting')],
  };
}

/** Asked before "Restart and update" stops a host. */
export function updateQuestion(people: number, t: (english: string) => string, restoring = false): Question {
  if (restoring) return restoreQuestion(t('Stop the restore and update?'), t('Stop the restore and update'), t);
  const who = people ? t('People connected: {count}').replace('{count}', String(people)) : t('Nobody else is connected.');
  return {
    message: t('Stop hosting and update?'),
    detail: `${who}\n\n${t('Their changes are kept on their computers and sync when you host again.')}`,
    buttons: [t('Stop hosting and update'), t('Cancel')],
  };
}

/**
 * Whether a window has yet to ask about unsaved changes. A page that hung cannot ask, and its
 * window closes without it (main.ts), so it must not stand in front of the question about hosting.
 */
export const questionPending = (windows: Iterable<{ unsaved: boolean; confirmed: boolean; hung: boolean }>): boolean =>
  [...windows].some((w) => w.unsaved && !w.confirmed && !w.hung);

export interface QuitGateOptions {
  view: () => Pick<HostView, 'phase' | 'people' | 'busy'>;
  /** A window still has its question about unsaved changes to ask, which comes first. */
  pending: () => boolean;
  /** True: stop hosting (or the restore) and quit. */
  ask: (people: number, restoring: boolean) => Promise<boolean>;
  quit: () => void;
  /** The person kept hosting: the app carries on as it was. */
  cancelled: () => void;
}

/**
 * For `before-quit`: holds a quit that would stop hosting until the person has agreed to it. With
 * unsaved changes it lets the windows ask about those first; the last of them asks to quit again,
 * and this asks then.
 */
export function createQuitGate(options: QuitGateOptions) {
  let agreed = false;
  let asking = false;
  return (event: { preventDefault: () => void }, sessionEnding: boolean): void => {
    const { phase, people, busy } = options.view();
    // A workspace being moved or deleted cannot be called off: the quit waits for it (createQuitHold).
    const restoring = busy === 'restore';
    if (agreed || sessionEnding || !(hostingOn(phase) || restoring) || options.pending()) return;
    event.preventDefault();
    if (asking) return;
    asking = true;
    void options
      .ask(people ?? 0, restoring)
      // A question that could not be shown must not leave an app that cannot be quit.
      .catch(() => true)
      .then((yes) => {
        asking = false;
        if (!yes) return options.cancelled();
        // For the quit started here and no other: app.quit() comes through the gate before it returns.
        agreed = true;
        options.quit();
        agreed = false;
      });
  };
}

/** "Stop hosting" at the icon. With others connected it asks first, and a question that fails is a no. */
export async function stopFromTray(options: { people: number; restoring?: boolean; ask: () => Promise<boolean>; stop: () => Promise<unknown>; after: () => void }): Promise<void> {
  if ((options.people || options.restoring) && !(await options.ask().catch(() => false))) return;
  await options.stop();
  options.after();
}

/** A shutdown that has not happened by now was called off. */
export const SESSION_RESUME_MS = 60_000;

export interface SessionEndOptions {
  hosting: () => boolean;
  /** A restore or workspace change runs: stopped with the rest, and not begun again. */
  working?: () => boolean;
  stop: () => Promise<unknown>;
  start: () => Promise<unknown>;
  /** For good: the app is going. */
  shutdown: () => Promise<unknown>;
  /** How many times hosting has been asked to start or stop, by anyone (HostBridge.askCount). */
  asks: () => number;
  /** A shutdown was called off, and what was owed because of it is done. */
  over?: () => void;
  limitMs?: number;
}

/**
 * Windows shutting down or signing out. Nothing is asked and nothing waits. Hosting stops at the
 * first word of it, which leaves the server and the database the most time, and starts again if the
 * session carries on after all (another program can stop a shutdown), unless someone has started or
 * stopped it in the meantime.
 */
export function createSessionEnd(options: SessionEndOptions) {
  let gone = false;
  /** A called-off shutdown's start of hosting, until it is done. `started`: it is under way. */
  let owed: { asked: number; started: boolean } | null = null;
  let wait: { asked: number; was: boolean; timer: ReturnType<typeof setTimeout> } | undefined;
  // Anyone at the app asking something of hosting shows that the session is carrying on.
  const waiting = () => wait !== undefined && options.asks() === wait.asked;

  const calledOff = (): void => {
    const { asked, was } = wait!;
    wait = undefined;
    if (!was || options.asks() !== asked) return options.over?.();
    const mine: NonNullable<typeof owed> = { asked, started: false };
    owed = mine;
    void stopped
      .then(() => {
        // Looked at again: the stop may have taken until now, and Windows may have asked again.
        if (owed !== mine || options.asks() !== mine.asked) return undefined;
        mine.started = true;
        const started = options.start();
        // Our own start is counted, and is not someone else's last word.
        mine.asked = options.asks();
        return started;
      })
      .catch(() => undefined)
      .then(() => {
        if (owed === mine) owed = null;
        options.over?.();
      });
  };
  let stopped: Promise<unknown> = Promise.resolve();

  return {
    ending: () => gone || waiting(),
    /** Hosting is off for a shutdown, and is to be started again if that does not happen. */
    resuming: () => owed !== null || (waiting() && wait!.was),
    /** `query-session-end`. Each window reports it; the first counts. */
    query(): void {
      if (gone || waiting()) return;
      clearTimeout(wait?.timer);
      const hosting = options.hosting();
      // Asked again before a called-off shutdown was made good: that start is still owed.
      const carried = owed !== null && options.asks() === owed.asked;
      // A start that is still reading its settings does not count as hosting yet, but soon would.
      const starting = carried && owed!.started;
      owed = null;
      const was = hosting || carried;
      // With the earlier stop perhaps still under way, it is that one the next start waits for.
      if (hosting || starting || options.working?.()) stopped = options.stop().catch(() => undefined);
      else if (!carried) stopped = Promise.resolve();
      // Counted after the stop above, which is our own.
      wait = { asked: options.asks(), was, timer: setTimeout(calledOff, options.limitMs ?? SESSION_RESUME_MS) };
    },
    /** `session-end`: it is happening. */
    end(): void {
      clearTimeout(wait?.timer);
      wait = undefined;
      owed = null;
      gone = true;
      void options.shutdown().catch(() => undefined);
    },
  };
}

export interface Blocker {
  start: () => number;
  stop: (id: number) => void;
}

export interface AwakeHosting {
  onChange: (listener: () => void) => unknown;
  settings: () => Promise<{ keepAwake: boolean }>;
  current: () => { phase: HostPhase };
}

/** Holds the computer's sleep off, once, while others are served and the setting says so. */
export function keepComputerAwake(hosting: AwakeHosting, blocker: Blocker): void {
  let id: number | undefined;
  hosting.onChange(() => {
    void hosting.settings().then(({ keepAwake }) => {
      // The phase is looked at after the file is read, so that a stop meanwhile is not missed.
      const wanted = keepAwake && serving(hosting.current().phase);
      if (wanted && id === undefined) id = blocker.start();
      else if (!wanted && id !== undefined) {
        blocker.stop(id);
        id = undefined;
      }
    });
  });
}

/** The server has 15 s to stop and the database 60 s, as when quitting. */
export const STOP_LIMIT_MS = 90_000;

export interface UpdateStopOptions {
  current: () => Pick<HostView, 'phase' | 'people' | 'busy'>;
  /** True: stop hosting (or the restore) and update. */
  ask: (people: number, restoring: boolean) => Promise<boolean>;
  stop: () => Promise<unknown>;
  /** Whether a server or database of this app may be running (HostBridge.mayStillRun). */
  mayStillRun: () => Promise<boolean>;
  start: () => Promise<unknown>;
  /** Tells the app the installer starts that hosting was on. */
  marker: { set: () => Promise<unknown>; clear: () => Promise<unknown> };
  limitMs?: number;
}

/**
 * `UpdateService.beforeInstall`: stops hosting so that the installer replaces no file in use.
 * `declined` if the person would not; `null` if something may still be running; else what takes it
 * back, should the install be called off.
 */
export async function stopForUpdate(options: UpdateStopOptions): Promise<(() => void) | 'declined' | null> {
  const { phase, people, busy } = options.current();
  const was = hostingOn(phase);
  const restoring = busy === 'restore';
  // A question that could not be shown leaves hosting alone; the update installs at the next quit.
  if ((was || restoring) && !(await options.ask(people ?? 0, restoring).catch(() => false))) return 'declined';
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), options.limitMs ?? STOP_LIMIT_MS)));
  const stopped = await Promise.race([options.stop().then(() => true), late]);
  clearTimeout(timer);
  if (!stopped || (await options.mayStillRun())) return null;
  if (was) await options.marker.set().catch(() => undefined);
  return () => {
    if (!was) return;
    void options.marker
      .clear()
      .catch(() => undefined)
      .then(() => options.start())
      .catch(() => undefined);
  };
}

export interface InstallerStopOptions {
  state: () => Promise<{ phase: HostPhase }>;
  mayStillRun: () => Promise<boolean>;
  marker: { set: () => Promise<void> };
  stop: () => Promise<unknown>;
}

/**
 * An installer run by hand, or the uninstaller, asks before it closes the app. Nothing is asked
 * here and no window is touched: the installer waits for the database to have gone. Hosting that
 * was on is started again at the next start, as after an update.
 */
export async function stopForInstaller(options: InstallerStopOptions): Promise<void> {
  const on = hostingOn((await options.state()).phase);
  // Noted first: with no window, the app ends as soon as hosting has stopped.
  if (on) await options.marker.set().catch(() => undefined);
  // Also a database left from before, which is not hosting and is not resumed.
  if (on || (await options.mayStillRun())) await options.stop();
}

/** What a quit needs to know of an update waiting to be installed (QuitHoldOptions). */
export const installerHooks = (updater: () => { installsOnQuit: () => boolean; holdInstallOnQuit: () => void } | null) => ({
  installsOnQuit: () => updater()?.installsOnQuit() ?? false,
  callOffInstall: () => updater()?.holdInstallOnQuit(),
});

export interface QuitHoldOptions {
  /** Stops the server and the database; never rejects, and gives up after a limit. */
  shutdown: () => Promise<string>;
  quit: () => void;
  /** Whether an installer starts once the app has quit. */
  installsOnQuit: () => boolean;
  callOffInstall: () => void;
  relaunch: (args: string[]) => void;
  log: (outcome: string) => void;
}

/**
 * For `will-quit`, when the windows have closed: the quit is held until the server and the database
 * have stopped. electron-updater starts the installer at `quit`, which comes after, so it never
 * runs over files still in use; where they may be, it does not run at all.
 */
export function createQuitHold(options: QuitHoldOptions) {
  let stopped = false;
  let stopping = false;
  let again: string[] | null = null;
  return {
    /**
     * A second launch while stopping. Meanwhile there is no window and this copy still holds the
     * single-instance lock, so what it was asked for is kept and the app starts again with it.
     */
    secondInstance(args: string[]): void {
      if (!stopping) return;
      // A later launch adds what it names to what an earlier one did.
      again = again ? [...again, ...args.filter((arg) => !again!.includes(arg))] : args;
    },
    willQuit(event: { preventDefault: () => void }): void {
      if (stopped) return;
      event.preventDefault();
      if (stopping) return;
      stopping = true;
      void options.shutdown().then((outcome) => {
        if (outcome !== 'stopped') {
          options.log(outcome);
          options.callOffInstall();
        }
        stopped = true;
        // Not beside an installer, which is replacing the app.
        if (again && !options.installsOnQuit()) options.relaunch(again);
        options.quit();
      });
    },
  };
}
