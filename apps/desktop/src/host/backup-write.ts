/**
 * Makes one encrypted backup of a server backup folder. Objects already there are not written
 * again, and the snapshot is written last, so a backup that was cut off does not exist.
 */
import { createHash, randomBytes, type Hash } from 'node:crypto';
import type { FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { BackupError } from './backup-error';
import { CHUNK_BYTES, sealedSize } from './backup-format';
import { ensureFolder, lstatOrNull, readFull, readSealed, retrying, toBackupError, writeNewFile, writeSealed, type BackupIo } from './backup-io';
import {
  LOST_VERSION, withLeftOut, type LeftOutReason,
  BLOBS, limitUsed, MANIFEST_FILE, MANIFEST_MAX_BYTES, manifestFiles, PART_BYTES, SNAPSHOT_MAX_BYTES, stamp,
  type BackupKind, type ManifestFile, type Part, type Snapshot,
} from './backup-manifest';
import { objectFolder, OBJECTS, repairRepoFile, SNAPSHOTS, withRepoLock, type BackupRepo } from './backup-repo';

export interface WriteOptions {
  /** A folder `runBackup` wrote. */
  source: string;
  /** Where the blobs are, if not copied into `source`. */
  blobsDir?: string;
  /** What the host needs to restore itself, such as its keys. */
  settings: Record<string, string>;
  kind: BackupKind;
  now?: () => Date;
  signal?: AbortSignal;
  /** Objects a check found damaged. Each is read first, and written again only if it still is. */
  rewrite?: ReadonlySet<string>;
  /**
   * Files, by SHA-256, whose content is not read from the source: these parts, already in the repository,
   * hold it. The caller has just read them in full.
   */
  stored?: ReadonlyMap<string, readonly Part[]>;
  /** Files, by SHA-256, that the backup is made without, and names, with why. */
  leftOut?: ReadonlyMap<string, LeftOutReason>;
  /**
   * Awaited with the backup's name before its snapshot is written. The host saves it as pending, and at its
   * next start adds it to `known` if the file is there: a crash cannot then leave a backup it does not know.
   * A rejection fails the backup.
   */
  beforeSnapshot?: (name: string) => Promise<void>;
  partBytes?: number;
  snapshotMaxBytes?: number;
  /** Told how many of the new objects are written. */
  onProgress?: (done: number, total: number) => void;
}

export interface WriteResult {
  name: string;
  written: number;
  reused: number;
  bytesWritten: number;
  /** Those of `rewrite` written again, found good, or no longer there: the host can forget them. */
  rewritten: string[];
  /** How near this backup is to the limits, from 0 to 1. The app should warn well before 1. */
  limitUsed: number;
}

interface PlannedPart extends Part {
  /** Every file the manifest lists with this content: the part is read from one that still has it. */
  paths: string[];
  offset: number;
}

/** Does this with the first of the files that turns out to be what the manifest says. */
async function fromAny<T>(paths: string[], action: (path: string) => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await action(paths[i]!);
    } catch (err) {
      if (i === paths.length - 1 || !(err instanceof BackupError && err.code === 'source_invalid')) throw err;
    }
  }
}

/** Reads what is being backed up. Anything wrong with it is one error, not a fault of the backup folder. */
async function withSource<T>(io: BackupIo, path: string, size: number, action: (handle: FileHandle) => Promise<T>): Promise<T> {
  let handle: FileHandle | undefined;
  try {
    const info = await io.lstat(path);
    if (!info.isFile() || info.size !== size) throw new BackupError('source_invalid');
    handle = await io.open(path, 'r');
    return await action(handle);
  } catch (err) {
    throw err instanceof BackupError ? err : new BackupError('source_invalid');
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function readSource(handle: FileHandle, buffer: Buffer, position: number, ...hashes: Hash[]) {
  const whole = await readFull(handle, buffer, position).catch(() => false);
  if (!whole) throw new BackupError('source_invalid');
  for (const hash of hashes) hash.update(buffer);
}

/** The objects a file is stored as, read from `path`. A file of one part is named from the manifest without reading it. */
async function planParts(repo: BackupRepo, path: string, file: ManifestFile, partBytes: number): Promise<PlannedPart[]> {
  return withSource(repo.io, path, file.sizeBytes, async (handle) => {
    if (file.sizeBytes <= partBytes) {
      return [{ paths: [path], offset: 0, size: file.sizeBytes, object: repo.keys.objectName(Buffer.from(file.sha256, 'hex')) }];
    }
    const whole = createHash('sha256');
    const parts: PlannedPart[] = [];
    const buffer = Buffer.alloc(CHUNK_BYTES);
    for (let offset = 0; offset < file.sizeBytes; offset += partBytes) {
      const size = Math.min(partBytes, file.sizeBytes - offset);
      const hash = createHash('sha256');
      for (let at = 0; at < size; at += buffer.length) {
        await readSource(handle, buffer.subarray(0, Math.min(buffer.length, size - at)), offset + at, hash, whole);
      }
      parts.push({ paths: [path], offset, size, object: repo.keys.objectName(hash.digest()) });
    }
    if (whole.digest('hex') !== file.sha256) throw new BackupError('source_invalid');
    return parts;
  });
}

async function alreadyStored(repo: BackupRepo, part: Part): Promise<boolean> {
  const info = await lstatOrNull(repo.io, join(objectFolder(repo, part.object), part.object));
  if (!info) return false;
  if (!info.isFile()) throw new BackupError('folder_not_ours');
  return info.size === sealedSize(part.size);
}

/** Decrypts what was just written and checks that it is the content its name says. */
async function checkObject(repo: BackupRepo, path: string, part: Part, signal?: AbortSignal) {
  const hash = createHash('sha256');
  for await (const chunk of readSealed(repo.io, repo.keys, 'object', part.object, path, part.size, signal)) hash.update(chunk);
  if (repo.keys.objectName(hash.digest()) !== part.object) throw new BackupError('damaged');
}

/** Whether a stored object reads back now as the content its name says. */
async function isGood(repo: BackupRepo, part: Part, signal?: AbortSignal): Promise<boolean> {
  try {
    await checkObject(repo, join(objectFolder(repo, part.object), part.object), part, signal);
    return true;
  } catch (err) {
    if (toBackupError(err).code === 'cancelled') throw err;
    return false;
  }
}

async function writeObject(repo: BackupRepo, part: PlannedPart, fileSize: number, signal?: AbortSignal) {
  await ensureFolder(repo.io, join(repo.dir, OBJECTS));
  const folder = objectFolder(repo, part.object);
  await ensureFolder(repo.io, folder);
  await fromAny(part.paths, (from) =>
    writeNewFile(
      repo.io,
      folder,
      part.object,
      (handle) =>
        withSource(repo.io, from, fileSize, async (source) => {
          const hash = createHash('sha256');
          // A failure to write keeps its own code: withSource would blame the source for it.
          await writeSealed(handle, repo.keys, 'object', part.object, part.size, (buffer, at) => readSource(source, buffer, part.offset + at, hash), signal)
            .catch((err) => Promise.reject(toBackupError(err)));
          if (repo.keys.objectName(hash.digest()) !== part.object) throw new BackupError('source_invalid');
        }),
      (path) => checkObject(repo, path, part, signal),
      repo.writer,
    ),
  );
}

/** Each object is flushed, which one at a time is slow for many small files. */
const WRITES_AT_ONCE = 4;

async function writeObjects(
  repo: BackupRepo,
  parts: (PlannedPart & { fileSize: number })[],
  signal?: AbortSignal,
  onProgress?: WriteOptions['onProgress'],
) {
  let next = 0;
  let done = 0;
  onProgress?.(0, parts.length);
  let failure: unknown;
  const worker = async () => {
    while (next < parts.length && failure === undefined) {
      const part = parts[next++]!;
      await writeObject(repo, part, part.fileSize, signal).then(
        () => onProgress?.(++done, parts.length),
        (err) => (failure ??= err),
      );
    }
  };
  // All have ended before this returns or throws: none goes on writing after the lock is given up.
  await Promise.all(Array.from({ length: WRITES_AT_ONCE }, worker));
  if (failure !== undefined) throw failure;
}

/** Checked before anything is written. Some shares report nothing, and then writing finds out. */
async function checkSpace(repo: BackupRepo, needed: number) {
  const space = await repo.io.statfs(repo.dir).catch(() => null);
  if (space && space.blocks > 0 && space.bavail * space.bsize < needed) throw new BackupError('disk_full');
}

async function readManifest(io: BackupIo, source: string): Promise<string> {
  const path = join(source, MANIFEST_FILE);
  const info = await io.lstat(path).catch(() => Promise.reject(new BackupError('source_invalid')));
  if (info.size > MANIFEST_MAX_BYTES) throw new BackupError('too_large');
  return withSource(io, path, info.size, async (handle) => {
    const bytes = Buffer.alloc(info.size);
    await readSource(handle, bytes, 0);
    return bytes.toString('utf8');
  });
}

export function writeBackup(repo: BackupRepo, options: WriteOptions): Promise<WriteResult> {
  return withRepoLock(repo, async () => {
    const { source, settings, kind, signal, rewrite, partBytes = PART_BYTES, snapshotMaxBytes = SNAPSHOT_MAX_BYTES } = options;
    const blobsDir = options.blobsDir ?? join(source, BLOBS);
    // Fails here, before reading anything large, if the folder is gone or is not this workspace's.
    await repairRepoFile(repo);

    let manifest = await readManifest(repo.io, source);
    const leftOut = options.leftOut?.size ? options.leftOut : null;
    if (leftOut) {
      // Checked first as it is: what is rewritten is what was read.
      manifestFiles(manifest);
      manifest = withLeftOut(manifest, leftOut);
    }
    const parts: Record<string, Part[]> = {};
    const wanted = new Map<string, PlannedPart & { fileSize: number }>();
    const files = manifestFiles(manifest);
    const held: Part[] = [];
    // The same content can be listed more than once, and one of those files may have gone bad.
    const listed = new Map<string, { file: ManifestFile; paths: string[] }>();
    for (const file of files) {
      const path = file.path.startsWith(`${BLOBS}/`)
        ? join(blobsDir, ...file.path.split('/').slice(1))
        : join(source, file.path);
      const same = listed.get(file.sha256);
      if (same) same.paths.push(path);
      else listed.set(file.sha256, { file, paths: [path] });
    }
    for (const { file, paths } of listed.values()) {
      const kept = options.stored?.get(file.sha256);
      if (kept) {
        parts[file.sha256] = [...kept];
        held.push(...kept);
        continue;
      }
      const planned = await fromAny(paths, (path) => planParts(repo, path, file, partBytes));
      parts[file.sha256] = planned.map(({ object, size }) => ({ object, size }));
      for (const part of planned) wanted.set(part.object, { ...part, paths, fileSize: file.sizeBytes });
      if (signal?.aborted) throw new BackupError('cancelled');
    }

    const missing = [];
    const cleared: string[] = [];
    for (const part of wanted.values()) {
      if (!(await alreadyStored(repo, part))) missing.push(part);
      // A file locked for a moment looks damaged to a check, and may not let itself be replaced.
      else if (rewrite?.has(part.object)) {
        if (await isGood(repo, part, signal)) cleared.push(part.object);
        else missing.push(part);
      }
    }
    // Those this backup does not need would otherwise stay on the host's list for good.
    for (const object of rewrite ?? []) {
      if (wanted.has(object)) continue;
      const there = await lstatOrNull(repo.io, join(objectFolder(repo, object), object));
      // One that has gone may still be needed by an earlier backup, which the host finds out.
      if (there && (await isGood(repo, { object, size: PART_BYTES }, signal))) cleared.push(object);
    }

    const now = options.now?.() ?? new Date();
    now.setUTCMilliseconds(0);
    const snapshot: Snapshot = { version: leftOut ? LOST_VERSION : 1, createdAt: now.toISOString(), kind, manifest, parts, settings };
    const content = Buffer.from(JSON.stringify(snapshot));
    if (content.length > snapshotMaxBytes) throw new BackupError('too_large');
    const bytesWritten = missing.reduce((sum, part) => sum + sealedSize(part.size), sealedSize(content.length));
    await checkSpace(repo, bytesWritten);

    await writeObjects(repo, missing, signal, options.onProgress);

    const name = `${stamp(now)}-${randomBytes(8).toString('hex')}`;
    const folder = join(repo.dir, SNAPSHOTS);
    await ensureFolder(repo.io, folder);
    await options.beforeSnapshot?.(name);
    await writeNewFile(
      repo.io,
      folder,
      name,
      (handle) =>
        writeSealed(handle, repo.keys, 'snapshot', name, content.length, async (buffer, at) => {
          content.copy(buffer, 0, at);
        }, signal),
      async (path) => {
        // Every chunk must authenticate, which only what was sealed here does.
        for await (const _ of readSealed(repo.io, repo.keys, 'snapshot', name, path, content.length));
      },
      repo.writer,
    );
    // Another writer, or someone tidying the drive, may have taken an object away meanwhile.
    try {
      for (const part of [...wanted.values(), ...held]) {
        if (!(await alreadyStored(repo, part))) throw new BackupError('missing');
      }
    } catch (err) {
      await retrying(() => repo.io.unlink(join(folder, name))).catch(() => undefined);
      throw toBackupError(err);
    }
    return {
      name,
      written: missing.length,
      reused: wanted.size - missing.length,
      bytesWritten,
      rewritten: [...cleared, ...missing.flatMap((part) => (rewrite?.has(part.object) ? [part.object] : []))],
      limitUsed: limitUsed(Buffer.byteLength(manifest), files.length, content.length),
    };
  });
}
