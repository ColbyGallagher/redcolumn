import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { COMBINE_TYPES, OPEN_TYPES, installQuickActions, quickActionCommand, quickActionInfoPlist, quickActions, quickActionWorkflow, quickActionsApp } from './finder-actions.ts';
import { COMBINABLE_EXTENSIONS } from './allowlist.ts';
import { staplerArguments } from './pdf-args.ts';
import { escapeRegExp, makeTempDir, removeTempDir } from './safe.ts';

const english = (s: string) => s;
const APP = "/Applications/My Apps/redcolumn's.app";
const tmp = () => makeTempDir('rc-finder-');

/** A plist value read back without a plist library: the <string> after a <key>. */
function stringAfter(plist: string, key: string): string | null {
  const m = new RegExp(`<key>${escapeRegExp(key)}</key>\\s*<string>([\\s\\S]*?)</string>`).exec(plist);
  return m ? m[1]!.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&') : null;
}

test('three actions: Combine and Convert for PDFs, pictures and drawings, Open for PDFs and TIFF', () => {
  const actions = quickActions(english);
  assert.deepEqual(actions.map((a) => [a.kind, a.label, a.folder]), [
    ['combine', 'Combine Files in redcolumn', 'Combine Files in redcolumn.workflow'],
    ['convert', 'Convert Files in redcolumn', 'Convert Files in redcolumn.workflow'],
    ['open', 'Open in redcolumn', 'Open in redcolumn.workflow'],
  ]);
  assert.deepEqual([...OPEN_TYPES], ['com.adobe.pdf', 'public.tiff']);
  // The labels follow the interface language; the folders do not, so a later launch replaces them.
  const german = quickActions((s) => (s === 'Open in redcolumn' ? 'In redcolumn öffnen' : s));
  assert.equal(german[2]!.label, 'In redcolumn öffnen');
  assert.equal(german[2]!.folder, 'Open in redcolumn.workflow');
});

test('Combine and Convert list the types of the files the app combines, and no others', () => {
  const extensions: Record<string, string[]> = {
    'com.adobe.pdf': ['pdf'],
    'public.png': ['png'],
    'public.jpeg': ['jpg', 'jpeg'],
    'com.compuserve.gif': ['gif'],
    'com.microsoft.bmp': ['bmp'],
    'org.webmproject.webp': ['webp'],
    'public.tiff': ['tif', 'tiff'],
    'com.autodesk.dwg': ['dwg'],
    'com.autodesk.dxf': ['dxf'],
  };
  assert.deepEqual([...COMBINE_TYPES], Object.keys(extensions));
  assert.deepEqual(Object.values(extensions).flat().sort(), [...COMBINABLE_EXTENSIONS].sort());
});

test('a long label is cut between characters, and half a surrogate pair is dropped', async () => {
  // 199 letters, then characters of two UTF-16 units each: the 200th code point is the first of them.
  const long = `${'y'.repeat(199)}\u{1F4D0}\u{1F4D0}`;
  assert.equal(quickActions(() => long)[0]!.label, `${'y'.repeat(199)}\u{1F4D0}`);
  const broken = () => 'a\ud83db\udcd0c \u{1F4D0}';
  assert.equal(quickActions(broken)[0]!.label, 'abc \u{1F4D0}');
  // So the file reads back as it was written, and the next launch leaves it alone.
  const services = tmp();
  assert.equal(await installQuickActions(services, APP, broken), true);
  assert.equal(await installQuickActions(services, APP, broken), false);
  removeTempDir(services);
});

test('an action that cannot be written does not stop the others', async () => {
  const services = tmp();
  // A folder where the first action's Info.plist goes: nothing can be renamed over it.
  fs.mkdirSync(path.join(services, 'Combine Files in redcolumn.workflow', 'Contents', 'Info.plist'), { recursive: true });
  assert.equal(await installQuickActions(services, APP, english), true);
  for (const name of ['Convert Files in redcolumn.workflow', 'Open in redcolumn.workflow']) {
    assert.deepEqual(fs.readdirSync(path.join(services, name, 'Contents')).sort(), ['Info.plist', 'document.wflow'], name);
  }
  // The temporary file of the failed write is gone.
  assert.deepEqual(fs.readdirSync(path.join(services, 'Combine Files in redcolumn.workflow', 'Contents')), ['Info.plist']);
  removeTempDir(services);
});

test('the drawing types the actions name are declared by the app', () => {
  const yml = fs.readFileSync(new URL('../electron-builder.yml', import.meta.url), 'utf8');
  for (const type of ['com.autodesk.dwg', 'com.autodesk.dxf']) assert.match(yml, new RegExp(`UTTypeIdentifier: ${escapeRegExp(type)}\\b`));
});

test('the Info.plist is a Finder service with the label and the file types', () => {
  const [combine, , open] = quickActions((s) => (s.startsWith('Combine') ? 'Fichiers <& "x">' : s));
  const plist = quickActionInfoPlist(combine!);
  assert.equal(stringAfter(plist, 'default'), 'Fichiers <& "x">');
  assert.equal(stringAfter(plist, 'NSMessage'), 'runWorkflowAsService');
  assert.equal(stringAfter(plist, 'NSApplicationIdentifier'), 'com.apple.finder');
  const types = /<key>NSSendFileTypes<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(plist)![1]!.match(/<string>[^<]*<\/string>/g)!.map((s) => s.slice(8, -9));
  assert.deepEqual(types, [...COMBINE_TYPES]);
  assert.match(quickActionInfoPlist(open!), /<string>public\.tiff<\/string>/);
  assert.doesNotMatch(quickActionInfoPlist(open!), /com\.autodesk/);
});

test('the workflow runs one shell action in /bin/sh with the files as arguments, as a Finder Quick Action', () => {
  const [combine] = quickActions(english);
  const wf = quickActionWorkflow(combine!, APP);
  assert.equal(stringAfter(wf, 'BundleIdentifier'), 'com.apple.RunShellScript');
  assert.equal(stringAfter(wf, 'shell'), '/bin/sh');
  assert.match(wf, /<key>inputMethod<\/key>\s*<integer>1<\/integer>/);
  assert.equal(stringAfter(wf, 'workflowTypeIdentifier'), 'com.apple.Automator.servicesMenu');
  assert.equal(stringAfter(wf, 'serviceInputTypeIdentifier'), 'com.apple.Automator.fileSystemObject');
  assert.equal(stringAfter(wf, 'COMMAND_STRING'), quickActionCommand('combine', APP));
  // Well-formed enough for a parser: every tag that opens closes.
  for (const tag of ['dict', 'array', 'plist']) assert.equal(wf.split(new RegExp(`<${escapeRegExp(tag)}[ >]`)).length, wf.split(`</${tag}>`).length, tag);
  if (process.platform === 'darwin') {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'document.wflow'), wf);
    fs.writeFileSync(path.join(dir, 'Info.plist'), quickActionInfoPlist(combine!));
    assert.equal(spawnSync('plutil', ['-lint', path.join(dir, 'document.wflow'), path.join(dir, 'Info.plist')]).status, 0);
    removeTempDir(dir);
  }
});

/** Runs an action's command with a stand-in `open` that records its arguments, one per line. */
function run(kind: 'combine' | 'convert' | 'open', app: string, files: string[]) {
  const dir = tmp();
  const log = path.join(dir, 'log');
  const opener = path.join(dir, 'open');
  fs.writeFileSync(opener, `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a" >> "$LOG"; done\n`, { mode: 0o755 });
  const result = spawnSync('/bin/sh', ['-c', quickActionCommand(kind, app, opener), 'sh', ...files], { env: { ...process.env, LOG: log } });
  const args = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trimEnd().split('\n') : [];
  removeTempDir(dir);
  return { status: result.status, args };
}

// The commands run in a real /bin/sh, which Windows does not have.
const sh = { skip: process.platform === 'win32' };

test('Combine and Convert start the app with the flags the Explorer commands use', sh, () => {
  const root = tmp();
  const app = path.join(root, "My Apps/redcolumn's.app");
  fs.mkdirSync(app, { recursive: true });
  const files = [path.join(root, 'a b.pdf'), path.join(root, "it's.png")];
  for (const f of files) fs.writeFileSync(f, '');
  const combine = run('combine', app, files);
  assert.equal(combine.status, 0);
  assert.deepEqual(combine.args, ['-n', '-a', app, '--args', '--combine', ...files]);
  // What the app receives after --args is what launch.ts reads.
  assert.deepEqual(staplerArguments(combine.args.slice(4)), { mode: 'combine', files });
  assert.deepEqual(run('convert', app, files).args, ['-n', '-a', app, '--args', '--convert', ...files]);
  assert.deepEqual(run('open', app, files).args, ['-a', app, ...files]);
  removeTempDir(root);
});

test('a deleted app, or no files, does nothing', sh, () => {
  assert.deepEqual(run('combine', '/nonexistent/redcolumn.app', ['/files/a.pdf']), { status: 0, args: [] });
  const root = tmp();
  assert.deepEqual(run('open', root, []), { status: 0, args: [] });
  removeTempDir(root);
});

test('the workflows are written once, and again only when something changes', async () => {
  const services = tmp();
  assert.equal(await installQuickActions(services, APP, english), true);
  assert.deepEqual(fs.readdirSync(services).sort(), ['Combine Files in redcolumn.workflow', 'Convert Files in redcolumn.workflow', 'Open in redcolumn.workflow']);
  assert.deepEqual(fs.readdirSync(path.join(services, 'Open in redcolumn.workflow', 'Contents')).sort(), ['Info.plist', 'document.wflow']);
  assert.equal(await installQuickActions(services, APP, english), false);
  // The app moved: every workflow points at the new place.
  assert.equal(await installQuickActions(services, '/Applications/redcolumn.app', english), true);
  assert.match(fs.readFileSync(path.join(services, 'Combine Files in redcolumn.workflow', 'Contents', 'document.wflow'), 'utf8'), /APP='\/Applications\/redcolumn\.app'/);
  // The language changed.
  assert.equal(await installQuickActions(services, '/Applications/redcolumn.app', (s) => `${s}!`), true);
  assert.match(fs.readFileSync(path.join(services, 'Open in redcolumn.workflow', 'Contents', 'Info.plist'), 'utf8'), /<string>Open in redcolumn!<\/string>/);
  removeTempDir(services);
});

test('only the packaged Mac app, outside the disk image and App Translocation, writes them', () => {
  const exe = (app: string) => `${app}/Contents/MacOS/redcolumn`;
  assert.equal(quickActionsApp({ platform: 'darwin', packaged: true, execPath: exe('/Applications/redcolumn.app') }), '/Applications/redcolumn.app');
  assert.equal(quickActionsApp({ platform: 'darwin', packaged: false, execPath: exe('/Applications/redcolumn.app') }), null);
  assert.equal(quickActionsApp({ platform: 'win32', packaged: true, execPath: 'C:\\redcolumn\\redcolumn.exe' }), null);
  assert.equal(quickActionsApp({ platform: 'darwin', packaged: true, execPath: exe('/Volumes/redcolumn/redcolumn.app') }), null);
  assert.equal(quickActionsApp({ platform: 'darwin', packaged: true, execPath: exe('/private/var/folders/ab/T/AppTranslocation/0A1B/d/redcolumn.app') }), null);
});

test('the real command calls open by its full path', () => {
  assert.match(quickActionCommand('open', APP), /^'\/usr\/bin\/open' -a "\$APP" "\$@"$/m);
});

/** An app path made of shell and XML metacharacters. */
const HOSTILE = `/Applications/a'b"c $(touch pwned) \`touch pwned\`; & <x></string>]]>.app`;

test('a hostile app path or label stays text in the XML', () => {
  const [combine] = quickActions((s) => (s.startsWith('Combine') ? `</string><key>x</key>\u0000\r\n${'y'.repeat(5000)}` : s));
  assert.ok(combine!.label.startsWith('</string><key>x</key> y'));
  assert.equal(combine!.label.length, 200);
  const plist = quickActionInfoPlist(combine!);
  assert.doesNotMatch(plist, /<key>x<\/key>/);
  assert.equal(stringAfter(plist, 'default'), combine!.label);
  const wf = quickActionWorkflow(combine!, HOSTILE);
  assert.equal(stringAfter(wf, 'COMMAND_STRING'), quickActionCommand('combine', HOSTILE));
  assert.equal(wf.includes('<x>'), false);
  // A translation of only control characters falls back to the English.
  assert.equal(quickActions(() => '\n\u0001')[2]!.label, 'Open in redcolumn');
});

test('a hostile app path or file name is one argument, never run by the shell', sh, () => {
  const root = makeTempDir('rc-finder-');
  // No slashes, so it can be a folder name.
  const app = path.join(root, `a'b"c $(touch pwned) ; & <x>.app`);
  fs.mkdirSync(app);
  const files = [path.join(root, `$(touch pwned) '; "&.pdf`), path.join(root, '-n --args.pdf')];
  assert.deepEqual(run('open', app, files), { status: 0, args: ['-a', app, ...files] });
  assert.equal(fs.existsSync('pwned'), false);
  // Anything but an absolute path could be taken as an option to open.
  assert.deepEqual(run('open', app, [files[0]!, '--args']), { status: 0, args: [] });
  removeTempDir(root);
});

test('a linked workflow folder is left alone, and nothing is written outside Services', async () => {
  const services = makeTempDir('rc-finder-');
  const outside = makeTempDir('rc-finder-');
  // A junction on Windows, which needs no special rights; a symlink elsewhere.
  fs.symlinkSync(outside, path.join(services, 'Open in redcolumn.workflow'), 'junction');
  fs.mkdirSync(path.join(services, 'Convert Files in redcolumn.workflow'));
  fs.symlinkSync(outside, path.join(services, 'Convert Files in redcolumn.workflow', 'Contents'), 'junction');
  assert.equal(await installQuickActions(services, APP, english), true);
  assert.deepEqual(fs.readdirSync(outside), []);
  assert.deepEqual(fs.readdirSync(path.join(services, 'Combine Files in redcolumn.workflow', 'Contents')).sort(), ['Info.plist', 'document.wflow']);
  removeTempDir(services);
  removeTempDir(outside);
});

test('a linked workflow file is replaced, not written through', { skip: process.platform === 'win32' }, async () => {
  const services = makeTempDir('rc-finder-');
  const outside = makeTempDir('rc-finder-');
  const contents = path.join(services, 'Open in redcolumn.workflow', 'Contents');
  const target = path.join(outside, 'target');
  fs.writeFileSync(target, 'keep');
  fs.mkdirSync(contents, { recursive: true });
  fs.symlinkSync(target, path.join(contents, 'Info.plist'));
  await installQuickActions(services, APP, english);
  assert.equal(fs.readFileSync(target, 'utf8'), 'keep');
  assert.equal(fs.lstatSync(path.join(contents, 'Info.plist')).isFile(), true);
  removeTempDir(services);
  removeTempDir(outside);
});

test('a removed workflow is written again', async () => {
  const services = makeTempDir('rc-finder-');
  await installQuickActions(services, APP, english);
  fs.rmSync(path.join(services, 'Open in redcolumn.workflow'), { recursive: true });
  assert.equal(await installQuickActions(services, APP, english), true);
  assert.equal(fs.readdirSync(services).length, 3);
  removeTempDir(services);
});

test('a quote in the app path cannot end the shell word', () => {
  assert.equal(quickActionCommand('open', "/a'; rm x.app").split('\n')[0], String.raw`APP='/a'\''; rm x.app'`);
});

test('an app path a workflow cannot hold is refused', () => {
  assert.equal(quickActionsApp({ platform: 'darwin', packaged: true, execPath: '/Applications/a\u0001b.app/Contents/MacOS/redcolumn' }), null);
  assert.equal(quickActionsApp({ platform: 'linux', packaged: true, execPath: '/opt/redcolumn/redcolumn' }), null);
});
