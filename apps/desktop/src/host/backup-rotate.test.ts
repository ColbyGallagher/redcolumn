import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { BLOBS, errno, faultyIo, setUp, sha } from '../../test/backup-helpers';
import { BackupError, type BackupErrorCode } from './backup-error';
import { writeNewFile, writeSealed } from './backup-io';
import type { BackupRepo } from './backup-repo';
import { FOLDERS_PER_RUN, verifyShare } from './backup-rotate';
import { writeBackup } from './backup-write';

const code = (want: BackupErrorCode) => (err: unknown) => {
  assert.ok(err instanceof BackupError, String(err));
  assert.equal(err.code, want);
  return true;
};
const objectOf = (repo: BackupRepo, data: string) => repo.keys.objectName(Buffer.from(sha(data), 'hex'));
const objectPath = (repo: BackupRepo, name: string) => join(repo.dir, 'objects', name.slice(0, 2), name);
const folderOf = (name: string) => parseInt(name.slice(0, 2), 16);
const CONTENT = ['dump of day one', ...Object.values(BLOBS)];

async function backedUp(t: Parameters<typeof setUp>[0]) {
  const set = await setUp(t);
  await writeBackup(set.repo, { source: set.source, settings: {}, kind: 'manual' });
  return { ...set, objects: CONTENT.map((data) => objectOf(set.repo, data)) };
}

test('runs that start where the last one ended read every folder, in 26 of them', async (t) => {
  const { repo, objects } = await backedUp(t);
  const read = new Map<string, number>();
  const io = faultyIo((op, path) => {
    if (op === 'open' && path.includes('objects')) read.set(path, (read.get(path) ?? 0) + 1);
  });
  let from = 0;
  const starts = [];
  for (let run = 0; run < Math.ceil(256 / FOLDERS_PER_RUN); run++) {
    starts.push(from);
    const result = await verifyShare({ ...repo, io }, { from });
    assert.deepEqual([result.damaged, result.missing], [[], []]);
    from = result.next;
  }
  assert.equal(starts.length, 26);
  assert.deepEqual([starts[1], starts[25], from], [10, 250, 4]);
  // The first four folders come round again in the last run.
  for (const object of objects) assert.equal(read.get(objectPath(repo, object)), folderOf(object) < 4 ? 2 : 1);
  for (const bad of [-1, 1.5, Number.NaN]) assert.equal((await verifyShare(repo, { from: bad })).next, FOLDERS_PER_RUN);
  assert.equal((await verifyShare(repo, { from: 250, count: 1000 })).next, 250);
});

test('a share reports what is damaged and what is missing in its folders, and nothing outside them', async (t) => {
  const { repo, objects } = await backedUp(t);
  const [dump, plan, detail] = objects as [string, string, string];
  const flipped = await readFile(objectPath(repo, dump));
  flipped[50]! ^= 1;
  await writeFile(objectPath(repo, dump), flipped);
  await rm(objectPath(repo, plan));
  // Authentic, but other content than its name says.
  await writeNewFile(repo.io, join(repo.dir, 'objects', detail.slice(0, 2)), detail, (handle) =>
    writeSealed(handle, repo.keys, 'object', detail, 1, async (buffer) => void buffer.fill(1)));

  assert.deepEqual(await verifyShare(repo, { count: 256 }), {
    next: 0,
    damaged: [dump, detail].sort(),
    missing: [plan],
  });
  const only = await verifyShare(repo, { from: folderOf(plan), count: 1 });
  assert.deepEqual(only.missing, [plan]);
  assert.ok(only.damaged.every((name) => folderOf(name) === folderOf(plan)));
});

test('an object that cannot be read is damaged, a drive that has gone is not', async (t) => {
  const { repo, objects, drive } = await backedUp(t);
  const [dump] = objects as [string];
  const bad = faultyIo((op, path) => {
    if (op === 'read' && path === objectPath(repo, dump)) throw errno('EIO');
  });
  assert.deepEqual((await verifyShare({ ...repo, io: bad }, { count: 256 })).damaged, [dump]);
  const unlisted = faultyIo((op, path) => {
    if (op === 'readdir' && path === join(repo.dir, 'objects', dump.slice(0, 2))) throw errno('EIO');
  });
  const result = await verifyShare({ ...repo, io: unlisted }, { count: 256 });
  assert.ok(result.damaged.includes(dump) && !result.missing.includes(dump));

  const stopped = await verifyShare(repo, { from: 7, count: 256, signal: AbortSignal.abort() });
  assert.deepEqual(stopped, { next: 7, damaged: [], missing: [] });
  const gone = faultyIo((op, path) => {
    if (op === 'lstat' && path.includes('objects')) rmSync(drive, { recursive: true, force: true });
  });
  await assert.rejects(verifyShare({ ...repo, io: gone }, { count: 256 }), code('folder_unreachable'));
});

test('a share that is stopped returns what it found, to go on at the folder it did not finish', async (t) => {
  // The key, and so each object's folder, is random: another key where two objects share a folder.
  let made = await backedUp(t);
  while (new Set(made.objects.map(folderOf)).size < made.objects.length) made = await backedUp(t);
  const { repo, objects } = made;
  const [first, second, third] = [...objects].sort() as [string, string, string];
  const flipped = await readFile(objectPath(repo, first));
  flipped[50]! ^= 1;
  await writeFile(objectPath(repo, first), flipped);
  await rm(objectPath(repo, third));
  const stop = new AbortController();
  const io = faultyIo((op, path) => {
    if (op === 'open' && path === objectPath(repo, second)) stop.abort();
  });
  const result = await verifyShare({ ...repo, io }, { count: 256, signal: stop.signal });
  // The third folder was not reached, so nothing is said to be missing from it.
  assert.deepEqual(result, { next: folderOf(second), damaged: [first], missing: [] });
  const rest = await verifyShare(repo, { from: result.next, count: 256 - result.next });
  assert.deepEqual([rest.next, rest.missing], [0, [third]]);
});
