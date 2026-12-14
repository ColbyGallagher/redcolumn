import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { isOfficeFile } from './office';
import { pdfArguments } from './pdf-args';

/**
 * A hot folder: files saved or dropped into it open in redcolumn. It is how any program that can
 * print to a PDF file (Windows' "Microsoft Print to PDF", a CAD plotter's PDF driver, a scanner's
 * scan-to-folder) feeds the app. A file is taken once it has stopped growing: two looks in a row,
 * the settle time apart, see the same size and time. It is then moved into the Imported folder inside the hot folder and
 * opened from there; a Word, Excel or PowerPoint file is first converted to a PDF beside it.
 * Anything the app cannot open goes to "Not imported", so the hot folder empties either way.
 */

export const IMPORTED = 'Imported';
export const NOT_IMPORTED = 'Not imported';

export interface HotFolderEntry {
  name: string;
  size: number;
  mtimeMs: number;
}

/** What happens to a file: opened, converted then opened, set aside, or left alone (being written, hidden, ours). */
export function hotFolderAction(name: string): 'open' | 'convert' | 'set-aside' | 'ignore' {
  if (name === IMPORTED || name === NOT_IMPORTED) return 'ignore';
  // Hidden files, Office's lock files, and the partial files browsers and copy tools write first.
  if (name.startsWith('.') || name.startsWith('~$') || /\.(crdownload|part|partial|download|tmp)$/i.test(name)) return 'ignore';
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
    const stamp = `${e.size}:${e.mtimeMs}`;
    seen.set(e.name, stamp);
    if (e.size > 0 && previous.get(e.name) === stamp) ready.push(e.name);
  }
  return { ready: ready.sort(), seen };
}

/** `name` in `dir`, or "name (2).ext", "name (3).ext" ... when that is taken. */
export function freeName(dir: string, name: string, exists: (p: string) => boolean = fs.existsSync): string {
  const ext = path.extname(name);
  const base = name.slice(0, name.length - ext.length);
  let candidate = path.join(dir, name);
  for (let n = 2; exists(candidate); n++) candidate = path.join(dir, `${base} (${n})${ext}`);
  return candidate;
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

/** Watches a folder: calls `onChange` when something in it changes. Throws where the folder cannot be watched. */
export type FolderWatch = (dir: string, onChange: () => void) => { close(): void };

const nodeWatch: FolderWatch = (dir, onChange) => {
  const watcher = fs.watch(dir, () => onChange());
  watcher.on('error', () => undefined);
  return watcher;
};

export interface HotFolderOptions {
  dir: string;
  timing?: HotFolderTiming;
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

  /** Looks at the folder once and takes what has settled since the last look. Returns the paths it opened. */
  async scan(): Promise<string[]> {
    if (this.busy) {
      this.again = true;
      return [];
    }
    this.busy = true;
    const opened: string[] = [];
    try {
      const entries: HotFolderEntry[] = [];
      for (const dirent of await fsp.readdir(this.opts.dir, { withFileTypes: true }).catch(() => [])) {
        if (!dirent.isFile()) continue;
        const stat = await fsp.stat(path.join(this.opts.dir, dirent.name)).catch(() => null);
        if (stat) entries.push({ name: dirent.name, size: stat.size, mtimeMs: stat.mtimeMs });
      }
      const { ready, seen } = settledFiles(this.seen, entries);
      this.seen = seen;
      for (const name of ready) {
        const action = hotFolderAction(name);
        const target = path.join(this.opts.dir, action === 'set-aside' ? NOT_IMPORTED : IMPORTED);
        await fsp.mkdir(target, { recursive: true });
        const moved = freeName(target, name);
        try {
          await fsp.rename(path.join(this.opts.dir, name), moved);
        } catch {
          // Still held open by the program writing it (Windows): taken on a later look.
          continue;
        }
        this.seen.delete(name);
        if (action === 'open') {
          this.opts.open(moved);
          opened.push(moved);
        } else if (action === 'convert') {
          const pdf = await this.opts.convert(moved);
          if (pdf) {
            this.opts.open(pdf);
            opened.push(pdf);
          }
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
    try {
      this.watcher = (this.opts.watch ?? nodeWatch)(this.opts.dir, () => this.changed());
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
