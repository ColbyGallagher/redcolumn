import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { COMBINE_TYPES, OPEN_TYPES, installQuickActions, quickActionCommand, quickActionInfoPlist, quickActions, quickActionWorkflow, quickActionsApp } from './finder-actions.ts';
import { staplerArguments } from './pdf-args.ts';
import { escapeRegExp, makeTempDir } from './safe.ts';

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
  assert.deepEqual([...COMBINE_TYPES], ['com.adobe.pdf', 'public.image', 'com.autodesk.dwg', 'com.autodesk.dxf']);
  assert.deepEqual([...OPEN_TYPES], ['com.adobe.pdf', 'public.tiff']);
  // The labels follow the interface language; the folders do not, so a later launch replaces them.
  const german = quickActions((s) => (s === 'Open in redcolumn' ? 'In redcolumn öffnen' : s));
  assert.equal(german[2]!.label, 'In redcolumn öffnen');
  assert.equal(german[2]!.folder, 'Open in redcolumn.workflow');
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
    fs.rmSync(dir, { recursive: true });
  }
});

/** Runs an action's command with a stand-in `open` that records its arguments, one per line. */
function run(kind: 'combine' | 'convert' | 'open', app: string, files: string[]) {
  const dir = tmp();
  const log = path.join(dir, 'log');
  fs.writeFileSync(path.join(dir, 'open'), `#!/bin/sh\nfor a in "$@"; do echo "$a" >> "$LOG"; done\n`, { mode: 0o755 });
  const result = spawnSync('/bin/sh', ['-c', quickActionCommand(kind, app), 'sh', ...files], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, LOG: log } });
  const args = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trimEnd().split('\n') : [];
  fs.rmSync(dir, { recursive: true });
  return { status: result.status, args };
}

test('Combine and Convert start the app with the flags the Explorer commands use', () => {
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
  fs.rmSync(root, { recursive: true });
});

test('a deleted app, or no files, does nothing', () => {
  assert.deepEqual(run('combine', '/nonexistent/redcolumn.app', ['/files/a.pdf']), { status: 0, args: [] });
  const root = tmp();
  assert.deepEqual(run('open', root, []), { status: 0, args: [] });
  fs.rmSync(root, { recursive: true });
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
  fs.rmSync(services, { recursive: true });
});

test('only the packaged Mac app, outside the disk image and App Translocation, writes them', () => {
  const exe = (app: string) => `${app}/Contents/MacOS/redcolumn`;
  assert.equal(quickActionsApp({ platform: 'darwin', packaged: true, execPath: exe('/Applications/redcolumn.app') }), '/Applications/redcolumn.app');
  assert.equal(quickActionsApp({ platform: 'darwin', packaged: false, execPath: exe('/Applications/redcolumn.app') }), null);
  assert.equal(quickActionsApp({ platform: 'win32', packaged: true, execPath: 'C:\\redcolumn\\redcolumn.exe' }), null);
  assert.equal(quickActionsApp({ platform: 'darwin', packaged: true, execPath: exe('/Volumes/redcolumn/redcolumn.app') }), null);
  assert.equal(quickActionsApp({ platform: 'darwin', packaged: true, execPath: exe('/private/var/folders/ab/T/AppTranslocation/0A1B/d/redcolumn.app') }), null);
});
