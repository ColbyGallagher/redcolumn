/**
 * Reads a share of the objects fully on each run, so that over a few weeks every byte of a backup folder
 * has been read back. A bad sector is then found while the content can still be written again.
 */
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { BackupError } from './backup-error';
import { lstatOrNull, readSealed } from './backup-io';
import { isSnapshotName, PART_BYTES, partsOf } from './backup-manifest';
import { fileProblem, readSnapshot, snapshotEntries } from './backup-read';
import { OBJECTS, type BackupRepo } from './backup-repo';

const FOLDERS = 256;
/** With one run a day, everything is read in 26 days. */
export const FOLDERS_PER_RUN = 10;

export interface ShareResult {
  /** Where to start next time: the host stores it. */
  next: number;
  /** Objects that are there but wrong or unreadable: pass them to the next backup as `rewrite`. */
  damaged: string[];
  /** Objects a backup needs that are not there. */
  missing: string[];
}

/** When `signal` aborts, what was found so far is returned, with `next` at the folder not finished. */
export async function verifyShare(
  repo: BackupRepo,
  { from = 0, count = FOLDERS_PER_RUN, signal }: { from?: number; count?: number; signal?: AbortSignal } = {},
): Promise<ShareResult> {
  const start = Number.isInteger(from) && from >= 0 ? from % FOLDERS : 0;
  const share = new Set(
    Array.from({ length: Math.min(count, FOLDERS) }, (_, i) => ((start + i) % FOLDERS).toString(16).padStart(2, '0')),
  );

  const needed = new Set<string>();
  for (const name of (await snapshotEntries(repo)).filter(isSnapshotName)) {
    if (signal?.aborted) return { next: start, damaged: [], missing: [] };
    try {
      const { snapshot } = await readSnapshot(repo, name);
      for (const { object } of partsOf(snapshot)) if (share.has(object.slice(0, 2))) needed.add(object);
    } catch (err) {
      // A clean-up reports the backups that cannot be read.
      await fileProblem(repo, err);
    }
  }

  const damaged: string[] = [];
  const present = new Set<string>();
  const finished: string[] = [];
  reading: for (const shard of share) {
    if (signal?.aborted) break;
    const folder = join(repo.dir, OBJECTS, shard);
    let names: string[] = [];
    try {
      if ((await lstatOrNull(repo.io, folder))?.isDirectory()) names = await repo.io.readdir(folder);
    } catch (err) {
      await fileProblem(repo, err);
      // A folder that cannot be listed: whatever is needed from it cannot be relied on.
      for (const object of needed) {
        if (!object.startsWith(shard)) continue;
        damaged.push(object);
        present.add(object);
      }
    }
    for (const object of names) {
      if (!/^[0-9a-f]{64}$/.test(object) || !object.startsWith(shard)) continue;
      if (signal?.aborted) break reading;
      try {
        const hash = createHash('sha256');
        const path = join(folder, object);
        for await (const chunk of readSealed(repo.io, repo.keys, 'object', object, path, PART_BYTES, signal)) hash.update(chunk);
        if (repo.keys.objectName(hash.digest()) !== object) throw new BackupError('damaged');
      } catch (err) {
        if (signal?.aborted) break reading;
        if ((await fileProblem(repo, err)) === 'missing') continue;
        damaged.push(object);
      }
      present.add(object);
    }
    finished.push(shard);
  }
  // Listing nothing is also what a drive pulled out gives.
  await fileProblem(repo, new BackupError('missing'));
  const missing = [...needed].filter((object) => finished.includes(object.slice(0, 2)) && !present.has(object));
  return { next: (start + finished.length) % FOLDERS, damaged, missing };
}
