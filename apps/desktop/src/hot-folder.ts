import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { isOfficeFile } from './office';
import { pdfArguments } from './pdf-args';

/**
 * A hot folder: files saved or dropped into it open in redcolumn. It is how any program that can
 * print to a PDF file (Windows' "Microsoft Print to PDF", a CAD plotter's PDF driver, a scanner's
 * scan-to-folder) feeds the app. A file is taken once it has stopped growing: two looks in a row
 * see the same size and time. It is then moved into the Imported folder inside the hot folder and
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

export interface HotFolderOptions {
  dir: string;
  /** Opens a file in the app (a PDF, scan, drawing or model). */
  open: (filePath: string) => void;
  /** Converts an office file to a PDF; the PDF's path, or null when it could not be converted (the caller says why). */
  convert: (filePath: string) => Promise<string | null>;
}

export class HotFolder {
  private seen = new Map<string, string>();
  private busy = false;
  private again = false;
  private watcher: fs.FSWatcher | null = null;
  private poll: ReturnType<typeof setInterval> | null = null;
  private readonly opts: HotFolderOptions;

  constructor(opts: HotFolderOptions) {
    this.opts = opts;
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
   * Watches the folder: a look whenever it changes, and one every `everyMs` besides, because a file
   * counts as settled only when a later look finds it unchanged (and some network drives send no events).
   */
  start(everyMs = 2000): void {
    try {
      this.watcher = fs.watch(this.opts.dir, () => void this.scan());
      this.watcher.on('error', () => undefined);
    } catch {
      this.watcher = null;
    }
    this.poll = setInterval(() => void this.scan(), everyMs);
    void this.scan();
  }

  stop(): void {
    this.watcher?.close();
    this.watcher = null;
    if (this.poll) clearInterval(this.poll);
    this.poll = null;
  }
}
