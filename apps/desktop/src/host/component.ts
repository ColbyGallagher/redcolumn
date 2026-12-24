// Unpacks the downloaded PostgreSQL package into the hosting data folder, checks the installed copy
// and repairs it. No Electron imports, so it runs under node --test.
//
// Nothing counts as installed until one rename: the download and the unpacking happen in a folder
// of their own under `stagingDir`, and <installDir>/<build> only ever appears complete. A damaged
// copy is replaced by moving it to <build>.old-<random> first, and it is deleted only once a copy
// that passed the check is in place.
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { windowsRoot } from '../osStore';
import { codeOf, ComponentError, type ComponentErrorCode, type DownloadOptions, downloadPackage, errorCode, unlessAborted } from './download';
import { FILE_LIST, LONGEST_NAME, POSTGRES_PACKAGE, type PostgresComponent } from './package';

export * from './download';
export * from './package';

export type InstallPhase = 'download' | 'verify' | 'unpack' | 'check' | 'install';
export interface InstallProgress {
  phase: InstallPhase;
  /** Bytes, during 'download' only. */
  received?: number;
  total?: number;
}

/** Runs a program and returns what it printed. */
export type Run = (file: string, args: string[], options: { cwd?: string; signal?: AbortSignal }) => Promise<string>;

export interface CheckOptions {
  component?: PostgresComponent;
  run?: Run;
  /**
   * Also reads and hashes every file, which finds damage that leaves sizes as they were. For after a
   * failed initdb, start, dump or restore, and for "Try again".
   */
  full?: boolean;
}

export interface InstallOptions extends CheckOptions, DownloadOptions {
  /** Holds one folder per build, such as <data folder>/postgres. */
  installDir: string;
  /** For the download and unpacking. On the same drive as installDir. */
  stagingDir: string;
  onProgress?: (progress: InstallProgress) => void;
  freeBytes?: (dir: string) => Promise<number>;
  /** Windows' own tar by its full path. It reads zip files. */
  tarPath?: string;
  rename?: typeof fs.rename;
}

const EXECUTABLES = ['postgres.exe', 'initdb.exe', 'pg_ctl.exe', 'pg_dump.exe', 'pg_restore.exe'];
/** Beside them, because a clean Windows does not have these. */
const RUNTIME_DLLS = ['vcruntime140.dll', 'vcruntime140_1.dll', 'msvcp140.dll'];
const TOP_FOLDERS = new Set(['bin', 'lib', 'share', 'licenses']);
/** Kept free on the drive on top of what the zip and its contents need. */
const SPARE_BYTES = 200 * 1024 * 1024;
/** This component's entries in the staging folder, which others share. */
const RUN_PREFIX = 'postgres-download-';
const RUN_NAME = /^postgres-download-[0-9a-f]{16}$/;
/** Windows opens no path of 260 characters or more without settings that cannot be counted on. */
const MAX_PATH_CHARS = 259;

export const defaultRun: Run = (file, args, options) =>
  new Promise((resolve, reject) => {
    const child = execFile(file, args, { ...options, windowsHide: true, timeout: 5 * 60_000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) =>
      err ? reject(err) : resolve(stdout),
    );
    // When Windows cannot start a program (in a folder of 260 characters or more, say), its output
    // streams emit errors too, which would end the app if nothing listened.
    child.stdout?.on('error', () => undefined);
    child.stderr?.on('error', () => undefined);
  });

const defaultFreeBytes = async (dir: string): Promise<number> => {
  const s = await fs.statfs(dir);
  return s.bavail * s.bsize;
};


/**
 * The check to make before every start: every file of the package is there with its size, and
 * PostgreSQL is the expected version. Contents are not read unless `full` is asked for, so it takes
 * well under a second. Otherwise every file is hashed only when PostgreSQL does not run or answers
 * wrongly, to tell damage from the rest. Files that are not the package's are not noticed.
 * Returns the folder holding the programs.
 */
export async function checkPostgres(installDir: string, options: CheckOptions = {}): Promise<string> {
  const component = options.component ?? POSTGRES_PACKAGE;
  return checkTree(path.join(installDir, component.build), component, options.run ?? defaultRun, { full: options.full });
}

const isMissing = (err: unknown): boolean => codeOf(err) === 'ENOENT' || codeOf(err) === 'ENOTDIR';

/** The file's size, or -1 if there is no such file. */
async function sizeOf(dir: string, name: string): Promise<number> {
  try {
    const s = await fs.stat(path.join(dir, name));
    return s.isFile() ? s.size : -1;
  } catch (err) {
    if (isMissing(err)) return -1;
    throw new ComponentError('check_failed', `${name}: ${errorCode(err)}`);
  }
}

interface ListedFile {
  name: string;
  size: number;
  hash: string;
}

/** Every file of the package is there with its size. Returns what the package's list says of them. */
async function checkFiles(dir: string, component: PostgresComponent): Promise<ListedFile[]> {
  let list: Buffer;
  try {
    list = await fs.readFile(path.join(dir, FILE_LIST));
  } catch (err) {
    throw new ComponentError(isMissing(err) ? 'install_incomplete' : 'check_failed', `${FILE_LIST}: ${errorCode(err)}`);
  }
  if (createHash('sha256').update(list).digest('hex') !== component.filesSha256) {
    throw new ComponentError('install_incomplete', `${FILE_LIST} is not this package's`);
  }
  const files = list
    .toString('utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      // "<SHA-256> <size> <name>": the name may have spaces in it.
      const [, hash = '', size = '', name = ''] = /^([0-9a-f]{64}) (\d+) (.+)$/.exec(line) ?? [];
      return { hash, size: Number(size), name };
    });
  const listed = new Set(files.map((f) => f.name));
  const unlisted = [...EXECUTABLES, ...RUNTIME_DLLS].find((name) => !listed.has(`bin/${name}`));
  if (unlisted) throw new ComponentError('install_incomplete', `the package has no ${unlisted}`);
  for (let at = 0; at < files.length; at += 64) {
    await Promise.all(
      files.slice(at, at + 64).map(async ({ name, size }) => {
        if ((await sizeOf(dir, name)) !== size) throw new ComponentError('install_incomplete', `${name} is missing or damaged`);
      }),
    );
  }
  return files;
}

/**
 * Reads every file and compares its hash with the list. Throws 'install_incomplete' for a file that
 * is damaged or gone, and otherwise 'check_failed' if one could not be read.
 */
async function compareContents(dir: string, files: ListedFile[], signal: AbortSignal | undefined): Promise<void> {
  let unread: string | undefined;
  for (const { name, hash } of files) {
    let actual: string;
    try {
      actual = await hashFile(path.join(dir, name), signal);
    } catch (err) {
      signal?.throwIfAborted();
      if (isMissing(err)) throw new ComponentError('install_incomplete', `${name} is missing`);
      unread ??= `${name}: ${errorCode(err)}`;
      continue;
    }
    if (actual !== hash) throw new ComponentError('install_incomplete', `${name} is damaged`);
  }
  if (unread) throw new ComponentError('check_failed', unread);
}

/** The version `postgres --version` reports, or undefined if it prints something else. */
async function reportedVersion(dir: string, run: Run, signal: AbortSignal | undefined): Promise<{ version: string | undefined }> {
  const printed = await run(path.join(dir, 'bin', 'postgres.exe'), ['--version'], { signal });
  return { version: /^postgres \(PostgreSQL\) (\d+\.\d+)(?!\S)/.exec(printed)?.[1] };
}

/** `unpacked`: the files have just come out of the package, so a wrong version is the package's. */
async function checkTree(
  dir: string,
  component: PostgresComponent,
  run: Run,
  { signal, unpacked = false, full = false }: { signal?: AbortSignal; unpacked?: boolean; full?: boolean },
): Promise<string> {
  const files = await checkFiles(dir, component);
  // What has just been unpacked is always read: nothing else would notice a file that came out wrong.
  const hashed = full || unpacked;
  if (hashed) await compareContents(dir, files, signal);
  let code: ComponentErrorCode = 'check_failed';
  let detail: string;
  try {
    const { version } = await reportedVersion(dir, run, signal);
    if (version === component.version) return path.join(dir, 'bin');
    if (unpacked) code = 'wrong_version';
    detail = `bin/postgres.exe: version ${version ?? 'not recognised'}`;
  } catch (err) {
    detail = `bin/postgres.exe: ${errorCode(err)}`;
  }
  signal?.throwIfAborted();
  // A program that cannot start, or ends with an error, may be damaged or may be kept from running
  // by something else. Only the contents of the files tell which.
  if (!hashed) await compareContents(dir, files, signal);
  throw new ComponentError(code, detail);
}

/** The check alone, as a yes or no. */
async function passes(dir: string, component: PostgresComponent, run: Run, { signal, full }: InstallOptions): Promise<boolean> {
  try {
    const files = await checkFiles(dir, component);
    if (full) await compareContents(dir, files, signal);
    return (await reportedVersion(dir, run, signal)).version === component.version;
  } catch {
    return false;
  }
}

interface Pending {
  done: Promise<string>;
  full: boolean;
  listeners: Set<(progress: InstallProgress) => void>;
}
const pending = new Map<string, Pending>();

/**
 * Makes sure PostgreSQL is installed, and returns the folder holding its programs. Safe to call
 * when it is already installed, and again while it is running: the second caller waits for the
 * same installation. Only the first caller's signal stops the work; another's stops its own wait.
 * A caller that did not cancel is never told 'cancelled': the work starts again for it. A caller
 * that asks for `full` is not given the answer of a run without it: it waits, then runs its own.
 * See CheckOptions for when to ask; what differs is then repaired.
 *
 * The caller must hold the instance lock. Calls in one process share their work, but two processes
 * installing into the same folders at once would remove and move each other's files.
 */
export function installPostgres(options: InstallOptions): Promise<string> {
  const component = options.component ?? POSTGRES_PACKAGE;
  const key = path.resolve(options.installDir, component.build);
  const current = pending.get(key);
  if (!current) {
    const listeners = new Set<(progress: InstallProgress) => void>();
    if (options.onProgress) listeners.add(options.onProgress);
    const report = (p: InstallProgress) =>
      listeners.forEach((listener) => {
        // A screen that fails to draw the progress is no reason to fail the installation.
        try {
          listener(p);
        } catch (err) {
          console.error(err);
        }
      });
    const done = install(options, component, report).finally(() => pending.delete(key));
    pending.set(key, { done, full: options.full ?? false, listeners });
    return done;
  }
  if (options.full && !current.full) {
    const settled = current.done.then(
      () => undefined,
      () => undefined,
    );
    return unlessAborted(settled, options.signal).then(() => installPostgres(options));
  }
  // If the run is cancelled, or has been already, it ends before another one starts below.
  // What this caller adds, and so may take away: another may have passed the same function.
  const added = options.onProgress && !current.listeners.has(options.onProgress) ? options.onProgress : undefined;
  if (added) current.listeners.add(added);
  return unlessAborted(current.done, options.signal).catch((err: unknown) => {
    if (added) current.listeners.delete(added);
    if (err instanceof ComponentError && err.code === 'cancelled' && !options.signal?.aborted) return installPostgres(options);
    throw err;
  });
}

/** The folders beside `target` that hold copies moved out of its way. */
async function asides(target: string): Promise<string[]> {
  const prefix = `${path.basename(target)}.old-`;
  const names = await fs.readdir(path.dirname(target)).catch(() => []);
  return names
    .filter((n) => n.startsWith(prefix) && /^[0-9a-f]{16}$/.test(n.slice(prefix.length)))
    .map((n) => path.join(path.dirname(target), n));
}

/** To be called only when the copy at `target` has passed the check. What cannot go now goes next time. */
async function removeAsides(target: string): Promise<void> {
  for (const dir of await asides(target)) {
    // Removing a copy that is running would take away what can be, and leave it broken.
    if (await refuseInUse(dir).then(() => true, () => false)) await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
  }
}

/**
 * What a crash or a failed replacement left behind. Only one app instance runs for an account, so
 * none of the staging is in use. Nothing here is a reason to fail: a good copy may be installed already.
 */
async function tidy(options: InstallOptions, component: PostgresComponent, target: string): Promise<void> {
  const { stagingDir, signal } = options;
  for (const name of await fs.readdir(stagingDir).catch(() => [])) {
    if (!RUN_NAME.test(name)) continue;
    await fs.rm(path.join(stagingDir, name), { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
  }
  // A copy was moved aside and nothing took its place: one goes back, a good one if there is one.
  const left = await asides(target);
  if (!left.length || (await fs.stat(target).catch(() => undefined))) return;
  let chosen = left[0]!;
  for (const dir of left) {
    signal?.throwIfAborted();
    if (await passes(dir, component, options.run ?? defaultRun, options)) {
      chosen = dir;
      break;
    }
  }
  // A cancel makes the checks fail, so what is chosen then may be a damaged copy over a good one.
  signal?.throwIfAborted();
  await withRetry(() => (options.rename ?? fs.rename)(chosen, target), LOCKED).catch(() => undefined);
}

/**
 * Refuses to replace a copy that something is running. Windows lets the folder of a running program
 * be renamed, but not its programs and libraries be opened for writing. Only `bin` is looked at:
 * whatever loads a library from `lib` is a program from there. Nothing is changed.
 */
async function refuseInUse(target: string): Promise<void> {
  const bin = path.join(target, 'bin');
  let names: string[];
  try {
    names = await fs.readdir(bin);
  } catch (err) {
    if (isMissing(err)) return;
    throw new ComponentError('check_failed', `bin: ${errorCode(err)}`);
  }
  for (const name of names) {
    if (!/\.(exe|dll)$/i.test(name)) continue;
    const file = path.join(bin, name);
    try {
      await openForWriting(file);
    } catch (err) {
      if (isBusy(err)) throw new ComponentError('in_use', `bin/${name}`);
      // A read-only file is refused like this whether it is running or not.
      if (codeOf(err) === 'EPERM' || codeOf(err) === 'EACCES') await refuseReadOnlyInUse(file, name);
      // Whatever else stops it, the file may be in use.
      else if (!isMissing(err)) throw new ComponentError('check_failed', `bin/${name}: ${errorCode(err)}`);
    }
  }
}

// ETXTBSY is what Linux, where the tests also run, says.
const isBusy = (err: unknown): boolean => codeOf(err) === 'EBUSY' || codeOf(err) === 'ETXTBSY';

const openForWriting = (file: string): Promise<void> => withRetry(async () => (await fs.open(file, 'r+')).close(), ['EBUSY', 'ETXTBSY']);

/** Looks again with the read-only attribute off, and puts it back. If that cannot tell, refuses too. */
async function refuseReadOnlyInUse(file: string, name: string): Promise<void> {
  let mode: number | undefined;
  try {
    mode = (await fs.stat(file)).mode;
    await fs.chmod(file, mode | 0o200);
    await openForWriting(file);
  } catch (err) {
    throw new ComponentError(isBusy(err) ? 'in_use' : 'check_failed', `bin/${name}: ${errorCode(err)}`);
  } finally {
    if (mode !== undefined) await fs.chmod(file, mode).catch(() => undefined);
  }
}

/** Windows refuses these while a virus scanner has a new file open, so wait a little. */
async function withRetry<T>(work: () => Promise<T>, codes: string[]): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await work();
    } catch (err) {
      if (attempt >= 8 || !codes.includes(codeOf(err))) throw err;
      await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)));
    }
  }
}

const LOCKED = ['EPERM', 'EACCES', 'EBUSY'];

/** Puts the checked `tree` at `target`, and whatever was there back if that fails. */
async function replace(tree: string, target: string, rename: typeof fs.rename): Promise<void> {
  const move = (from: string, to: string) => withRetry(() => rename(from, to), LOCKED);
  const aside = `${target}.old-${randomBytes(8).toString('hex')}`;
  let moved = true;
  try {
    await move(target, aside);
  } catch (err) {
    if (LOCKED.includes(codeOf(err))) throw new ComponentError('in_use', `${path.basename(target)}: ${errorCode(err)}`);
    if (codeOf(err) !== 'ENOENT') throw err;
    moved = false;
  }
  try {
    // Something may have started from it since it was looked at. From here its old path is gone, so
    // nothing more can.
    if (moved) await refuseInUse(aside);
    await move(tree, target);
  } catch (err) {
    // If it cannot go back either, it stays beside: tidy() restores it on the next run.
    if (moved) await move(aside, target).catch(() => undefined);
    throw err;
  }
}

async function install(options: InstallOptions, component: PostgresComponent, progress: (p: InstallProgress) => void): Promise<string> {
  const run = options.run ?? defaultRun;
  const freeBytes = options.freeBytes ?? defaultFreeBytes;
  const rename = options.rename ?? fs.rename;
  const { signal } = options;
  const target = path.join(options.installDir, component.build);
  const stopIfCancelled = () => {
    if (signal?.aborted) throw new ComponentError('cancelled');
  };
  const step = (phase: InstallPhase) => {
    progress({ phase });
    stopIfCancelled();
  };

  let staging: string | undefined;
  try {
    stopIfCancelled();
    await tidy(options, component, target);
    try {
      const bin = await checkTree(target, component, run, { signal, full: options.full });
      await removeAsides(target);
      return bin;
    } catch (err) {
      stopIfCancelled();
      if (!(err instanceof ComponentError) || err.code === 'check_failed') throw err;
    }
    // Before the download, so that it is not fetched for nothing.
    await refuseInUse(target);
    const runDir = path.join(options.stagingDir, `${RUN_PREFIX}${randomBytes(8).toString('hex')}`);
    // Also before the download: Windows cannot run tar in, or PostgreSQL from, too long a path.
    for (const dir of [path.join(runDir, 'tree'), target]) {
      const over = path.resolve(dir).length + 1 + LONGEST_NAME - MAX_PATH_CHARS;
      if (over > 0) throw new ComponentError('path_too_long', `${over} characters too long`);
    }

    await fs.mkdir(options.installDir, { recursive: true });
    await fs.mkdir(options.stagingDir, { recursive: true });
    const needFree = async (bytes: number) => {
      const free = await freeBytes(options.stagingDir);
      if (free < bytes + SPARE_BYTES) throw new ComponentError('disk_full', `${free} bytes free`);
    };
    await needFree(component.size + component.installedSize);
    staging = runDir;
    await fs.mkdir(staging);

    const zip = path.join(staging, 'download.zip');
    step('download');
    await downloadPackage(options, component, zip, (received) => progress({ phase: 'download', received, total: component.size }));

    step('verify');
    const actual = await hashFile(zip, signal);
    if (actual !== component.sha256) throw new ComponentError('hash_mismatch', actual);

    step('unpack');
    await needFree(component.installedSize);
    const tree = path.join(staging, 'tree');
    await unpack(options, run, staging, needFree, component);

    step('check');
    await checkTree(tree, component, run, { signal, unpacked: true });

    step('install');
    // Again before anything is moved: a running PostgreSQL cannot start its processes while it is.
    await refuseInUse(target);
    await replace(tree, target, rename);
    await removeAsides(target);
    return path.join(target, 'bin');
  } catch (err) {
    if (signal?.aborted) throw new ComponentError('cancelled');
    if (codeOf(err) === 'ENOSPC') throw new ComponentError('disk_full', 'ENOSPC');
    if (err instanceof ComponentError) throw err;
    throw new ComponentError('filesystem', errorCode(err));
  } finally {
    // A virus scanner can hold a file for a moment; what is left is removed by the next run.
    if (staging) await fs.rm(staging, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
  }
}

async function hashFile(file: string, signal: AbortSignal | undefined): Promise<string> {
  const hash = createHash('sha256');
  const handle = await fs.open(file, 'r');
  try {
    for await (const chunk of handle.createReadStream({ signal, autoClose: false })) hash.update(chunk as Buffer);
  } finally {
    await handle.close();
  }
  return hash.digest('hex');
}

/**
 * Whether an archive entry's name stays inside the folder it is unpacked into, and means the same
 * to Windows as it says. A colon covers drive letters and alternate data streams; a backslash also
 * covers anything tar had to escape to print.
 */
export function isSafeEntryName(name: string): boolean {
  if (!/^[\x20-\x7e]+$/.test(name) || /[\\:*?"<>|]/.test(name)) return false;
  const parts = (name.endsWith('/') ? name.slice(0, -1) : name).split('/');
  // An empty first part is an absolute path. Windows drops a trailing dot or space, and keeps some
  // names for devices.
  return TOP_FOLDERS.has(parts[0] ?? '') && parts.every((p) => p !== '' && !/[. ]$/.test(p) && !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(p));
}

async function unpack(
  options: InstallOptions,
  run: Run,
  staging: string,
  needFree: (bytes: number) => Promise<void>,
  component: PostgresComponent,
): Promise<void> {
  const tar = options.tarPath ?? `${windowsRoot()}\\System32\\tar.exe`;
  const { signal } = options;
  // Relative paths: tar reads its arguments in the system code page, which may not be able to
  // spell the person's folder names.
  const inStaging = async (args: string[]) => {
    try {
      return await run(tar, args, { cwd: staging, signal });
    } catch (err) {
      // tar does not say which failure this was; a drive that is now full is the likely one.
      await needFree(component.installedSize);
      throw new ComponentError('unpack_failed', `tar ${args[0]}: ${errorCode(err)}`);
    }
  };
  const lines = (text: string) => text.split(/\r?\n/).filter(Boolean);

  const names = lines(await inStaging(['-tf', 'download.zip']));
  const types = lines(await inStaging(['-tvf', 'download.zip']));
  const bad = names.find((n) => !isSafeEntryName(n));
  if (bad !== undefined) throw new ComponentError('unsafe_archive', `entry ${JSON.stringify(bad.slice(0, 100))}`);
  // The first letter of a long listing is the type: only files and folders are wanted, never links.
  if (types.length !== names.length || types.some((t) => t[0] !== '-' && t[0] !== 'd')) {
    throw new ComponentError('unsafe_archive', 'an entry is not a plain file or folder');
  }
  const expected = new Set(names.filter((n) => !n.endsWith('/')).map((n) => n.toLowerCase()));
  if (expected.size !== names.filter((n) => !n.endsWith('/')).length) throw new ComponentError('unsafe_archive', 'two entries with one name');

  await fs.mkdir(path.join(staging, 'tree'));
  await inStaging(['-xf', 'download.zip', '-C', 'tree']);

  // Check what is on the disk, not only what was listed. Each file is also flushed, so that a
  // power cut after the rename cannot leave an installed copy with empty files in it.
  const found = new Set<string>();
  const walk = async (prefix: string) => {
    for (const entry of await fs.readdir(path.join(staging, 'tree', prefix), { withFileTypes: true })) {
      const name = prefix ? `${prefix}/${entry.name}` : entry.name;
      signal?.throwIfAborted();
      if (entry.isDirectory()) await walk(name);
      else if (entry.isFile() && expected.has(name.toLowerCase())) {
        const handle = await (options.open ?? fs.open)(path.join(staging, 'tree', name), 'r+');
        try {
          await handle.sync();
        } finally {
          await handle.close();
        }
        found.add(name.toLowerCase());
      } else throw new ComponentError('unsafe_archive', `unexpected ${JSON.stringify(name.slice(0, 100))} after unpacking`);
    }
  };
  await walk('');
  if (found.size !== expected.size) throw new ComponentError('unpack_failed', `${found.size} of ${expected.size} files`);
}
