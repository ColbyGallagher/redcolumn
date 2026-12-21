import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { makeTempDir } from './safe';
import { unsafeFileName } from './file-names';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Word, Excel, PowerPoint and OpenDocument files open as PDFs, converted on this computer by
 * LibreOffice (soffice --headless --convert-to pdf) when it is installed. Nothing is uploaded. DWG
 * and DXF drawings need none of this: the app converts them itself.
 *
 * LibreOffice is started with an argument list and no shell, on a private copy of the file in a
 * private folder, with a time limit after which it and what it started are killed.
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
    if (env.HOME) out.push(path.join(env.HOME, 'Applications/LibreOffice.app/Contents/MacOS/soffice'));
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
 * soffice's arguments to write `input` as a PDF into `outDir`. A profile folder of its own lets the
 * conversion run while the person has LibreOffice open (one profile is used by one process at a time).
 * `input` must be an absolute path: it can then never be read as an option, or as one of soffice's
 * own address forms (macro:, vnd.sun.star.script:, a URL).
 */
export function sofficeArgs(input: string, outDir: string, profileDir: string): string[] {
  if (!path.isAbsolute(input) || !path.isAbsolute(outDir) || !path.isAbsolute(profileDir)) throw new Error('soffice is given absolute paths only');
  return ['--headless', '--norestore', '--nolockcheck', `-env:UserInstallation=${pathToFileURL(profileDir).href}`, '--convert-to', 'pdf', '--outdir', outDir, input];
}

/** The PDF soffice writes for `input`: the same name with .pdf, in `outDir`. */
export function convertedName(input: string, outDir: string): string {
  return path.join(outDir, `${path.basename(input).replace(/\.[^.]+$/, '')}.pdf`);
}

export type OfficeResult = { ok: true; pdf: string } | { ok: false; reason: 'not-installed' | 'failed' | 'refused'; detail?: string };

/** Why `input` is not converted, or null when it may be: an absolute path to a plain office file of a size taken. */
export async function officeInputProblem(input: string, maxBytes = MAX_OFFICE_BYTES): Promise<string | null> {
  if (typeof input !== 'string' || input.includes('\0') || !path.isAbsolute(input)) return 'not an absolute path';
  const name = path.basename(input);
  const unsafe = unsafeFileName(name);
  if (unsafe) return `unsafe file name (${unsafe})`;
  if (!isOfficeFile(name)) return 'not an office file';
  const stat = await fsp.lstat(input).catch(() => null);
  if (!stat) return 'file not found';
  if (stat.isSymbolicLink()) return 'a link, not a file';
  if (!stat.isFile()) return 'not a file';
  if (stat.size === 0) return 'empty file';
  if (stat.size > maxBytes) return `file too large (more than ${Math.round(maxBytes / 1024 / 1024)} MB)`;
  return null;
}

/** Conversions running now, so quitting can end them. */
const running = new Set<ChildProcess>();

/** Ends `child` and what it started (soffice starts soffice.bin): the whole process tree. */
function killTree(child: ChildProcess): void {
  if (child.pid === undefined) return;
  if (process.platform === 'win32') {
    execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => undefined);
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
  /** Why it did not start, or the start of what it wrote to stderr. */
  detail?: string;
}

/**
 * Runs `file` with `args` (no shell), and kills it and everything it started after `timeoutMs`.
 * Its output is not kept beyond a short piece of stderr for the message.
 */
export function runKillable(file: string, args: readonly string[], timeoutMs: number): Promise<RunResult> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(file, [...args], { shell: false, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'ignore', 'pipe'] });
    } catch (error) {
      resolve({ code: null, timedOut: false, detail: (error as Error).message });
      return;
    }
    running.add(child);
    let stderr = '';
    let timedOut = false;
    let spawnError: string | undefined;
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 2000) stderr += chunk.toString('utf8', 0, 2000);
    });
    const giveUp = (code: number | null) => {
      clearTimeout(timer);
      clearTimeout(grace);
      running.delete(child);
      const detail = timedOut ? `timed out after ${Math.round(timeoutMs / 1000)} s` : (spawnError ?? (stderr.trim().slice(0, 500) || undefined));
      resolve({ code, timedOut, ...(detail ? { detail } : {}) });
    };
    let grace: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
      // If it still has not closed shortly after being killed, stop waiting for it.
      grace = setTimeout(() => giveUp(null), 5000);
    }, timeoutMs);
    child.on('error', (error) => {
      spawnError = error.message;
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
}

/** A private copy of `input` at `dest`, at most `maxBytes` of it, never following a link. */
async function stage(input: string, dest: string, maxBytes: number): Promise<void> {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  const handle = await fsp.open(input, flags);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size === 0 || stat.size > maxBytes) throw new Error('not a file of a size taken');
    // Exactly the size seen: a file that grows meanwhile is not read past it.
    await pipeline(handle.createReadStream({ start: 0, end: stat.size - 1, autoClose: false }), fs.createWriteStream(dest, { flags: 'wx', mode: 0o600 }));
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** The PDF in `file` when it is a plain, non-empty PDF of a size taken, else null. */
async function validPdf(file: string): Promise<boolean> {
  // Opened first, never through a link, and judged from the open handle: nothing can change between the check and the read.
  const handle = await fsp.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)).catch(() => null);
  if (!handle) return false;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size < 8 || stat.size > MAX_CONVERTED_PDF_BYTES) return false;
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
  const problem = await officeInputProblem(input, maxBytes);
  if (problem) return { ok: false, reason: 'refused', detail: problem };
  const outDir = opts.tempRoot ? await fsp.mkdtemp(path.join(opts.tempRoot, 'redcolumn-office-')) : makeTempDir('redcolumn-office-');
  const fail = async (detail?: string): Promise<OfficeResult> => {
    await fsp.rm(outDir, { recursive: true, force: true }).catch(() => undefined);
    return { ok: false, reason: 'failed', ...(detail ? { detail } : {}) };
  };
  const inDir = path.join(outDir, 'in');
  const resultDir = path.join(outDir, 'out');
  const profileDir = path.join(outDir, 'profile');
  // LibreOffice reads a copy nobody else can change, so what was checked is what it converts.
  const staged = path.join(inDir, path.basename(input));
  try {
    await fsp.mkdir(inDir, { mode: 0o700 });
    await fsp.mkdir(resultDir, { mode: 0o700 });
    await stage(input, staged, maxBytes);
  } catch (error) {
    return fail(`could not read the file (${(error as Error).message})`);
  }
  const ran = await (opts.run ?? runKillable)(soffice, sofficeArgs(staged, resultDir, profileDir), opts.timeoutMs ?? OFFICE_TIMEOUT_MS);
  await fsp.rm(profileDir, { recursive: true, force: true }).catch(() => undefined);
  const pdf = convertedName(staged, resultDir);
  if (await validPdf(pdf)) {
    // The PDF is moved out of the working folder's subfolders; the caller removes the folder.
    const finished = path.join(outDir, path.basename(pdf));
    await fsp.rename(pdf, finished);
    await fsp.rm(inDir, { recursive: true, force: true }).catch(() => undefined);
    await fsp.rm(resultDir, { recursive: true, force: true }).catch(() => undefined);
    return { ok: true, pdf: finished };
  }
  return fail(ran.timedOut ? ran.detail : (ran.detail ?? (ran.code ? `LibreOffice stopped with code ${ran.code}` : 'LibreOffice wrote no PDF')));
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
    const ext = path.extname(name);
    const stem = name.slice(0, name.length - ext.length);
    for (let n = 1; n <= MAX_NAME_TRIES; n++) {
      const target = path.join(dir, n === 1 ? name : `${stem} (${n})${ext}`);
      try {
        // COPYFILE_EXCL: fails rather than replace a file that is there (or appears meanwhile).
        await fsp.copyFile(result.pdf, target, fs.constants.COPYFILE_EXCL);
        return { ok: true, pdf: target };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return { ok: false, reason: 'failed', detail: (error as Error).message };
      }
    }
    return { ok: false, reason: 'failed', detail: 'every file name beside it is taken' };
  } finally {
    await fsp.rm(path.dirname(result.pdf), { recursive: true, force: true }).catch(() => undefined);
  }
}
