import { t } from './i18n';
import { dialog, ipcMain, shell, type BrowserWindow, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DRAWING_EXTENSIONS, isOpenable, isWritable, MODEL_EXTENSIONS, OPENABLE_EXTENSIONS, PathAllowlist, SCAN_EXTENSIONS } from './allowlist';
import { saveError, writeAtomic } from './atomic';
import { isDev } from './dev';
import type { LaunchQueue } from './launch';
import { isAppNavigation } from './navigation';

export interface TokenName {
  token: string;
  name: string;
}

const fileFilters = () => [
  { name: t('PDF, pictures, drawings and models'), extensions: OPENABLE_EXTENSIONS },
  { name: t('PDF and pictures'), extensions: OPENABLE_EXTENSIONS.filter((e) => !DRAWING_EXTENSIONS.includes(e) && !MODEL_EXTENSIONS.includes(e)) },
  { name: t('DWG and DXF drawings'), extensions: DRAWING_EXTENSIONS },
  { name: t('IFC models'), extensions: MODEL_EXTENSIONS },
];
const imageFilters = () => [{ name: t('Pictures'), extensions: ['png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp', ...SCAN_EXTENSIONS] }];

/** What the page may ask the Open dialog for: PDFs and pictures, just pictures, or any file. */
export type PickKind = 'document' | 'image' | 'any';

let lastDirFile: string | null = null;
let lastDir: string | null = null;

/** The folder the last file dialog ended in, so the next one starts there instead of in Downloads. */
export function startDir(): string | undefined {
  return lastDir ?? undefined;
}

/** Remembers the folder of a chosen file (or the folder itself) for the next dialog, and saves it. */
export function rememberDir(chosen: string, isFolder = false) {
  lastDir = isFolder ? chosen : path.dirname(chosen);
  if (lastDirFile) void writeAtomic(lastDirFile, JSON.stringify({ dir: lastDir })).catch(() => undefined);
}

export async function restoreLastDir(filePath: string) {
  lastDirFile = filePath;
  try {
    const dir = (JSON.parse(await fs.readFile(filePath, 'utf8')) as { dir?: unknown }).dir;
    // A folder that has since gone is no use as a starting point.
    if (typeof dir === 'string' && path.isAbsolute(dir) && (await fs.stat(dir)).isDirectory()) lastDir = dir;
  } catch {
    // First run, or an unreadable file: the system's default applies.
  }
}

/** True when the message came from the app's own page, not a help window or a blob preview. */
export function fromApp(event: IpcMainInvokeEvent | IpcMainEvent): boolean {
  const url = event.senderFrame?.url ?? event.sender.getURL();
  return isAppNavigation(url, isDev()) && !url.startsWith('blob:');
}

function bytesOf(data: unknown): Uint8Array | null {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return null;
}

/** Dialogs, drops and launch paths. The renderer receives tokens, never paths. */
export function registerPathIpc(allowlist: PathAllowlist, launchesFor: (contents: Electron.WebContents) => LaunchQueue | null, parent: () => BrowserWindow | null) {
  ipcMain.handle('paths:pick-open', async (event, kind?: unknown): Promise<TokenName[] | null> => {
    if (!fromApp(event)) return null;
    const window = parent();
    const what: PickKind = kind === 'image' || kind === 'any' ? kind : 'document';
    const options = {
      title: t('Open'),
      defaultPath: startDir(),
      properties: (what === 'document' ? ['openFile', 'multiSelections'] : ['openFile']) as ('openFile' | 'multiSelections')[],
      filters: what === 'any' ? [{ name: t('All files'), extensions: ['*'] }] : what === 'image' ? imageFilters() : fileFilters(),
    };
    const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
    if (result.canceled) return null;
    if (result.filePaths[0]) rememberDir(result.filePaths[0]);
    return result.filePaths.map((filePath) => ({ token: allowlist.add(filePath), name: path.basename(filePath) }));
  });

  ipcMain.handle('paths:pick-save', async (event, suggestedName: unknown): Promise<TokenName | null> => {
    if (!fromApp(event)) return null;
    const name = typeof suggestedName === 'string' && suggestedName.trim() ? path.basename(suggestedName.trim()) : 'document.pdf';
    const ext = path.extname(name).replace(/^\./, '') || 'pdf';
    const window = parent();
    const dir = startDir();
    const options = { title: t('Save'), defaultPath: dir ? path.join(dir, name) : name, filters: [{ name: ext.toUpperCase(), extensions: [ext] }] };
    const result = window ? await dialog.showSaveDialog(window, options) : await dialog.showSaveDialog(options);
    if (result.canceled || !result.filePath) return null;
    rememberDir(result.filePath);
    return { token: allowlist.add(result.filePath), name: path.basename(result.filePath) };
  });

  ipcMain.handle('paths:read', async (event, token: unknown): Promise<Uint8Array> => {
    if (!fromApp(event) || typeof token !== 'string') throw new Error('Denied');
    const filePath = allowlist.get(token);
    if (!filePath) throw new Error('That file is not open from this app.');
    try {
      return await fs.readFile(filePath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') throw new Error(`${path.basename(filePath)} is no longer in its folder. It may have been moved, renamed or deleted.`);
      if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') throw new Error(`${path.basename(filePath)} could not be read. Another program may have it locked.`);
      throw err;
    }
  });

  ipcMain.handle('paths:write', async (event, token: unknown, data: unknown): Promise<boolean> => {
    if (!fromApp(event) || typeof token !== 'string') return false;
    const filePath = allowlist.get(token);
    const bytes = bytesOf(data);
    // Drawings opened as PDFs are sources: never written, even through Save As onto one.
    if (!filePath || !bytes || !isWritable(filePath)) return false;
    try {
      await writeAtomic(filePath, bytes);
    } catch (err) {
      throw saveError(err, filePath);
    }
    return true;
  });

  ipcMain.handle('paths:show', async (event, token: unknown): Promise<boolean> => {
    if (!fromApp(event) || typeof token !== 'string') return false;
    const filePath = allowlist.get(token);
    // A file moved or deleted since has no folder to show.
    if (!filePath || (await fileGone(filePath))) return false;
    shell.showItemInFolder(filePath);
    return true;
  });

  // Whether the file is still where it was opened from. Only a file that is surely gone (moved,
  // renamed or deleted) answers false: an unreachable network drive keeps its offline copy.
  ipcMain.handle('paths:exists', async (event, token: unknown): Promise<boolean> => {
    if (!fromApp(event) || typeof token !== 'string') return true;
    const filePath = allowlist.get(token);
    return !filePath || !(await fileGone(filePath));
  });

  ipcMain.handle('paths:forget', (event, token: unknown): boolean => {
    if (!fromApp(event) || typeof token !== 'string') return false;
    return allowlist.remove(token);
  });

  // The path comes from webUtils.getPathForFile in the preload. Only an existing file of a kind
  // the app opens is accepted, so this cannot hand out a token for an arbitrary path.
  ipcMain.handle('paths:register-dropped', async (event, filePath: unknown): Promise<string | null> => {
    if (!fromApp(event) || typeof filePath !== 'string' || !path.isAbsolute(filePath) || !isOpenable(filePath)) return null;
    try {
      if (!(await fs.stat(filePath)).isFile()) return null;
    } catch {
      return null;
    }
    return allowlist.add(filePath);
  });

  ipcMain.handle('launch:take', (event) => {
    if (!fromApp(event)) return [];
    return launchesFor(event.sender)?.take() ?? [];
  });
  ipcMain.handle('launch:take-links', (event) => {
    if (!fromApp(event)) return [];
    return launchesFor(event.sender)?.takeLinks() ?? [];
  });
  ipcMain.handle('launch:take-stapler', (event) => {
    if (!fromApp(event)) return [];
    return launchesFor(event.sender)?.takeStapler() ?? [];
  });
}

/** True when nothing is at the path any more (or something other than a file is). */
export async function fileGone(filePath: string): Promise<boolean> {
  try {
    return !(await fs.stat(filePath)).isFile();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR';
  }
}

export async function persistAllowlist(allowlist: PathAllowlist, filePath: string) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await writeAtomic(filePath, JSON.stringify({ version: 1, entries: allowlist.toJSON() }));
}

export async function restoreAllowlist(allowlist: PathAllowlist, filePath: string) {
  let text: string;
  try {
    text = await fs.readFile(filePath, 'utf8');
  } catch {
    return; // First run.
  }
  try {
    const raw = JSON.parse(text) as { entries?: Record<string, string> };
    if (raw.entries) allowlist.load(raw.entries);
  } catch {
    // Keep the unreadable file for inspection instead of overwriting it on the next save.
    await fs.rename(filePath, `${filePath}.corrupt-${Date.now()}`).catch(() => undefined);
  }
}
