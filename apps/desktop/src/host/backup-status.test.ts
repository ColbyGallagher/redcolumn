// What the runner says about its backups: what is gone, damaged, still running or left behind.
import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test, { describe } from 'node:test';
import { defaultIo } from './backup-io';
import { faultyIo, RECOVERY_KEY, sha } from '../../test/backup-helpers';
import { BACKUP_KEY, fakeDump, ready, request } from '../../test/backup-runner-helpers';
import { RunnerError } from './backup-reason';
import { verifyBackups } from './backup-read';
import { openRepository } from './backup-repo';
import { savedStatus } from './backup-runner';
import { stateStore } from './backup-state';

const reason = (code: string, at = 'backup') => (err: unknown) => {
  assert.ok(err instanceof RunnerError, String(err));
  assert.deepEqual(err.reason, { code, at });
  return true;
};
const snapshots = async (dir: string) => (await readdir(join(dir, 'snapshots'))).filter((n) => n !== 'repo.json').sort();
const manual = () => request({ kind: 'manual' });

test('status sees at once what has gone from the folder and what is not this host\'s, and what came back', async (t) => {
  const { runner, repoDir, day } = await ready(t);
  const { name } = await runner.backUp(manual());
  day(2);
  await runner.backUp(manual());
  const path = join(repoDir, 'snapshots', name);
  const saved = await readFile(path);
  const stranger = '20300101T180000Z-0123456789abcdef';
  await rm(path);
  await writeFile(join(repoDir, 'snapshots', stranger), 'not read by status');
  const status = await runner.status(BACKUP_KEY);
  assert.deepEqual([status.missing, status.unknown], [[name], [stranger]]);
  await writeFile(path, saved);
  assert.deepEqual((await runner.status(BACKUP_KEY)).missing, []);
});

test('damage is counted, shown on the backups that need it, and cleared once the object is good', async (t) => {
  const { runner, repoDir } = await ready(t);
  await runner.backUp(manual());
  const repo = await openRepository(repoDir, BACKUP_KEY);
  const object = repo.keys.objectName(Buffer.from(sha('Fictional plan A-101'), 'hex'));
  const path = join(repoDir, 'objects', object.slice(0, 2), object);
  const good = await readFile(path);
  const bad = Buffer.from(good);
  bad[bad.length - 1]! ^= 1;
  await writeFile(path, bad);

  await runner.verify(BACKUP_KEY);
  assert.equal((await runner.status()).damaged, 1);
  assert.equal((await runner.list(BACKUP_KEY))[0]!.status, 'incomplete');
  // Put right by hand: a full check is enough to know it.
  await writeFile(path, good);
  await runner.verify(BACKUP_KEY);
  assert.equal((await runner.status()).damaged, 0);
  assert.equal((await runner.list(BACKUP_KEY))[0]!.status, 'ok');

  await writeFile(path, bad);
  await runner.verify(BACKUP_KEY);
  // Or by the next backup, which writes it again.
  assert.equal((await runner.backUp(manual())).status.damaged, 0);
  assert.ok((await runner.list(BACKUP_KEY)).every((backup) => backup.status === 'ok'));
});

describe('a run that is going on', () => {
  test('is not taken for a crash, and a refused second one changes nothing of that', async (t) => {
    const seen: unknown[] = [];
    const set = await ready(t, {
      dump: async (dumpRequest) => {
        await assert.rejects(set.runner.backUp(manual()), reason('busy'));
        const status = await set.runner.status();
        const saved = await savedStatus(stateStore(set.paths.stateFile), undefined, true);
        seen.push([status.failures, status.lastError], [saved.failures, saved.lastError]);
        // To one who knows of no run, this is a process that ended.
        seen.push((await savedStatus(stateStore(set.paths.stateFile))).lastError);
        await fakeDump(() => 'a dump')(dumpRequest);
      },
    });
    await set.runner.backUp(manual());
    assert.deepEqual(seen, [[0, null], [0, null], { code: 'process_crashed', at: 'data' }]);
  });

  test('a state file from before the marker is read', async (t) => {
    const { paths, runner } = await ready(t);
    const old = JSON.parse(await readFile(paths.stateFile, 'utf8')) as Record<string, unknown>;
    delete old.running;
    await writeFile(paths.stateFile, JSON.stringify(old));
    assert.equal((await runner.status()).lastError, null);
  });
});

describe('what a killed run left in the backup folder', () => {
  test('is removed as a run starts, and only what this host alone wrote', async (t) => {
    const temporaries: string[] = [];
    let atDump: string[] = [];
    let folders: string[] = [];
    const list = async () => (await Promise.all(folders.map((folder) => readdir(folder)))).flat().filter((n) => n.startsWith('.rcbk-tmp-'));
    const set = await ready(t, {
      io: faultyIo((op, path) => {
        if (op === 'create') temporaries.push(path.slice(dirname(path).length + 1));
      }),
      dump: async (dumpRequest) => {
        atDump = await list();
        await fakeDump(() => 'a dump')(dumpRequest);
      },
    });
    await set.runner.backUp(manual());
    // How this host names what it is writing.
    const own = temporaries.at(-1)!.slice(0, -16);
    const shard = join(set.repoDir, 'objects', 'ab');
    await mkdir(shard, { recursive: true });
    folders = [set.repoDir, join(set.repoDir, 'snapshots'), shard];
    const hoursAgo = new Date(Date.now() - 3 * 60 * 60_000);
    const plant = async (folder: string, name: string, time?: Date) => {
      await writeFile(join(folder, name), 'left over');
      if (time) await utimes(join(folder, name), time, time);
      return name;
    };
    for (const [i, folder] of folders.entries()) await plant(folder, `${own}${String(i).repeat(16)}`, hoursAgo);
    const theirs = await plant(shard, `.rcbk-tmp-${'e'.repeat(32)}`, hoursAgo);
    const fresh = await plant(shard, `${own}${'f'.repeat(16)}`);
    const before = (await snapshots(set.repoDir)).filter((n) => !n.startsWith('.'));

    await set.runner.backUp(manual());
    assert.deepEqual(atDump.sort(), [theirs, fresh].sort());
    assert.ok((await snapshots(set.repoDir)).includes(before[0]!));
  });
});

describe('choosing a folder where there are backups already', () => {
  const chosen = (parent: string) => ({ parent, backupKey: BACKUP_KEY, recoveryKey: RECOVERY_KEY });

  test('says that there are older ones, and removes none', async (t) => {
    const { runner, drive, root, repoDir, paths } = await ready(t);
    const other = join(root, 'second drive');
    await mkdir(other);
    const second = await runner.setUp(chosen(other));
    assert.deepEqual(second.otherStores, []);
    const back = await runner.setUp(chosen(drive));
    assert.deepEqual(back.otherStores, [repoDir]);
    assert.notEqual(back.folder, repoDir);

    await rm(paths.stateFile);
    const again = await runner.setUp({ ...chosen(other), expectedFolder: back.folder! });
    assert.deepEqual(again.otherStores.sort(), [second.folder, back.folder].sort());
    assert.equal((await defaultIo.readdir(drive)).length, 2);
  });

  test('a folder that is not the one in the record is reported', async (t) => {
    const { runner, drive, paths, repoDir } = await ready(t);
    const mismatch = reason('folder_mismatch', 'data');
    const elsewhere = join(drive, 'redcolumn-backup-00000000');
    await assert.rejects(runner.status(BACKUP_KEY, elsewhere), mismatch);
    await assert.rejects(runner.status(undefined, elsewhere), mismatch);
    await assert.rejects(runner.backUp(request({ expectedFolder: elsewhere })), mismatch);
    await assert.rejects(savedStatus(stateStore(paths.stateFile), elsewhere), mismatch);
    assert.equal((await runner.status(BACKUP_KEY, repoDir)).folder, repoDir);
  });
});

describe('damage that no backup needs any more', () => {
  const day1 = 'Fictional dump of day one';
  const oneADay = { keepDaily: 1, keepWeekly: 0 };

  /** Backups whose dumps the test names, and the object of one dump, to damage. */
  async function dumps(t: Parameters<typeof ready>[0]) {
    let text = day1;
    const set = await ready(t, { dump: (dumpRequest) => fakeDump(() => text)(dumpRequest) });
    const repo = await openRepository(set.repoDir, BACKUP_KEY);
    const object = repo.keys.objectName(Buffer.from(sha(day1), 'hex'));
    const path = join(set.repoDir, 'objects', object.slice(0, 2), object);
    const damage = async () => {
      const bytes = await readFile(path);
      bytes[bytes.length - 1]! ^= 1;
      await writeFile(path, bytes);
    };
    return { ...set, repo, object, path, damage, next: (dump: string) => (text = dump) };
  }

  test('is not reported once a person removes the backup, and its object is written again when needed', async (t) => {
    const { runner, repo, object, path, damage, next, state, day } = await dumps(t);
    const { name } = await runner.backUp(manual());
    await damage();
    await runner.verify(BACKUP_KEY);
    day(2);
    next('dump of day two');
    assert.equal((await runner.backUp(manual())).status.damaged, 1);

    assert.equal((await runner.remove(BACKUP_KEY, name)).damaged, 0);
    day(3);
    assert.equal((await runner.backUp(manual())).status.damaged, 0);
    // The bad file is still there, so it is still to be written again.
    assert.deepEqual((await state()).damaged, [object]);
    day(4);
    next(day1);
    const { name: again, status } = await runner.backUp(manual());
    assert.equal(status.damaged, 0);
    assert.deepEqual((await state()).damaged, []);
    assert.ok(await readFile(path));
    assert.deepEqual((await verifyBackups(repo, [again])).backups, [{ name: again, problem: null }]);
  });

  test('is not reported when retention removed its backup before the damage was found', async (t) => {
    const { runner, damage, next, object, state, day } = await dumps(t);
    await runner.backUp(manual());
    await damage();
    next('dump of day two');
    // Until the daily check, which reads what is in the folder, has been round to it.
    for (let n = 2; n <= 28 && !(await state()).damaged.includes(object); n++) {
      day(n);
      assert.equal((await runner.backUp(request({ retention: oneADay }))).status.damaged, 0, `day ${n}`);
    }
    assert.deepEqual((await state()).damaged, [object]);
    assert.equal((await runner.status()).damaged, 0);
  });

  test('is forgotten once the object is gone too, and not before', async (t) => {
    const { runner, path, damage, next, object, state, day } = await dumps(t);
    const { name } = await runner.backUp(manual());
    await damage();
    await runner.verify(BACKUP_KEY);
    day(2);
    next('dump of day two');
    await runner.backUp(manual());
    await rm(path);
    // Needed still: gone is damage too.
    day(3);
    assert.equal((await runner.backUp(manual())).status.damaged, 1);
    assert.deepEqual((await state()).damaged, [object]);
    await runner.remove(BACKUP_KEY, name);
    assert.deepEqual((await state()).damaged, []);
  });

  test('counts while a backup that cannot be read may need it', async (t) => {
    const { runner, repoDir, damage, next, day } = await dumps(t);
    const { name } = await runner.backUp(manual());
    await damage();
    await runner.verify(BACKUP_KEY);
    day(2);
    next('dump of day two');
    const { name: other } = await runner.backUp(manual());
    await writeFile(join(repoDir, 'snapshots', other), 'not readable');
    assert.equal((await runner.remove(BACKUP_KEY, name)).damaged, 1);
    assert.equal((await runner.remove(BACKUP_KEY, other)).damaged, 0);
  });
});
