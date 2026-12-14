import fs from 'node:fs/promises';
import path from 'node:path';
import { shQuote } from './mac-update';

/**
 * "Print to redcolumn" on the Mac: an entry in the print dialog's PDF menu, so any app (Word, a CAD
 * program, a browser) can print straight into redcolumn, as Revu's Bluebeam PDF printer does on
 * Windows. macOS lists each file in ~/Library/PDF Services in that menu and, for an executable one,
 * runs it with the job's title, its print options and the printed PDF's path; the PDF is deleted when
 * the script ends. The script copies it into the Printed folder and opens it in the installed app.
 * The app writes it when it starts, like the Finder Quick Actions (finder-actions.ts).
 */

/** A line every script written here carries, so a renamed one (another interface language) can be found and replaced. */
export const PDF_SERVICE_MARKER = '# Written by redcolumn: Print to redcolumn';

/** The file name: macOS shows it as the menu item, so it is in the interface language. */
export function pdfServiceName(t: (english: string) => string): string {
  // The page sends the translation: one that is no usable file name (".." would be the folder above) gets the English.
  const name = t('Print to redcolumn').replace(/[/:]/g, '-').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return name && !name.startsWith('.') && name.length <= 200 ? name : 'Print to redcolumn';
}

/** The script. `$1` is the job title, `$3` the printed PDF; both may hold any character. */
export function pdfServiceScript(app: string, printedDir: string): string {
  return [
    '#!/bin/sh',
    PDF_SERVICE_MARKER,
    `APP=${shQuote(app)}`,
    `DIR=${shQuote(printedDir)}`,
    '[ -d "$APP" ] || exit 0',
    '[ -f "$3" ] || exit 0',
    'mkdir -p "$DIR" || exit 1',
    // The title, without characters a file name cannot have and without a trailing ".pdf".
    'name=$(printf "%s" "$1" | tr -d "/:" | sed -e "s/\\.[Pp][Dd][Ff]$//" | cut -c1-120)',
    '[ -n "$name" ] || name=Printed',
    'dest="$DIR/$name.pdf"',
    'n=2',
    'while [ -e "$dest" ]; do dest="$DIR/$name ($n).pdf"; n=$((n + 1)); done',
    'cp "$3" "$dest" || exit 1',
    'open -a "$APP" "$dest"',
    '',
  ].join('\n');
}

/**
 * Writes the script into `servicesDir` (~/Library/PDF Services) as an executable file, leaving it if
 * it is already the same, and removes one this app wrote under another name. True when something changed.
 */
export async function installPdfService(servicesDir: string, app: string, printedDir: string, t: (english: string) => string): Promise<boolean> {
  const name = pdfServiceName(t);
  const file = path.join(servicesDir, name);
  const text = pdfServiceScript(app, printedDir);
  let changed = false;
  for (const other of await fs.readdir(servicesDir).catch(() => [] as string[])) {
    if (other === name) continue;
    const otherPath = path.join(servicesDir, other);
    const content = await fs.readFile(otherPath, 'utf8').catch(() => '');
    if (content.includes(PDF_SERVICE_MARKER)) {
      await fs.rm(otherPath, { force: true });
      changed = true;
    }
  }
  const current = await fs.readFile(file, 'utf8').catch(() => null);
  if (current !== text) {
    await fs.mkdir(servicesDir, { recursive: true });
    await fs.writeFile(file, text, { mode: 0o755 });
    changed = true;
  }
  // An existing file keeps its mode on write: make sure it can run.
  await fs.chmod(file, 0o755);
  return changed;
}
