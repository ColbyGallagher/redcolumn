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
        agreed = true;
        options.quit();
      });
  };
}

/** A shutdown that has not happened by now was called off. */
export const SESSION_RESUME_MS = 60_000;

export interface SessionEndOptions {
  hosting: () => boolean;
  stop: () => Promise<unknown>;
  start: () => Promise<unknown>;
  /** For good: the app is going. */
  shutdown: () => Promise<unknown>;
  limitMs?: number;
}

/**
 * Windows shutting down or signing out. Nothing is asked and nothing waits. Hosting stops at the
 * first word of it, which leaves the server and the database the most time, and starts again if the
 * session carries on after all (another program can stop a shutdown).
 */
export function createSessionEnd(options: SessionEndOptions) {
  let ending = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    ending: () => ending,
    /** `query-session-end`. Each window reports it; the first counts. */
    query(): void {
      if (ending) return;
      ending = true;
      const was = options.hosting();
      const stopped = was ? options.stop().catch(() => undefined) : Promise.resolve();
      timer = setTimeout(() => {
        ending = false;
        if (was) void stopped.then(() => options.start()).catch(() => undefined);
      }, options.limitMs ?? SESSION_RESUME_MS);
    },
    /** `session-end`: it is happening. */
    end(): void {
      clearTimeout(timer);
      ending = true;
      void options.shutdown().catch(() => undefined);
    },
  };
}

export interface Blocker {
  start: () => number;
  stop: (id: number) => void;
}

/** One hold on the computer's sleep, taken and let go as wanted. */
export function createKeepAwake(blocker: Blocker) {
  let id: number | undefined;
  return (wanted: boolean): void => {
    if (wanted && id === undefined) id = blocker.start();
    else if (!wanted && id !== undefined) {
      blocker.stop(id);
      id = undefined;
    }
  };
}
