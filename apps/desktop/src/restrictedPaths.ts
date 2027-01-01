/**
 * A folder or file that Chromium protects (system and app folders, the whole user folder) was picked
 * with one of the page's File System Access pickers. Electron then waits for an answer: with none the
 * page's picker never settles, and its later ones are refused as already open. Nothing is allowed
 * here; the person chooses again or cancels.
 */

import type { MessageBoxOptions, Session } from 'electron';
import { t } from './i18n';

export interface RestrictedDeps<C, W> {
  /** Whether `origin` is the app's own page. */
  fromApp(origin: string): boolean;
  windowOf(contents: C): W | null;
  gone(win: W): boolean;
  ask(win: W, options: MessageBoxOptions): Promise<{ response: number }>;
}

interface Details<C> {
  origin: string;
  isDirectory: boolean;
  webContents: C | null;
}

function box(isDirectory: boolean): MessageBoxOptions {
  return {
    type: 'warning',
    title: 'redcolumn',
    message: isDirectory ? t('redcolumn cannot use that folder.') : t('redcolumn cannot use that file.'),
    detail: isDirectory
      ? t('It is protected, because it holds system or app files or takes in too much, such as your whole user folder. Choose another folder, for example one inside Documents.')
      : t('It is protected, because it is among system or app files. Choose another file, for example one inside Documents.'),
    buttons: [isDirectory ? t('Choose another folder') : t('Choose another file'), t('Cancel')],
    defaultId: 0,
    // Also Escape, and closing the box.
    cancelId: 1,
    noLink: true,
  };
}

async function answer<C, W>(details: Details<C>, deps: RestrictedDeps<C, W>): Promise<'tryAgain' | 'deny'> {
  try {
    if (!deps.fromApp(details.origin) || !details.webContents) return 'deny';
    const win = deps.windowOf(details.webContents);
    if (!win || deps.gone(win)) return 'deny';
    const { response } = await deps.ask(win, box(details.isDirectory));
    return response === 0 && !deps.gone(win) ? 'tryAgain' : 'deny';
  } catch {
    return 'deny';
  }
}

export function installRestrictedPaths<C, W>(session: Session, deps: RestrictedDeps<C, W>): void {
  session.on('file-system-access-restricted', (_event, details, callback) => {
    void answer(details as unknown as Details<C>, deps).then(callback);
  });
}
