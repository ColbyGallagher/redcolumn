import assert from 'node:assert/strict';
import { existsSync, renameSync, writeFileSync } from 'node:fs';
import { copyFile, mkdir, readdir, readFile, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { errno, faultyIo, files, makeSource, setUp, sha } from '../../test/backup-helpers';
import { BackupError, type BackupErrorCode } from './backup-error';
import { buildRepoFile } from './backup-format';
import { isSnapshotName, snapshotTime } from './backup-manifest';
import { backupsToKeep, pruneBackups as prune, removeSnapshot, type PruneOptions } from './backup-prune';
import { listBackups, verifyBackups } from './backup-read';
import { withRepoLock, type BackupRepo } from './backup-repo';
import { writeBackup } from './backup-write';

const code = (want: BackupErrorCode) => (err: unknown) => {
  assert.ok(err instanceof BackupError, String(err));
  assert.equal(err.code, want);
  return true;
};
const day = (n: number, hour = 12) => new Date(Date.UTC(2030, 0, n, hour));
const later = { now: new Date('2031-01-01T00:00:00Z') };
/** For the tests that are not about what the host remembers: it knows what is in the folder. */
const pruneBackups = async (repo: BackupRepo, options: Partial<PruneOptions>) => {
  const listed = await readdir(join(repo.dir, 'snapshots')).catch(() => [] as string[]);
  return prune(repo, { known: listed.filter(isSnapshotName).sort(), ...options });
};
const HOUR = 60 * 60 * 1000;
const one = { ...later, retention: { keepDaily: 1, keepWeekly: 1, keepBeforeUpdate: 0 } };
const PAST = new Date('2000-01-01T00:00:00Z');
const objectPath = (repo: BackupRepo, name: string) => join(repo.dir, 'objects', name.slice(0, 2), name);
const objectOf = (repo: BackupRepo, data: string) => repo.keys.objectName(Buffer.from(sha(data), 'hex'));
const stored = async (repo: BackupRepo) => Object.keys(await files(join(repo.dir, 'objects'))).map((p) => basename(p)).sort();
const names = async (repo: BackupRepo) => (await listBackups(repo)).map((b) => b.name);

/** Three days of backups. `kept` is in all of them; each has a dump of its own. */
async function threeDays(t: TestContext) {
  const set = await setUp(t);
  const made: string[] = [];
  for (const n of [1, 2, 3]) {
    await makeSource(set.source, `dump ${n}`, { kept: 'Fictional site plan' });
    made.push((await writeBackup(set.repo, { source: set.source, settings: {}, kind: 'scheduled', now: () => day(n) })).name);
  }
  const all = await stored(set.repo);
  const shared = objectOf(set.repo, 'Fictional site plan');
  return { ...set, made, all, shared, dump: (n: number) => objectOf(set.repo, `dump ${n}`) };
}

const name = (date: Date, kind: 'scheduled' | 'before-update' = 'scheduled') => ({
  name: `${date.toISOString().slice(0, 19).replace(/[-:]/g, '')}Z-0000000000000000`,
  kind,
});
const kept = (list: ReturnType<typeof name>[], retention?: Parameters<typeof backupsToKeep>[1]) =>
  [...backupsToKeep(list, retention)].map((n) => snapshotTime(n).toISOString().slice(5, 13)).sort();

test('the newest of each of the last 7 days and 4 weeks that have a backup are kept', () => {
  // Every day of January and February 2030, morning and noon. 28 February is a Thursday.
  const all = Array.from({ length: 59 }, (_, i) => [name(day(i + 1, 6)), name(day(i + 1, 12))]).flat();
  assert.deepEqual(kept(all), [
    // Sundays ending the three weeks before this one, then the last 7 days.
    '02-10T12', '02-17T12',
    '02-22T12', '02-23T12', '02-24T12', '02-25T12', '02-26T12', '02-27T12', '02-28T12',
  ]);
  // A month without a backup loses none of those from before it.
  assert.deepEqual(kept([name(day(1)), name(day(2)), name(day(3))]), ['01-01T12', '01-02T12', '01-03T12']);
  assert.deepEqual(kept([]), []);
  assert.deepEqual(kept(all, { keepDaily: 0, keepWeekly: 0, keepBeforeUpdate: 0 }), ['02-28T12']);
});

test('a backup that lists a lost file is kept, whatever its age', async (t) => {
  const { repo, made, dump } = await threeDays(t);
  await pruneBackups(repo, { ...one, protect: new Set([sha('dump 1')]) });
  assert.deepEqual((await names(repo)).sort(), [made[0]!, made[2]!].sort());
  assert.ok((await stored(repo)).includes(dump(1)));
});

test('the object of a lost file is kept when no backup names it any more', async (t) => {
  const { repo, made, dump } = await threeDays(t);
  await rm(join(repo.dir, 'snapshots', made[0]!));
  await utimes(objectPath(repo, dump(1)), PAST, PAST);
  await pruneBackups(repo, { ...later, protect: new Set([sha('dump 1')]) });
  assert.ok((await stored(repo)).includes(dump(1)));
  await pruneBackups(repo, later);
  assert.ok(!(await stored(repo)).includes(dump(1)));
});

test('the last backups made before an update are kept beside the daily ones', () => {
  const list = [name(day(1), 'before-update'), name(day(2), 'before-update'), name(day(3, 6), 'before-update'), name(day(3, 12))];
  assert.deepEqual(kept(list, { keepDaily: 1, keepWeekly: 0, keepBeforeUpdate: 2 }), ['01-02T12', '01-03T06', '01-03T12']);
});

test('old backups are removed, with the objects only they named', async (t) => {
  const { repo, made, shared, dump } = await threeDays(t);
  const result = await pruneBackups(repo, one);
  assert.deepEqual(result, {
    snapshotsRemoved: [made[0], made[1]], objectsRemoved: 2, objectsKept: false, unreadable: [], gone: [], unknown: [], incomplete: [],
  });
  assert.deepEqual(await names(repo), [made[2]]);
  assert.deepEqual(await stored(repo), [shared, dump(3)].sort());
  assert.deepEqual((await verifyBackups(repo)).backups, [{ name: made[2], problem: null }]);
});

test('an unused object less than a day old stays', async (t) => {
  const { repo, all, dump } = await threeDays(t);
  const recent = new Date(later.now.getTime() - HOUR);
  for (const n of [1, 2]) await utimes(objectPath(repo, dump(n)), recent, recent);
  assert.equal((await pruneBackups(repo, one)).objectsRemoved, 0);
  assert.deepEqual(await stored(repo), all);
  await utimes(objectPath(repo, dump(1)), PAST, PAST);
  assert.equal((await pruneBackups(repo, one)).objectsRemoved, 1);
});

test('nothing but what is ours is removed', async (t) => {
  const { repo, shared, dump, root } = await threeDays(t);
  const other = await threeDays(t);
  const shard = join(repo.dir, 'objects', dump(1).slice(0, 2));
  const foreign = join(shard, `${dump(1).slice(0, 2)}${'0'.repeat(62)}`);
  // Another backup's object, under a name that is not in use here.
  await copyFile(objectPath(other.repo, other.dump(1)), foreign);
  const theirs = [join(shard, 'Thumbs.db'), join(repo.dir, 'objects', 'readme.txt'), join(repo.dir, 'notes.txt'), join(repo.dir, 'snapshots', 'desktop.ini')];
  for (const path of theirs) await writeFile(path, 'not ours');
  const elsewhere = join(root, 'elsewhere');
  await mkdir(elsewhere);
  const linked = `ff${'1'.repeat(62)}`;
  await copyFile(objectPath(repo, shared), join(elsewhere, linked));
  await rm(join(repo.dir, 'objects', 'ff'), { recursive: true, force: true });
  await symlink(elsewhere, join(repo.dir, 'objects', 'ff'), 'junction');
  for (const path of [...theirs, foreign]) await utimes(path, PAST, PAST);

  const result = await pruneBackups(repo, one);
  assert.equal(result.objectsKept, false);
  for (const path of [...theirs, foreign, join(elsewhere, linked)]) await readFile(path);
});

test('our unfinished writes go once they are old', async (t) => {
  const { repo, dump } = await threeDays(t);
  const temporary = `.rcbk-tmp-${'a'.repeat(32)}`;
  const folders = [repo.dir, join(repo.dir, 'snapshots'), join(repo.dir, 'objects', dump(3).slice(0, 2))];
  const recent = new Date(later.now.getTime() - HOUR);
  for (const folder of folders) {
    await writeFile(join(folder, temporary), 'half');
    await utimes(join(folder, temporary), recent, recent);
  }
  await pruneBackups(repo, one);
  for (const folder of folders) await readFile(join(folder, temporary));
  for (const folder of folders) await utimes(join(folder, temporary), PAST, PAST);
  await pruneBackups(repo, one);
  for (const folder of folders) await assert.rejects(readFile(join(folder, temporary)));
});

test('a backup that cannot be read keeps every object, and is not removed', async (t) => {
  const { repo, made, all } = await threeDays(t);
  const path = join(repo.dir, 'snapshots', made[0]!);
  const good = await readFile(path);
  const newer = Buffer.from(good);
  newer[4] = 2;
  const conflicted = `${path} (conflicted copy)`;
  const cases: [string, () => Promise<unknown>][] = [
    ['damaged', () => writeFile(path, good.subarray(0, 60))],
    ['from a newer version', () => writeFile(path, newer)],
    ['renamed by a sync program', () => rename(path, conflicted)],
  ];
  for (const [label, damage] of cases) {
    await damage();
    const result = await pruneBackups(repo, one);
    assert.equal(result.objectsKept, true, label);
    assert.deepEqual(result.unreadable, [label === 'renamed by a sync program' ? basename(conflicted) : made[0]], label);
    assert.deepEqual(await stored(repo), all, label);
    await readFile(label === 'renamed by a sync program' ? conflicted : path);
    await rm(conflicted, { force: true });
    await writeFile(path, good);
  }
  // Locked by another program, so unreadable for now.
  const io = faultyIo((op, at) => {
    if (op === 'open' && at === path) throw errno('EBUSY');
  });
  assert.equal((await pruneBackups({ ...repo, io }, one)).objectsKept, true);
  assert.deepEqual(await stored(repo), all);
});

// Until now a folder was ignored and objects were removed all the same. Someone who moves snapshots into a
// folder, to sort or set them aside, would then lose what they need. Nothing is removed at all.
test('a folder in snapshots is doubt: nothing is removed', async (t) => {
  const { repo, made, all } = await threeDays(t);
  const sorted = join(repo.dir, 'snapshots', 'older');
  await mkdir(sorted);
  await rename(join(repo.dir, 'snapshots', made[0]!), join(sorted, made[0]!));
  const result = await pruneBackups(repo, one);
  assert.deepEqual(result, {
    snapshotsRemoved: [], objectsRemoved: 0, objectsKept: true, unreadable: ['older'], gone: [], unknown: [], incomplete: [],
  });
  assert.deepEqual(await stored(repo), all);
  assert.deepEqual(await names(repo), [made[2], made[1]]);
  await assert.rejects(removeSnapshot(repo, 'older'), code('folder_not_ours'));
});

test('with the snapshots folder emptied or gone, no object is removed', async (t) => {
  for (const damage of ['emptied', 'gone']) {
    const { repo, all } = await threeDays(t);
    const folder = join(repo.dir, 'snapshots');
    for (const entry of await readdir(folder)) if (damage === 'gone' || entry !== 'repo.json') await rm(join(folder, entry));
    if (damage === 'gone') await rm(folder, { recursive: true });
    const result = await pruneBackups(repo, one);
    assert.deepEqual([result.objectsRemoved, result.objectsKept], [0, true], damage);
    assert.deepEqual(await stored(repo), all, damage);
  }
});

test('a known backup that is gone keeps every object, until the host forgets it', async (t) => {
  const { repo, made, all } = await threeDays(t);
  await rm(join(repo.dir, 'snapshots', made[0]!));
  const missing = await pruneBackups(repo, { ...one, known: made });
  assert.deepEqual([missing.gone, missing.objectsRemoved, missing.objectsKept], [[made[0]], 0, true]);
  assert.deepEqual(await stored(repo), all);
  const result = await pruneBackups(repo, { ...one, known: [made[2]!] });
  assert.deepEqual([result.gone, result.objectsRemoved, result.objectsKept], [[], 2, false]);
});

test('an unreadable backup is removed when the person asks, and space is freed again', async (t) => {
  const { repo, made, shared, dump } = await threeDays(t);
  const folder = join(repo.dir, 'snapshots');
  const good = await readFile(join(folder, made[0]!));
  const copy = `${made[0]} (conflicted copy)`;
  await writeFile(join(folder, copy), good);
  await writeFile(join(folder, made[0]!), 'gone bad');
  await writeFile(join(folder, 'notes.txt'), 'not ours');
  assert.deepEqual((await pruneBackups(repo, one)).unreadable.sort(), [made[0], copy].sort());
  for (const name of ['notes.txt', 'repo.json']) await assert.rejects(removeSnapshot(repo, name), code('folder_not_ours'), name);
  for (const name of ['../repo.json', 'no such name']) await assert.rejects(removeSnapshot(repo, name), code('missing'), name);
  for (const name of [made[0]!, copy]) await removeSnapshot(repo, name);
  assert.equal((await pruneBackups(repo, one)).objectsKept, false);
  assert.deepEqual(await stored(repo), [shared, dump(3)].sort());
  await readFile(join(folder, 'repo.json'));
});

/** A repository with one small backup made whenever `backUp` is called, with the clock saying `at`. */
async function history(t: TestContext) {
  const set = await setUp(t);
  const known: string[] = [];
  let count = 0;
  const backUp = async (at: Date) => {
    await makeSource(set.source, `dump ${++count}`, {});
    const { name } = await writeBackup(set.repo, { source: set.source, settings: {}, kind: 'scheduled', now: () => at });
    known.push(name);
    const result = await prune(set.repo, { known, now: at });
    for (const removed of result.snapshotsRemoved) known.splice(known.indexOf(removed), 1);
    assert.deepEqual([result.unreadable, result.gone], [[], []]);
    assert.ok((await readdir(join(set.repo.dir, 'snapshots'))).includes(name), `the backup just made, dated ${at.toISOString()}`);
    return name;
  };
  const listed = async () => (await listBackups(set.repo)).map((b) => b.name).sort();
  return { ...set, backUp, listed, known };
}
const datesOf = (list: string[]) => list.map((n) => snapshotTime(n).toISOString().slice(0, 10)).sort();

test('a clock that ran ahead for some days removes no real backup, over many days', async (t) => {
  const { backUp, listed } = await history(t);
  const real: string[] = [];
  let ahead: string[] = [];
  for (let n = 1; n <= 40; n++) {
    // Days 10 to 17 the computer thinks it is a year later, and clears up as if it were.
    if (n >= 10 && n < 18) {
      await backUp(day(365 + n));
      assert.ok((await listed()).includes(real.at(-1)!), `day ${n}: the last one dated rightly`);
      if (n === 17) ahead = (await listed()).filter((name) => name > real.at(-1)!);
      continue;
    }
    real.push(await backUp(day(n)));
    const now = await listed();
    for (const name of ahead) assert.ok(now.includes(name), `day ${n}: one dated later than now is not removed`);
    if (n >= 24) {
      // They take no place: the seven days before today are all there.
      for (const name of real.slice(-7)) assert.ok(now.includes(name), `day ${n}: ${name}`);
    }
  }
  assert.ok(ahead.length >= 7, 'enough of them to fill every daily place');
  assert.deepEqual(datesOf((await listed()).filter((name) => !ahead.includes(name))).slice(-7), datesOf(real.slice(-7)));
});

test('a clock that fell back removes no earlier backup, over many days', async (t) => {
  const { backUp, listed, repo, known } = await history(t);
  for (let n = 1; n <= 20; n++) await backUp(day(n));
  const before = await listed();
  const fallen: string[] = [];
  for (let n = 1; n <= 20; n++) {
    fallen.push(await backUp(new Date(Date.UTC(2000, 0, n, 12))));
    const now = await listed();
    for (const name of before) assert.ok(now.includes(name), `day ${n}: ${name}`);
  }
  // The clock is right again, but the last backup made was with the wrong one: it stays.
  const corrected = await prune(repo, { known, now: day(41) });
  assert.deepEqual(corrected.gone, []);
  for (const removed of corrected.snapshotsRemoved) known.splice(known.indexOf(removed), 1);
  assert.ok((await listed()).includes(fallen.at(-1)!));
  assert.ok((await listed()).includes(before.at(-1)!));
  const newest = await backUp(day(42));
  assert.ok((await listed()).includes(newest));
});

test('the backup made last is kept even when a later dated one has its place', async (t) => {
  const { repo, made } = await threeDays(t);
  // The first was made last: the clock had been ahead when the others were.
  const known = [made[1]!, made[2]!, made[0]!];
  await prune(repo, { known, retention: { ...one.retention, keepDaily: 0 }, ...later });
  assert.deepEqual(await names(repo), [made[2], made[0]]);
});

test('a clock that was behind and is corrected leaves the backups made last', async (t) => {
  const { backUp, listed, repo, known } = await history(t);
  for (let n = 1; n <= 20; n++) await backUp(day(n));
  // Forty days with the clock ten years back.
  for (let n = 21; n <= 60; n++) await backUp(new Date(Date.UTC(2020, 0, n, 12)));
  const recent = known.slice(-7);
  await prune(repo, { known, now: day(61) });
  const left = await listed();
  for (const name of recent) assert.ok(left.includes(name), name);
});

test('a backup the host does not know of stops all removal', async (t) => {
  const { repo, made, all } = await threeDays(t);
  const temporary = join(repo.dir, `.rcbk-tmp-${'a'.repeat(32)}`);
  await writeFile(temporary, 'half');
  await utimes(temporary, PAST, PAST);
  const result = await prune(repo, { ...one, known: [made[0]!, made[2]!] });
  assert.deepEqual(result, {
    snapshotsRemoved: [], objectsRemoved: 0, objectsKept: true, unreadable: [], gone: [], unknown: [made[1]], incomplete: [],
  });
  assert.deepEqual(await stored(repo), all);
  assert.equal((await names(repo)).length, 3);
  await readFile(temporary);
});

test('backups that cannot be restored are named', async (t) => {
  const { repo, made, dump } = await threeDays(t);
  await rm(objectPath(repo, dump(3)));
  const result = await pruneBackups(repo, { ...later, damaged: new Set([dump(1)]) });
  assert.deepEqual(result.incomplete.sort(), [made[0], made[2]].sort());
  assert.deepEqual(result.snapshotsRemoved, []);
});

test('the host is told what will be removed before anything is', async (t) => {
  const { repo, made, all } = await threeDays(t);
  const told: [string[], number][] = [];
  const onRemove = async (going: string[]) => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    told.push([going, (await names(repo)).length]);
  };
  await assert.rejects(
    pruneBackups(repo, {
      ...one,
      onRemove: async () => {
        throw new Error('the host could not save it');
      },
    }),
    /could not save/,
  );
  assert.deepEqual([(await names(repo)).length, await stored(repo)], [3, all]);
  await pruneBackups(repo, { ...one, onRemove });
  assert.deepEqual(told, [[[made[0], made[1]], 3]]);
  // With nothing to remove there is nothing to record.
  await pruneBackups(repo, { ...one, onRemove });
  assert.equal(told.length, 1);
});

test('nothing is removed from a repository a newer app writes to', async (t) => {
  const { repo, made, all } = await threeDays(t);
  await writeFile(join(repo.dir, 'snapshots', 'repo.json'), repo.repoFile.replace('"version": 1', '"version": 2'));
  await assert.rejects(pruneBackups(repo, one), code('newer_version'));
  await assert.rejects(removeSnapshot(repo, made[0]!), code('newer_version'));
  assert.deepEqual([(await names(repo)).length, await stored(repo)], [3, all]);
});

test('a drive pulled out and put back while the backups are read stops the clean-up', async (t) => {
  const { repo, drive, all } = await threeDays(t);
  let away = false;
  let once = false;
  const io = faultyIo((op, path) => {
    const snapshot = /snapshots.\d{8}T/.test(path);
    if (op === 'open' && snapshot && !once) {
      try { renameSync(drive, `${drive}-away`); } catch (e) { console.log("RENAME", (e as Error).message); }
      away = once = true;
    } else if (op === 'lstat' && snapshot && away && !path.includes('repo.json') && existsSync(`${drive}-away`)) {
      // Looked at again only by going on to the next backup, when it is back.
      renameSync(`${drive}-away`, drive);
      away = false;
    }
  });
  await assert.rejects(pruneBackups({ ...repo, io }, one), code('folder_unreachable'));
  renameSync(`${drive}-away`, drive);
  assert.deepEqual(await stored(repo), all);
});

test('a folder that became another repository meanwhile loses no object', async (t) => {
  const { repo, all } = await threeDays(t);
  const folder = join(repo.dir, 'snapshots');
  const other = buildRepoFile(Buffer.alloc(32, 9), Buffer.alloc(20, 9), Buffer.alloc(16, 9), (n) => Buffer.alloc(n));
  let listed = 0;
  const io = faultyIo((op, path) => {
    // As the snapshots are listed the second time, after the last look at repo.json.
    if (op === 'readdir' && path === folder && ++listed === 2) {
      for (const copy of [join(repo.dir, 'repo.json'), join(folder, 'repo.json')]) writeFileSync(copy, other);
    }
  });
  await assert.rejects(pruneBackups({ ...repo, io }, one), code('wrong_key'));
  assert.deepEqual(await stored(repo), all);
});

test('a backup that cannot be restored takes no place from one that can', async (t) => {
  const { repo, made, dump, shared } = await threeDays(t);
  // The newest has lost its dump: the one before is the newest that works.
  await rm(objectPath(repo, dump(3)));
  await pruneBackups(repo, one);
  assert.deepEqual(await names(repo), [made[2], made[1]]);
  assert.deepEqual(await stored(repo), [shared, dump(2)].sort());
});

test('a backup with an object found damaged takes no place either', async (t) => {
  const { repo, made, dump } = await threeDays(t);
  await pruneBackups(repo, { ...one, damaged: new Set([dump(3)]) });
  assert.deepEqual(await names(repo), [made[2], made[1]]);
});

test('a backup that appears while others are removed keeps every object', async (t) => {
  const { repo, made, all } = await threeDays(t);
  const folder = join(repo.dir, 'snapshots');
  let listed = 0;
  const io = faultyIo((op, path) => {
    // Another computer writes its snapshot between the two readings.
    if (op === 'readdir' && path === folder && ++listed === 2) writeFileSync(join(folder, 'another'), 'x');
  });
  const result = await pruneBackups({ ...repo, io }, one);
  assert.deepEqual([result.snapshotsRemoved, result.objectsKept], [[made[0], made[1]], true]);
  assert.deepEqual(await stored(repo), all);
});

test('interrupted anywhere, every backup still listed can be restored', async (t) => {
  const { repo, made } = await threeDays(t);
  const saved = new Map<string, Buffer>();
  for (const path of Object.keys(await files(repo.dir))) saved.set(path, await readFile(join(repo.dir, path)));
  let cuts = 0;
  for (let stopAt = 1; stopAt <= 500; stopAt++) {
    let step = 0;
    const io = faultyIo(() => {
      if (++step >= stopAt) throw errno('ENODEV');
    });
    const done = await pruneBackups({ ...repo, io }, one).then(
      (result) => result.snapshotsRemoved.length === 2 && result.objectsRemoved === 2,
      (err) => {
        assert.ok(err instanceof BackupError, String(err));
        return false;
      },
    );
    const { backups } = await verifyBackups(repo);
    assert.ok(backups.some((b) => b.name === made[2]), `step ${stopAt}`);
    for (const backup of backups) assert.equal(backup.problem, null, `step ${stopAt}: ${backup.name}`);
    if (done) break;
    cuts++;
    for (const [path, bytes] of saved) {
      await writeFile(join(repo.dir, path), bytes);
      await utimes(join(repo.dir, path), PAST, PAST);
    }
  }
  assert.ok(cuts > 20 && cuts < 500, `${cuts} steps were cut`);
});

test('a folder that has gone, or is in use, is left alone', async (t) => {
  const { repo, drive, all } = await threeDays(t);
  await assert.rejects(withRepoLock(repo, () => pruneBackups(repo, one)), code('busy'));
  assert.deepEqual(await stored(repo), all);
  await rm(drive, { recursive: true });
  await assert.rejects(pruneBackups(repo, one), code('folder_unreachable'));
  await assert.rejects(readdir(drive));
});

test('a backup that cannot be removed keeps what it needs', async (t) => {
  const { repo, made, shared, dump } = await threeDays(t);
  const held = join(repo.dir, 'snapshots', made[0]!);
  const io = faultyIo((op, path) => {
    if (op === 'unlink' && path === held) throw errno('EBUSY');
  });
  const result = await pruneBackups({ ...repo, io }, one);
  assert.deepEqual([result.snapshotsRemoved, result.objectsRemoved], [[made[1]], 1]);
  assert.deepEqual(await stored(repo), [shared, dump(1), dump(3)].sort());
  assert.deepEqual((await verifyBackups(repo)).backups.map((b) => b.problem), [null, null]);
});

test('nothing is removed through a link', async (t) => {
  const { repo, dump, root } = await threeDays(t);
  const shard = join(repo.dir, 'objects', dump(1).slice(0, 2));
  const elsewhere = join(root, 'moved');
  await rename(shard, elsewhere);
  await symlink(elsewhere, shard, 'junction');
  await pruneBackups(repo, one);
  await readFile(join(elsewhere, dump(1)));
});
