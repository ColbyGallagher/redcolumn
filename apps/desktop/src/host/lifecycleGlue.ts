// The Electron side of closing, quitting, the notification area and sleep while hosting. What it
// decides is in lifecycle.ts and residency.ts. Made only where hosting is offered, so elsewhere the
// app quits as it always has.
import { app, BaseWindow, dialog, Menu, powerSaveBlocker, Tray, type BrowserWindow, type MessageBoxOptions } from 'electron';
import path from 'node:path';
import { t } from '../i18n';
import type { HostBridge } from './bridge';
import { createKeepAwake, createQuitGate, createSessionEnd, hostingOn, quitQuestion, serving, stopForUpdate, stopQuestion, type Question } from './lifecycle';
import { createResidency, type TrayAction, type TrayModel } from './residency';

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
  const awake = createKeepAwake({ start: () => powerSaveBlocker.start('prevent-app-suspension'), stop: (id) => powerSaveBlocker.stop(id) });

  const session = createSessionEnd({
    hosting: () => hostingOn(bridge.current().phase),
    stop: () => bridge.stop(),
    start: () => bridge.start(),
    shutdown: () => bridge.shutdown(),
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
    const answer = win ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options);
    return answer.response === 0;
  };

  // The e2e suite cannot reach the notification area, so it is given the menu and no balloons.
  const testing = !app.isPackaged && process.env.RECOLUMN_E2E === '1';
  let icon: Tray | null = null;
  let shown: TrayModel | null = null;
  const act: Record<TrayAction, () => void> = {
    open: () => hooks.open(),
    invite: () => {
      hooks.open();
      bridge.request('invite');
    },
    stop: () => {
      const people = bridge.current().people ?? 0;
      void (people ? confirm(stopQuestion(people, t)) : Promise.resolve(true)).then((yes) => (yes ? bridge.stop() : undefined));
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
      icon.on('click', () => hooks.open());
    }
    icon.setToolTip(`redcolumn\n${model.status}`);
    const item = ({ id, label }: TrayModel['actions'][number]) => ({ label, click: act[id] });
    const [open, ...rest] = model.actions;
    icon.setContextMenu(Menu.buildFromTemplate([item(open!), { label: model.status, enabled: false }, { type: 'separator' }, ...rest.map(item)]));
  };

  let leaving = false;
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

  bridge.onChange(() => {
    residency.update();
    // The phase is looked at again after the file is read, so that a stop meanwhile is not missed.
    void bridge.settings().then(({ keepAwake }) => awake(keepAwake && serving(bridge.current().phase)));
  });

  const gate = createQuitGate({
    view: () => bridge.current(),
    pending: hooks.pending,
    ask: (people) => confirm(quitQuestion(people, t)),
    quit: () => app.quit(),
    cancelled: hooks.cancelled,
  });
  app.on('before-quit', (event) => gate(event, session.ending()));
  app.on('will-quit', () => {
    leaving = true;
    draw(null);
  });

  if (testing) Object.assign(globalThis, { __rcTray: { model: () => shown, click: (id: TrayAction) => act[id]() } });

  return {
    /** For each window the app makes. */
    watch(win: BrowserWindow): void {
      residency.windowOpened();
      watch(win);
    },
    /** `false`: nothing to stay for. */
    lastWindowClosed: () => residency.lastWindowClosed(),
    background: () => residency.background(),
    /** For `UpdateService.beforeInstall`. */
    beforeInstall: () => stopForUpdate({ current: () => bridge.current(), stop: () => bridge.stop(), start: () => bridge.start() }),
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
