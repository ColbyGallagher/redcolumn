/**
 * Removes backups that are no longer to be kept, then the objects none of the others name. Snapshots
 * go first, so stopping anywhere leaves only files too many. Whenever something is in doubt, it stays.
 * The computer's clock is not trusted: it may have run ahead or fallen back since a backup was made.
 */
import { join } from 'node:path';
import { hasMagic } from './backup-format';
import { lstatOrNull, readFull, readSealed, retrying, TEMPORARY, toBackupError } from './backup-io';
import { BackupError } from './backup-error';
import { isSnapshotName, partsOf, snapshotTime, type BackupKind } from './backup-manifest';
import { hasAllObjects, readSnapshot, snapshotEntries, fileProblem } from './backup-read';
import { checkRepo, objectFolder, OBJECTS, repairRepoFile, SNAPSHOTS, withRepoLock, type BackupRepo } from './backup-repo';

const DAY = 24 * 60 * 60 * 1000;

export interface Retention {
  keepDaily: number;
  keepWeekly: number;
  /** Made before an update: kept although a later backup of the same day exists. */
  keepBeforeUpdate: number;
}

export const DEFAULT_RETENTION: Retention = { keepDaily: 7, keepWeekly: 4, keepBeforeUpdate: 2 };

/**
 * The names to keep, of backups that can be restored. Days and weeks (from Monday, UTC) are counted
 * only where there is a backup, so a host that was off for a month loses nothing by it.
 */
export function backupsToKeep(backups: { name: string; kind: BackupKind }[], retention = DEFAULT_RETENTION): Set<string> {
  const newestFirst = [...backups].sort((a, b) => (a.name < b.name ? 1 : -1));
  const keep = new Set<string>(newestFirst.slice(0, 1).map((b) => b.name));
  const newestOfEach = (count: number, period: (days: number) => number) => {
    const seen = new Set<number>();
    for (const { name } of newestFirst) {
      const key = period(Math.floor(snapshotTime(name).getTime() / DAY));
      if (seen.has(key) || seen.size >= count) continue;
      seen.add(key);
      keep.add(name);
    }
  };
  newestOfEach(retention.keepDaily, (day) => day);
  // Day 0 was a Thursday.
  newestOfEach(retention.keepWeekly, (day) => Math.floor((day + 3) / 7));
  for (const b of newestFirst.filter((b) => b.kind === 'before-update').slice(0, retention.keepBeforeUpdate)) keep.add(b.name);
  return keep;
}

export interface PruneResult {
  snapshotsRemoved: string[];
  objectsRemoved: number;
  /** True when no object could be shown to be unused, so none was removed. */
  objectsKept: boolean;
  /**
   * What is in `snapshots` that cannot be read and so stops space being freed. A file can be removed with
   * `removeSnapshot` when the person asks; a folder only by the person.
   */
  unreadable: string[];
  /** Known backups that are no longer there. Until the host forgets them no object is removed. */
  gone: string[];
  /**
   * Backups in the folder that are not in `known`: another copy of this app, with the same key, may be
   * writing to it. While there are any, nothing at all is removed.
   */
  unknown: string[];
  /**
   * Backups that cannot be restored as they are: an object is gone, has the wrong length or is in `damaged`.
   * A later backup may put it back. A clean-up never removes them; `removeSnapshot` does when the person asks.
   */
  incomplete: string[];
}

async function startOf(repo: BackupRepo, path: string): Promise<Buffer> {
  const handle = await repo.io.open(path, 'r');
  try {
    const start = Buffer.alloc(4);
    await readFull(handle, start, 0);
    return start;
  } finally {
    await handle.close();
  }
}

/** Removes a file if it can be; one held by another program is left for next time. */
const remove = (repo: BackupRepo, path: string) => retrying(() => repo.io.unlink(path)).then(() => true, () => false);

/** Unfinished writes of ours that are too old to be in progress. */
async function removeTemporary(repo: BackupRepo, folder: string, names: string[], before: number) {
  for (const name of names.filter((n) => TEMPORARY.test(n))) {
    const info = await lstatOrNull(repo.io, join(folder, name));
    if (info?.isFile() && info.mtimeMs < before) await remove(repo, join(folder, name));
  }
}

/**
 * Removes what a killed run of this host had not finished writing, which could otherwise fill the drive.
 * The folder may be shared, so a file goes only when nothing can still be writing it:
 * - its name begins with `repo.writer`, made from this computer's name and the host's data folder, so no
 *   other computer and no other data folder writes such a name;
 * - it was last written before `before`, which the caller puts before its own start and longer ago than
 *   a writer may go without writing before it is ended (`STALL_MS`, backup-client.ts).
 * Snapshots, objects and repo.json never have such a name.
 */
export function removeLeftovers(repo: BackupRepo, before: number): Promise<void> {
  const prefix = `.rcbk-tmp-${repo.writer}`;
  return withRepoLock(repo, async () => {
    if (!repo.writer) return;
    const root = join(repo.dir, OBJECTS);
    const names = async (folder: string) => {
      // Never through a link: what it leads to is not this backup.
      const info = await lstatOrNull(repo.io, folder);
      return info?.isDirectory() ? repo.io.readdir(folder) : [];
    };
    const shards = (await names(root)).filter((name) => /^[0-9a-f]{2}$/.test(name)).map((name) => join(root, name));
    for (const folder of [repo.dir, join(repo.dir, SNAPSHOTS), ...shards]) {
      await removeTemporary(repo, folder, (await names(folder)).filter((name) => name.startsWith(prefix)), before);
    }
  });
}

/**
 * Which of these objects some backup in the folder needs. While there is a backup that cannot be read, all
 * of them.
 */
export async function neededObjects(repo: BackupRepo, objects: ReadonlySet<string>): Promise<Set<string>> {
  const folder = join(repo.dir, SNAPSHOTS);
  const needed = new Set<string>();
  for (const entry of await snapshotEntries(repo)) {
    if (TEMPORARY.test(entry)) continue;
    try {
      const info = await lstatOrNull(repo.io, join(folder, entry));
      if (info?.isDirectory()) return new Set(objects);
      if (isSnapshotName(entry)) {
        const { snapshot } = await readSnapshot(repo, entry);
        for (const { object } of partsOf(snapshot)) if (objects.has(object)) needed.add(object);
      } else if (info?.isFile() && hasMagic(await startOf(repo, join(folder, entry)))) {
        return new Set(objects);
      }
    } catch (err) {
      await fileProblem(repo, err);
      return new Set(objects);
    }
  }
  return needed;
}

/** Whether this file opens with our key under this name. Only then is it ours to delete. */
async function isOurs(repo: BackupRepo, name: string, path: string): Promise<boolean> {
  try {
    for await (const _ of readSealed(repo.io, repo.keys, 'object', name, path, Number.MAX_SAFE_INTEGER)) return true;
  } catch {
    // Damaged, another's, or unreadable: it stays.
  }
  return false;
}

async function removeUnused(repo: BackupRepo, used: ReadonlyMap<string, number>, before: number, keep: ReadonlySet<string>): Promise<number> {
  const root = join(repo.dir, OBJECTS);
  const list = async (path: string) => {
    const info = await lstatOrNull(repo.io, path);
    // Never through a link: what it leads to is not this backup.
    if (!info?.isDirectory()) return [];
    return repo.io.readdir(path).catch((err) => Promise.reject(toBackupError(err)));
  };
  let removed = 0;
  for (const shard of (await list(root)).filter((name) => /^[0-9a-f]{2}$/.test(name))) {
    const folder = join(root, shard);
    const names = await list(folder);
    await removeTemporary(repo, folder, names, before);
    for (const name of names) {
      if (!/^[0-9a-f]{64}$/.test(name) || !name.startsWith(shard) || used.has(name) || keep.has(name)) continue;
      const path = join(objectFolder(repo, name), name);
      const info = await lstatOrNull(repo.io, path);
      // A new one may belong to a backup that another computer is making.
      if (info?.isFile() && info.mtimeMs < before && (await isOurs(repo, name, path)) && (await remove(repo, path))) removed++;
    }
  }
  return removed;
}

export interface PruneOptions {
  /**
   * The names of the backups this host made, in the order it made them, less those a clean-up removed.
   * The last `keepDaily` of them are kept whatever their dates say, and always the very last.
   */
  known: readonly string[];
  retention?: Retention;
  now?: Date;
  /** Objects a check found damaged: a backup that needs one cannot be restored. */
  damaged?: ReadonlySet<string>;
  /**
   * Awaited with the names of the backups about to be removed, before anything is deleted. The host saves
   * them; after a crash, those of them no longer in the folder are not `gone` but its own removals.
   */
  onRemove?: (names: string[]) => Promise<void>;
  /**
   * Content that is lost: a backup that lists a file of it is not removed, as it may yet give it back, such
   * as once a damaged drive is repaired.
   */
  protect?: ReadonlySet<string>;
  /** Reads and reports, and removes nothing: for when a person has to decide something first. */
  reportOnly?: boolean;
}

/**
 * Reads one backup, adds what it names to `uses`, and says whether it can be restored. Nothing of the
 * snapshot is held on return: each can be hundreds of MB.
 */
async function count(
  repo: BackupRepo,
  name: string,
  uses: Map<string, number>,
  seen: Map<string, number>,
  damaged?: ReadonlySet<string>,
  protect?: ReadonlySet<string>,
): Promise<{ kind: BackupKind; complete: boolean; holdsLost: boolean }> {
  const { snapshot } = await readSnapshot(repo, name);
  let bad = false;
  const holdsLost = [...(protect ?? [])].some((sha256) => Object.hasOwn(snapshot.parts, sha256));
  for (const { object } of partsOf(snapshot)) {
    uses.set(object, (uses.get(object) ?? 0) + 1);
    if (damaged?.has(object)) bad = true;
  }
  return { kind: snapshot.kind, complete: !bad && (await hasAllObjects(repo, snapshot, seen)), holdsLost };
}

/** Removes a backup and takes what it named out of `uses`. False when it stays. */
async function removeBackup(repo: BackupRepo, name: string, uses: Map<string, number>): Promise<boolean> {
  // Read again for what it named: a list for each backup would not fit in memory.
  const { snapshot } = await readSnapshot(repo, name);
  if (!(await remove(repo, join(repo.dir, SNAPSHOTS, name)))) return false;
  for (const { object } of partsOf(snapshot)) {
    const left = uses.get(object)! - 1;
    if (left) uses.set(object, left);
    else uses.delete(object);
  }
  return true;
}

export function pruneBackups(repo: BackupRepo, options: PruneOptions): Promise<PruneResult> {
  return withRepoLock(repo, async () => {
    const now = (options.now ?? new Date()).getTime();
    const before = now - DAY;
    const retention = options.retention ?? DEFAULT_RETENTION;
    const folder = join(repo.dir, SNAPSHOTS);
    // Deleting is writing: not to a repository that a newer app has taken over.
    await repairRepoFile(repo);
    const entries = await snapshotEntries(repo);
    const restorable: { name: string; kind: BackupKind }[] = [];
    // How many of the backups that stay name each object.
    const uses = new Map<string, number>();
    const seen = new Map<string, number>();
    const unreadable: string[] = [];
    const incomplete: string[] = [];
    const holdingLost: string[] = [];
    let strangeFolder = false;

    for (const entry of entries) {
      if (TEMPORARY.test(entry)) continue;
      try {
        const info = await lstatOrNull(repo.io, join(folder, entry));
        if (info?.isDirectory()) {
          // Nothing of ours makes one: someone has been sorting backups.
          strangeFolder = true;
          unreadable.push(entry);
        } else if (isSnapshotName(entry)) {
          const { kind, complete, holdsLost } = await count(repo, entry, uses, seen, options.damaged, options.protect);
          if (holdsLost) holdingLost.push(entry);
          // One dated later than now, or that cannot be restored, takes no place and is not removed.
          if (!complete) incomplete.push(entry);
          else if (snapshotTime(entry).getTime() <= now) restorable.push({ name: entry, kind });
        } else if (info?.isFile() && hasMagic(await startOf(repo, join(folder, entry)))) {
          // A snapshot renamed, such as a sync program's conflict copy. Other files do not matter.
          unreadable.push(entry);
        }
      } catch (err) {
        await fileProblem(repo, err);
        unreadable.push(entry);
      }
    }
    const known = new Set(options.known);
    const gone = options.known.filter((name) => !entries.includes(name));
    // Another host with this key, as when the app's data was copied: its backups are not in `known`, so
    // neither host removes anything. What remains is small: a snapshot it writes after this clean-up has
    // listed the folder for the second time may reuse an old object that is then removed. Its own check
    // after writing finds one gone by then; later it is `incomplete`, and its next backup writes it again.
    const unknown = entries.filter((entry) => isSnapshotName(entry) && !known.has(entry));
    const result = { snapshotsRemoved: [] as string[], objectsRemoved: 0, objectsKept: true, unreadable, gone, unknown, incomplete };
    if (options.reportOnly || strangeFolder || unknown.length > 0) return result;

    const keep = backupsToKeep(restorable, retention);
    for (const name of holdingLost) keep.add(name);
    // By the order they were made: a clock that was wrong and is right again would else remove all but one.
    for (const name of options.known.slice(-Math.max(1, retention.keepDaily))) keep.add(name);
    const going = restorable.map((b) => b.name).filter((name) => !keep.has(name)).sort();
    if (going.length > 0) await options.onRemove?.([...going]);
    for (const name of going) {
      try {
        if (await removeBackup(repo, name, uses)) result.snapshotsRemoved.push(name);
      } catch (err) {
        await fileProblem(repo, err);
        unreadable.push(name);
      }
    }

    // Read again: a snapshot that appeared meanwhile may need what the others did not.
    const appeared = (await snapshotEntries(repo)).some((entry) => !entries.includes(entry));
    // With no backup read, nothing shows what is in use: the snapshots may be what has gone.
    result.objectsKept = unreadable.length > 0 || gone.length > 0 || appeared || uses.size === 0;
    if (!result.objectsKept) {
      // It must still be this repository that objects are taken from.
      await checkRepo(repo);
      // The object of a lost file stays also with no backup left that names it.
      const keep = new Set([...(options.protect ?? [])].map((sha256) => repo.keys.objectName(Buffer.from(sha256, 'hex'))));
      result.objectsRemoved = await removeUnused(repo, uses, before, keep);
      await removeTemporary(repo, folder, entries, before);
      await removeTemporary(repo, repo.dir, await repo.io.readdir(repo.dir).catch((err) => Promise.reject(toBackupError(err))), before);
    }
    return result;
  });
}

/**
 * Removes one file of `snapshots` because the person asked for it, typically one of `unreadable`, so
 * that space can be freed again. The host then forgets the name. Only a file of ours is removed.
 */
export function removeSnapshot(repo: BackupRepo, name: string): Promise<void> {
  return withRepoLock(repo, async () => {
    await repairRepoFile(repo);
    // Only a name that is listed: nothing else can become a path.
    if (!(await snapshotEntries(repo)).includes(name) || TEMPORARY.test(name)) throw new BackupError('missing');
    const path = join(repo.dir, SNAPSHOTS, name);
    const info = await lstatOrNull(repo.io, path);
    if (!info?.isFile()) throw new BackupError('folder_not_ours');
    try {
      if (!isSnapshotName(name) && !hasMagic(await startOf(repo, path))) throw new BackupError('folder_not_ours');
      await retrying(() => repo.io.unlink(path));
    } catch (err) {
      throw toBackupError(err);
    }
  });
}
