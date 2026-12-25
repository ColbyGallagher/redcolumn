import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { bundlePath } from './mac-update';

/**
 * Finder Quick Actions (right-click › Quick Actions, and the Services menu) for the Mac app, the
 * counterpart of the Windows installer's Explorer commands (build/installer.nsh): Combine Files
 * and Convert Files send the selected files to the Combine window or the Stapler queue, and Open
 * in redcolumn opens PDFs and TIFF scans. Each is an Automator workflow in ~/Library/Services
 * running one shell command against the installed app; the app writes them once its page has sent
 * the interface translations.
 */

/** One shell word holding `text` exactly: in single quotes, a quote of its own closed around. */
const shQuote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

export type QuickActionKind = 'combine' | 'convert' | 'open';

export interface QuickAction {
  kind: QuickActionKind;
  /** The bundle's folder name in ~/Library/Services. Fixed, so a later launch replaces it. */
  folder: string;
  /** The menu item, in the interface language. */
  label: string;
  /** Uniform type identifiers of the files it shows for. */
  fileTypes: readonly string[];
}

/**
 * PDFs, pictures (TIFF scans among them) and DWG/DXF drawings: what Combine and the Stapler take.
 * Pictures are listed one by one: public.image would also offer HEIC, SVG and others they drop.
 */
export const COMBINE_TYPES = [
  'com.adobe.pdf',
  'public.png',
  'public.jpeg',
  'com.compuserve.gif',
  'com.microsoft.bmp',
  'org.webmproject.webp',
  'public.tiff',
  'com.autodesk.dwg',
  'com.autodesk.dxf',
] as const;
export const OPEN_TYPES = ['com.adobe.pdf', 'public.tiff'] as const;

/** The three actions; `t` gives each label in the interface language. */
export function quickActions(t: (english: string) => string): QuickAction[] {
  return [
    { kind: 'combine', folder: 'Combine Files in redcolumn.workflow', label: menuLabel(t('Combine Files in redcolumn'), 'Combine Files in redcolumn'), fileTypes: COMBINE_TYPES },
    { kind: 'convert', folder: 'Convert Files in redcolumn.workflow', label: menuLabel(t('Convert Files in redcolumn'), 'Convert Files in redcolumn'), fileTypes: COMBINE_TYPES },
    { kind: 'open', folder: 'Open in redcolumn.workflow', label: menuLabel(t('Open in redcolumn'), 'Open in redcolumn'), fileTypes: OPEN_TYPES },
  ];
}

/**
 * The shell command an action runs, with the selected files as its arguments. Combine and Convert
 * start a new instance with --combine/--convert (launch.ts's staplerArguments): a running app gets
 * them through its single-instance lock, as the Explorer commands do. Open hands the files to the
 * app the usual way. An app that has since been deleted makes it do nothing, and so does an argument
 * that is not an absolute path (Finder only sends those; anything else could be read as an option).
 * `opener` is macOS's open by its full path, so nothing on PATH can stand in for it (tests pass one).
 */
export function quickActionCommand(kind: QuickActionKind, app: string, opener = '/usr/bin/open'): string {
  const open = shQuote(opener);
  const launch = kind === 'open' ? `${open} -a "$APP" "$@"` : `${open} -n -a "$APP" --args --${kind} "$@"`;
  return `APP=${shQuote(app)}\n[ -d "$APP" ] || exit 0\n[ "$#" -gt 0 ] || exit 0\nfor f in "$@"; do case $f in /*) ;; *) exit 0 ;; esac; done\n${launch}\n`;
}

/** Control characters and the two non-characters XML 1.0 cannot hold, even escaped. */
const NOT_XML = /[\u0000-\u001f\u007f\ufffe\uffff]+/g;
const MAX_LABEL = 200;

/**
 * Half of a surrogate pair on its own (the u flag keeps whole pairs out). It cannot be written as
 * UTF-8, so the file would never read back the same and would be rewritten at every launch.
 */
const LONE_SURROGATE = /\p{Surrogate}/gu;

/** A menu item from the page's translations: one line, bounded in code points, and never empty. */
const menuLabel = (label: string, english: string) =>
  Array.from(label.replace(NOT_XML, ' ').replace(LONE_SURROGATE, '')).slice(0, MAX_LABEL).join('').trim() || english;

const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const PLIST_HEAD = '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n';

/** The workflow bundle's Info.plist: its Services entry, shown in Finder for the listed file types. */
export function quickActionInfoPlist(action: QuickAction): string {
  const types = action.fileTypes.map((t) => `\t\t\t\t<string>${xml(t)}</string>\n`).join('');
  return (
    PLIST_HEAD +
    '<dict>\n\t<key>NSServices</key>\n\t<array>\n\t\t<dict>\n' +
    '\t\t\t<key>NSBackgroundColorName</key>\n\t\t\t<string>background</string>\n' +
    '\t\t\t<key>NSIconName</key>\n\t\t\t<string>NSActionTemplate</string>\n' +
    `\t\t\t<key>NSMenuItem</key>\n\t\t\t<dict>\n\t\t\t\t<key>default</key>\n\t\t\t\t<string>${xml(action.label)}</string>\n\t\t\t</dict>\n` +
    '\t\t\t<key>NSMessage</key>\n\t\t\t<string>runWorkflowAsService</string>\n' +
    '\t\t\t<key>NSRequiredContext</key>\n\t\t\t<dict>\n\t\t\t\t<key>NSApplicationIdentifier</key>\n\t\t\t\t<string>com.apple.finder</string>\n\t\t\t</dict>\n' +
    `\t\t\t<key>NSSendFileTypes</key>\n\t\t\t<array>\n${types}\t\t\t</array>\n` +
    '\t\t</dict>\n\t</array>\n</dict>\n</plist>\n'
  );
}

/** Fixed per action, so the same app writes the same bytes and an unchanged workflow is left alone. */
const UUIDS: Record<QuickActionKind, [string, string, string]> = {
  combine: ['7C1E0B52-3D6A-4F0B-9E51-1A6F2C9B0C01', '7C1E0B52-3D6A-4F0B-9E51-1A6F2C9B0C02', '7C1E0B52-3D6A-4F0B-9E51-1A6F2C9B0C03'],
  convert: ['7C1E0B52-3D6A-4F0B-9E51-1A6F2C9B0C11', '7C1E0B52-3D6A-4F0B-9E51-1A6F2C9B0C12', '7C1E0B52-3D6A-4F0B-9E51-1A6F2C9B0C13'],
  open: ['7C1E0B52-3D6A-4F0B-9E51-1A6F2C9B0C21', '7C1E0B52-3D6A-4F0B-9E51-1A6F2C9B0C22', '7C1E0B52-3D6A-4F0B-9E51-1A6F2C9B0C23'],
};

const argument = (index: number, name: string, value: string) =>
  `\t\t\t\t\t<key>${index}</key>\n\t\t\t\t\t<dict>\n\t\t\t\t\t\t<key>default value</key>\n\t\t\t\t\t\t${value}\n\t\t\t\t\t\t<key>name</key>\n\t\t\t\t\t\t<string>${name}</string>\n\t\t\t\t\t\t<key>required</key>\n\t\t\t\t\t\t<string>0</string>\n\t\t\t\t\t\t<key>type</key>\n\t\t\t\t\t\t<string>0</string>\n\t\t\t\t\t\t<key>uuid</key>\n\t\t\t\t\t\t<string>${index}</string>\n\t\t\t\t\t</dict>\n`;

/**
 * The workflow itself (document.wflow): one Run Shell Script action, taking the selected files as
 * arguments (inputMethod 1) in /bin/sh, as a Quick Action that receives files in Finder.
 */
export function quickActionWorkflow(action: QuickAction, app: string): string {
  const [input, output, uuid] = UUIDS[action.kind];
  const strings = (list: string[]) => list.map((s) => `\t\t\t\t\t\t<string>${s}</string>\n`).join('');
  return (
    PLIST_HEAD +
    '<dict>\n' +
    '\t<key>AMApplicationBuild</key>\n\t<string>534</string>\n' +
    '\t<key>AMApplicationVersion</key>\n\t<string>2.10</string>\n' +
    '\t<key>AMDocumentVersion</key>\n\t<string>2</string>\n' +
    '\t<key>actions</key>\n\t<array>\n\t\t<dict>\n\t\t\t<key>action</key>\n\t\t\t<dict>\n' +
    `\t\t\t\t<key>AMAccepts</key>\n\t\t\t\t<dict>\n\t\t\t\t\t<key>Container</key>\n\t\t\t\t\t<string>List</string>\n\t\t\t\t\t<key>Optional</key>\n\t\t\t\t\t<true/>\n\t\t\t\t\t<key>Types</key>\n\t\t\t\t\t<array>\n${strings(['com.apple.cocoa.string'])}\t\t\t\t\t</array>\n\t\t\t\t</dict>\n` +
    '\t\t\t\t<key>AMActionVersion</key>\n\t\t\t\t<string>2.0.3</string>\n' +
    `\t\t\t\t<key>AMApplication</key>\n\t\t\t\t<array>\n${strings(['Automator'])}\t\t\t\t</array>\n` +
    '\t\t\t\t<key>AMParameterProperties</key>\n\t\t\t\t<dict>\n' +
    ['COMMAND_STRING', 'CheckedForUserDefaultShell', 'inputMethod', 'shell', 'source'].map((k) => `\t\t\t\t\t<key>${k}</key>\n\t\t\t\t\t<dict/>\n`).join('') +
    '\t\t\t\t</dict>\n' +
    `\t\t\t\t<key>AMProvides</key>\n\t\t\t\t<dict>\n\t\t\t\t\t<key>Container</key>\n\t\t\t\t\t<string>List</string>\n\t\t\t\t\t<key>Types</key>\n\t\t\t\t\t<array>\n${strings(['com.apple.cocoa.string'])}\t\t\t\t\t</array>\n\t\t\t\t</dict>\n` +
    '\t\t\t\t<key>ActionBundlePath</key>\n\t\t\t\t<string>/System/Library/Automator/Run Shell Script.action</string>\n' +
    '\t\t\t\t<key>ActionName</key>\n\t\t\t\t<string>Run Shell Script</string>\n' +
    '\t\t\t\t<key>ActionParameters</key>\n\t\t\t\t<dict>\n' +
    `\t\t\t\t\t<key>COMMAND_STRING</key>\n\t\t\t\t\t<string>${xml(quickActionCommand(action.kind, app))}</string>\n` +
    '\t\t\t\t\t<key>CheckedForUserDefaultShell</key>\n\t\t\t\t\t<true/>\n' +
    '\t\t\t\t\t<key>inputMethod</key>\n\t\t\t\t\t<integer>1</integer>\n' +
    '\t\t\t\t\t<key>shell</key>\n\t\t\t\t\t<string>/bin/sh</string>\n' +
    '\t\t\t\t\t<key>source</key>\n\t\t\t\t\t<string></string>\n' +
    '\t\t\t\t</dict>\n' +
    '\t\t\t\t<key>BundleIdentifier</key>\n\t\t\t\t<string>com.apple.RunShellScript</string>\n' +
    '\t\t\t\t<key>CFBundleVersion</key>\n\t\t\t\t<string>2.0.3</string>\n' +
    '\t\t\t\t<key>CanShowSelectedItemsWhenRun</key>\n\t\t\t\t<false/>\n' +
    '\t\t\t\t<key>CanShowWhenRun</key>\n\t\t\t\t<true/>\n' +
    `\t\t\t\t<key>Category</key>\n\t\t\t\t<array>\n${strings(['AMCategoryUtilities'])}\t\t\t\t</array>\n` +
    '\t\t\t\t<key>Class Name</key>\n\t\t\t\t<string>RunShellScriptAction</string>\n' +
    `\t\t\t\t<key>InputUUID</key>\n\t\t\t\t<string>${input}</string>\n` +
    `\t\t\t\t<key>Keywords</key>\n\t\t\t\t<array>\n${strings(['Shell', 'Script', 'Command', 'Run', 'Unix'])}\t\t\t\t</array>\n` +
    `\t\t\t\t<key>OutputUUID</key>\n\t\t\t\t<string>${output}</string>\n` +
    `\t\t\t\t<key>UUID</key>\n\t\t\t\t<string>${uuid}</string>\n` +
    `\t\t\t\t<key>UnlocalizedApplications</key>\n\t\t\t\t<array>\n${strings(['Automator'])}\t\t\t\t</array>\n` +
    '\t\t\t\t<key>arguments</key>\n\t\t\t\t<dict>\n' +
    argument(0, 'inputMethod', '<integer>0</integer>') +
    argument(1, 'CheckedForUserDefaultShell', '<false/>') +
    argument(2, 'source', '<string></string>') +
    argument(3, 'COMMAND_STRING', '<string></string>') +
    argument(4, 'shell', '<string>/bin/sh</string>') +
    '\t\t\t\t</dict>\n' +
    '\t\t\t\t<key>conversionLabel</key>\n\t\t\t\t<integer>0</integer>\n' +
    '\t\t\t\t<key>isViewVisible</key>\n\t\t\t\t<integer>1</integer>\n' +
    '\t\t\t\t<key>location</key>\n\t\t\t\t<string>309.000000:305.000000</string>\n' +
    '\t\t\t\t<key>nibPath</key>\n\t\t\t\t<string>/System/Library/Automator/Run Shell Script.action/Contents/Resources/Base.lproj/main.nib</string>\n' +
    '\t\t\t</dict>\n\t\t\t<key>isViewVisible</key>\n\t\t\t<integer>1</integer>\n\t\t</dict>\n\t</array>\n' +
    '\t<key>connectors</key>\n\t<dict/>\n' +
    '\t<key>workflowMetaData</key>\n\t<dict>\n' +
    '\t\t<key>applicationBundleIDsByPath</key>\n\t\t<dict/>\n' +
    '\t\t<key>applicationPaths</key>\n\t\t<array/>\n' +
    '\t\t<key>inputTypeIdentifier</key>\n\t\t<string>com.apple.Automator.fileSystemObject</string>\n' +
    '\t\t<key>outputTypeIdentifier</key>\n\t\t<string>com.apple.Automator.nothing</string>\n' +
    '\t\t<key>presentationMode</key>\n\t\t<integer>15</integer>\n' +
    '\t\t<key>processesInput</key>\n\t\t<false/>\n' +
    '\t\t<key>serviceInputTypeIdentifier</key>\n\t\t<string>com.apple.Automator.fileSystemObject</string>\n' +
    '\t\t<key>serviceOutputTypeIdentifier</key>\n\t\t<string>com.apple.Automator.nothing</string>\n' +
    '\t\t<key>serviceProcessesInput</key>\n\t\t<false/>\n' +
    '\t\t<key>systemImageName</key>\n\t\t<string>NSActionTemplate</string>\n' +
    '\t\t<key>useAutomaticInputType</key>\n\t\t<false/>\n' +
    '\t\t<key>workflowTypeIdentifier</key>\n\t\t<string>com.apple.Automator.servicesMenu</string>\n' +
    '\t</dict>\n</dict>\n</plist>\n'
  );
}

/** Makes `dir` if it is missing. False when something else is there: a file, or a link leading elsewhere. */
async function ownFolder(dir: string): Promise<boolean> {
  await fs.mkdir(dir).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'EEXIST') throw err;
  });
  return (await fs.lstat(dir)).isDirectory();
}

/**
 * Whether `file` is a plain file holding exactly `text`. One handle for the check and the read, so
 * the file cannot be swapped between them; a link is not followed, and a pipe is not waited on. The
 * size is compared first, so a large file put there is never read.
 */
async function holds(file: string, text: string): Promise<boolean> {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const handle = await fs.open(file, flags).catch(() => null);
  if (!handle) return false;
  try {
    const stat = await handle.stat();
    return stat.isFile() && stat.size === Buffer.byteLength(text) && (await handle.readFile('utf8')) === text;
  } finally {
    await handle.close();
  }
}

/**
 * Makes `file` hold `text`, replacing it in one step: a link at that name is replaced, never written
 * through. True when something was written.
 */
async function writeIfChanged(file: string, text: string): Promise<boolean> {
  if (await holds(file, text)) return false;
  const next = `${file}.${randomUUID()}.new`;
  try {
    await fs.writeFile(next, text, { flag: 'wx' });
    await fs.rename(next, file);
  } finally {
    await fs.rm(next, { force: true });
  }
  return true;
}

/**
 * Writes the three workflows into `servicesDir` (~/Library/Services) for the app at `app`, leaving
 * any whose files are already the same. A workflow whose folder is a link or a file is left alone,
 * so nothing is written outside `servicesDir`. One that cannot be written does not stop the others. True when something was written, so the caller can
 * ask macOS to refresh its Services list.
 */
export async function installQuickActions(servicesDir: string, app: string, t: (english: string) => string): Promise<boolean> {
  let changed = false;
  await fs.mkdir(servicesDir, { recursive: true });
  for (const action of quickActions(t)) {
    try {
      const bundle = path.join(servicesDir, action.folder);
      const contents = path.join(bundle, 'Contents');
      if (!(await ownFolder(bundle)) || !(await ownFolder(contents))) {
        console.warn(`Finder Quick Actions: ${action.folder} is not a plain folder, so it is left alone.`);
        continue;
      }
      const files: [string, string][] = [
        ['Info.plist', quickActionInfoPlist(action)],
        ['document.wflow', quickActionWorkflow(action, app)],
      ];
      for (const [name, text] of files) {
        if (await writeIfChanged(path.join(contents, name), text)) changed = true;
      }
    } catch (err) {
      console.warn(`Finder Quick Actions: ${action.folder} could not be written:`, err);
    }
  }
  return changed;
}

/**
 * The app bundle the Quick Actions should open, or null when none should be written: only the
 * packaged Mac app, and not one running from the DMG or from a translocated copy (that path is gone
 * once the app is moved to Applications). Nor one whose path has characters a workflow cannot hold.
 */
export function quickActionsApp(opts: { platform: string; packaged: boolean; execPath: string }): string | null {
  if (opts.platform !== 'darwin' || !opts.packaged) return null;
  const app = bundlePath(opts.execPath);
  if (!app || app.startsWith('/Volumes/') || app.includes('/AppTranslocation/') || app.search(NOT_XML) >= 0) return null;
  return app;
}

/** One write at a time, so the latest language is the one left on disk. */
let writing: Promise<void> = Promise.resolve();

/** Writes the Quick Actions into ~/Library/Services and, when they changed, has macOS read them again. */
export function refreshQuickActions(home: string, app: string, t: (english: string) => string): Promise<void> {
  const next = writing.then(async () => {
    if (!(await installQuickActions(path.join(home, 'Library', 'Services'), app, t))) return;
    const child = spawn('/System/Library/CoreServices/pbs', ['-update'], { stdio: 'ignore', timeout: 30_000 });
    child.on('error', () => undefined);
  });
  writing = next.catch(() => undefined);
  return next;
}
