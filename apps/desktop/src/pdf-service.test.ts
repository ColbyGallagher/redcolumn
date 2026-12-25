import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { installPdfService, PDF_SERVICE_MARKER, pdfServiceApp, pdfServiceName, pdfServiceScript } from './pdf-service.ts';
import { makeTempDir, removeTempDir } from './safe.ts';

const english = (s: string) => s;
const posixOnly = { skip: process.platform === 'win32' };
const tmp = (t: TestContext) => {
  const dir = makeTempDir('rc-pdfsvc-');
  t.after(() => removeTempDir(dir));
  return dir;
};
const APP = "/Applications/red column's.app";
const PRINTED = '/Users/x/Printed';

test('only the packaged Mac app, installed, gets a menu item', () => {
  const execPath = '/Applications/redcolumn.app/Contents/MacOS/redcolumn';
  assert.equal(pdfServiceApp({ platform: 'darwin', packaged: true, execPath }), '/Applications/redcolumn.app');
  assert.equal(pdfServiceApp({ platform: 'win32', packaged: true, execPath }), null);
  assert.equal(pdfServiceApp({ platform: 'linux', packaged: true, execPath }), null);
  assert.equal(pdfServiceApp({ platform: 'darwin', packaged: false, execPath }), null);
  assert.equal(pdfServiceApp({ platform: 'darwin', packaged: true, execPath: `/Volumes/redcolumn${execPath}` }), null);
  assert.equal(pdfServiceApp({ platform: 'darwin', packaged: true, execPath: `/private/var/x/AppTranslocation/1/d${execPath}` }), null);
});

test('the menu item is "Print to redcolumn" in the interface language', () => {
  assert.equal(pdfServiceName(english), 'Print to redcolumn');
  assert.equal(pdfServiceName(() => ' In redcolumn drucken '), 'In redcolumn drucken');
  assert.equal(pdfServiceName(() => 'redcolumn に印刷'), 'redcolumn に印刷');
});

test('a translation that is no usable file name gets the English name', () => {
  const bad = [
    '', '   ', '.', '..', ' .. ', '.hidden', '../redcolumn', 'a..b', 'Drucken: redcolumn', 'redcolumn/PDF', 'redcolumn\\PDF',
    '\u0000', 'Imprimer\u0000 vers redcolumn', 'redcolumn\n', 'a\u202Eb', 'a\u2066b', 'a\u061Cb', '-n', '\u200B', 'x'.repeat(201), 'é'.repeat(101),
  ];
  for (const name of bad) assert.equal(pdfServiceName(() => name), 'Print to redcolumn', JSON.stringify(name));
});

test('installing writes one executable script, leaves it alone the second time, updates it, and replaces a renamed one', async (t) => {
  const dir = path.join(tmp(t), 'PDF Services');
  assert.equal(await installPdfService(dir, APP, PRINTED, english), true);
  const file = path.join(dir, 'Print to redcolumn');
  assert.equal(fs.readFileSync(file, 'utf8'), pdfServiceScript(APP, PRINTED));
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o755);
  assert.equal(await installPdfService(dir, APP, PRINTED, english), false);
  // The app moved.
  assert.equal(await installPdfService(dir, '/Applications/redcolumn.app', PRINTED, english), true);
  assert.equal(fs.readFileSync(file, 'utf8'), pdfServiceScript('/Applications/redcolumn.app', PRINTED));
  // Another program's service stays, as does one that only mentions our marker further down.
  fs.writeFileSync(path.join(dir, 'Save to Cloud'), '#!/bin/sh\n');
  fs.writeFileSync(path.join(dir, 'My notes'), `#!/bin/sh\n# copied from:\n${PDF_SERVICE_MARKER}\n`);
  assert.equal(await installPdfService(dir, APP, PRINTED, () => 'In redcolumn drucken'), true);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['In redcolumn drucken', 'My notes', 'Save to Cloud']);
});

test('a script that lost its execute bit gets it back', posixOnly, async (t) => {
  const dir = tmp(t);
  await installPdfService(dir, APP, PRINTED, english);
  const file = path.join(dir, 'Print to redcolumn');
  fs.chmodSync(file, 0o644);
  assert.equal(await installPdfService(dir, APP, PRINTED, english), true);
  assert.equal(fs.statSync(file).mode & 0o777, 0o755);
});

test('a name that changes only in case keeps the script', async (t) => {
  const dir = tmp(t);
  await installPdfService(dir, APP, PRINTED, english);
  await installPdfService(dir, APP, PRINTED, () => 'print to redcolumn');
  const names = fs.readdirSync(dir);
  assert.equal(names.length, 1);
  assert.equal(fs.readFileSync(path.join(dir, names[0]!), 'utf8'), pdfServiceScript(APP, PRINTED));
});

test("someone else's file or folder under that name is not overwritten, and the old entry stays", async (t) => {
  const dir = tmp(t);
  await installPdfService(dir, APP, PRINTED, english);
  fs.writeFileSync(path.join(dir, 'Mine'), 'my own script');
  await assert.rejects(installPdfService(dir, APP, PRINTED, () => 'Mine'), /not written by redcolumn/);
  assert.equal(fs.readFileSync(path.join(dir, 'Mine'), 'utf8'), 'my own script');
  fs.mkdirSync(path.join(dir, 'Folder'));
  await assert.rejects(installPdfService(dir, APP, PRINTED, () => 'Folder'), /not written by redcolumn/);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['Folder', 'Mine', 'Print to redcolumn']);
});

test('a link at the name, or an old link to one of our scripts, is never written through or removed', posixOnly, async (t) => {
  const root = tmp(t);
  const dir = path.join(root, 'services');
  fs.mkdirSync(dir);
  const outside = path.join(root, 'outside');
  const ours = pdfServiceScript('/Applications/old.app', PRINTED);
  fs.writeFileSync(outside, ours);
  fs.symlinkSync(outside, path.join(dir, 'Print to redcolumn'));
  await assert.rejects(installPdfService(dir, APP, PRINTED, english), /not written by redcolumn/);
  fs.symlinkSync(path.join(root, 'nowhere'), path.join(dir, 'Dangling'));
  await assert.rejects(installPdfService(dir, APP, PRINTED, () => 'Dangling'), /not written by redcolumn/);
  assert.equal(await installPdfService(dir, APP, PRINTED, () => 'Other'), true);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['Dangling', 'Other', 'Print to redcolumn']);
  assert.equal(fs.readFileSync(outside, 'utf8'), ours);
  assert.equal(fs.existsSync(path.join(root, 'nowhere')), false);
});

test('a services folder that is a link is left alone', async (t) => {
  const root = tmp(t);
  const elsewhere = path.join(root, 'elsewhere');
  fs.mkdirSync(elsewhere);
  const link = path.join(root, 'services');
  // A junction on Windows (needs no privilege), an ordinary symlink elsewhere.
  fs.symlinkSync(elsewhere, link, 'junction');
  await assert.rejects(installPdfService(link, APP, PRINTED, english), /link or not a folder/);
  assert.deepEqual(fs.readdirSync(elsewhere), []);
});

test('printing copies the PDF into the Printed folder, named after the job, and opens it in the app', posixOnly, (t) => {
  const dir = tmp(t);
  const app = path.join(dir, "red column's $(x).app");
  fs.mkdirSync(app);
  const printed = path.join(dir, 'Printed');
  const script = path.join(dir, 'service');
  fs.writeFileSync(script, pdfServiceScript(app, printed), { mode: 0o755 });
  // A stand-in for macOS's open: records its arguments.
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const log = path.join(dir, 'open.log');
  fs.writeFileSync(path.join(bin, 'open'), '#!/bin/sh\nprintf \'%s\\n\' "$@" >> "$OPEN_LOG"\n', { mode: 0o755 });
  const spool = path.join(dir, 'job.pdf');
  const run = (title: string) => {
    fs.writeFileSync(spool, `%PDF-1.4 ${title}`);
    const r = spawnSync(script, [title, 'copies=1', spool], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, OPEN_LOG: log } });
    assert.equal(r.status, 0, r.stderr.toString());
  };
  run('Level 2: Plan.pdf');
  run('Level 2: Plan.pdf');
  run('');
  run('../../up\nand\tover');
  // The colon goes, ".pdf" is not doubled, a second job of the same name gets " (2)", no title gives
  // "Printed", and a title cannot leave the folder or hide the file.
  const names = ['Level 2 Plan (2).pdf', 'Level 2 Plan.pdf', 'Printed.pdf', 'upandover.pdf'];
  assert.deepEqual(fs.readdirSync(printed).sort(), names);
  assert.equal(fs.readFileSync(path.join(printed, 'Level 2 Plan.pdf'), 'utf8'), '%PDF-1.4 Level 2: Plan.pdf');
  assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n').slice(0, 3), ['-a', app, path.join(printed, 'Level 2 Plan.pdf')]);
  // 100 three-byte characters: cut to whole characters within 200 bytes.
  run('図'.repeat(100));
  assert.ok(fs.existsSync(path.join(printed, `${'図'.repeat(66)}.pdf`)));
  // A link to nowhere in the folder is not written through.
  fs.symlinkSync(path.join(dir, 'escaped'), path.join(printed, 'Trap.pdf'));
  run('Trap');
  assert.equal(fs.existsSync(path.join(dir, 'escaped')), false);
  assert.ok(fs.existsSync(path.join(printed, 'Trap (2).pdf')));
});

/** The script for `app`, with stand-ins on the PATH: an `open` that records its arguments, and any others given. */
function printer(dir: string, app: string, standIns: Record<string, string> = {}) {
  const script = path.join(dir, 'service');
  const printed = path.join(dir, 'Printed');
  fs.writeFileSync(script, pdfServiceScript(app, printed), { mode: 0o755 });
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const log = path.join(dir, 'open.log');
  const all = { open: 'printf \'%s\\n\' "$@" >> "$OPEN_LOG"', ...standIns };
  for (const [name, body] of Object.entries(all)) fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, OPEN_LOG: log, SERVICE: script };
  const run = (title: string, content: string) => {
    const spool = path.join(dir, 'job.pdf');
    fs.writeFileSync(spool, content);
    return spawnSync(script, [title, 'copies=1', spool], { env });
  };
  const opened = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []);
  return { printed, run, opened };
}

test('with the app gone, the PDF is still kept and opens in the default app', posixOnly, (t) => {
  const dir = tmp(t);
  const { printed, run, opened } = printer(dir, path.join(dir, 'missing.app'));
  assert.equal(run('Job', '%PDF').status, 0);
  assert.equal(fs.readFileSync(path.join(printed, 'Job.pdf'), 'utf8'), '%PDF');
  assert.deepEqual(opened(), [path.join(printed, 'Job.pdf')]);
});

test('a second job of the same title that arrives during the copy gets its own file', posixOnly, (t) => {
  const dir = tmp(t);
  // The first copy prints the second job before doing its own work.
  const cp = [
    'if [ -z "$NESTED" ]; then',
    '  printf second > "$SERVICE.second"',
    '  NESTED=1 "$SERVICE" Job "" "$SERVICE.second" || exit 1',
    'fi',
    'command -p cp "$@"',
  ].join('\n');
  const { printed, run } = printer(dir, dir, { cp });
  assert.equal(run('Job', 'first').status, 0);
  assert.deepEqual(fs.readdirSync(printed).sort(), ['Job (2).pdf', 'Job.pdf']);
  assert.equal(fs.readFileSync(path.join(printed, 'Job.pdf'), 'utf8'), 'first');
  assert.equal(fs.readFileSync(path.join(printed, 'Job (2).pdf'), 'utf8'), 'second');
});

test('a file or a link already under the name is left as it is', posixOnly, (t) => {
  const dir = tmp(t);
  const { printed, run } = printer(dir, dir);
  fs.mkdirSync(printed);
  const outside = path.join(dir, 'outside');
  fs.writeFileSync(outside, 'outside');
  fs.writeFileSync(path.join(printed, 'Job.pdf'), 'mine');
  fs.symlinkSync(outside, path.join(printed, 'Job (2).pdf'));
  assert.equal(run('Job', 'new').status, 0);
  assert.equal(fs.readFileSync(path.join(printed, 'Job.pdf'), 'utf8'), 'mine');
  assert.equal(fs.readFileSync(outside, 'utf8'), 'outside');
  assert.equal(fs.readFileSync(path.join(printed, 'Job (3).pdf'), 'utf8'), 'new');
});

test('a failed copy leaves no empty or partial file and opens nothing', posixOnly, (t) => {
  const dir = tmp(t);
  // Writes part of the file, then fails, as on a full disk.
  const { printed, run, opened } = printer(dir, dir, { cp: 'printf part > "$2"\nexit 1' });
  assert.equal(run('Job', '%PDF').status, 1);
  assert.deepEqual(fs.readdirSync(printed), []);
  assert.deepEqual(opened(), []);
});
