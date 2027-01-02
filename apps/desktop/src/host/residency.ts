// Whether the app stays on in the notification area with no window, and what it shows there (plan 6.3).
// No Electron imports, so it runs under node --test; lifecycleGlue.ts gives it the real app.
import type { HostView } from './bridge';
import { serving, type HostPhase } from './lifecycle';

export type TrayAction = 'open' | 'invite' | 'stop' | 'retry' | 'quit';

export interface TrayModel {
  /** What hosting is doing, shown in the menu and on the icon. */
  status: string;
  actions: { id: TrayAction; label: string }[];
}

/**
 * Whether hosting is meant to be on, which is when closing the windows leaves it running. A failure
 * or a stop on the way leaves it as it was.
 */
export function wantedAfter(wanted: boolean, phase: HostPhase): boolean {
  if (serving(phase) || phase === 'starting' || phase === 'updating') return true;
  if (phase === 'failed' || phase === 'stopping') return wanted;
  return false;
}

/** The hosting window's words where nobody else is connected (web, hosting/networkText.ts). */
function alone({ others, reachable }: HostView, t: (english: string) => string): string {
  if (others === 'local' || (!others && reachable === false)) return t('Hosting. Only this computer can use it.');
  if (others === 'shut') return t('Hosting. Windows may be keeping others out.');
  if (others === 'waiting' || others === 'unsure') return t('Hosting. Waiting for the first person to connect.');
  return t('Hosting. Nobody else is connected yet.');
}

function statusLine(view: HostView, t: (english: string) => string): string {
  const { phase, step, people, busy } = view;
  if (busy === 'remove') return t('Removing hosting…');
  if (busy) return busy === 'restore' ? t('Restoring a backup…') : t('Moving hosted data…');
  if (serving(phase)) return people ? t('Hosting. People connected: {count}').replace('{count}', String(people)) : alone(view, t);
  if (phase === 'failed') return t('Hosting stopped because of a problem.');
  if (phase === 'stopping') return t('Stopping…');
  return step === 'waiting' ? t('Hosting stopped unexpectedly. Trying again…') : t('Starting…');
}

export function trayModel(view: HostView, t: (english: string) => string): TrayModel {
  const action = (id: TrayAction, label: string) => ({ id, label });
  const actions = [action('open', t('Open redcolumn'))];
  // An invitation another computer cannot use is not offered, as in the hosting window.
  if (serving(view.phase) && view.reachable && view.others !== 'shut') actions.push(action('invite', t('Invite people…')));
  if (view.busy) {
    // A workspace being moved or deleted cannot be stopped.
    if (view.busy === 'restore') actions.push(action('stop', t('Stop the restore')));
  } else if (view.phase === 'failed') actions.push(action('retry', t('Try again')));
  else if (view.phase !== 'stopping') actions.push(action('stop', t('Stop hosting')));
  actions.push(action('quit', t('Quit')));
  return { status: statusLine(view, t), actions };
}

/** Shown while the server and the database stop, when nothing can be asked of them any more. */
export const quittingModel = (t: (english: string) => string): TrayModel => ({ status: t('Stopping…'), actions: [] });

export interface ResidencyOptions {
  view: () => HostView;
  windows: () => number;
  /** Shows, changes or (`null`) removes the icon. */
  tray: (model: TrayModel | null) => void;
  notify: (text: string) => void;
  /** True the first time it is asked, which is then remembered. */
  firstStillHosting: () => Promise<boolean>;
  quit: () => void;
  /** The app or Windows is closing down: hosting stopping then changes nothing here. */
  ending: () => boolean;
  /** Hosting is off for a shutdown that may not happen, and will then be started again. */
  resuming: () => boolean;
  /** The app has no window on purpose (`true`), or has one again. */
  background: (on: boolean) => void;
  t: (english: string) => string;
}

export function createResidency(options: ResidencyOptions) {
  const { t } = options;
  let wanted = false;
  /** Served since it was last stopped, or started at sign-in: only then is a failure stayed for. */
  let kept = false;
  let background = false;
  let phase: HostPhase | undefined;
  const stayInBackground = (on: boolean) => {
    background = on;
    options.background(on);
  };
  const draw = (view: HostView) => options.tray(wanted ? trayModel(view, t) : null);
  const follow = ({ phase: next, busy }: HostView) => {
    if (serving(next)) kept = true;
    else if (next === 'stopped' || next === 'not-set-up') kept = false;
    wanted = options.resuming() || busy !== undefined || (wantedAfter(wanted, next) && (kept || next !== 'failed'));
  };
  return {
    background: () => background,
    /** The same again, in the words there are now. */
    redraw: () => {
      if (!options.ending()) draw(options.view());
    },
    /** Every change of the hosting state. */
    update(): void {
      if (options.ending()) return;
      const view = options.view();
      const failedNow = view.phase === 'failed' && phase !== 'failed';
      phase = view.phase;
      follow(view);
      draw(view);
      if (!background || options.windows()) return;
      // Nothing left to stay for: no process is left behind that nobody can see.
      if (!wanted) return options.quit();
      if (failedNow) options.notify(t('Hosting stopped because of a problem.'));
    },
    /** `false`: there is nothing to stay for, and the app quits as it always has. */
    lastWindowClosed(): boolean {
      const view = options.view();
      follow(view);
      if (!wanted) return false;
      stayInBackground(true);
      draw(options.view());
      // Said each time, and it is not the first time of "still hosting": nothing is being served.
      if (view.busy) {
        options.notify(
          view.busy === 'restore'
            ? t('redcolumn is still restoring a backup. It is in the notification area.')
            : view.busy === 'remove'
              ? t('redcolumn is still removing hosting. It is in the notification area.')
              : t('redcolumn is still moving hosted data. It is in the notification area.'),
        );
        return true;
      }
      void options
        .firstStillHosting()
        .then((first) => first && options.notify(t('redcolumn is still hosting. It is in the notification area.')))
        .catch(() => undefined);
      return true;
    },
    /** Started at sign-in: hosting is about to be started, with no window unless one has been opened since. */
    startInBackground(): void {
      wanted = kept = true;
      if (!options.windows()) stayInBackground(true);
      draw(options.view());
    },
    windowOpened(): void {
      if (background) stayInBackground(false);
    },
  };
}
