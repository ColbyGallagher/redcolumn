/**
 * File access for backups, on a folder that may be a USB drive or a network share: everything is
 * written under a temporary name, flushed and renamed, and every failure becomes a BackupError.
 */
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { BackupError, type BackupErrorCode } from './backup-error';
import { CHUNK_BYTES, HEADER_BYTES, opener, SALT_BYTES, sealer, TAG_BYTES, type BackupKeys, type FileType } from './backup-format';

/** The file operations used, so that tests can make them fail. */
export type BackupIo = Pick<typeof fs, 'open' | 'rename' | 'mkdir' | 'readdir' | 'lstat' | 'unlink' | 'rmdir' | 'statfs' | 'stat' | 'realpath'>;
export const defaultIo: BackupIo = fs;

/** The same file system, calling `done` after each operation: something that hangs stops the calls. */
export function watchedIo(io: BackupIo, done: () => void): BackupIo {
  const watch =
    <A extends unknown[], R>(action: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      try {
        return await action(...args);
      } finally {
        done();
      }
    };
  const handle = (file: FileHandle) =>
    new Proxy(file, {
      get(target, key) {
        const value: unknown = Reflect.get(target, key);
        return typeof value === 'function' ? watch(value.bind(target)) : value;
      },
    });
  const watched = Object.fromEntries(Object.entries(io).map(([name, action]) => [name, watch(action as () => Promise<unknown>)]));
  const open = async (...args: Parameters<BackupIo['open']>) => handle(await io.open(...args));
  return { ...watched, open: watch(open) } as unknown as BackupIo;
}

export const TEMPORARY = /^\.rcbk-tmp-[0-9a-f]{32}$/;

const CODES: Record<string, BackupErrorCode> = {
  ENOSPC: 'disk_full',
  EDQUOT: 'disk_full',
  EFBIG: 'file_too_large',
  EACCES: 'folder_not_writable',
  EPERM: 'folder_not_writable',
  EROFS: 'folder_not_writable',
  EBUSY: 'file_locked',
  ENOENT: 'folder_unreachable',
  ENOTDIR: 'folder_unreachable',
  ENODEV: 'folder_unreachable',
  ENXIO: 'folder_unreachable',
  ENOTCONN: 'folder_unreachable',
  EHOSTDOWN: 'folder_unreachable',
  EHOSTUNREACH: 'folder_unreachable',
  ENETDOWN: 'folder_unreachable',
  ENETUNREACH: 'folder_unreachable',
  ETIMEDOUT: 'folder_unreachable',
  ECONNRESET: 'folder_unreachable',
};

const errno = (err: unknown) => (err as NodeJS.ErrnoException | null)?.code ?? '';

export function toBackupError(err: unknown): BackupError {
  return err instanceof BackupError ? err : new BackupError(CODES[errno(err)] ?? 'io_error');
}

/** A virus scanner or indexer can hold a file for a moment. */
export async function retrying<T>(action: () => Promise<T>): Promise<T> {
  for (let wait = 50; ; wait *= 2) {
    try {
      return await action();
    } catch (err) {
      if (wait > 1600 || !['EBUSY', 'EPERM', 'EACCES'].includes(errno(err))) throw err;
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
}

/** What is at this path, without following a link; null when nothing is. */
export async function lstatOrNull(io: BackupIo, path: string) {
  try {
    return await io.lstat(path);
  } catch (err) {
    if (errno(err) === 'ENOENT') return null;
    throw toBackupError(err);
  }
}

/** Fills the buffer from this position. False when the file ends first. */
export async function readFull(handle: FileHandle, buffer: Buffer, position: number): Promise<boolean> {
  let done = 0;
  while (done < buffer.length) {
    const { bytesRead } = await handle.read(buffer, done, buffer.length - done, position + done);
    if (bytesRead === 0) return false;
    done += bytesRead;
  }
  return true;
}

async function writeAll(handle: FileHandle, buffer: Buffer) {
  for (let done = 0; done < buffer.length; ) {
    done += (await handle.write(buffer, done, buffer.length - done)).bytesWritten;
  }
}

/**
 * Makes the names in a folder durable. Best effort: not every file system can. Windows flushes a folder
 * only through a handle open for writing, and others refuse one.
 */
export async function flushFolder(io: BackupIo, path: string) {
  const folder = await io.open(path, process.platform === 'win32' ? 'r+' : 'r').catch(() => undefined);
  await folder?.sync().catch(() => undefined);
  await folder?.close().catch(() => undefined);
}

/** Makes one folder inside the backup. Never its parents: a drive that has gone must not be recreated elsewhere. */
export async function ensureFolder(io: BackupIo, path: string) {
  try {
    await io.mkdir(path, { mode: 0o700 });
    await flushFolder(io, dirname(path));
  } catch (err) {
    if (errno(err) !== 'EEXIST') throw toBackupError(err);
  }
  const info = await lstatOrNull(io, path);
  // Gone again at once: the drive, not something in the way.
  if (!info) throw new BackupError('folder_unreachable');
  if (!info.isDirectory()) throw new BackupError('folder_not_ours');
}

/**
 * Writes `name` in `folder`, complete or not at all. `verify` reads the temporary file back; only
 * then does the name appear. `writer` begins the temporary file's name, and says who is writing it: up to
 * 16 hex digits of the 32.
 */
export async function writeNewFile(
  io: BackupIo,
  folder: string,
  name: string,
  write: (handle: FileHandle) => Promise<void>,
  verify?: (path: string) => Promise<void>,
  writer = '',
) {
  const temporary = join(folder, `.rcbk-tmp-${writer}${randomBytes(16 - writer.length / 2).toString('hex')}`);
  let handle: FileHandle | undefined;
  try {
    handle = await io.open(temporary, 'wx', 0o600);
    await write(handle);
    await handle.sync();
    await handle.close();
    handle = undefined;
    await verify?.(temporary);
    const target = join(folder, name);
    await retrying(() => io.rename(temporary, target)).catch(async (err) => {
      // The folder took the temporary file, so what is refused is replacing the file that has this name.
      const held = ['EPERM', 'EACCES'].includes(errno(err)) && (await io.lstat(target).then(() => true, () => false));
      throw held ? new BackupError('file_locked') : err;
    });
  } catch (err) {
    await handle?.close().catch(() => undefined);
    await io.unlink(temporary).catch(() => undefined);
    throw toBackupError(err);
  }
  await flushFolder(io, folder);
}

export const chunkCount = (size: number) => Math.max(1, Math.ceil(size / CHUNK_BYTES));

/**
 * Written bytes between flushes. One flush of a large file, on a slow drive, could else take longer than a
 * call may go without moving (`STALL_MS`, backup-client.ts).
 */
const FLUSH_BYTES = 32 * 1024 * 1024;

export async function writeSealed(
  handle: FileHandle,
  keys: BackupKeys,
  type: FileType,
  name: string,
  size: number,
  /** Fills the buffer with the content at this offset. */
  read: (buffer: Buffer, offset: number) => Promise<void>,
  signal?: AbortSignal,
) {
  const sealed = sealer(keys, type, name, randomBytes(SALT_BYTES));
  await writeAll(handle, sealed.header);
  let unflushed = 0;
  const buffer = Buffer.alloc(Math.min(size, CHUNK_BYTES));
  for (let i = 0; i < chunkCount(size); i++) {
    if (signal?.aborted) throw new BackupError('cancelled');
    const chunk = buffer.subarray(0, Math.min(CHUNK_BYTES, size - i * CHUNK_BYTES));
    await read(chunk, i * CHUNK_BYTES);
    const bytes = sealed.seal(chunk, i, i === chunkCount(size) - 1);
    await writeAll(handle, bytes);
    if ((unflushed += bytes.length) >= FLUSH_BYTES) {
      await handle.sync();
      unflushed = 0;
    }
  }
}

/**
 * The content of a sealed file, one authentic chunk at a time. Its length is checked against
 * `maxBytes` before anything is read, and a link or anything but a file is refused.
 */
export async function* readSealed(
  io: BackupIo,
  keys: BackupKeys,
  type: FileType,
  name: string,
  path: string,
  maxBytes: number,
  signal?: AbortSignal,
): AsyncGenerator<Buffer> {
  const info = await lstatOrNull(io, path);
  if (!info) throw new BackupError('missing');
  const body = info.size - HEADER_BYTES;
  const stored = CHUNK_BYTES + TAG_BYTES;
  const count = Math.ceil(body / stored);
  const lastLength = body - (count - 1) * stored;
  const content = body - count * TAG_BYTES;
  if (!info.isFile() || body < TAG_BYTES || lastLength < TAG_BYTES || (lastLength === TAG_BYTES && count > 1) || content > maxBytes) {
    throw new BackupError('damaged');
  }
  let handle: FileHandle | undefined;
  try {
    handle = await retrying(() => io.open(path, 'r'));
    const header = Buffer.alloc(HEADER_BYTES);
    if (!(await readFull(handle, header, 0))) throw new BackupError('damaged');
    const open = opener(keys, type, name, header);
    const buffer = Buffer.alloc(Math.min(body, stored));
    for (let i = 0; i < count; i++) {
      if (signal?.aborted) throw new BackupError('cancelled');
      const chunk = buffer.subarray(0, i === count - 1 ? lastLength : stored);
      if (!(await readFull(handle, chunk, HEADER_BYTES + i * stored))) throw new BackupError('damaged');
      yield open(chunk, i, i === count - 1);
    }
  } catch (err) {
    throw toBackupError(err);
  } finally {
    await handle?.close().catch(() => undefined);
  }
}
