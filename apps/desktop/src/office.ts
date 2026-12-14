import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { makeTempDir } from './safe';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Word, Excel, PowerPoint and OpenDocument files open as PDFs, converted on this computer by
 * LibreOffice (soffice --headless --convert-to pdf) when it is installed. Nothing is uploaded. DWG
 * and DXF drawings need none of this: the app converts them itself.
 */

export const OFFICE_EXTENSIONS = ['.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.odt', '.ods', '.odp', '.rtf'] as const;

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
    if (dir) out.push(pathApi.join(dir, exe));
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
 */
export function sofficeArgs(input: string, outDir: string, profileDir: string): string[] {
  return ['--headless', '--norestore', '--nolockcheck', `-env:UserInstallation=${pathToFileURL(profileDir).href}`, '--convert-to', 'pdf', '--outdir', outDir, input];
}

/** The PDF soffice writes for `input`: the same name with .pdf, in `outDir`. */
export function convertedName(input: string, outDir: string): string {
  return path.join(outDir, `${path.basename(input).replace(/\.[^.]+$/, '')}.pdf`);
}

export type OfficeResult = { ok: true; pdf: string } | { ok: false; reason: 'not-installed' | 'failed'; detail?: string };

/**
 * Converts `input` to a PDF in a new private folder, under `tempRoot` if given, else the system temp
 * folder (left for the caller, which opens it from there). `soffice` null means LibreOffice was not found.
 */
export async function convertOfficeFile(input: string, soffice: string | null, tempRoot?: string): Promise<OfficeResult> {
  if (!soffice) return { ok: false, reason: 'not-installed' };
  const outDir = tempRoot ? await fsp.mkdtemp(path.join(tempRoot, 'redcolumn-office-')) : makeTempDir('redcolumn-office-');
  const profileDir = path.join(outDir, '.profile');
  const error = await new Promise<Error | null>((resolve) => {
    execFile(soffice, sofficeArgs(input, outDir, profileDir), { windowsHide: true, timeout: 5 * 60_000 }, (err) => resolve(err));
  });
  await fsp.rm(profileDir, { recursive: true, force: true }).catch(() => undefined);
  const pdf = convertedName(input, outDir);
  if (fs.existsSync(pdf)) return { ok: true, pdf };
  await fsp.rm(outDir, { recursive: true, force: true }).catch(() => undefined);
  return { ok: false, reason: 'failed', detail: error?.message };
}

/**
 * Converts `input` and puts the PDF beside it ("Spec.docx" gives "Spec.pdf", or "Spec (2).pdf" when
 * that is taken), as Revu's Convert to PDF does, so markups saved on it have a file to go to.
 */
export async function convertOfficeBeside(input: string, soffice: string | null, tempRoot?: string): Promise<OfficeResult> {
  const result = await convertOfficeFile(input, soffice, tempRoot);
  if (!result.ok) return result;
  const dir = path.dirname(input);
  const name = path.basename(result.pdf);
  const ext = path.extname(name);
  let target = path.join(dir, name);
  for (let n = 2; fs.existsSync(target); n++) target = path.join(dir, `${name.slice(0, -ext.length)} (${n})${ext}`);
  await fsp.copyFile(result.pdf, target);
  await fsp.rm(path.dirname(result.pdf), { recursive: true, force: true }).catch(() => undefined);
  return { ok: true, pdf: target };
}
