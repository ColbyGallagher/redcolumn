import fs from 'node:fs';
import fsp from 'node:fs/promises';

/**
 * Opening a file that someone else can change meanwhile, without being led through a link.
 *
 * Where the system has O_NOFOLLOW (Linux, macOS) opening a link fails. Windows has no such flag
 * (`fs.constants.O_NOFOLLOW` is undefined there), so a link swapped in after the file was looked at
 * would be followed. There the file is looked at (lstat) before and after it is opened, and the
 * open handle must be the very file seen both times (same device and file number), not a link.
 */

/** True when two looks (lstat or fstat, with `{ bigint: true }`) are of the same file. */
export function sameFile(a: fs.BigIntStats, b: fs.BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function refused(what: string): NodeJS.ErrnoException {
  const error: NodeJS.ErrnoException = new Error(what);
  error.code = 'ELOOP';
  return error;
}

export interface PlainFile {
  handle: fsp.FileHandle;
  /** What the open handle is: a plain file, at the time it was opened. */
  stat: fs.BigIntStats;
}

/**
 * Opens `file` for reading, which must be a plain file reached without a link. The caller closes the handle.
 * `noFollow` says whether the system can refuse links itself (O_NOFOLLOW); tests pass false to try the checks used where it cannot.
 */
export async function openPlainFile(file: string, noFollowWanted: boolean = true): Promise<PlainFile> {
  // Where the system cannot refuse links itself (Windows), the lstat checks below stand in for it.
  const noFollow = noFollowWanted && fs.constants.O_NOFOLLOW !== undefined;
  const before = noFollow ? null : await fsp.lstat(file, { bigint: true });
  if (before && (before.isSymbolicLink() || !before.isFile())) throw refused('a link, not a file');
  const handle = await fsp.open(file, fs.constants.O_RDONLY | (noFollow ? (fs.constants.O_NOFOLLOW ?? 0) : 0));
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile()) throw refused('not a file');
    if (before) {
      // The name must still lead to the file that was opened, and have led to it before: no link was swapped in between.
      const after = await fsp.lstat(file, { bigint: true });
      if (after.isSymbolicLink() || !sameFile(before, stat) || !sameFile(after, stat)) throw refused('the file changed while it was opened');
    }
    return { handle, stat };
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}
