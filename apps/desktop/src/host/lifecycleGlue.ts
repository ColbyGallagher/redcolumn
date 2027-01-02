// The Electron side of closing, quitting, the notification area and sleep while hosting. What it
// decides is in lifecycle.ts and residency.ts. Made only where hosting is offered, so elsewhere the
// app quits as it always has.
import { app, BaseWindow, dialog, Menu, powerMonitor, powerSaveBlocker, Tray, type BrowserWindow, type MessageBoxOptions } from 'electron';
import path from 'node:path';
import { t } from '../i18n';
import type { HostBridge } from './bridge';
import { createQuitGate, createSessionEnd, hostingOn, keepComputerAwake, quitQuestion, stopFromTray, stopForInstaller, stopForUpdate, stopQuestion, updateQuestion, type Question } from './lifecycle';
import { createResumeMarker } from './resume';
import { createResidency, quittingModel, type TrayAction, type TrayModel } from './residency';

export interface LifecycleHooks {
  /** A window still has its question about unsaved changes to ask. */
  pending: () => boolean;
  /** The app's windows that are open. */
  windows: () => number;
  /** The window a question belongs to, if one is open. */
  front: () => BrowserWindow | null;
  /** The front window, or a new one, as a normal start makes it. */
  open: () => void;
  /** The person kept hosting instead of quitting. */
  cancelled: () => void;
  /** Windows is shutting down or signing out. */
  ending: () => void;
}

export function hostLifecycle(bridge: HostBridge, hooks: LifecycleHooks) {
  const marker = createResumeMarker(path.join(app.getPath('userData'), 'resume-hosting'));
  keepComputerAwake(bridge, { start: () => powerSaveBlocker.start('prevent-app-suspension'), stop: (id) => powerSaveBlocker.stop(id) });

  const session = createSessionEnd({
    hosting: () => hostingOn(bridge.current().phase),
    working: () => bridge.current().busy !== undefined,
    stop: () => bridge.stop(),
    start: () => bridge.start(),
    shutdown: () => bridge.shutdown(),
    asks: () => bridge.askCount(),
    // What was held back while the session might end is taken up now.
    over: () => residency.update(),
  });
  /** Windows says it is shutting down to windows only, so each one is listened to. */
  const watch = (win: Pick<BaseWindow, 'on'>): void => {
    win.on('query-session-end', () => session.query());
    win.on('session-end', () => {
      // No installer is started while Windows is closing programs.
      hooks.ending();
      session.end();
    });
  };

  /** True when the first button was chosen. */
  const confirm = async ({ message, detail, buttons }: Question): Promise<boolean> => {
    const options: MessageBoxOptions = { type: 'question', message, detail, buttons, defaultId: 1, cancelId: 1, noLink: true };
    const win = hooks.front();
    // Asked from the notification area, the app may be minimised or behind: a question of a window
    // that is not on screen shows in a corner, behind what is.
    if (win?.isMinimized()) win.restore();
    if (win) win.focus();
    else app.focus({ steal: true });
    const answer = win ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options);
    return answer.response === 0;
  };

  // The e2e suite cannot reach the notification area, so it is given the menu and no balloons.
  const testing = !app.isPackaged && process.env.RECOLUMN_E2E === '1';
  let icon: Tray | null = null;
  let shown: TrayModel | null = null;
  let leaving = false;
  // Nothing opens a window once the app is going.
  const open = () => {
    if (!leaving) hooks.open();
  };
  const act: Record<TrayAction, () => void> = {
    open,
    invite: () => {
      open();
      bridge.request('invite');
    },
    stop: () => {
      const { people = 0, busy } = bridge.current();
      const restoring = busy === 'restore';
      // Looked at again afterwards: a stop that ends a wait for Windows may change nothing else.
      void stopFromTray({ people, restoring, ask: () => confirm(stopQuestion(people, t, restoring)), stop: () => bridge.stop(), after: () => residency.update() });
    },
    retry: () => void bridge.retry(),
    quit: () => app.quit(),
  };
  const draw = (model: TrayModel | null): void => {
    if (JSON.stringify(model) === JSON.stringify(shown)) return;
    shown = model;
    if (!model) {
      icon?.destroy();
      icon = null;
      return;
    }
    if (!icon) {
      icon = new Tray(path.join(__dirname, '..', '..', 'build', process.platform === 'win32' ? 'icon.ico' : 'icon.png'));
      icon.on('click', open);
    }
    icon.setToolTip(`redcolumn\n${model.status}`);
    const item = ({ id, label }: TrayModel['actions'][number]) => ({ label, click: act[id] });
    const [first, ...rest] = model.actions;
    const status = { label: model.status, enabled: false };
    icon.setContextMenu(Menu.buildFromTemplate(first ? [item(first), status, { type: 'separator' }, ...rest.map(item)] : [status]));
  };

  // While there is no window, this one, never shown, hears Windows shutting down.
  let listener: BaseWindow | null = null;
  const residency = createResidency({
    view: () => bridge.current(),
    windows: hooks.windows,
    tray: draw,
    notify: (text) => {
      if (!testing) icon?.displayBalloon({ title: 'redcolumn', content: text });
    },
    firstStillHosting: () => bridge.firstStillHosting(),
    quit: () => app.quit(),
    ending: () => leaving || session.ending(),
    resuming: () => session.resuming(),
    background: (on) => {
      if (on) {
        listener = new BaseWindow({ show: false });
        watch(listener);
      } else {
        listener?.destroy();
        listener = null;
      }
    },
    t,
  });

  bridge.onChange(() => residency.update());
  // A backup that fell due while the computer slept is made now, not at the next tick.
  powerMonitor.on('resume', () => void bridge.wake());
  powerMonitor.on('suspend', () => bridge.suspend());

  const gate = createQuitGate({
    view: () => bridge.current(),
    pending: hooks.pending,
    ask: (people, restoring) => confirm(quitQuestion(people, t, restoring)),
    quit: () => app.quit(),
    cancelled: hooks.cancelled,
  });
  app.on('before-quit', (event) => gate(event, session.ending()));
  // The server and the database take a few seconds to stop (ipc.ts holds the quit for them): the
  // icon stays and says so, and goes when the app does.
  app.on('will-quit', () => {
    leaving = true;
    if (shown) draw(quittingModel(t));
  });
  app.on('quit', () => draw(null));

  if (testing) Object.assign(globalThis, { __rcTray: { model: () => shown, click: (id: TrayAction) => act[id]() } });

  return {
    /** For each window the app makes. */
    watch(win: BrowserWindow): void {
      residency.windowOpened();
      watch(win);
    },
    /** `false`: nothing to stay for. */
    lastWindowClosed: () => residency.lastWindowClosed(),
    /** The interface language arrived or changed. */
    redraw: () => residency.redraw(),
    /** The start at sign-in, arriving while the app is already running. */
    startIfStopped: () => bridge.startIfStopped(),
    background: () => residency.background(),
    /** For `UpdateService.beforeInstall`. */
    beforeInstall: () =>
      stopForUpdate({
        current: () => bridge.current(),
        ask: (people, restoring) => confirm(updateQuestion(people, t, restoring)),
        stop: () => bridge.stop(),
        mayStillRun: () => bridge.mayStillRun(),
        start: () => bridge.start(),
        marker,
      }),
    /** The installer's request (startup.ts). */
    stopForInstaller: () => stopForInstaller({ state: () => bridge.state(), mayStillRun: () => bridge.mayStillRun(), marker, stop: () => bridge.stop() }),
    /** The start after "Restart and update" or an installer: hosting is started if it was on. */
    async resumeAfterUpdate(): Promise<void> {
      if (await marker.take()) await bridge.startIfStopped();
    },
    /**
     * A start at sign-in: no window, and hosting is started. With nothing set up there is nothing
     * to stay for, and `forget` takes the login item away.
     */
    async startAtSignIn(forget: () => void): Promise<void> {
      // Only once what is on disk has been read: until then nothing is known to stay for.
      const view = await bridge.state();
      if (view.phase === 'not-set-up') {
        forget();
        if (!hooks.windows()) app.quit();
        return;
      }
      residency.startInBackground();
      await bridge.start();
    },
  };
}
