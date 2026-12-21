import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { convertedName, convertOfficeBeside, convertOfficeFile, findSoffice, isOfficeFile, MAX_OFFICE_BYTES, officeArguments, officeInputProblem, runKillable, sofficeArgs, sofficeCandidates, type RunResult } from './office.ts';
import { makeTempDir } from './safe.ts';

const tmp = () => makeTempDir('rc-office-');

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
  assert.equal(args[3], `-env:UserInstallation=${pathToFileURL('/out/.profile').href}`);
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
  assert.equal(fs.existsSync(path.join(path.dirname(result.pdf), 'profile')), false);

  const broken = path.join(dir, 'broken');
  fs.writeFileSync(broken, '#!/bin/sh\nexit 3\n');
  fs.chmodSync(broken, 0o755);
  const failed = await convertOfficeFile(input, broken, dir);
  assert.equal(failed.ok, false);
  assert.equal(!failed.ok && failed.reason, 'failed');
});

// ---- Safety of the conversion: no shell, a checked and private copy, a time limit, nothing replaced.

/** A stand-in for running soffice: records the arguments and writes "<name>.pdf" into --outdir as LibreOffice does. */
function fakeRun(pdf: string | null = '%PDF-1.4 fake', result: Partial<RunResult> = {}) {
  const calls: { file: string; args: string[] }[] = [];
  const run = async (file: string, args: readonly string[]): Promise<RunResult> => {
    calls.push({ file, args: [...args] });
    if (pdf !== null) {
      const outdir = args[args.indexOf('--outdir') + 1]!;
      const name = path.basename(args.at(-1)!).replace(/\.[^.]+$/, '');
      fs.writeFileSync(path.join(outdir, `${name}.pdf`), pdf);
    }
    return { code: 0, timedOut: false, ...result };
  };
  return { run, calls };
}

test('soffice is given absolute paths only, so a file name is never read as an option', () => {
  assert.throws(() => sofficeArgs('-evil.docx', path.resolve('/out'), path.resolve('/out/p')));
  assert.throws(() => sofficeArgs('macro:///x.docx', path.resolve('/out'), path.resolve('/out/p')));
  const args = sofficeArgs(path.resolve('/in/-x.docx'), path.resolve('/out'), path.resolve('/out/p'));
  assert.equal(args.at(-1), path.resolve('/in/-x.docx'));
  assert.ok(!args.at(-1)!.startsWith('-'));
  assert.equal(args[3], `-env:UserInstallation=${pathToFileURL(path.resolve('/out/p')).href}`);
});

test('PATH entries that are not absolute are not searched for soffice', () => {
  assert.ok(!sofficeCandidates('linux', { PATH: 'bin:.:/usr/sbin' }, () => []).some((p) => p.startsWith('bin') || p.startsWith('.')));
  assert.ok(sofficeCandidates('linux', { PATH: 'bin:/usr/sbin' }, () => []).includes('/usr/sbin/soffice'));
  assert.ok(!sofficeCandidates('win32', { Path: 'tools;C:\\lo' }).some((p) => p.startsWith('tools')));
});

test('an office file is checked before LibreOffice sees it', async () => {
  const dir = tmp();
  const ok = path.join(dir, 'a.docx');
  fs.writeFileSync(ok, 'x');
  assert.equal(await officeInputProblem(ok), null);
  assert.match((await officeInputProblem('a.docx'))!, /absolute/);
  assert.match((await officeInputProblem(path.join(dir, 'gone.docx')))!, /not found/);
  assert.match((await officeInputProblem(path.join(dir, '-evil.docx')))!, /unsafe file name/);
  assert.match((await officeInputProblem(path.join(dir, 'CON.docx')))!, /unsafe file name/);
  assert.match((await officeInputProblem(path.join(dir, 'a.exe')))!, /not an office file/);
  fs.mkdirSync(path.join(dir, 'folder.docx'));
  assert.match((await officeInputProblem(path.join(dir, 'folder.docx')))!, /not a file/);
  fs.writeFileSync(path.join(dir, 'empty.docx'), '');
  assert.match((await officeInputProblem(path.join(dir, 'empty.docx')))!, /empty/);
  fs.writeFileSync(path.join(dir, 'big.docx'), 'x'.repeat(100));
  assert.match((await officeInputProblem(path.join(dir, 'big.docx'), 99))!, /too large/);
  assert.ok(MAX_OFFICE_BYTES > 0);
});

test('a link is not converted', async (t) => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'secret.docx'), 'x');
  try {
    fs.symlinkSync(path.join(dir, 'secret.docx'), path.join(dir, 'link.docx'));
  } catch {
    t.skip('this system does not allow links here');
    return;
  }
  const fake = fakeRun();
  const result = await convertOfficeFile(path.join(dir, 'link.docx'), '/x/soffice', { tempRoot: dir, run: fake.run });
  assert.deepEqual(result, { ok: false, reason: 'refused', detail: 'a link, not a file' });
  assert.equal(fake.calls.length, 0, 'soffice was not started');
});

test('soffice runs on a private copy, with the file name as one argument and no shell', async () => {
  const dir = tmp();
  const name = "a b; echo hi & c$(x)'.docx";
  const input = path.join(dir, name);
  fs.writeFileSync(input, 'the document');
  const fake = fakeRun();
  const result = await convertOfficeFile(input, '/x/soffice', { tempRoot: dir, run: fake.run });
  assert.equal(result.ok, true);
  assert.equal(fake.calls.length, 1);
  const { args } = fake.calls[0]!;
  const staged = args.at(-1)!;
  assert.notEqual(staged, input, 'a copy, not the original');
  assert.equal(path.basename(staged), name, 'the name is one argument, untouched');
  assert.ok(staged.startsWith(path.join(dir, 'redcolumn-office-')));
  assert.equal(args.filter((a) => a === staged).length, 1);
  assert.equal(args[args.indexOf('--convert-to') + 1], 'pdf');
});

test('a conversion that writes no PDF, a bad PDF, or runs out of time fails, and leaves nothing behind', async () => {
  const dir = tmp();
  const input = path.join(dir, 'a.docx');
  fs.writeFileSync(input, 'x');
  const left = () => fs.readdirSync(dir).filter((n) => n.startsWith('redcolumn-office-'));
  const none = await convertOfficeFile(input, '/x/soffice', { tempRoot: dir, run: fakeRun(null, { code: 3 }).run });
  assert.deepEqual(none, { ok: false, reason: 'failed', detail: 'LibreOffice stopped with code 3' });
  const notPdf = await convertOfficeFile(input, '/x/soffice', { tempRoot: dir, run: fakeRun('<html>not a pdf</html>').run });
  assert.equal(notPdf.ok, false);
  const slow = await convertOfficeFile(input, '/x/soffice', { tempRoot: dir, run: fakeRun(null, { code: null, timedOut: true, detail: 'timed out after 1 s' }).run });
  assert.deepEqual(slow, { ok: false, reason: 'failed', detail: 'timed out after 1 s' });
  assert.deepEqual(left(), []);
});

test('the PDF goes beside the file under a new name, and a file already there is never replaced', async () => {
  const dir = tmp();
  const input = path.join(dir, 'Spec.docx');
  fs.writeFileSync(input, 'x');
  fs.writeFileSync(path.join(dir, 'Spec.pdf'), 'precious');
  fs.writeFileSync(path.join(dir, 'Spec (2).pdf'), 'also precious');
  const result = await convertOfficeBeside(input, '/x/soffice', { tempRoot: dir, run: fakeRun().run });
  assert.deepEqual(result, { ok: true, pdf: path.join(dir, 'Spec (3).pdf') });
  assert.equal(fs.readFileSync(path.join(dir, 'Spec.pdf'), 'utf8'), 'precious');
  assert.equal(fs.readFileSync(path.join(dir, 'Spec (2).pdf'), 'utf8'), 'also precious');
  assert.equal(fs.readFileSync(path.join(dir, 'Spec (3).pdf'), 'utf8'), '%PDF-1.4 fake');
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.startsWith('redcolumn-office-')), []);
});

test('two conversions of the same name at once do not replace each other', async () => {
  const dir = tmp();
  const input = path.join(dir, 'Spec.docx');
  fs.writeFileSync(input, 'x');
  const [a, b] = await Promise.all([convertOfficeBeside(input, '/x/soffice', { tempRoot: dir, run: fakeRun().run }), convertOfficeBeside(input, '/x/soffice', { tempRoot: dir, run: fakeRun().run })]);
  assert.ok(a.ok && b.ok);
  assert.notEqual(a.ok && a.pdf, b.ok && b.pdf);
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.endsWith('.pdf')).sort(), ['Spec (2).pdf', 'Spec.pdf']);
});

test('runKillable returns the exit code, and says when the program could not start', async () => {
  const ran = await runKillable(process.execPath, ['-e', 'process.stderr.write("oops"); process.exit(3)'], 20_000);
  assert.equal(ran.code, 3);
  assert.equal(ran.timedOut, false);
  assert.equal(ran.detail, 'oops');
  const missing = await runKillable(path.join(tmp(), 'no-such-program'), [], 20_000);
  assert.equal(missing.code, null);
  assert.match(missing.detail ?? '', /ENOENT/);
});

test('a conversion that does not finish is killed with everything it started', async () => {
  const dir = tmp();
  const pidFile = path.join(dir, 'grandchild.pid');
  // The program starts a helper (as soffice starts soffice.bin) and then waits; neither would end by itself.
  const parent = `
    const { spawn } = require('node:child_process');
    const helper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(helper.pid));
    setInterval(() => {}, 1000);
  `;
  const started = Date.now();
  const ran = await runKillable(process.execPath, ['-e', parent], 3000);
  assert.equal(ran.timedOut, true);
  assert.match(ran.detail ?? '', /timed out/);
  assert.ok(Date.now() - started < 15_000, 'it did not wait for the program');
  const helper = Number(fs.readFileSync(pidFile, 'utf8'));
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  for (let i = 0; i < 50 && alive(helper); i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(alive(helper), false, 'the helper it started is gone too');
});
