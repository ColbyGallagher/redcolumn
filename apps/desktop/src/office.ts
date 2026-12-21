import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { makeTempDir } from './safe';
import { isInside, numberedName, unsafeFileName } from './file-names';
import { t } from './i18n';
import { openPlainFile } from './plain-file';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Word, Excel, PowerPoint and OpenDocument files open as PDFs, converted on this computer by
 * LibreOffice (soffice --headless --convert-to pdf) when it is installed. Nothing is uploaded. DWG
 * and DXF drawings need none of this: the app converts them itself.
 *
 * LibreOffice is started with an argument list and no shell, on a private copy of the file in a
 * private folder (under a fixed name, whatever the file was called), in a profile of its own with
 * macros turned off, with a time limit after which it and what it started are killed.
 */

export const OFFICE_EXTENSIONS = ['.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.odt', '.ods', '.odp', '.rtf'] as const;

/** The largest office file that is converted (bytes), and the largest PDF taken from a conversion. */
export const MAX_OFFICE_BYTES = 100 * 1024 * 1024;
export const MAX_CONVERTED_PDF_BYTES = 1024 * 1024 * 1024;
/** How long one conversion may run (ms) before LibreOffice is killed. */
export const OFFICE_TIMEOUT_MS = 3 * 60_000;
/** How many "name (2).pdf", "name (3).pdf" ... are tried before giving up. */
const MAX_NAME_TRIES = 1000;

export function isOfficeFile(filePath: string): boolean {
  return /\.(docx?|xlsx?|pptx?|od[tsp]|rtf)$/i.test(filePath);
}

/** Office documents on a command line (or from Finder, a drop or the hot folder). Flags and missing paths are ignored. */
export function officeArguments(argv: readonly string[], exists: (filePath: string) => boolean = fs.existsSync): string[] {
  return argv.filter((arg) => !arg.startsWith('-') && isOfficeFile(arg) && exists(arg));
}

/** The folders in `dir` (none when it cannot be read). */
const foldersIn = (dir: string): string[] => {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
};

/**
 * Where LibreOffice's soffice usually is, most likely first; then each folder on PATH. On Linux,
 * LibreOffice's own .deb/.rpm packages install to a folder named with the version
 * (/opt/libreoffice24.8/program/soffice), newest first here.
 */
export function sofficeCandidates(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, listDir: (dir: string) => string[] = foldersIn): string[] {
  const out: string[] = [];
  if (platform === 'darwin') {
    out.push('/Applications/LibreOffice.app/Contents/MacOS/soffice');
    if (env.HOME) out.push(path.posix.join(env.HOME, 'Applications/LibreOffice.app/Contents/MacOS/soffice'));
  } else if (platform === 'win32') {
    for (const root of [env.ProgramFiles, env['ProgramFiles(x86)'], 'C:\\Program Files', 'C:\\Program Files (x86)']) {
      if (root) out.push(path.win32.join(root, 'LibreOffice', 'program', 'soffice.exe'));
    }
  } else {
    out.push('/usr/bin/soffice', '/usr/bin/libreoffice', '/usr/local/bin/soffice', '/snap/bin/libreoffice');
    const version = (name: string) => name.slice('libreoffice'.length).split('.').map(Number);
    const newestFirst = (a: string, b: string) => {
      const [x, y] = [version(a), version(b)];
      for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (y[i] ?? 0) - (x[i] ?? 0);
      return 0;
    };
    for (const name of listDir('/opt').filter((n) => /^libreoffice[\d.]*$/.test(n)).sort(newestFirst)) out.push(`/opt/${name}/program/soffice`);
  }
  const exe = platform === 'win32' ? 'soffice.exe' : 'soffice';
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  for (const dir of (env.PATH ?? env.Path ?? '').split(platform === 'win32' ? ';' : ':')) {
    // Only absolute folders: a relative PATH entry would run whatever is in the current folder.
    if (dir && pathApi.isAbsolute(dir)) out.push(pathApi.join(dir, exe));
  }
  return [...new Set(out)];
}

/** The first soffice that exists, or null when LibreOffice is not installed. */
export function findSoffice(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, exists: (p: string) => boolean = fs.existsSync): string | null {
  return sofficeCandidates(platform, env).find((p) => exists(p)) ?? null;
}

/**
 * True for a path that is plainly absolute. On Windows path.isAbsolute also says yes to "/headless"
 * and "\foo.docx" (the current drive, and "/" can start an option there) and to "\\.\" and "\\?\"
 * (device paths, which skip the usual path handling): only a drive letter and a slash, or a
 * \\server\share path, are taken.
 */
export function isPlainAbsolute(p: string, platform: NodeJS.Platform = process.platform): boolean {
  if (typeof p !== 'string' || p.includes('\0')) return false;
  if (platform === 'win32') return /^[A-Za-z]:[\\/]/.test(p) || /^\\\\[^\\/?.\s][^\\/]*\\[^\\/]+/.test(p);
  return p.startsWith('/');
}

/**
 * soffice's arguments to write `input` as a PDF into `outDir`. A profile folder of its own lets the
 * conversion run while the person has LibreOffice open (one profile is used by one process at a time).
 * `input` must be an absolute path: it can then never be read as an option, or as one of soffice's
 * own address forms (macro:, vnd.sun.star.script:, a URL).
 */
export function sofficeArgs(input: string, outDir: string, profileDir: string, platform: NodeJS.Platform = process.platform): string[] {
  if (!isPlainAbsolute(input, platform) || !isPlainAbsolute(outDir, platform) || !isPlainAbsolute(profileDir, platform)) throw new Error('soffice is given absolute paths only');
  return ['--headless', '--norestore', '--nolockcheck', `-env:UserInstallation=${pathToFileURL(profileDir).href}`, '--convert-to', 'pdf', '--outdir', outDir, input];
}

/** The PDF soffice writes for `input`: the same name with .pdf, in `outDir`. */
export function convertedName(input: string, outDir: string): string {
  return path.join(outDir, `${path.basename(input).replace(/\.[^.]+$/, '')}.pdf`);
}

/**
 * LibreOffice's settings for the private profile: macros never run (Tools > Options > Security >
 * Macro Security "Very high", and the switch that turns macro execution off), whatever the
 * computer's own LibreOffice settings say. A document from the hot folder is untrusted.
 * Both are items of /org.openoffice.Office.Common/Security/Scripting.
 */
export const PROFILE_SETTINGS = `<?xml version="1.0" encoding="UTF-8"?>
<oor:items xmlns:oor="http://openoffice.org/2001/registry" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
<item oor:path="/org.openoffice.Office.Common/Security/Scripting"><prop oor:name="MacroSecurityLevel" oor:op="fuse"><value>3</value></prop></item>
<item oor:path="/org.openoffice.Office.Common/Security/Scripting"><prop oor:name="DisableMacrosExecution" oor:op="fuse"><value>true</value></prop></item>
</oor:items>
`;

/** Makes the private profile folder with those settings in place before LibreOffice starts. */
export async function seedProfile(profileDir: string): Promise<void> {
  const user = path.join(profileDir, 'user');
  await fsp.mkdir(user, { recursive: true, mode: 0o700 });
  await fsp.writeFile(path.join(user, 'registrymodifications.xcu'), PROFILE_SETTINGS, { flag: 'wx', mode: 0o600 });
}

/**
 * Why a conversion did not give a PDF, in terms the person can be told without a file path in them
 * (a path from an error message or LibreOffice's output stays in `detail`, for the log only).
 */
export type OfficeProblem = 'bad-file' | 'not-found' | 'empty' | 'too-large' | 'access' | 'busy' | 'disk-full' | 'timed-out' | 'not-started' | 'no-pdf' | 'name-taken' | 'other';

export type OfficeResult = { ok: true; pdf: string } | { ok: false; reason: 'not-installed' | 'failed' | 'refused'; problem?: OfficeProblem; detail?: string };

/** What the person is told: no path and no raw error text, in the interface language (apps/web/src/desktop/mainStrings.ts). */
export function officeFailureText(result: Exclude<OfficeResult, { ok: true }>): string {
  switch (result.problem) {
    case 'bad-file':
      return t('This is not a Word, Excel, PowerPoint or OpenDocument file that can be converted, or its name cannot be used.');
    case 'not-found':
      return t('The file was not found. It may have been moved or deleted.');
    case 'empty':
      return t('The file is empty.');
    case 'too-large':
      return t('The file is larger than 100 MB, the most that is converted.');
    case 'access':
      return t('redcolumn could not read or write the file or its folder. Check that you may change that folder.');
    case 'busy':
      return t('The file is in use by another program. Close it and try again.');
    case 'disk-full':
      return t('There is not enough free disk space to convert this file.');
    case 'timed-out':
      return t('LibreOffice took too long and was stopped.');
    case 'not-started':
      return t('LibreOffice could not be started.');
    case 'no-pdf':
      return t('LibreOffice could not turn this file into a PDF. It may be damaged, protected with a password, or in a format it does not support.');
    case 'name-taken':
      return t('Every file name for the PDF beside the original is already taken.');
    default:
      return t('The file could not be converted to PDF.');
  }
}

/** The problem an error from the file system comes to. */
function problemOf(error: unknown): OfficeProblem {
  switch ((error as NodeJS.ErrnoException | undefined)?.code) {
    case 'ENOENT':
      return 'not-found';
    case 'EACCES':
    case 'EPERM':
    case 'EROFS':
      return 'access';
    case 'EBUSY':
    case 'ETXTBSY':
      return 'busy';
    case 'ENOSPC':
    case 'EDQUOT':
      return 'disk-full';
    case 'ELOOP':
    case 'EISDIR':
    case 'ENOTDIR':
    case 'EINVAL':
      return 'bad-file';
    default:
      return 'other';
  }
}

interface InputProblem {
  problem: OfficeProblem;
  detail: string;
}

async function inputProblem(input: string, maxBytes: number, platform: NodeJS.Platform): Promise<InputProblem | null> {
  if (!isPlainAbsolute(input, platform)) return { problem: 'bad-file', detail: 'not an absolute path' };
  const name = path.basename(input);
  const unsafe = unsafeFileName(name);
  if (unsafe) return { problem: 'bad-file', detail: `unsafe file name (${unsafe})` };
  if (!isOfficeFile(name)) return { problem: 'bad-file', detail: 'not an office file' };
  const stat = await fsp.lstat(input).catch(() => null);
  if (!stat) return { problem: 'not-found', detail: 'file not found' };
  if (stat.isSymbolicLink()) return { problem: 'bad-file', detail: 'a link, not a file' };
  if (!stat.isFile()) return { problem: 'bad-file', detail: 'not a file' };
  if (stat.size === 0) return { problem: 'empty', detail: 'empty file' };
  if (stat.size > maxBytes) return { problem: 'too-large', detail: `file too large (more than ${Math.round(maxBytes / 1024 / 1024)} MB)` };
  return null;
}

/** Why `input` is not converted, or null when it may be: an absolute path to a plain office file of a size taken. */
export async function officeInputProblem(input: string, maxBytes = MAX_OFFICE_BYTES, platform: NodeJS.Platform = process.platform): Promise<string | null> {
  return (await inputProblem(input, maxBytes, platform))?.detail ?? null;
}

/** Conversions running now, so quitting can end them. */
const running = new Set<ChildProcess>();

/** taskkill by its full path: a bare name is looked for in the app's folder and the current folder before System32. */
export function taskkillPath(env: NodeJS.ProcessEnv = process.env): string {
  const root = env.SystemRoot || env.windir;
  return path.win32.join(root && isPlainAbsolute(root, 'win32') ? root : 'C:\\Windows', 'System32', 'taskkill.exe');
}

/** Ends `child` and what it started (soffice starts soffice.bin): the whole process tree. */
function killTree(child: ChildProcess): void {
  if (child.pid === undefined) return;
  if (process.platform === 'win32') {
    execFile(taskkillPath(), ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => undefined);
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL'); // its own process group (started detached)
  } catch {
    child.kill('SIGKILL');
  }
}

/** Ends every running conversion (the app is quitting). */
export function stopOfficeConversions(): void {
  for (const child of running) killTree(child);
}

export interface RunResult {
  /** Exit code; null when it was killed or did not start. */
  code: number | null;
  timedOut: boolean;
  /** The system's error code when it did not start (ENOENT: no such program). */
  errno?: string;
  /** Why it did not start, or the start of what it wrote to stderr. May hold paths: for the log, not the person. */
  detail?: string;
}

/**
 * Runs `file` with `args` (no shell), and kills it and everything it started after `timeoutMs`.
 * Its output is not kept beyond a short piece of stderr for the log.
 */
export function runKillable(file: string, args: readonly string[], timeoutMs: number): Promise<RunResult> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(file, [...args], { shell: false, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'ignore', 'pipe'] });
    } catch (error) {
      resolve({ code: null, timedOut: false, errno: (error as NodeJS.ErrnoException).code ?? 'UNKNOWN', detail: (error as Error).message });
      return;
    }
    running.add(child);
    let stderr = '';
    let timedOut = false;
    let spawnError: NodeJS.ErrnoException | undefined;
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 2000) stderr += chunk.toString('utf8', 0, 2000);
    });
    const giveUp = (code: number | null) => {
      clearTimeout(timer);
      clearTimeout(grace);
      running.delete(child);
      const detail = timedOut ? `timed out after ${Math.round(timeoutMs / 1000)} s` : (spawnError?.message ?? (stderr.trim().slice(0, 500) || undefined));
      resolve({ code, timedOut, ...(spawnError ? { errno: spawnError.code ?? 'UNKNOWN' } : {}), ...(detail ? { detail } : {}) });
    };
    let grace: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
      // If it still has not closed shortly after being killed, stop waiting for it.
      grace = setTimeout(() => giveUp(null), 5000);
    }, timeoutMs);
    child.on('error', (error) => {
      spawnError = error;
      giveUp(null);
    });
    child.on('close', (code) => giveUp(code));
  });
}

export interface ConvertOptions {
  /** Where the private working folder goes (the system temp folder when left out). */
  tempRoot?: string;
  timeoutMs?: number;
  maxBytes?: number;
  /** How soffice is run; tests pass their own. */
  run?: (file: string, args: readonly string[], timeoutMs: number) => Promise<RunResult>;
  /** Tests: false tries the checks used where the system cannot refuse links itself (Windows), see openPlainFile. */
  noFollow?: boolean;
}

/** An error that carries a code, as the system's do. */
function codedError(message: string, code: string): NodeJS.ErrnoException {
  const error: NodeJS.ErrnoException = new Error(message);
  error.code = code;
  return error;
}

/** A private copy of `input` at `dest`, at most `maxBytes` of it, never following a link. */
async function stage(input: string, dest: string, maxBytes: number, noFollow?: boolean): Promise<void> {
  const { handle, stat } = await openPlainFile(input, noFollow);
  try {
    if (stat.size === 0n || stat.size > BigInt(maxBytes)) throw codedError('not a file of a size taken', 'EINVAL');
    // Exactly the size seen: a file that grows meanwhile is not read past it.
    await pipeline(handle.createReadStream({ start: 0, end: Number(stat.size) - 1, autoClose: false }), fs.createWriteStream(dest, { flags: 'wx', mode: 0o600 }));
  } finally {
    await handle.close().catch(() => undefined);
  }
}

const sameFolder = (a: string, b: string): boolean => (process.platform === 'win32' || process.platform === 'darwin' ? a.toLowerCase() === b.toLowerCase() : a === b);

/** The folders inside a conversion's working folder. */
const IN_DIR = 'in';
const RESULT_DIR = 'out';
const PROFILE_DIR = 'profile';

/**
 * True when `file` is a plain, non-empty PDF of a size taken, and it is where it should be: directly
 * in the working folder's own result folder, reached through no link (not even a link in the place
 * of that folder).
 */
async function validPdf(file: string, outDir: string, noFollow?: boolean): Promise<boolean> {
  // Opened first, never through a link, and judged from the open handle: nothing can change between the check and the read.
  const opened = await openPlainFile(file, noFollow).catch(() => null);
  if (!opened) return false;
  const { handle, stat } = opened;
  try {
    if (stat.size < 8n || stat.size > BigInt(MAX_CONVERTED_PDF_BYTES)) return false;
    // Where it really is, with every link followed: in the folder made for it, not a link or folder that leads elsewhere.
    const real = await fsp.realpath(file).catch(() => null);
    const root = await fsp.realpath(outDir).catch(() => null);
    const home = root && path.join(root, RESULT_DIR);
    if (!real || !home || !isInside(home, real, path) || !sameFolder(path.dirname(real), home)) return false;
    const head = Buffer.alloc(5);
    await handle.read(head, 0, 5, 0);
    return head.toString('latin1') === '%PDF-';
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * Converts `input` to a PDF in a new private folder, under `tempRoot` if given, else the system temp
 * folder (left for the caller, which opens it from there). `soffice` null means LibreOffice was not found.
 */
export async function convertOfficeFile(input: string, soffice: string | null, options: ConvertOptions | string = {}): Promise<OfficeResult> {
  const opts: ConvertOptions = typeof options === 'string' ? { tempRoot: options } : options;
  if (!soffice) return { ok: false, reason: 'not-installed' };
  const maxBytes = opts.maxBytes ?? MAX_OFFICE_BYTES;
  const problem = await inputProblem(input, maxBytes, process.platform);
  if (problem) return { ok: false, reason: 'refused', problem: problem.problem, detail: problem.detail };
  let outDir: string;
  try {
    outDir = opts.tempRoot ? await fsp.mkdtemp(path.join(opts.tempRoot, 'redcolumn-office-')) : makeTempDir('redcolumn-office-');
  } catch (error) {
    return { ok: false, reason: 'failed', problem: problemOf(error), detail: `could not make a working folder (${(error as Error).message})` };
  }
  const fail = async (why: OfficeProblem, detail?: string): Promise<OfficeResult> => {
    await fsp.rm(outDir, { recursive: true, force: true }).catch(() => undefined);
    return { ok: false, reason: 'failed', problem: why, ...(detail ? { detail } : {}) };
  };
  const inDir = path.join(outDir, IN_DIR);
  const resultDir = path.join(outDir, RESULT_DIR);
  const profileDir = path.join(outDir, PROFILE_DIR);
  // LibreOffice reads a copy nobody else can change, so what was checked is what it converts. The copy
  // has a fixed plain name (only the extension is kept): whatever the file was called, nothing of it
  // reaches LibreOffice's command line, and the path stays short.
  const staged = path.join(inDir, `input${path.extname(input).toLowerCase()}`);
  try {
    await fsp.mkdir(inDir, { mode: 0o700 });
    await fsp.mkdir(resultDir, { mode: 0o700 });
    await stage(input, staged, maxBytes, opts.noFollow);
  } catch (error) {
    return fail(problemOf(error), `could not read the file (${(error as Error).message})`);
  }
  try {
    await seedProfile(profileDir);
  } catch (error) {
    return fail(problemOf(error), `could not prepare LibreOffice's profile (${(error as Error).message})`);
  }
  const ran = await (opts.run ?? runKillable)(soffice, sofficeArgs(staged, resultDir, profileDir), opts.timeoutMs ?? OFFICE_TIMEOUT_MS);
  await fsp.rm(profileDir, { recursive: true, force: true }).catch(() => undefined);
  if (ran.errno === 'ENOENT') {
    // soffice itself is gone (LibreOffice was uninstalled since it was found).
    await fsp.rm(outDir, { recursive: true, force: true }).catch(() => undefined);
    return { ok: false, reason: 'not-installed', ...(ran.detail ? { detail: ran.detail } : {}) };
  }
  const pdf = convertedName(staged, resultDir);
  // Only a run that finished cleanly: a PDF left by one that was killed or crashed may be cut short.
  if (!ran.timedOut && ran.code === 0 && (await validPdf(pdf, outDir, opts.noFollow))) {
    // The PDF takes the file's own name, moved out of the working folder's subfolders; the caller removes the folder.
    const finished = convertedName(input, outDir);
    try {
      await fsp.rename(pdf, finished);
    } catch (error) {
      return fail(problemOf(error), `could not move the PDF (${(error as Error).message})`);
    }
    await fsp.rm(inDir, { recursive: true, force: true }).catch(() => undefined);
    await fsp.rm(resultDir, { recursive: true, force: true }).catch(() => undefined);
    return { ok: true, pdf: finished };
  }
  const why: OfficeProblem = ran.timedOut ? 'timed-out' : ran.errno ? 'not-started' : 'no-pdf';
  return fail(why, ran.timedOut ? ran.detail : (ran.detail ?? (ran.code ? `LibreOffice stopped with code ${ran.code}` : 'LibreOffice wrote no PDF')));
}

/**
 * Converts `input` and puts the PDF beside it ("Spec.docx" gives "Spec.pdf", or "Spec (2).pdf" when
 * that is taken), as Revu's Convert to PDF does, so markups saved on it have a file to go to. A file
 * that is already there is never replaced.
 */
export async function convertOfficeBeside(input: string, soffice: string | null, options: ConvertOptions | string = {}): Promise<OfficeResult> {
  const result = await convertOfficeFile(input, soffice, options);
  if (!result.ok) return result;
  try {
    const dir = path.dirname(input);
    const name = path.basename(result.pdf);
    for (let n = 1; n <= MAX_NAME_TRIES; n++) {
      const target = path.join(dir, numberedName(name, n));
      try {
        // COPYFILE_EXCL: fails rather than replace a file that is there (or appears meanwhile).
        await fsp.copyFile(result.pdf, target, fs.constants.COPYFILE_EXCL);
        return { ok: true, pdf: target };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return { ok: false, reason: 'failed', problem: problemOf(error), detail: (error as Error).message };
      }
    }
    return { ok: false, reason: 'failed', problem: 'name-taken', detail: 'every file name beside it is taken' };
  } finally {
    await fsp.rm(path.dirname(result.pdf), { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Wraps `show` (a dialog) so that calls made while it is up, and for `quietMs` after it closes, share
 * its one run: 25 files that all need the same answer give one dialog, not 25.
 */
export function showOnce(show: () => Promise<void>, quietMs: number, now: () => number = Date.now): () => Promise<void> {
  let current: Promise<void> | null = null;
  let closedAt = -Infinity;
  return () => {
    if (current) return current;
    if (now() - closedAt < quietMs) return Promise.resolve();
    current = show().catch(() => undefined).finally(() => {
      closedAt = now();
      current = null;
    });
    return current;
  };
}
