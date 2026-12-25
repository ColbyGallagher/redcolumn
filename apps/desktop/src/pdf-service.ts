import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { unsafeFileName } from './file-names';
import { t as translate } from './i18n';
import { bundlePath } from './mac-update';
import { openPlainFile, sameFile } from './plain-file';

/**
 * "Print to redcolumn" on the Mac: an entry in the print dialog's PDF menu, so any app (Word, a CAD
 * program, a browser) can print straight into redcolumn. macOS lists each file in
 * ~/Library/PDF Services in that menu and, for an executable one, runs it with the job's title, its
 * print options and the printed PDF's path; the PDF is deleted when the script ends. The script
 * copies it into the Printed folder and opens it in the installed app (in the default PDF app when
 * redcolumn has since been moved or removed). The app writes it when it starts.
 *
 * ~/Library/PDF Services is shared with other programs and the person's own scripts, so only a plain
 * file that starts with this app's header is ever replaced or removed, and no link is followed.
 */

/** A line every script written here carries, so a renamed one (another interface language) can be found and replaced. */
export const PDF_SERVICE_MARKER = '# Written by redcolumn: Print to redcolumn';
const HEADER = `#!/bin/sh\n${PDF_SERVICE_MARKER}\n`;
/** A script of ours is far smaller than this; a bigger file is somebody else's and is not read. */
const MAX_SCRIPT_BYTES = 64 * 1024;
/** The most bytes the menu item's file name may take (the temporary file written beside it adds a few). */
const MAX_NAME_BYTES = 200;

/** The app bundle to print into, or null when no entry should be written: only the packaged Mac app, not one run from the DMG or a translocated copy. */
export function pdfServiceApp(opts: { platform: string; packaged: boolean; execPath: string }): string | null {
  if (opts.platform !== 'darwin' || !opts.packaged) return null;
  const app = bundlePath(opts.execPath);
  if (!app || app.startsWith('/Volumes/') || app.includes('/AppTranslocation/')) return null;
  return app;
}

/** The file name: macOS shows it as the menu item, so it is in the interface language. */
export function pdfServiceName(t: (english: string) => string = translate): string {
  const english = 'Print to redcolumn';
  // The page sends the translation: one that is no usable file name (".." would be the folder above) gets the English.
  const raw = t('Print to redcolumn');
  const name = raw.trim();
  const usable =
    !/[\p{Cc}\p{Bidi_Control}]/u.test(raw) &&
    unsafeFileName(name) === null &&
    !name.startsWith('.') &&
    !name.includes('..') &&
    /[\p{L}\p{N}]/u.test(name) &&
    Buffer.byteLength(name) <= MAX_NAME_BYTES;
  return usable ? name : english;
}

/** One shell word, for any string: single quotes, with each ' closed, escaped and reopened. */
const shQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;

/** The script. `$1` is the job title, `$3` the printed PDF; both may hold any character. */
export function pdfServiceScript(app: string, printedDir: string): string {
  return [
    '#!/bin/sh',
    PDF_SERVICE_MARKER,
    `APP=${shQuote(app)}`,
    `DIR=${shQuote(printedDir)}`,
    '[ -f "$3" ] || exit 0',
    'mkdir -p "$DIR" || exit 1',
    // The title: no slash, colon or ASCII control character, no leading dot (a hidden file), no trailing
    // ".pdf", and at most 200 bytes without half a character at the end.
    'name=$(printf "%s" "$1" | LC_ALL=C tr -d "/:[:cntrl:]" | LC_ALL=C sed -e "s/^\\.*//" -e "s/\\.[Pp][Dd][Ff]$//" | LC_ALL=C cut -b1-200 | iconv -c -f UTF-8 -t UTF-8)',
    '[ -n "$name" ] || name=Printed',
    'dest="$DIR/$name.pdf"',
    'n=2',
    // The name is taken by creating it with noclobber, so two jobs of one title cannot both get it.
    // -L too: a link to nowhere does not "exist", and copying to it would write where it points.
    // A name that cannot be created and still does not exist is a folder that cannot be written to.
    'while :; do',
    '  if [ ! -e "$dest" ] && [ ! -L "$dest" ]; then',
    '    (set -C; : > "$dest") 2>/dev/null && break',
    '    [ -e "$dest" ] || exit 1',
    '  fi',
    '  dest="$DIR/$name ($n).pdf"; n=$((n + 1))',
    'done',
    'cp "$3" "$dest" || { rm -f "$dest"; exit 1; }',
    // The PDF is kept first: macOS deletes the printed one when this ends, even with the app gone.
    'if [ -d "$APP" ]; then open -a "$APP" "$dest"; else open "$dest"; fi',
    '',
  ].join('\n');
}

/** The text and file details of a script this app wrote at `file`; null for anything else (a link, a folder, someone's own file). */
async function ownScript(file: string) {
  const seen = await fs.lstat(file).catch(() => null);
  // Looked at before it is opened: opening a pipe would wait for a writer.
  if (!seen?.isFile() || seen.size > MAX_SCRIPT_BYTES) return null;
  const opened = await openPlainFile(file).catch(() => null);
  if (!opened) return null;
  try {
    const text = await opened.handle.readFile('utf8');
    return text.startsWith(HEADER) ? { text, stat: opened.stat } : null;
  } finally {
    await opened.handle.close();
  }
}

/** Writes an executable file beside `file` and renames it over, so a link at `file` is never written through. */
async function writeScript(file: string, text: string): Promise<void> {
  const temp = path.join(path.dirname(file), `.${path.basename(file)}.${randomBytes(6).toString('hex')}.tmp`);
  const handle = await fs.open(temp, 'wx', 0o755);
  try {
    try {
      await handle.writeFile(text);
      // The mode given to open is narrowed by the umask.
      await handle.chmod(0o755);
    } finally {
      await handle.close();
    }
    await fs.rename(temp, file);
  } catch (error) {
    await fs.unlink(temp).catch(() => undefined);
    throw error;
  }
}

async function install(servicesDir: string, app: string, printedDir: string, t?: (english: string) => string): Promise<boolean> {
  await fs.mkdir(servicesDir, { recursive: true });
  if (!(await fs.lstat(servicesDir)).isDirectory()) throw new Error('PDF Services is a link or not a folder: left as it is');
  const name = pdfServiceName(t);
  const file = path.join(servicesDir, name);
  const text = pdfServiceScript(app, printedDir);
  const current = await ownScript(file);
  if (!current && (await fs.lstat(file).catch(() => null))) throw new Error(`${name} in PDF Services was not written by redcolumn: left as it is`);
  // Windows has no execute bit (only the tests run there).
  const runs = process.platform === 'win32' || (current !== null && Number(current.stat.mode & 0o777n) === 0o755);
  let changed = false;
  if (current?.text !== text || !runs) {
    await writeScript(file, text);
    changed = true;
  }
  // Entries under other names go once the new one is there. A file system that ignores case or
  // rewrites accents can list the new one under a different spelling: it is the same file, and stays.
  const installed = await fs.lstat(file, { bigint: true });
  for (const other of await fs.readdir(servicesDir)) {
    if (other === name) continue;
    const otherPath = path.join(servicesDir, other);
    const own = await ownScript(otherPath);
    if (!own || sameFile(own.stat, installed)) continue;
    await fs.rm(otherPath, { force: true });
    changed = true;
  }
  return changed;
}

let queue: Promise<unknown> = Promise.resolve();

/**
 * Writes the script into `servicesDir` (~/Library/PDF Services) as an executable file, leaving it if
 * it is already the same, and removes one this app wrote under another name. True when something
 * changed. Fails, changing nothing, when the name is taken by a file this app did not write or the
 * folder is a link. Calls run one after another (start-up and the page's translations come close together).
 */
export function installPdfService(servicesDir: string, app: string, printedDir: string, t?: (english: string) => string): Promise<boolean> {
  const run = queue.then(() => install(servicesDir, app, printedDir, t));
  queue = run.catch(() => undefined);
  return run;
}
