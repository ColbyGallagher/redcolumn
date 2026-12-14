import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { installPdfService, PDF_SERVICE_MARKER, pdfServiceName, pdfServiceScript } from './pdf-service.ts';
import { escapeRegExp, makeTempDir } from './safe.ts';

const english = (s: string) => s;
const tmp = () => makeTempDir('rc-pdfsvc-');

test('the menu item is "Print to redcolumn", in the interface language, never with a slash or colon', () => {
  assert.equal(pdfServiceName(english), 'Print to redcolumn');
  assert.equal(pdfServiceName(() => 'Drucken: redcolumn/PDF'), 'Drucken- redcolumn-PDF');
});

test('a translation that is no usable file name gets the English name, never the folder above or a hidden file', () => {
  for (const bad of ['..', '.', ' .. ', '.hidden', '', '   ', '\u0000', 'x'.repeat(300)]) assert.equal(pdfServiceName(() => bad), 'Print to redcolumn', JSON.stringify(bad));
  assert.equal(pdfServiceName(() => 'Imprimer\u0000 vers redcolumn'), 'Imprimer vers redcolumn');
});

test('installing writes one executable script, leaves it alone the second time, and replaces a renamed one', async () => {
  const dir = tmp();
  const app = "/Applications/red column's.app";
  assert.equal(await installPdfService(dir, app, '/Users/x/Printed', english), true);
  const file = path.join(dir, 'Print to redcolumn');
  assert.equal(fs.readFileSync(file, 'utf8'), pdfServiceScript(app, '/Users/x/Printed'));
  assert.equal(fs.statSync(file).mode & 0o777, 0o755);
  assert.equal(await installPdfService(dir, app, '/Users/x/Printed', english), false);
  // Another app's PDF service in the same folder is left alone.
  fs.writeFileSync(path.join(dir, 'Save to Cloud'), '#!/bin/sh\n');
  // The interface language changed: the old name goes, the new one comes.
  assert.equal(await installPdfService(dir, app, '/Users/x/Printed', () => 'In redcolumn drucken'), true);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['In redcolumn drucken', 'Save to Cloud']);
  assert.match(fs.readFileSync(path.join(dir, 'In redcolumn drucken'), 'utf8'), new RegExp(escapeRegExp(PDF_SERVICE_MARKER)));
});

test('printing copies the PDF into the Printed folder, named after the job, and opens it in the app', { skip: process.platform === 'win32' }, () => {
  const dir = tmp();
  const app = path.join(dir, 'red column.app');
  fs.mkdirSync(app);
  const printed = path.join(dir, 'Printed');
  const script = path.join(dir, 'service');
  fs.writeFileSync(script, pdfServiceScript(app, printed), { mode: 0o755 });
  // A stand-in for macOS's open: records its arguments.
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const log = path.join(dir, 'open.log');
  fs.writeFileSync(path.join(bin, 'open'), `#!/bin/sh\nprintf '%s\\n' "$@" >> '${log}'\n`, { mode: 0o755 });
  const spool = path.join(dir, 'job.pdf');
  const run = (title: string) => {
    fs.writeFileSync(spool, `%PDF-1.4 ${title}`);
    const r = spawnSync(script, [title, 'copies=1', spool], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
    assert.equal(r.status, 0, r.stderr.toString());
  };
  run('Level 2: Plan.pdf');
  run('Level 2: Plan.pdf');
  run('');
  // The colon goes, ".pdf" is not doubled, a second job of the same name gets " (2)", no title gives "Printed".
  assert.deepEqual(fs.readdirSync(printed).sort(), ['Level 2 Plan (2).pdf', 'Level 2 Plan.pdf', 'Printed.pdf']);
  assert.equal(fs.readFileSync(path.join(printed, 'Level 2 Plan.pdf'), 'utf8'), '%PDF-1.4 Level 2: Plan.pdf');
  assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), [
    '-a', app, path.join(printed, 'Level 2 Plan.pdf'),
    '-a', app, path.join(printed, 'Level 2 Plan (2).pdf'),
    '-a', app, path.join(printed, 'Printed.pdf'),
  ]);
});

test('with the app gone, printing does nothing', { skip: process.platform === 'win32' }, () => {
  const dir = tmp();
  const script = path.join(dir, 'service');
  fs.writeFileSync(script, pdfServiceScript(path.join(dir, 'missing.app'), path.join(dir, 'Printed')), { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'job.pdf'), '%PDF');
  assert.equal(spawnSync(script, ['Job', '', path.join(dir, 'job.pdf')]).status, 0);
  assert.equal(fs.existsSync(path.join(dir, 'Printed')), false);
});
