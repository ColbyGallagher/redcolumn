/*
 * Exports the PDFs of several documents, one after another so that only one is held in memory. One
 * that fails is noted and the rest go on.
 */
import { msg } from '@nb/i18n';

export interface ExportItem<T> {
  id: string;
  /** What the list calls it, until the file made has a name of its own. */
  name: string;
  target: T;
}

export interface ExportResult {
  id: string;
  name: string;
  /** `sent`: handed to the browser to download, which does not say whether it was saved. */
  state: 'waiting' | 'exporting' | 'done' | 'sent' | 'failed' | 'cancelled';
  error?: string;
}

export interface ExportRun<T> {
  make(target: T): Promise<{ bytes: Uint8Array; filename: string }>;
  /** Saves a file, and says under what name, which may differ so as not to replace another. */
  save(filename: string, bytes: Uint8Array): Promise<string>;
  /** `save` only hands the file over, and cannot tell whether it was saved. */
  sends?: boolean;
  describe(err: unknown): string;
  onChange(results: ExportResult[]): void;
  signal?: AbortSignal;
}

export async function exportMany<T>(items: readonly ExportItem<T>[], run: ExportRun<T>): Promise<ExportResult[]> {
  const results: ExportResult[] = items.map(({ id, name }) => ({ id, name, state: 'waiting' }));
  const set = (at: number, change: Partial<ExportResult>) => {
    results[at] = { ...results[at]!, ...change };
    run.onChange([...results]);
  };
  run.onChange([...results]);
  for (const [at, item] of items.entries()) {
    if (run.signal?.aborted) {
      set(at, { state: 'cancelled' });
      continue;
    }
    set(at, { state: 'exporting' });
    try {
      const file = await run.make(item.target);
      // Cancelled while it was made: nothing is saved.
      if (run.signal?.aborted) set(at, { state: 'cancelled' });
      else set(at, { name: await run.save(file.filename, file.bytes), state: run.sends ? 'sent' : 'done' });
    } catch (err) {
      // What was given up on because it was cancelled has not failed.
      set(at, run.signal?.aborted ? { state: 'cancelled' } : { state: 'failed', error: run.describe(err) });
    }
  }
  return results;
}

/** How many names are tried for one file before it is given up on. */
const NAMES_TRIED = 1000;

/** `name`, or with a number before its extension where it is taken. Names are compared as Windows and macOS do. */
export async function freeName(name: string, taken: (candidate: string) => Promise<boolean> | boolean, signal?: AbortSignal): Promise<string> {
  const dot = name.lastIndexOf('.');
  const [stem, extension] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
  for (let n = 1; n <= NAMES_TRIED; n++) {
    signal?.throwIfAborted();
    const candidate = n === 1 ? name : `${stem} (${n})${extension}`;
    if (!(await taken(candidate))) return candidate;
  }
  throw new Error(msg('Every name tried for this file is already taken.'));
}

/** The part of a folder picked with `showDirectoryPicker` that is used here. */
export interface Folder {
  getFileHandle(
    name: string,
    options?: { create?: boolean },
  ): Promise<{ createWritable(): Promise<{ write(data: BlobPart): Promise<void>; close(): Promise<void> }> }>;
}

/** What came of asking for a folder to export into. */
export type FolderChoice =
  | { kind: 'folder'; folder: Folder }
  /** There is no folder picker here: the files are downloaded instead. */
  | { kind: 'downloads' }
  /** The person closed the picker. */
  | { kind: 'dismissed' }
  /** A picker was asked for and has not answered: it is open, or it never will. */
  | { kind: 'waiting' }
  /** The folder, or the picker itself, was refused. */
  | { kind: 'refused' };

export type PickFolder = (options: { id: string; mode: 'readwrite' }) => Promise<Folder>;

export function createFolderAsker(): (pick: PickFolder | undefined) => Promise<FolderChoice> {
  let open = false;
  return async (pick) => {
    if (typeof pick !== 'function') return { kind: 'downloads' };
    if (open) return { kind: 'waiting' };
    open = true;
    try {
      return { kind: 'folder', folder: await pick({ id: 'documents-export', mode: 'readwrite' }) };
    } catch (err) {
      const { name, message } = err as { name?: string; message?: string };
      if (name === 'AbortError') return { kind: 'dismissed' };
      // Chromium's answer while another of the page's pickers has not been answered.
      return { kind: name === 'NotAllowedError' && /already active/i.test(message ?? '') ? 'waiting' : 'refused' };
    } finally {
      open = false;
    }
  };
}

/** One for the page: a picker outlasts the panel that asked for it. */
export const askFolder = createFolderAsker();

/** Saves into a folder, never over a file that is there. */
export function saveToFolder(folder: Folder, signal?: AbortSignal): ExportRun<unknown>['save'] {
  return async (filename, bytes) => {
    const name = await freeName(filename, async (candidate) => {
      try {
        await folder.getFileHandle(candidate);
        return true;
      } catch (err) {
        const why = (err as { name?: string }).name;
        if (why === 'NotFoundError') return false;
        // A folder of that name is as taken as a file.
        if (why === 'TypeMismatchError') return true;
        // Refused, read-only, or a name the folder will not have: no other number would help.
        throw err;
      }
    }, signal);
    signal?.throwIfAborted();
    const writable = await (await folder.getFileHandle(name, { create: true })).createWritable();
    await writable.write(bytes as BlobPart);
    await writable.close();
    return name;
  };
}
