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

/** `people` leaves out this app's own sign-in. */
export function quitQuestion(people: number, t: (english: string) => string): Question {
  const who = people ? t('People connected: {count}').replace('{count}', String(people)) : t('Nobody else is connected.');
  return {
    message: t('Stop hosting and quit?'),
    detail: `${who}\n\n${t('Their changes are kept on their computers and sync when you host again.')}`,
    buttons: [t('Stop hosting and quit'), t('Cancel')],
  };
}

/** Asked before stopping from the notification area, where others are connected. */
export function stopQuestion(people: number, t: (english: string) => string): Question {
  return {
    message: t('Stop hosting?'),
    detail: `${t('People connected: {count}').replace('{count}', String(people))}\n\n${t('Their changes are kept on their computers and sync when you host again.')}`,
    buttons: [t('Stop hosting'), t('Keep hosting')],
  };
}

/**
 * Whether a window has yet to ask about unsaved changes. A page that hung cannot ask, and its
 * window closes without it (main.ts), so it must not stand in front of the question about hosting.
 */
export const questionPending = (windows: Iterable<{ unsaved: boolean; confirmed: boolean; hung: boolean }>): boolean =>
  [...windows].some((w) => w.unsaved && !w.confirmed && !w.hung);

export interface QuitGateOptions {
  view: () => Pick<HostView, 'phase' | 'people'>;
  /** A window still has its question about unsaved changes to ask, which comes first. */
  pending: () => boolean;
  /** True: stop hosting and quit. */
  ask: (people: number) => Promise<boolean>;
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
    const { phase, people } = options.view();
    if (agreed || sessionEnding || !hostingOn(phase) || options.pending()) return;
    event.preventDefault();
    if (asking) return;
    asking = true;
    void options
      .ask(people ?? 0)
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
export async function stopFromTray(options: { people: number; ask: () => Promise<boolean>; stop: () => Promise<unknown>; after: () => void }): Promise<void> {
  if (options.people && !(await options.ask().catch(() => false))) return;
  await options.stop();
  options.after();
}

/** A shutdown that has not happened by now was called off. */
export const SESSION_RESUME_MS = 60_000;

export interface SessionEndOptions {
  hosting: () => boolean;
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
      if (hosting || starting) stopped = options.stop().catch(() => undefined);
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
