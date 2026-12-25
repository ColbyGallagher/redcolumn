/**
 * Backups, clean-ups, a clock that jumps and files that go bad, in random order from a fixed seed. What
 * must always hold: an object that a snapshot still in the folder names is never removed by a clean-up.
 */
import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, rename, rm, truncate, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { makeSource, setUp, snapshotOf } from '../../test/backup-helpers';
import { isSnapshotName } from './backup-manifest';
import { pruneBackups, removeSnapshot } from './backup-prune';
import { verifyBackups } from './backup-read';
import { verifyShare } from './backup-rotate';
import { writeBackup } from './backup-write';

const DAY = 24 * 60 * 60 * 1000;
const STEPS = 90;

/** Numbers from 0 up to n, the same ones for the same seed (xorshift). */
function random(seed: number) {
  let x = seed;
  return (n: number) => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x >>> 0) % n;
  };
}

for (const seed of [1, 2, 3, 4]) {
  test(`no snapshot that stays ever loses an object, seed ${seed}`, async (t) => {
    const next = random(seed);
    const { source, repo } = await setUp(t);
    const snapshotFolder = join(repo.dir, 'snapshots');
    const objectRoot = join(repo.dir, 'objects');
    /** What each file in snapshots needs, by its name, whatever has happened to the file since. */
    const needs = new Map<string, string[]>();
    /** As the host keeps them: in the order they were made. */
    let known: string[] = [];
    let damaged = new Set<string>();
    let unreadable: string[] = [];
    let today = Date.UTC(2030, 0, 1);
    const removed = { snapshots: 0, objects: 0 };

    const present = async () => (await readdir(snapshotFolder).catch(() => [])).filter((n) => needs.has(n));
    const objects = async () =>
      (await readdir(objectRoot, { recursive: true }).catch(() => [])).map((p) => p.slice(3)).filter((n) => n.length === 64).sort();
    const objectPath = (name: string) => join(objectRoot, name.slice(0, 2), name);
    const clock = () => today + [0, 0, 0, 0, 0, -30, -4000, 400, 4000][next(9)]! * DAY + next(DAY);
    const pick = <T>(list: T[]) => list[next(list.length)];

    async function backUp() {
      const content = () => `Fictional sheet ${next(12)}`;
      await rm(join(source, 'blobs'), { recursive: true, force: true });
      await makeSource(source, `dump ${next(6)}`, { a: content(), b: content(), c: content() });
      const at = clock();
      const result = await writeBackup(repo, { source, settings: {}, kind: next(4) ? 'scheduled' : 'before-update', now: () => new Date(at), rewrite: damaged });
      for (const name of result.rewritten) damaged.delete(name);
      needs.set(result.name, Object.values((await snapshotOf(repo, result.name)).parts).flat().map((p) => p.object));
      known.push(result.name);
    }

    async function cleanUp() {
      const before = { snapshots: await present(), objects: await objects() };
      const latest = known.at(-1);
      const result = await pruneBackups(repo, {
        known,
        now: new Date(clock()),
        damaged,
        retention: { keepDaily: 1 + next(3), keepWeekly: next(2), keepBeforeUpdate: next(2) },
      });
      const after = { snapshots: await present(), objects: new Set(await objects()) };
      for (const name of after.snapshots) {
        for (const object of needs.get(name)!) {
          if (before.objects.includes(object)) assert.ok(after.objects.has(object), `seed ${seed}: ${name} lost an object`);
        }
      }
      assert.deepEqual(result.unknown, []);
      if (latest !== undefined && before.snapshots.includes(latest)) assert.ok(after.snapshots.includes(latest), 'the last one made');
      removed.snapshots += result.snapshotsRemoved.length;
      removed.objects += result.objectsRemoved;
      known = known.filter((name) => !result.snapshotsRemoved.includes(name));
      unreadable = result.unreadable;
      // Now and then the person says to forget what is gone.
      if (!next(3)) known = known.filter((name) => !result.gone.includes(name));
    }

    const harm: (() => Promise<unknown>)[] = [
      async () => {
        const object = pick(await objects());
        if (!object) return;
        const bytes = await readFile(objectPath(object));
        bytes[bytes.length - 1]! ^= 1;
        await [() => writeFile(objectPath(object), bytes), () => truncate(objectPath(object), 40), () => rm(objectPath(object))][next(3)]!();
      },
      async () => {
        const name = pick(await present());
        if (!name) return;
        const path = join(snapshotFolder, name);
        const how = next(4);
        if (how === 0) await rm(path);
        if (how === 1) await truncate(path, 20 + next(100));
        if (how === 2) {
          await rename(path, `${path} (conflicted copy)`);
          needs.set(`${name} (conflicted copy)`, needs.get(name)!);
        }
        if (how === 3) await writeFile(path, 'gone bad');
      },
      async () => {
        const folder = join(snapshotFolder, 'older');
        await (next(2) ? mkdir(folder, { recursive: true }) : rm(folder, { recursive: true, force: true }));
      },
      async () => {
        const name = pick(unreadable.filter((n) => isSnapshotName(n) || n.endsWith('copy)')));
        if (!name || !(await present()).includes(name)) return;
        // One with no magic left and no snapshot's name is not ours to remove.
        await removeSnapshot(repo, name).then(() => (known = known.filter((n) => n !== name)), () => undefined);
      },
    ];

    for (let step = 0; step < STEPS; step++) {
      today += next(3) * DAY;
      const what = next(10);
      if (what < 4) await backUp();
      else if (what < 7) await cleanUp();
      else if (what === 7) for (const name of (await verifyBackups(repo)).damaged) damaged.add(name);
      else if (what === 8) for (const name of (await verifyShare(repo, { from: next(256), count: 128 })).damaged) damaged.add(name);
      else if (next(2)) await pick(harm)!();
      // Put right now and then, or doubt would soon keep everything for good.
      else {
        await rm(join(snapshotFolder, 'older'), { recursive: true, force: true });
        for (const name of unreadable) await rm(join(snapshotFolder, name), { force: true });
        const there = await present();
        known = known.filter((name) => there.includes(name));
        damaged = new Set();
      }
    }
    // Or the rule above held only because nothing was ever removed.
    assert.ok(removed.snapshots > 0 && removed.objects > 0, JSON.stringify(removed));
  });
}
