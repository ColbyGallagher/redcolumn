// The spelling of a path that PostgreSQL's Windows programs can use (seen with 17.12).
//
// They work in the PC's ANSI code page. initdb puts the folder of its own programs into SQL for a
// UTF-8 database, so "Zoë" there ends it with "invalid byte sequence", and a character outside the
// code page, such as "東京" on a Western PC, turns into "?" in either folder. A Windows user name
// can cause both. The 8.3 short name of a folder is plain ASCII, so it is used where there is one.
// Short names can be turned off for a drive; then hosting cannot work from that folder.
//
// Nothing PostgreSQL keeps in the data folder depends on the spelling: it is looked up each time.
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { windowsRoot } from '../osStore';
import { HostError } from './config';

export interface ToolPathOptions {
  platform?: NodeJS.Platform;
  /** The 8.3 spelling of a folder that exists, or the same path where it has none. */
  shortName?: (folder: string) => Promise<string>;
}

/**
 * cmd.exe is the only thing in Windows that tells the short name without a native module, and
 * pg_ctl needs it anyway. The path goes in an environment variable, never into the command.
 * /u: the answer comes as UTF-16, so nothing in it is turned into "?". /d and /v:off: no AutoRun
 * command of the registry runs, and no `!NAME!` in the path is replaced.
 */
export function shortNameCommand(folder: string, env: NodeJS.ProcessEnv = process.env) {
  const systemRoot = windowsRoot(env);
  return {
    file: `${systemRoot}\\System32\\cmd.exe`,
    args: ['/d /u /v:off /s /c "for %I in ("%RC_FOLDER%") do @echo %~sI"'],
    env: { SystemRoot: systemRoot, RC_FOLDER: folder },
  };
}

export function windowsShortName(folder: string): Promise<string> {
  const { file, args, env } = shortNameCommand(folder);
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      env,
      windowsHide: true,
      windowsVerbatimArguments: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 30_000,
    });
    const chunks: Buffer[] = [];
    child.stdout.on('data', (chunk) => chunks.push(chunk));
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(Buffer.concat(chunks).toString('utf16le').trim()) : reject(new Error(`cmd ${code}`))));
  });
}

const isAscii = (text: string) => /^[\x20-\x7e]*$/.test(text);

/** Whether two paths lead to one folder, however they are spelled. Rejects if either cannot be read. */
export const sameFolder = async (a: string, b: string) => {
  const [one, two] = await Promise.all([fs.stat(a, { bigint: true }), fs.stat(b, { bigint: true })]);
  return one.dev === two.dev && one.ino === two.ino;
};

/** `shortName` of the part of `target` that exists, followed by the rest. */
async function shorten(target: string, shortName: (folder: string) => Promise<string>): Promise<string> {
  let folder = target;
  const rest: string[] = [];
  while (!(await fs.stat(folder).then((s) => s.isDirectory(), () => false))) {
    const parent = path.dirname(folder);
    if (parent === folder) return target;
    rest.unshift(path.basename(folder));
    folder = parent;
  }
  const short = await shortName(folder).catch(() => {
    // Windows could not be asked, which says nothing about the path.
    throw new HostError('path_check_failed');
  });
  const same = await sameFolder(folder, short).catch(() => false);
  return same ? path.join(short, ...rest) : target;
}

/**
 * The path to give PostgreSQL, or `unsupported_path`. It refuses what is still not ASCII, and a
 * `%NAME%`: pg_ctl starts PostgreSQL through cmd.exe, which replaces that even between quotes. A
 * single % is left alone. `path_check_failed` is a failure of cmd.exe itself, and worth trying
 * again. Nothing is created or changed.
 */
export async function toolPath(target: string, { platform = process.platform, shortName = windowsShortName }: ToolPathOptions = {}): Promise<string> {
  let usable = target;
  if (platform === 'win32' && !isAscii(target)) {
    usable = await shorten(target, shortName);
    if (!isAscii(usable)) throw new HostError('unsupported_path');
  }
  if (/%[^%\\/]+%/.test(usable)) throw new HostError('unsupported_path');
  return usable;
}
