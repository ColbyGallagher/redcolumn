import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { convertedName, convertOfficeFile, findSoffice, isOfficeFile, officeArguments, sofficeArgs, sofficeCandidates } from './office.ts';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rc-office-'));

test('Word, Excel, PowerPoint, OpenDocument and RTF files are office files; PDFs and drawings are not', () => {
  for (const name of ['a.doc', 'b.DOCX', 'c.xls', 'd.xlsx', 'e.ppt', 'f.pptx', 'g.odt', 'h.ods', 'i.odp', 'j.rtf']) assert.equal(isOfficeFile(name), true, name);
  for (const name of ['a.pdf', 'b.dwg', 'c.docx.pdf', 'docx']) assert.equal(isOfficeFile(name), false, name);
  assert.deepEqual(officeArguments(['--flag', 'x.docx', 'gone.xlsx', 'plan.pdf'], (p) => p !== 'gone.xlsx'), ['x.docx']);
});

test('soffice is looked for where LibreOffice installs it, then on PATH', () => {
  assert.equal(sofficeCandidates('darwin', { PATH: '/usr/local/bin' })[0], '/Applications/LibreOffice.app/Contents/MacOS/soffice');
  assert.ok(sofficeCandidates('darwin', { PATH: '/opt/x:/usr/local/bin' }).includes('/opt/x/soffice'));
  assert.equal(sofficeCandidates('win32', { ProgramFiles: 'D:\\Apps' })[0], 'D:\\Apps\\LibreOffice\\program\\soffice.exe');
  assert.ok(sofficeCandidates('win32', { Path: 'E:\\lo;F:\\x' }).includes('E:\\lo\\soffice.exe'));
  assert.ok(sofficeCandidates('linux', {}, () => []).includes('/usr/bin/soffice'));
  // LibreOffice's own Linux packages install to /opt/libreoffice<version>; the newest is tried first.
  const opt = sofficeCandidates('linux', {}, (d) => (d === '/opt' ? ['libreoffice7.6', 'libreoffice24.8', 'libreoffice24.2', 'google'] : [])).filter((p) => p.startsWith('/opt/'));
  assert.deepEqual(opt, ['/opt/libreoffice24.8/program/soffice', '/opt/libreoffice24.2/program/soffice', '/opt/libreoffice7.6/program/soffice']);
  assert.equal(findSoffice('linux', { PATH: '' }, () => false), null);
  assert.equal(findSoffice('linux', { PATH: '/x' }, (p) => p === '/x/soffice'), '/x/soffice');
});

test('soffice runs headless with a profile of its own and writes <name>.pdf into the out folder', () => {
  const args = sofficeArgs('/in/Spec sheet.docx', '/out', '/out/.profile');
  assert.deepEqual(args.slice(0, 3), ['--headless', '--norestore', '--nolockcheck']);
  assert.equal(args[3], '-env:UserInstallation=file:///out/.profile');
  assert.deepEqual(args.slice(4), ['--convert-to', 'pdf', '--outdir', '/out', '/in/Spec sheet.docx']);
  assert.equal(convertedName('/in/Spec sheet.docx', '/out'), path.join('/out', 'Spec sheet.pdf'));
});

test('without LibreOffice the conversion says so and runs nothing', async () => {
  assert.deepEqual(await convertOfficeFile('/in/a.docx', null), { ok: false, reason: 'not-installed' });
});

test('a conversion runs soffice and returns the PDF it wrote; one that writes nothing failed', { skip: process.platform === 'win32' }, async () => {
  const dir = tmp();
  // A stand-in for soffice: writes "<name>.pdf" into the folder after --outdir, as LibreOffice does.
  const fake = path.join(dir, 'soffice');
  fs.writeFileSync(fake, '#!/bin/sh\nout=""; prev=""; for a in "$@"; do [ "$prev" = "--outdir" ] && out="$a"; prev="$a"; last="$a"; done\nname=$(basename "$last"); printf "%%PDF-1.4 fake" > "$out/${name%.*}.pdf"\n');
  fs.chmodSync(fake, 0o755);
  const input = path.join(dir, 'Door schedule.xlsx');
  fs.writeFileSync(input, 'not really excel');
  const result = await convertOfficeFile(input, fake, dir);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(path.basename(result.pdf), 'Door schedule.pdf');
  assert.equal(fs.readFileSync(result.pdf, 'utf8'), '%PDF-1.4 fake');
  // Its LibreOffice profile is not left behind.
  assert.equal(fs.existsSync(path.join(path.dirname(result.pdf), '.profile')), false);

  const broken = path.join(dir, 'broken');
  fs.writeFileSync(broken, '#!/bin/sh\nexit 3\n');
  fs.chmodSync(broken, 0o755);
  const failed = await convertOfficeFile(input, broken, dir);
  assert.equal(failed.ok, false);
  assert.equal(!failed.ok && failed.reason, 'failed');
});
