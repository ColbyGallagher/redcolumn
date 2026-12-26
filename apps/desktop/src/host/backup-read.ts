/**
 * Lists, checks and restores backups. The folder is untrusted: nothing is used before it has been
 * authenticated, sizes are checked before reading, and a restore writes only inside a new folder.
 *
 * None of this, nor writing, cleaning up or checking a share, may run in Electron's main process: reading
 * one large snapshot blocks its thread for seconds and takes hundreds of MB. Use a utility process.
 */
import { createHash, type Hash } from 'node:crypto';
import type { FileHandle } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { BackupError, type BackupErrorCode } from './backup-error';
import { sealedSize } from './backup-format';
import { lstatOrNull, readSealed, toBackupError } from './backup-io';
import {
  leftOutCounts,
  LOST_VERSION,
  BACKUP_KINDS, isSnapshotName, MANIFEST_FILE, manifestFiles, PART_BYTES, partsOf, SNAPSHOT_MAX_BYTES, SNAPSHOT_NAME, snapshotTime,
  type ManifestFile, type Part, type Snapshot,
} from './backup-manifest';
import { checkRepo, objectFolder, SNAPSHOTS, type BackupRepo } from './backup-repo';

/** Everything in the snapshots folder, ours or not. */
export async function snapshotEntries(repo: BackupRepo): Promise<string[]> {
  // A drive that has gone must not look like a folder with no backups.
  await checkRepo(repo);
  try {
    return await repo.io.readdir(join(repo.dir, SNAPSHOTS));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw toBackupError(err);
    await checkRepo(repo);
    return [];
  }
}

function parseSnapshot(name: string, text: string): { snapshot: Snapshot; files: ManifestFile[] } {
  let raw: Partial<Snapshot> & { version?: unknown };
  let files: ManifestFile[];
  try {
    raw = JSON.parse(text) ?? {};
    if (typeof raw.version === 'number' && raw.version > LOST_VERSION) throw new BackupError('newer_version');
    files = manifestFiles(raw.manifest!);
  } catch (err) {
    throw new BackupError(err instanceof BackupError && err.code === 'newer_version' ? 'newer_version' : 'damaged');
  }
  const { version, createdAt, kind, parts, settings } = raw;
  const isRecord = (value: unknown) => typeof value === 'object' && value !== null && !Array.isArray(value);
  if (
    // The snapshot and its manifest say the same, so that neither lists lost files alone.
    version !== (JSON.parse(raw.manifest!) as { version: number }).version ||
    createdAt !== snapshotTime(name).toISOString() ||
    !BACKUP_KINDS.includes(kind!) ||
    !isRecord(parts) ||
    !isRecord(settings) ||
    !Object.values(settings!).every((value) => typeof value === 'string')
  ) {
    throw new BackupError('damaged');
  }
  for (const file of files) {
    const list: unknown = Object.hasOwn(parts!, file.sha256) ? parts![file.sha256] : null;
    if (!Array.isArray(list) || list.length === 0) throw new BackupError('damaged');
    let total = 0;
    for (const part of list as Partial<Part>[]) {
      // The name becomes a path: only hex can be one.
      if (typeof part?.object !== 'string' || !/^[0-9a-f]{64}$/.test(part.object)) throw new BackupError('damaged');
      if (!Number.isSafeInteger(part.size) || part.size! > PART_BYTES || part.size! < (file.sizeBytes ? 1 : 0)) {
        throw new BackupError('damaged');
      }
      total += part.size!;
    }
    if (total !== file.sizeBytes) throw new BackupError('damaged');
  }
  return { snapshot: raw as Snapshot, files };
}

/**
 * A snapshot's text, decrypted into one buffer of about its size: collecting the chunks and joining them
 * would hold it twice. The buffer is let go of on return.
 */
async function snapshotText(repo: BackupRepo, name: string, signal?: AbortSignal): Promise<string> {
  const path = join(repo.dir, SNAPSHOTS, name);
  // The file is a little longer than its content. readSealed refuses one that is too long, or not there.
  const stored = (await lstatOrNull(repo.io, path))?.size ?? 0;
  const buffer = Buffer.allocUnsafe(Math.min(stored, SNAPSHOT_MAX_BYTES));
  let length = 0;
  for await (const chunk of readSealed(repo.io, repo.keys, 'snapshot', name, path, SNAPSHOT_MAX_BYTES, signal)) {
    if (length + chunk.length > buffer.length) throw new BackupError('damaged');
    length += chunk.copy(buffer, length);
  }
  return buffer.toString('utf8', 0, length);
}

export async function readSnapshot(repo: BackupRepo, name: string, signal?: AbortSignal) {
  if (!isSnapshotName(name)) throw new BackupError('missing');
  return parseSnapshot(name, await snapshotText(repo, name, signal));
}

/**
 * Whether every object is there with the right length. Their content is not read. `seen` remembers what
 * was found, so that backups sharing objects look for each once.
 */
export async function hasAllObjects(repo: BackupRepo, snapshot: Snapshot, seen = new Map<string, number>()): Promise<boolean> {
  for (const part of partsOf(snapshot)) {
    let size = seen.get(part.object);
    if (size === undefined) {
      const info = await lstatOrNull(repo.io, join(objectFolder(repo, part.object), part.object));
      size = info?.isFile() ? info.size : -1;
      seen.set(part.object, size);
    }
    if (size !== sealedSize(part.size)) return false;
  }
  return true;
}

/** Why one file of the folder could not be used. Throws if it is the folder that cannot be. */
export async function fileProblem(repo: BackupRepo, err: unknown): Promise<BackupErrorCode> {
  const { code } = toBackupError(err);
  if (code === 'cancelled') throw new BackupError(code);
  await checkRepo(repo);
  return code;
}

export interface BackupInfo {
  name: string;
  /** Null for a name whose time does not exist: not a file of ours. */
  createdAt: string | null;
  kind: Snapshot['kind'] | null;
  /** 'ok', or why it cannot be restored. 'ok' does not mean the content has been read: verify does that. */
  status: 'ok' | 'incomplete' | BackupErrorCode;
  /** Files it was made without, which a restore cannot bring back. Absent when it has them all. */
  missingFiles?: number;
  unreadableFiles?: number;
}

/** Its own function, so that nothing of one snapshot is held while the next is read. */
async function statusOf(
  repo: BackupRepo,
  name: string,
  seen: Map<string, number>,
  damaged: ReadonlySet<string>,
): Promise<Omit<BackupInfo, 'name' | 'createdAt'>> {
  try {
    const { snapshot } = await readSnapshot(repo, name);
    let bad = false;
    for (const { object } of partsOf(snapshot)) bad ||= damaged.has(object);
    const status = !bad && (await hasAllObjects(repo, snapshot, seen)) ? 'ok' : 'incomplete';
    return { kind: snapshot.kind, status, ...leftOutCounts(snapshot.manifest) };
  } catch (err) {
    return { kind: null, status: await fileProblem(repo, err) };
  }
}

/** Newest first. One that needs an object in `damaged`, found bad by a check, is `incomplete`. */
export async function listBackups(repo: BackupRepo, damaged: ReadonlySet<string> = new Set()): Promise<BackupInfo[]> {
  const entries = (await snapshotEntries(repo)).filter((name) => SNAPSHOT_NAME.test(name)).sort().reverse();
  const list: BackupInfo[] = [];
  const seen = new Map<string, number>();
  for (const name of entries.filter(isSnapshotName)) {
    list.push({ name, createdAt: snapshotTime(name).toISOString(), ...(await statusOf(repo, name, seen, damaged)) });
  }
  for (const name of entries.filter((n) => !isSnapshotName(n))) {
    list.push({ name, createdAt: null, kind: null, status: 'folder_not_ours' });
  }
  return list;
}

/** Decrypts one file from its objects, checking each object's name and the file's own hash. */
export async function readFileParts(
  repo: BackupRepo,
  file: ManifestFile,
  parts: Part[],
  sink: (chunk: Buffer) => Promise<unknown>,
  signal?: AbortSignal,
  onFailed?: (object: string) => void,
) {
  const whole = createHash('sha256');
  for (const part of parts) {
    const hash = createHash('sha256');
    let length = 0;
    const take = async (chunk: Buffer, ...hashes: Hash[]) => {
      for (const h of hashes) h.update(chunk);
      length += chunk.length;
      await sink(chunk);
    };
    try {
      const path = join(objectFolder(repo, part.object), part.object);
      for await (const chunk of readSealed(repo.io, repo.keys, 'object', part.object, path, part.size, signal)) {
        await take(chunk, hash, whole);
      }
      if (length !== part.size || repo.keys.objectName(hash.digest()) !== part.object) throw new BackupError('damaged');
    } catch (err) {
      onFailed?.(part.object);
      throw err;
    }
  }
  if (whole.digest('hex') !== file.sha256) throw new BackupError('damaged');
}

export interface VerifyResult {
  backups: { name: string; problem: BackupErrorCode | null }[];
  /** Objects that are there but wrong or unreadable: pass them to the next backup as `rewrite`. */
  damaged: string[];
  /** Objects that are not there. The next backup writes those it still has the content of. */
  missing: string[];
}

/** Reads and checks everything that each backup needs, each object once. `onGood` is told those that are good. */
export async function verifyBackups(
  repo: BackupRepo,
  names?: string[],
  signal?: AbortSignal,
  onGood?: (object: string) => void,
): Promise<VerifyResult> {
  const wanted = names ?? (await snapshotEntries(repo)).filter(isSnapshotName).sort().reverse();
  const damaged = new Set<string>();
  const missing = new Set<string>();
  const checked = new Map<string, BackupErrorCode | null>();
  const backups: VerifyResult['backups'] = [];
  // Files that an earlier backup had are not read again, so reading alone would not notice a cancel.
  const goOn = () => {
    if (signal?.aborted) throw new BackupError('cancelled');
  };
  for (const name of wanted) {
    goOn();
    let problem: BackupErrorCode | null = null;
    try {
      const { snapshot, files } = await readSnapshot(repo, name, signal);
      for (const file of files) {
        const parts = snapshot.parts[file.sha256]!;
        const key = `${file.sha256} ${parts.map((p) => p.object).join()}`;
        let result = checked.get(key);
        if (result === undefined) {
          let failed: string | undefined;
          result = await readFileParts(repo, file, parts, async () => {}, signal, (object) => (failed = object)).then(
            () => {
              for (const part of parts) onGood?.(part.object);
              return null;
            },
            async (err) => {
              const code = await fileProblem(repo, err);
              if (failed === undefined) return code;
              if (code === 'missing') {
                missing.add(failed);
                return code;
              }
              // Whatever it was, with the folder still there: a bad sector, a changed byte, a lock. Writing
              // the object again is harmless, and reusing a bad one is not.
              damaged.add(failed);
              return 'damaged';
            },
          );
          checked.set(key, result);
        }
        // Every file is read, so that all damaged objects are found.
        problem ??= result;
      }
    } catch (err) {
      problem = await fileProblem(repo, err);
    }
    backups.push({ name, problem });
  }
  goOn();
  return { backups, damaged: [...damaged], missing: [...missing] };
}

/** A failure of the place being restored to, not of the backup. */
const atDestination = (err: unknown) => new BackupError(toBackupError(err).code, 'destination');
const destination = <T>(action: Promise<T>) => action.catch((err) => Promise.reject(atDestination(err)));

/** Whether this path is the folder or inside it, however it is written and through any link. */
export async function isWithin(io: BackupRepo['io'], path: string, folder: string): Promise<boolean> {
  // Some virtual drives cannot say. The numbers compared below still find the folder then.
  const real = await io.realpath(folder).catch(() => resolve(folder));
  const target = await io.stat(real, { bigint: true });
  // The part of the path that exists, with its links followed: the rest would be made there.
  let at = resolve(path);
  let found: string | null = null;
  while ((found = await io.realpath(at).catch(() => null)) === null && dirname(at) !== at) at = dirname(at);
  for (at = found ?? at; ; at = dirname(at)) {
    const info = await io.stat(at, { bigint: true }).catch(() => null);
    // Some file systems number no file.
    if (at === real || (info && info.ino !== 0n && info.ino === target.ino && info.dev === target.dev)) return true;
    if (dirname(at) === at) return false;
  }
}

/**
 * Writes a backup out as the folder `runRestore` takes, in `outDir`, which must be empty or not
 * exist. manifest.json is written last; on any failure everything written is removed.
 */
export async function restoreBackup(repo: BackupRepo, name: string, outDir: string, signal?: AbortSignal) {
  const { io } = repo;
  const { snapshot, files } = await readSnapshot(repo, name);
  const made: { path: string; folder: boolean }[] = [];

  async function folder(path: string) {
    try {
      await io.mkdir(path, { mode: 0o700 });
      made.push({ path, folder: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw atDestination(err);
    }
  }
  async function create(relative: string, fill: (handle: FileHandle) => Promise<unknown>) {
    const segments = relative.split('/');
    for (let i = 1; i < segments.length; i++) await folder(join(outDir, ...segments.slice(0, i)));
    const path = join(outDir, ...segments);
    const handle = await destination(io.open(path, 'wx', 0o600));
    made.push({ path, folder: false });
    try {
      await fill(handle);
    } finally {
      await destination(handle.close());
    }
  }
  /** Found before anything is written. Some file systems report nothing, and then writing finds out. */
  async function checkSpace(existing: boolean) {
    const needed = files.reduce((sum, file) => sum + file.sizeBytes, Buffer.byteLength(snapshot.manifest));
    const space = await io.statfs(existing ? outDir : dirname(resolve(outDir))).catch(() => null);
    if (space && space.blocks > 0 && space.bavail * space.bsize < needed) throw new BackupError('disk_full', 'destination');
  }

  try {
    const inside = await isWithin(io, outDir, repo.dir).catch((err) => Promise.reject(toBackupError(err)));
    if (inside) throw new BackupError('destination_in_backup', 'destination');
    const existing = await destination(lstatOrNull(io, outDir));
    if (existing && (!existing.isDirectory() || (await destination(io.readdir(outDir))).length > 0)) {
      throw new BackupError('destination_not_empty', 'destination');
    }
    await checkSpace(!!existing);
    await folder(outDir);
    for (const file of files) {
      await create(file.path, (handle) =>
        readFileParts(repo, file, snapshot.parts[file.sha256]!, (chunk) => destination(handle.writeFile(chunk)), signal),
      );
    }
    await create(MANIFEST_FILE, (handle) => destination(handle.writeFile(snapshot.manifest)));
  } catch (err) {
    for (const { path, folder: isFolder } of made.reverse()) {
      await (isFolder ? io.rmdir(path) : io.unlink(path)).catch(() => undefined);
    }
    const failure = toBackupError(err);
    // A drive pulled out looks like one object missing.
    if (failure.at === 'backup' && failure.code !== 'cancelled') await checkRepo(repo);
    throw failure;
  }
  return { createdAt: snapshot.createdAt, kind: snapshot.kind, settings: snapshot.settings };
}
