// The Electron side of closing, quitting and sleep while hosting. Everything it decides is in
// lifecycle.ts. Made only where hosting is offered, so elsewhere the app quits as it always has.
import { app, dialog, powerSaveBlocker, type BrowserWindow } from 'electron';
import { t } from '../i18n';
import type { HostBridge } from './bridge';
import { createKeepAwake, createQuitGate, createSessionEnd, hostingOn, quitQuestion, serving } from './lifecycle';

export interface LifecycleHooks {
  /** A window still has its question about unsaved changes to ask. */
  pending: () => boolean;
  /** The window a question belongs to, if one is open. */
  front: () => BrowserWindow | null;
  /** The person kept hosting instead of quitting. */
  cancelled: () => void;
}

export function hostLifecycle(bridge: HostBridge, hooks: LifecycleHooks) {
  const awake = createKeepAwake({ start: () => powerSaveBlocker.start('prevent-app-suspension'), stop: (id) => powerSaveBlocker.stop(id) });
  bridge.onChange(() => {
    // The phase is looked at again after the file is read, so that a stop meanwhile is not missed.
    void bridge.settings().then(({ keepAwake }) => awake(keepAwake && serving(bridge.current().phase)));
  });

  const session = createSessionEnd({
    hosting: () => hostingOn(bridge.current().phase),
    stop: () => bridge.stop(),
    start: () => bridge.start(),
    shutdown: () => bridge.shutdown(),
  });

  const gate = createQuitGate({
    view: () => bridge.current(),
    pending: hooks.pending,
    async ask(people) {
      const { message, detail, buttons } = quitQuestion(people, t);
      const options = { type: 'question' as const, message, detail, buttons, defaultId: 1, cancelId: 1, noLink: true };
      const win = hooks.front();
      const answer = win ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options);
      return answer.response === 0;
    },
    quit: () => app.quit(),
    cancelled: hooks.cancelled,
  });
  app.on('before-quit', (event) => gate(event, session.ending()));

  return {
    /** Windows says it is shutting down to windows only, so each one is listened to. */
    watch(win: Pick<BrowserWindow, 'on'>): void {
      win.on('query-session-end', () => session.query());
      win.on('session-end', () => session.end());
    },
  };
}
