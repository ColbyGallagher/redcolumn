import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setStrings } from './i18n.ts';
import { convertedName, convertOfficeBeside, convertOfficeFile, findSoffice, isOfficeFile, isPlainAbsolute, MAX_OFFICE_BYTES, officeArguments, officeFailureText, officeInputProblem, PROFILE_SETTINGS, runKillable, showOnce, sofficeArgs, sofficeCandidates, taskkillPath, type OfficeResult, type RunResult } from './office.ts';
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
  // resolve(): on Windows "/in/..." is a path on the current drive, which soffice is never given (see isPlainAbsolute).
  const [input, out, profile] = [path.resolve('/in/Spec sheet.docx'), path.resolve('/out'), path.resolve('/out/.profile')];
  const args = sofficeArgs(input, out, profile);
  assert.deepEqual(args.slice(0, 3), ['--headless', '--norestore', '--nolockcheck']);
  assert.equal(args[3], `-env:UserInstallation=${pathToFileURL(profile).href}`);
  assert.deepEqual(args.slice(4), ['--convert-to', 'pdf', '--outdir', out, input]);
  assert.equal(convertedName(input, out), path.join(out, 'Spec sheet.pdf'));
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
  assert.deepEqual(result, { ok: false, reason: 'refused', problem: 'bad-file', detail: 'a link, not a file' });
  assert.equal(fake.calls.length, 0, 'soffice was not started');
});

test('a working folder that cannot be made is a failure, not an exception', async () => {
  const dir = tmp();
  const input = path.join(dir, 'a.docx');
  fs.writeFileSync(input, 'x');
  const fake = fakeRun();
  const result = await convertOfficeFile(input, '/x/soffice', { tempRoot: path.join(dir, 'no', 'such', 'folder'), run: fake.run });
  assert.equal(result.ok, false);
  assert.equal(result.ok === false && result.reason, 'failed');
  assert.equal(fake.calls.length, 0, 'soffice was not started');
});

test('soffice runs on a private copy under a fixed name, so nothing of the file name reaches its command line', async () => {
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
  assert.equal(path.basename(staged), 'input.docx', 'only the extension is kept');
  assert.ok(!args.some((a) => a.includes('echo')), 'no part of the original name is an argument');
  assert.equal(path.basename((result.ok && result.pdf) || ''), "a b; echo hi & c$(x)'.pdf", 'the PDF is given the file name back');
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
  assert.deepEqual(none, { ok: false, reason: 'failed', problem: 'no-pdf', detail: 'LibreOffice stopped with code 3' });
  const notPdf = await convertOfficeFile(input, '/x/soffice', { tempRoot: dir, run: fakeRun('<html>not a pdf</html>').run });
  assert.equal(notPdf.ok, false);
  const slow = await convertOfficeFile(input, '/x/soffice', { tempRoot: dir, run: fakeRun(null, { code: null, timedOut: true, detail: 'timed out after 1 s' }).run });
  assert.deepEqual(slow, { ok: false, reason: 'failed', problem: 'timed-out', detail: 'timed out after 1 s' });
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

// ---- Review fixes: links swapped in during a conversion, a partial PDF, paths, macros, messages without paths.

function tryLink(target: string, link: string, type: 'file' | 'dir'): boolean {
  try {
    fs.symlinkSync(target, link, type === 'dir' ? 'junction' : 'file');
    return true;
  } catch {
    return false;
  }
}

const realOpen = fsp.open.bind(fsp);

test('on Windows an absolute path is a drive letter or a server share, not "/x", "\\x" or a device path', () => {
  for (const p of ['C:\\a\\b.docx', 'c:/a/b.docx', '\\\\server\\share\\a.docx']) assert.equal(isPlainAbsolute(p, 'win32'), true, p);
  for (const p of ['/headless', '/--convert-to', '\\foo.docx', '\\\\.\\pipe\\foo.docx', '\\\\?\\C:\\a.docx', '\\\\?\\UNC\\server\\share\\a.docx', 'C:foo.docx', '\\\\server', '\\\\server\\', '//server/share/a.docx', 'a.docx', '', 'C:\\a\0.docx']) {
    assert.equal(isPlainAbsolute(p, 'win32'), false, JSON.stringify(p));
  }
  for (const p of ['/a/b.docx', '/']) assert.equal(isPlainAbsolute(p, 'linux'), true, p);
  for (const p of ['a/b.docx', '-x.docx', 'macro:///x.docx', '', '/a\0b']) assert.equal(isPlainAbsolute(p, 'linux'), false, JSON.stringify(p));
  assert.throws(() => sofficeArgs('/--convert-to', 'C:\\out', 'C:\\out\\p', 'win32'), /absolute/);
  assert.throws(() => sofficeArgs('C:\\in\\a.docx', '\\\\.\\pipe\\out', 'C:\\out\\p', 'win32'), /absolute/);
  assert.doesNotThrow(() => sofficeArgs('C:\\in\\input.docx', 'C:\\out', 'C:\\out\\p', 'win32'));
});

test('a file given as a drive-relative or device path is refused before anything is read', { skip: process.platform !== 'win32' }, async () => {
  assert.match((await officeInputProblem('/headless.docx'))!, /absolute/);
  assert.match((await officeInputProblem('\\foo.docx'))!, /absolute/);
  assert.match((await officeInputProblem('\\\\.\\pipe\\foo.docx'))!, /absolute/);
  assert.match((await officeInputProblem('\\\\?\\C:\\foo.docx'))!, /absolute/);
});

test('soffice is run by its full path in System32 to end a conversion on Windows, and the macOS home candidate is a POSIX path', () => {
  assert.equal(taskkillPath({ SystemRoot: 'D:\\Win' }), 'D:\\Win\\System32\\taskkill.exe');
  assert.equal(taskkillPath({ windir: 'E:\\W' }), 'E:\\W\\System32\\taskkill.exe');
  assert.equal(taskkillPath({}), 'C:\\Windows\\System32\\taskkill.exe');
  assert.equal(taskkillPath({ SystemRoot: '..\\evil' }), 'C:\\Windows\\System32\\taskkill.exe', 'a relative folder is not trusted');
  assert.ok(sofficeCandidates('darwin', { HOME: '/Users/x' }, () => []).includes('/Users/x/Applications/LibreOffice.app/Contents/MacOS/soffice'));
});

test('a PDF cut short by a timeout, or left by a run that failed, is not taken', async () => {
  const dir = tmp();
  const input = path.join(dir, 'a.docx');
  fs.writeFileSync(input, 'x');
  const left = () => fs.readdirSync(dir).filter((n) => n.startsWith('redcolumn-office-'));
  const cut = await convertOfficeFile(input, '/x/soffice', { tempRoot: dir, run: fakeRun('%PDF-1.4 partial', { code: null, timedOut: true, detail: 'timed out after 1 s' }).run });
  assert.deepEqual(cut, { ok: false, reason: 'failed', problem: 'timed-out', detail: 'timed out after 1 s' });
  const crashed = await convertOfficeFile(input, '/x/soffice', { tempRoot: dir, run: fakeRun('%PDF-1.4 partial', { code: 139 }).run });
  assert.deepEqual(crashed, { ok: false, reason: 'failed', problem: 'no-pdf', detail: 'LibreOffice stopped with code 139' });
  const killed = await convertOfficeFile(input, '/x/soffice', { tempRoot: dir, run: fakeRun('%PDF-1.4 partial', { code: null }).run });
  assert.equal(killed.ok, false);
  assert.deepEqual(left(), [], 'nothing left behind');
});

test('LibreOffice runs with macros off in a profile made before it starts', async () => {
  const dir = tmp();
  const input = path.join(dir, 'a.docx');
  fs.writeFileSync(input, 'x');
  const seen: string[] = [];
  const run = async (_file: string, args: readonly string[]): Promise<RunResult> => {
    const profile = fileURLToPath(args.find((a) => a.startsWith('-env:UserInstallation='))!.slice('-env:UserInstallation='.length));
    seen.push(fs.readFileSync(path.join(profile, 'user', 'registrymodifications.xcu'), 'utf8'));
    return fakeRun().run(_file, args);
  };
  const result = await convertOfficeFile(input, '/x/soffice', { tempRoot: dir, run });
  assert.equal(result.ok, true);
  assert.deepEqual(seen, [PROFILE_SETTINGS]);
  assert.match(PROFILE_SETTINGS, /Security\/Scripting"><prop oor:name="MacroSecurityLevel" oor:op="fuse"><value>3<\/value>/);
  assert.match(PROFILE_SETTINGS, /Security\/Scripting"><prop oor:name="DisableMacrosExecution" oor:op="fuse"><value>true<\/value>/);
});

test('what the person is told has no path in it, and is in the interface language', async (t) => {
  const dir = tmp();
  const input = path.join(dir, 'a.docx');
  fs.writeFileSync(input, 'x');
  const open = t.mock.method(fsp, 'open', async (file: string, ...rest: unknown[]) => {
    if (file === input) throw Object.assign(new Error(`EACCES: permission denied, open '${file}'`), { code: 'EACCES' });
    return (realOpen as (...a: unknown[]) => Promise<unknown>)(file, ...rest);
  });
  try {
    const denied = await convertOfficeFile(input, '/x/soffice', { tempRoot: dir, run: fakeRun().run });
    assert.equal(denied.ok, false);
    if (denied.ok) return;
    assert.equal(denied.problem, 'access');
    assert.ok(denied.detail?.includes(input), 'the detail keeps the path, for the log');
    assert.ok(!officeFailureText(denied).includes(dir));
  } finally {
    open.mock.restore();
  }
  // LibreOffice's own message can name the working folder: it is not shown either.
  const noisy = await convertOfficeFile(input, '/x/soffice', { tempRoot: dir, run: fakeRun(null, { code: 1, detail: `Error in ${dir}/in/input.docx` }).run });
  assert.equal(noisy.ok, false);
  if (noisy.ok) return;
  assert.ok(noisy.detail?.includes('input.docx'));
  assert.ok(!officeFailureText(noisy).includes(dir) && !officeFailureText(noisy).includes('input.docx'));
  const every: OfficeResult[] = (['bad-file', 'not-found', 'empty', 'too-large', 'access', 'busy', 'disk-full', 'timed-out', 'not-started', 'no-pdf', 'name-taken', 'other'] as const).map((problem) => ({ ok: false, reason: 'failed', problem, detail: `${dir}${path.sep}x` }));
  for (const r of every) {
    if (r.ok) continue;
    const text = officeFailureText(r);
    assert.ok(text.length > 10 && !/[\\/]/.test(text) && !text.includes(dir), `${r.problem}: ${text}`);
  }
  assert.ok(new Set(every.map((r) => (r.ok ? '' : officeFailureText(r)))).size === every.length, 'each problem has its own words');
  // The words are looked up in the page's translations.
  const failure = { ok: false, reason: 'failed', problem: 'empty' } as const;
  try {
    assert.ok(setStrings({ 'The file is empty.': 'Die Datei ist leer.' }));
    assert.equal(officeFailureText(failure), 'Die Datei ist leer.');
  } finally {
    setStrings({});
  }
  assert.equal(officeFailureText(failure), 'The file is empty.');
});

test('a file swapped for another while it is opened is not converted (where links cannot be refused by the system)', async (t) => {
  const dir = tmp();
  const input = path.join(dir, 'a.docx');
  fs.writeFileSync(input, 'seen');
  const other = path.join(tmp(), 'other.docx');
  fs.writeFileSync(other, 'the other file');
  const fake = fakeRun();
  const open = t.mock.method(fsp, 'open', async (file: string, ...rest: unknown[]) => {
    if (file === input) {
      // Another file under the name: a link if links can be made, else a different plain file. The first is kept, so the second has its own file number.
      fs.renameSync(input, `${input}.kept`);
      if (!tryLink(other, input, 'file')) fs.writeFileSync(input, 'swapped in');
    }
    return (realOpen as (...a: unknown[]) => Promise<unknown>)(file, ...rest);
  });
  const result = await convertOfficeFile(input, '/x/soffice', { tempRoot: dir, run: fake.run, noFollow: false });
  open.mock.restore();
  assert.equal(result.ok, false);
  assert.equal(!result.ok && result.problem, 'bad-file');
  assert.equal(fake.calls.length, 0, 'soffice was not started');
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.startsWith('redcolumn-office-')), []);
});

test('a link or folder in the place of the PDF, or of the folder it is in, is not taken as the PDF', async (t) => {
  const dir = tmp();
  const input = path.join(dir, 'a.docx');
  fs.writeFileSync(input, 'x');
  const elsewhere = tmp();
  fs.writeFileSync(path.join(elsewhere, 'input.pdf'), '%PDF-1.4 somebody else');
  const probe = tryLink(elsewhere, path.join(tmp(), 'probe'), 'dir');
  if (!probe) return t.skip('this system does not allow links here');
  // The result folder is replaced by a link to another folder that holds a good PDF.
  const folderLinked = async (file: string, args: readonly string[]): Promise<RunResult> => {
    const outdir = args[args.indexOf('--outdir') + 1]!;
    fs.rmSync(outdir, { recursive: true });
    assert.ok(tryLink(elsewhere, outdir, 'dir'));
    return { code: 0, timedOut: false };
  };
  const viaFolder = await convertOfficeFile(input, '/x/soffice', { tempRoot: dir, run: folderLinked });
  assert.equal(viaFolder.ok, false, 'a PDF found through a link to another folder');
  assert.equal(fs.readFileSync(path.join(elsewhere, 'input.pdf'), 'utf8'), '%PDF-1.4 somebody else', 'what the link led to is untouched');
  // The PDF itself is a link to a good PDF elsewhere.
  if (!tryLink(path.join(elsewhere, 'input.pdf'), path.join(tmp(), 'probe'), 'file')) return t.skip('only the folder link was tried: this system does not allow file links here');
  const fileLinked = async (file: string, args: readonly string[]): Promise<RunResult> => {
    const outdir = args[args.indexOf('--outdir') + 1]!;
    assert.ok(tryLink(path.join(elsewhere, 'input.pdf'), path.join(outdir, 'input.pdf'), 'file'));
    return { code: 0, timedOut: false };
  };
  for (const noFollow of [undefined, false]) {
    const viaFile = await convertOfficeFile(input, '/x/soffice', { tempRoot: dir, run: fileLinked, noFollow });
    assert.equal(viaFile.ok, false, `a link to a PDF (noFollow: ${noFollow})`);
  }
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.startsWith('redcolumn-office-')), []);
});

test('a PDF that cannot be moved into place fails, and the working folder is removed', async (t) => {
  const dir = tmp();
  const input = path.join(dir, 'a.docx');
  fs.writeFileSync(input, 'x');
  t.mock.method(fsp, 'rename', async () => {
    throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
  });
  const result = await convertOfficeFile(input, '/x/soffice', { tempRoot: dir, run: fakeRun().run });
  assert.equal(result.ok, false);
  assert.equal(!result.ok && result.problem, 'busy');
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.startsWith('redcolumn-office-')), []);
});

test('LibreOffice that has gone since it was found is reported as not installed', async () => {
  const dir = tmp();
  const input = path.join(dir, 'a.docx');
  fs.writeFileSync(input, 'x');
  const gone = await convertOfficeFile(input, path.join(dir, 'no-such-soffice'), { tempRoot: dir });
  assert.equal(gone.ok, false);
  assert.equal(!gone.ok && gone.reason, 'not-installed');
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.startsWith('redcolumn-office-')), []);
});

test('a PDF beside a file with a name at the length limit is numbered within the limit', async () => {
  const dir = tmp();
  const stem = 'x'.repeat(250);
  const input = path.join(dir, `${stem}.docx`);
  fs.writeFileSync(input, 'x');
  fs.writeFileSync(path.join(dir, `${stem}.pdf`), 'precious');
  const result = await convertOfficeBeside(input, '/x/soffice', { tempRoot: dir, run: fakeRun().run });
  assert.deepEqual(result, { ok: true, pdf: path.join(dir, `${'x'.repeat(247)} (2).pdf`) });
  assert.equal(path.basename(result.ok ? result.pdf : '').length, 255);
  assert.equal(fs.readFileSync(path.join(dir, `${stem}.pdf`), 'utf8'), 'precious');
});

test('a dialog asked for 25 times at once, or just after, is shown once', async () => {
  let clock = 0;
  let shown = 0;
  let close!: () => void;
  const show = showOnce(() => {
    shown++;
    return new Promise<void>((resolve) => (close = resolve));
  }, 1000, () => clock);
  const calls = Array.from({ length: 25 }, () => show());
  assert.equal(shown, 1);
  assert.ok(calls.every((c) => c === calls[0]));
  close();
  await calls[0];
  clock = 400;
  await show();
  assert.equal(shown, 1, 'the next file of the same batch');
  clock = 5000;
  const later = show();
  assert.equal(shown, 2, 'a file dropped later gets its own');
  close();
  await later;
});
