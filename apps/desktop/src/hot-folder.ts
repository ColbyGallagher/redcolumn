import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { isInside, numberedName, safeFileName, unsafeFileName } from './file-names';
import { isOfficeFile } from './office';
import { pdfArguments } from './pdf-args';
import { openPlainFile, sameFile } from './plain-file';

/**
 * A hot folder: files saved or dropped into it open in redcolumn. It is how any program that can
 * print to a PDF file (Windows' "Microsoft Print to PDF", a CAD plotter's PDF driver, a scanner's
 * scan-to-folder) feeds the app. A file is taken once it has stopped growing: two looks in a row,
 * the settle time apart, see the same size and time. It is then moved into the Imported folder inside the hot folder and
 * opened from there; a Word, Excel or PowerPoint file is first converted to a PDF beside it.
 * Anything the app cannot open goes to "Not imported", so the hot folder empties either way.
 *
 * The folder is untrusted input. Only plain files directly in it are taken (never a link or a
 * folder), a name with control characters, a leading dash or a reserved Windows name is set aside
 * under a cleaned name, the number of files and their size are limited, and a file is moved without
 * ever replacing one that is already there.
 */

export const IMPORTED = 'Imported';
export const NOT_IMPORTED = 'Not imported';

/** The most entries read in one look, files taken in one look, and the largest file taken (bytes); the rest wait or are set aside. */
export const MAX_ENTRIES = 1000;
export const MAX_TAKEN_PER_LOOK = 25;
export const MAX_FILE_BYTES = 2 * 1024 * 1024 * 1024;
/** How many "name (2).ext" names are tried before a file is left for a later look. */
const MAX_NAME_TRIES = 1000;

export interface HotFolderEntry {
  name: string;
  size: number;
  mtimeMs: number;
  /** File number and change time: a file replaced by another of the same size within one clock tick still looks different. */
  ino?: number;
  ctimeMs?: number;
}

/** What a look at a file records; two looks that give the same stamp saw the same, unchanged file. */
export const stampOf = (e: { size: number; mtimeMs: number; ino?: number; ctimeMs?: number }): string => `${e.size}:${e.mtimeMs}:${e.ino ?? 0}:${e.ctimeMs ?? 0}`;

/** What happens to a file: opened, converted then opened, set aside, or left alone (being written, hidden, ours). */
export function hotFolderAction(name: string): 'open' | 'convert' | 'set-aside' | 'ignore' {
  if (name === IMPORTED || name === NOT_IMPORTED) return 'ignore';
  if (path.basename(name) !== name) return 'ignore';
  // Hidden files, Office's lock files, and the partial files browsers and copy tools write first.
  if (name.startsWith('.') || name.startsWith('~$') || /\.(crdownload|part|partial|download|tmp)$/i.test(name)) return 'ignore';
  // A name that could be read as an option, or means a device on Windows, is never opened or converted.
  if (unsafeFileName(name)) return 'set-aside';
  if (pdfArguments([name], () => true).length) return 'open';
  if (isOfficeFile(name)) return 'convert';
  return 'set-aside';
}

/**
 * The files that have settled since the last look (`previous`): same size and time as then, and
 * not empty. `seen` is what to compare with next time.
 */
export function settledFiles(previous: ReadonlyMap<string, string>, entries: readonly HotFolderEntry[]): { ready: string[]; seen: Map<string, string> } {
  const seen = new Map<string, string>();
  const ready: string[] = [];
  for (const e of entries) {
    if (hotFolderAction(e.name) === 'ignore') continue;
    const stamp = stampOf(e);
    seen.set(e.name, stamp);
    if (e.size > 0 && previous.get(e.name) === stamp) ready.push(e.name);
  }
  return { ready: ready.sort(), seen };
}

/** `name` in `dir`, or "name (2).ext", "name (3).ext" ... when that is taken. */
export function freeName(dir: string, name: string, exists: (p: string) => boolean = fs.existsSync): string {
  let candidate = path.join(dir, name);
  for (let n = 2; n <= MAX_NAME_TRIES && exists(candidate); n++) candidate = path.join(dir, numberedName(name, n));
  return candidate;
}

/** An error that carries a code, as the system's do (EBUSY: try again at a later look). */
function codedError(message: string, code: string): NodeJS.ErrnoException {
  const error: NodeJS.ErrnoException = new Error(message);
  error.code = code;
  return error;
}

/**
 * A copy of `from` at `target`, made only if `target` does not exist (opened 'wx'), from `from` opened
 * as a plain file reached without a link and still the file that was seen (`seen`, from lstat).
 * What is copied is exactly the size seen. A partly written copy is removed.
 */
async function copyChecked(from: string, target: string, seen: fs.BigIntStats, noFollow?: boolean): Promise<void> {
  const { handle, stat } = await openPlainFile(from, noFollow);
  let outHandle: fsp.FileHandle | null = null;
  try {
    if (!sameFile(seen, stat) || stat.size !== seen.size || stat.mtimeNs !== seen.mtimeNs) throw codedError('the file changed while it was copied', 'EBUSY');
    // The target is created here ('wx': never over a file that exists), so a failure after this point removes exactly the file made.
    outHandle = await fsp.open(target, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, Number(stat.mode & 0o777n) || 0o644);
    // Exactly the size seen: a file that grows meanwhile is not read past it.
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let done = 0;
    const size = Number(stat.size);
    while (done < size) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - done), done);
      if (bytesRead === 0) throw codedError('the file got shorter while it was copied', 'EBUSY');
      let written = 0;
      while (written < bytesRead) written += (await outHandle.write(buffer, written, bytesRead - written)).bytesWritten;
      done += bytesRead;
    }
  } catch (error) {
    if (outHandle) await fsp.unlink(target).catch(() => undefined);
    throw error;
  } finally {
    await outHandle?.close().catch(() => undefined);
    await handle.close().catch(() => undefined);
  }
}

/**
 * Moves `from` into `dir` as `name` (or "name (2).ext" ...), never replacing a file that is there:
 * the new name is made as a hard link (which fails if the name exists), or a copy opened 'wx' (which
 * fails if it exists) where links are not possible (some drives), and only then is the old name
 * removed. If the old name cannot be removed (the program writing it still holds it open) the new
 * one is undone. `from` is in a folder anyone may write to: it must be a plain file and stay the
 * same file throughout (never a link swapped in meanwhile), or nothing is moved. Returns the new path.
 * `noFollow` is for tests (see openPlainFile).
 */
export async function moveWithoutReplacing(from: string, dir: string, name: string, noFollow?: boolean): Promise<string> {
  const seen = await fsp.lstat(from, { bigint: true });
  if (seen.isSymbolicLink() || !seen.isFile()) throw codedError('a link, not a file', 'ELOOP');
  /** `from` is still the file that was seen, so the name removed below is that file's. */
  const unchanged = async (): Promise<boolean> => {
    const now = await fsp.lstat(from, { bigint: true }).catch(() => null);
    return !!now && !now.isSymbolicLink() && now.isFile() && sameFile(seen, now);
  };
  for (let n = 1; n <= MAX_NAME_TRIES; n++) {
    const target = path.join(dir, numberedName(name, n));
    try {
      let linked = false;
      try {
        await fsp.link(from, target);
        linked = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw error;
        await copyChecked(from, target, seen, noFollow);
      }
      if (linked) {
        // A link made to what was swapped in after the look (a link to elsewhere, another file) is undone.
        const made = await fsp.lstat(target, { bigint: true }).catch(() => null);
        if (!made || made.isSymbolicLink() || !made.isFile() || !sameFile(seen, made)) {
          await fsp.unlink(target).catch(() => undefined);
          throw codedError('the file changed while it was moved', 'EBUSY');
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw error;
    }
    try {
      // Only the file that was seen is removed: a new file saved under that name meanwhile is left alone.
      if (!(await unchanged())) throw codedError('the file changed while it was moved', 'EBUSY');
      await fsp.unlink(from);
    } catch (error) {
      await fsp.unlink(target).catch(() => undefined);
      throw error;
    }
    return target;
  }
  throw new Error('every name is taken');
}

/** `dir/sub`, made if needed; null unless it is a real folder (a link in its place is refused). */
async function realSubfolder(dir: string, sub: string): Promise<string | null> {
  const target = path.join(dir, sub);
  await fsp.mkdir(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error;
  });
  const stat = await fsp.lstat(target).catch(() => null);
  return stat && stat.isDirectory() && !stat.isSymbolicLink() ? target : null;
}

/** When the folder is looked at (Preferences › Import/Export › Hot Folder). */
export interface HotFolderTiming {
  /** A file is taken once unchanged for this long (ms): looks after a change are this far apart. */
  settleMs: number;
  /** Also look this often (ms), for drives that report no changes; 0: only when the folder changes. */
  pollMs: number;
}

export const DEFAULT_HOT_FOLDER_TIMING: HotFolderTiming = { settleMs: 2000, pollMs: 0 };

/** Timing from the page, kept within bounds (seconds in, ms out); null when it is not timing. */
export function checkHotFolderTiming(value: unknown): HotFolderTiming | null {
  const { settleSeconds, pollSeconds } = (value ?? {}) as { settleSeconds?: unknown; pollSeconds?: unknown };
  if (typeof settleSeconds !== 'number' || typeof pollSeconds !== 'number' || !Number.isFinite(settleSeconds) || !Number.isFinite(pollSeconds)) return null;
  const settle = Math.min(600, Math.max(1, settleSeconds));
  const poll = pollSeconds <= 0 ? 0 : Math.min(3600, Math.max(1, pollSeconds));
  return { settleMs: settle * 1000, pollMs: poll * 1000 };
}

/**
 * Watches a folder: calls `onChange` when something in it changes, and `onError` if watching stops
 * (the folder was removed, the share went away). Throws where the folder cannot be watched.
 */
export type FolderWatch = (dir: string, onChange: () => void, onError?: () => void) => { close(): void };

const nodeWatch: FolderWatch = (dir, onChange, onError) => {
  const watcher = fs.watch(dir, () => onChange());
  watcher.on('error', () => onError?.());
  return watcher;
};

/**
 * False for a directory entry whose type is known and is not a plain file. A listing from a network
 * drive (NFS, SMB) may say nothing (DT_UNKNOWN): every is... answer is then false, and the entry
 * must still be looked at, not skipped.
 */
export function cannotBeAFile(entry: Pick<fs.Dirent, 'isDirectory' | 'isSymbolicLink' | 'isFIFO' | 'isSocket' | 'isBlockDevice' | 'isCharacterDevice'>): boolean {
  return entry.isDirectory() || entry.isSymbolicLink() || entry.isFIFO() || entry.isSocket() || entry.isBlockDevice() || entry.isCharacterDevice();
}

export interface HotFolderOptions {
  dir: string;
  timing?: HotFolderTiming;
  /** The largest file taken (bytes); bigger ones are set aside. */
  maxFileBytes?: number;
  /** How the folder is watched; tests pass their own. */
  watch?: FolderWatch;
  /** Opens a file in the app (a PDF, scan, drawing or model). */
  open: (filePath: string) => void;
  /** Converts an office file to a PDF; the PDF's path, or null when it could not be converted (the caller says why). */
  convert: (filePath: string) => Promise<string | null>;
}

export class HotFolder {
  private seen = new Map<string, string>();
  private busy = false;
  private again = false;
  private watcher: { close(): void } | null = null;
  private poll: ReturnType<typeof setInterval> | null = null;
  /** The one look waiting for the folder to settle; changes push it back rather than adding more. */
  private settleTimer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private started = false;
  private timing: HotFolderTiming;
  private readonly opts: HotFolderOptions;

  constructor(opts: HotFolderOptions) {
    this.opts = opts;
    this.timing = opts.timing ?? DEFAULT_HOT_FOLDER_TIMING;
  }

  /** Files seen at the last look that have not been taken yet (still being written, or held open). Empty files wait for a change. */
  get waiting(): number {
    return [...this.seen.values()].filter((stamp) => !stamp.startsWith('0:')).length;
  }

  /**
   * Takes one settled file: set aside, or moved to Imported and opened (converted first when it is an
   * office file). Null when it is left for a later look (it changed since it was seen, or is still held open).
   */
  private async take(name: string, stamp: string | undefined): Promise<string[] | null> {
    const source = path.join(this.opts.dir, name);
    // Looked at again just before it is moved: a file that changed since the look is still being written.
    const now = await fsp.lstat(source).catch(() => null);
    if (!now || !now.isFile() || now.isSymbolicLink() || stampOf(now) !== stamp) return null;
    const action = now.size > (this.opts.maxFileBytes ?? MAX_FILE_BYTES) ? 'set-aside' : hotFolderAction(name);
    const target = await realSubfolder(this.opts.dir, action === 'set-aside' ? NOT_IMPORTED : IMPORTED);
    if (!target) throw new Error('its folder is not a plain folder');
    let moved: string;
    try {
      // A name made safe only for what is set aside; an openable file already has a safe name.
      moved = await moveWithoutReplacing(source, target, action === 'set-aside' ? safeFileName(name) : name);
    } catch (error) {
      if (['EBUSY', 'EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) return null; // still held open (Windows): a later look
      throw error;
    }
    this.seen.delete(name);
    if (action === 'open') {
      this.opts.open(moved);
      return [moved];
    }
    if (action === 'convert') {
      const pdf = await this.opts.convert(moved);
      if (pdf) {
        this.opts.open(pdf);
        return [pdf];
      }
    }
    return [];
  }

  /** Looks at the folder once and takes what has settled since the last look. Returns the paths it opened. */
  async scan(): Promise<string[]> {
    if (this.busy) {
      this.again = true;
      return [];
    }
    this.busy = true;
    const opened: string[] = [];
    try {
      // The hot folder itself must be a real folder, not a link to somewhere else.
      const root = await fsp.lstat(this.opts.dir).catch(() => null);
      if (!root || !root.isDirectory() || root.isSymbolicLink()) {
        // Removed, or a share that went away: nothing is waiting any more, so no further looks are armed for it.
        this.seen.clear();
        return opened;
      }
      const entries: HotFolderEntry[] = [];
      let looked = 0;
      const folder = await fsp.opendir(this.opts.dir).catch(() => null);
      for await (const dirent of folder ?? []) {
        if (++looked > MAX_ENTRIES) break;
        // Files only: a link (even to a file), a folder or anything else is left alone. Network drives
        // often give no type in the listing (all the is... answers are false): lstat then decides.
        if (cannotBeAFile(dirent) || !isInside(this.opts.dir, path.join(this.opts.dir, dirent.name), path)) continue;
        const stat = await fsp.lstat(path.join(this.opts.dir, dirent.name)).catch(() => null);
        if (stat && stat.isFile() && !stat.isSymbolicLink()) entries.push({ name: dirent.name, size: stat.size, mtimeMs: stat.mtimeMs, ino: stat.ino, ctimeMs: stat.ctimeMs });
      }
      const { ready, seen } = settledFiles(this.seen, entries);
      this.seen = seen;
      let taken = 0;
      for (const name of ready) {
        if (!this.running && this.started) break;
        if (taken >= MAX_TAKEN_PER_LOOK) break; // the rest are still waiting: the next look takes them
        try {
          const done = await this.take(name, seen.get(name));
          if (done === null) continue;
          taken++;
          opened.push(...done);
        } catch (error) {
          // One file that cannot be taken (in use, no room, a failing handler) does not stop the others.
          console.warn(`hot folder: ${name} not taken:`, (error as Error).message);
        }
      }
    } finally {
      this.busy = false;
    }
    if (this.again) {
      this.again = false;
      opened.push(...(await this.scan()));
    }
    return opened;
  }

  /**
   * Watches the folder. A change arms one look the settle time later (further changes push it
   * back), and while files are still waiting each look arms the next, so a file is taken once two
   * looks the settle time apart find it unchanged. A quiet folder is not looked at. Where the
   * folder cannot be watched, or Preferences ask for it (drives that send no changes), it is also
   * looked at every poll interval.
   */
  start(): void {
    this.running = true;
    this.started = true;
    try {
      this.watcher = (this.opts.watch ?? nodeWatch)(this.opts.dir, () => this.changed(), () => this.watchFailed());
    } catch {
      this.watcher = null;
    }
    this.startPoll();
    void this.look();
  }

  /** New timing from Preferences: applies to the next look. */
  configure(timing: HotFolderTiming): void {
    this.timing = timing;
    if (!this.running) return;
    this.startPoll();
    if (this.settleTimer) this.changed();
  }

  stop(): void {
    this.running = false;
    this.watcher?.close();
    this.watcher = null;
    if (this.poll) clearInterval(this.poll);
    this.poll = null;
    if (this.settleTimer) clearTimeout(this.settleTimer);
    this.settleTimer = null;
  }

  /** Watching stopped (the folder went away or the share dropped): look at the folder on a timer instead. */
  private watchFailed() {
    try {
      this.watcher?.close();
    } catch {
      // already closed
    }
    this.watcher = null;
    if (this.running) this.startPoll();
  }

  private startPoll() {
    if (this.poll) clearInterval(this.poll);
    this.poll = null;
    const every = this.timing.pollMs || (this.watcher ? 0 : this.timing.settleMs);
    if (every > 0) this.poll = setInterval(() => void this.scan(), every);
  }

  /** The folder changed: look once it has been quiet for the settle time. */
  private changed() {
    if (!this.running) return;
    if (this.settleTimer) clearTimeout(this.settleTimer);
    this.settleTimer = setTimeout(() => {
      this.settleTimer = null;
      void this.look();
    }, this.timing.settleMs);
  }

  /** A look; files still waiting get another look the settle time later. */
  private async look() {
    await this.scan();
    if (this.running && this.waiting > 0 && !this.settleTimer) this.changed();
  }
}
