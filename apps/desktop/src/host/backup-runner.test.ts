import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { cp, mkdir, open as openFile, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import test, { describe } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BLOBS, errno, faultyIo, makeSource, RECOVERY_KEY, sha } from '../../test/backup-helpers';
import { BACKUP_KEY, fakeDump, ready, request } from '../../test/backup-runner-helpers';
import type { Job } from '../../test/backup-runner-killed';
import { listBackups, readSnapshot, restoreBackup, verifyBackups } from './backup-read';
import { RunnerError } from './backup-reason';
import { openRepository, openWithRecoveryKey } from './backup-repo';
import { backupWarnings } from './backup-schedule';
import { savedStatus, wantedFiles, type BackupRunner, type Progress } from './backup-runner';
import { stateStore } from './backup-state';
import { writeBackup } from './backup-write';

const reason = (code: string, at = 'backup') => (err: unknown) => {
  assert.ok(err instanceof RunnerError, String(err));
  assert.deepEqual(err.reason, { code, at });
  return true;
};

const names = async (dir: string) => (await readdir(join(dir, 'snapshots'))).filter((n) => n !== 'repo.json').sort();
const open = (dir: string) => openRepository(dir, BACKUP_KEY);
const oneADay = { keepDaily: 1, keepWeekly: 0 };

describe('a backup', () => {
  test('can be restored, and leaves no dump behind', async (t) => {
    const { runner, repoDir, paths, root, state } = await ready(t);
    const steps: Progress[] = [];
    const { name, status } = await runner.backUp(request(), { onProgress: (p) => steps.push(p) });

    assert.deepEqual(await names(repoDir), [name]);
    assert.deepEqual((await state()).known, [name]);
    assert.equal(status.lastSuccess, '2030-01-01T12:00:00.000Z');
    assert.equal(status.failures, 0);
    assert.equal(status.nearLimit, false);
    assert.deepEqual(await readdir(paths.staging), []);
    assert.deepEqual([...new Set(steps.map((s) => s.step))], ['preparing', 'dumping', 'encrypting', 'cleaning', 'checking']);
    // Two stored files and the dump.
    assert.deepEqual(steps.filter((s) => s.total !== undefined).at(-1), { step: 'encrypting', done: 3, total: 3 });
    assert.equal((await state()).checkFrom, 10);

    const out = join(root, 'restored');
    const restored = await restoreBackup(await open(repoDir), name, out);
    assert.equal(await readFile(join(out, 'database.dump'), 'utf8'), 'dump 1');
    assert.equal(await readFile(join(out, 'blobs', 'projects', 'alpha', 'plan'), 'utf8'), 'Fictional plan A-101');
    assert.equal(restored.settings.totpEncryptionKey, 'fictional-secret');
  });

  test('removes what an earlier run left in staging, and nothing else there', async (t) => {
    const { runner, paths } = await ready(t);
    await mkdir(join(paths.staging, 'backup-old'), { recursive: true });
    await writeFile(join(paths.staging, 'backup-old', 'database.dump'), 'plain text');
    await mkdir(join(paths.staging, 'restore-kept'));
    await runner.backUp(request());
    assert.deepEqual(await readdir(paths.staging), ['restore-kept']);
  });

  test('needs a folder first, and the right key', async (t) => {
    const { runner, paths } = await ready(t);
    await assert.rejects(runner.backUp(request({ backupKey: Buffer.alloc(32, 1) })), reason('wrong_key'));
    await rm(paths.stateFile);
    await assert.rejects(runner.backUp(request()), reason('not_set_up'));
  });

  test('keeps the folder already in use, and starts again in another', async (t) => {
    const { runner, drive, root, repoDir, state } = await ready(t);
    await runner.backUp(request());
    const again = await runner.setUp({ parent: drive, backupKey: BACKUP_KEY, recoveryKey: RECOVERY_KEY });
    assert.equal(again.folder, repoDir);
    assert.equal((await state()).known.length, 1);
    await mkdir(join(root, 'second drive'));
    const moved = await runner.setUp({ parent: join(root, 'second drive'), backupKey: BACKUP_KEY, recoveryKey: RECOVERY_KEY });
    assert.notEqual(moved.folder, repoDir);
    assert.deepEqual((await state()).known, []);
    await assert.rejects(runner.setUp({ parent: join(root, 'absent'), backupKey: BACKUP_KEY, recoveryKey: RECOVERY_KEY }), reason('folder_unreachable'));
  });

  test('is refused while another runs', async (t) => {
    const { runner } = await ready(t);
    const first = runner.backUp(request());
    await assert.rejects(runner.backUp(request()), reason('busy'));
    // What is saved can still be asked for.
    assert.equal((await runner.status()).lastError, null);
    await first;
  });

  test('never replaces a state file it cannot read', async (t) => {
    const { runner, paths, repoDir } = await ready(t);
    for (const text of ['not json', '{"version":2}', '{"version":1,"known":[]}']) {
      await writeFile(paths.stateFile, text);
      await assert.rejects(runner.backUp(request()), reason('state_unreadable', 'data'));
      await assert.rejects(runner.status(), reason('state_unreadable', 'data'));
      assert.equal(await readFile(paths.stateFile, 'utf8'), text);
    }
    assert.deepEqual(await names(repoDir), []);
  });

  test('can be cancelled', async (t) => {
    const { runner, repoDir, paths, state } = await ready(t);
    const controller = new AbortController();
    const running = runner.backUp(request(), { signal: controller.signal, onProgress: (p) => p.step === 'encrypting' && controller.abort() });
    await assert.rejects(running, reason('cancelled'));
    assert.deepEqual(await names(repoDir), []);
    assert.deepEqual(await readdir(paths.staging), []);
    assert.deepEqual((await state()).lastError, { code: 'cancelled', at: 'backup' });
  });
});

describe('a failing folder or disk', () => {
  /** After the first object is begun, every operation on the drive fails. */
  async function pulledOut(t: Parameters<typeof ready>[0], code: string, everything: boolean) {
    const fault = { on: false, drive: '' };
    const io = faultyIo((op, path) => {
      if (!fault.on || !path.startsWith(fault.drive)) return;
      if (everything || op === 'write') throw errno(code);
    });
    const set = await ready(t, { io });
    fault.drive = set.drive;
    const onProgress = (p: Progress) => {
      if (p.step === 'encrypting') fault.on = true;
    };
    return { ...set, fault, onProgress };
  }

  for (const [label, code, everything, expected] of [
    ['a drive pulled out part way', 'ENOENT', true, 'folder_unreachable'],
    ['a full disk', 'ENOSPC', false, 'disk_full'],
    ['a folder that became read-only', 'EROFS', false, 'folder_not_writable'],
  ] as const) {
    test(`${label} is named, and the next backup works`, async (t) => {
      const { runner, repoDir, state, fault, onProgress, paths } = await pulledOut(t, code, everything);
      await assert.rejects(runner.backUp(request(), { onProgress }), reason(expected));
      assert.deepEqual((await state()).lastError, { code: expected, at: 'backup' });
      assert.equal((await state()).failures, 1);
      assert.deepEqual(await readdir(paths.staging), []);
      assert.deepEqual(await names(repoDir), []);

      fault.on = false;
      const { name, status } = await runner.backUp(request());
      assert.equal(status.failures, 0);
      assert.equal(status.lastError, null);
      assert.deepEqual((await verifyBackups(await open(repoDir))).backups, [{ name, problem: null }]);
    });
  }

  test('a failure of the dump is kept with its place', async (t) => {
    const { runner, state } = await ready(t, {
      dump: async () => {
        throw new RunnerError('disk_full', 'data');
      },
    });
    await assert.rejects(runner.backUp(request()), reason('disk_full', 'data'));
    assert.deepEqual((await state()).lastError, { code: 'disk_full', at: 'data' });
  });

  test('a listing that cannot be read changes nothing of what is known', async (t) => {
    const { runner, make, state } = await ready(t);
    await runner.backUp(request());
    const before = await state();
    const broken = make({
      io: faultyIo((op, path) => {
        if (op === 'readdir' && path.endsWith('snapshots')) throw errno('EIO');
      }),
    });
    await assert.rejects(broken.backUp(request()), reason('io_error'));
    assert.deepEqual((await state()).known, before.known);
    assert.deepEqual((await broken.status(BACKUP_KEY)).folderProblem, { code: 'io_error', at: 'backup' });
  });

  test('a clean-up that fails leaves the new backup a success', async (t) => {
    const set = await ready(t, {
      io: faultyIo((op, path) => {
        if (op === 'unlink' && /snapshots.\d{8}T/.test(path)) throw errno('EIO');
      }),
    });
    await set.runner.backUp(request({ retention: oneADay }));
    set.day(2);
    const { status } = await set.runner.backUp(request({ retention: oneADay }));
    assert.equal(status.lastError, null);
    assert.equal((await names(set.repoDir)).length, 2);
  });
});

/** Three days of backups, of which a clean-up that keeps one a day removes none. */
async function days(t: Parameters<typeof ready>[0]) {
  const set = await ready(t);
  const made: string[] = [];
  for (const n of [1, 2, 3]) {
    set.day(n);
    made.push((await set.runner.backUp(request({ kind: 'manual' }))).name);
  }
  set.day(4);
  return { ...set, made };
}

/** A backup by another copy of this app: the same key, not in the list. */
async function strangers(repoDir: string, root: string) {
  await makeSource(join(root, 'theirs'), 'their dump', {});
  return (await writeBackup(await open(repoDir), { source: join(root, 'theirs'), settings: {}, kind: 'manual', now: () => new Date(Date.UTC(2030, 0, 3, 18)) })).name;
}

describe('a clean-up', () => {
  test('keeps what it should and forgets what it removed', async (t) => {
    const { runner, repoDir, state, made } = await days(t);
    const { name } = await runner.backUp(request({ retention: oneADay }));
    assert.deepEqual(await names(repoDir), [name]);
    assert.deepEqual((await state()).known, [name]);
    assert.deepEqual((await state()).removing, []);
    assert.ok(!made.includes(name));
  });

  test('stops for a backup this host did not make, until a person decides', async (t) => {
    const { runner, repoDir, root, state, made, day } = await days(t);
    const theirs = await strangers(repoDir, root);
    const first = await runner.backUp(request({ retention: oneADay }));
    assert.deepEqual(first.status.unknown, [theirs]);
    assert.deepEqual(await names(repoDir), [...made, theirs, first.name].sort());

    // Gone again by itself: still not decided.
    await rm(join(repoDir, 'snapshots', theirs));
    {
      const next = await runner.backUp(request({ retention: oneADay }));
      assert.deepEqual(next.status.unknown, [theirs]);
      assert.equal((await names(repoDir)).length, 5);
    }
    assert.deepEqual((await runner.decide(BACKUP_KEY, [theirs])).unknown, []);
    assert.ok(!(await state()).known.includes(theirs));
    day(5);
    const after = await runner.backUp(request({ retention: oneADay }));
    assert.deepEqual(await names(repoDir), [after.name]);
  });

  test('takes an accepted backup in as the oldest', async (t) => {
    const { runner, repoDir, root, state, made } = await days(t);
    const theirs = await strangers(repoDir, root);
    await runner.backUp(request({ kind: 'manual' }));
    await runner.decide(BACKUP_KEY, [theirs]);
    assert.equal((await state()).known[0], theirs);
    assert.deepEqual((await state()).known.slice(1, 4), made);
  });

  test('stops while a backup is gone, until it is back or a person decides', async (t) => {
    const { runner, repoDir, state, made, day } = await days(t);
    const saved = await readFile(join(repoDir, 'snapshots', made[0]!));
    await rm(join(repoDir, 'snapshots', made[0]!));
    const first = await runner.backUp(request({ retention: oneADay }));
    assert.deepEqual(first.status.missing, [made[0]]);
    assert.ok((await state()).known.includes(made[0]!));
    assert.equal((await names(repoDir)).length, 3);

    // Back again, it is not missing any more.
    await writeFile(join(repoDir, 'snapshots', made[0]!), saved);
    assert.deepEqual((await runner.status(BACKUP_KEY)).missing, []);
    await rm(join(repoDir, 'snapshots', made[0]!));
    await runner.decide(BACKUP_KEY, [made[0]!]);
    assert.ok(!(await state()).known.includes(made[0]!));
    day(5);
    const after = await runner.backUp(request({ retention: oneADay }));
    assert.deepEqual(await names(repoDir), [after.name]);
  });

  test('removes a backup when the person asks, and forgets it', async (t) => {
    const { runner, repoDir, state, made } = await days(t);
    const status = await runner.remove(BACKUP_KEY, made[1]!);
    assert.deepEqual(status.missing, []);
    assert.deepEqual((await state()).known, [made[0], made[2]]);
    assert.equal((await runner.list(BACKUP_KEY)).length, 2);
    assert.equal((await names(repoDir)).length, 2);
    await assert.rejects(runner.remove(BACKUP_KEY, 'absent'), reason('missing'));
  });
});

describe('checks', () => {
  async function damage(repoDir: string, name: string) {
    const path = join(repoDir, 'objects', name.slice(0, 2), name);
    const bytes = await readFile(path);
    bytes[bytes.length - 1]! ^= 1;
    await writeFile(path, bytes);
  }
  const planObject = async (repoDir: string) => (await open(repoDir)).keys.objectName(Buffer.from(sha('Fictional plan A-101'), 'hex'));

  test('find a damaged object, which the next backup writes again', async (t) => {
    const { runner, repoDir, state } = await ready(t);
    await runner.backUp(request({ kind: 'manual' }));
    const object = await planObject(repoDir);
    await damage(repoDir, object);
    assert.deepEqual((await runner.verify(BACKUP_KEY)).damaged, [object]);
    assert.deepEqual((await state()).damaged, [object]);
    await runner.backUp(request({ kind: 'manual' }));
    assert.deepEqual((await state()).damaged, []);
    assert.deepEqual((await verifyBackups(await open(repoDir))).damaged, []);
  });

  test('reach every folder, a share after each scheduled backup', async (t) => {
    const { runner, repoDir, state, day } = await ready(t);
    await runner.backUp(request({ kind: 'manual' }));
    assert.equal((await state()).checkFrom, 0);
    const object = await planObject(repoDir);
    await damage(repoDir, object);
    for (let n = 2; n <= 27 && (await state()).damaged.length === 0; n++) {
      day(n);
      await runner.backUp(request());
    }
    assert.deepEqual((await state()).damaged, [object]);
  });

  test('read a backup made before an update in full', async (t) => {
    const { runner, repoDir, state } = await ready(t);
    await runner.backUp(request({ kind: 'manual' }));
    const object = await planObject(repoDir);
    await damage(repoDir, object);
    // Its length is right, so writing alone would reuse it.
    await assert.rejects(runner.backUp(request({ kind: 'before-update' })), reason('damaged'));
    assert.deepEqual((await state()).damaged, [object]);
    await runner.backUp(request({ kind: 'before-update' }));
    assert.ok((await listBackups(await open(repoDir))).every((b) => b.status === 'ok'));
  });
});

test('a process killed before or after each saved step loses track of nothing', async (t) => {
  const { paths, root, repoDir, make, day } = await ready(t);
  const runner: BackupRunner = make();
  for (const n of [1, 2]) {
    day(n);
    await runner.backUp(request({ kind: 'manual' }));
  }
  const pristine = join(root, 'pristine');
  await cp(repoDir, pristine, { recursive: true, preserveTimestamps: true });
  const savedState = await readFile(paths.stateFile);
  const testFile = (name: string) => new URL(`../../test/${name}`, import.meta.url);
  const start = (job: Job) =>
    spawnSync(process.execPath, ['--experimental-strip-types', '--import', testFile('resolve-ts.mjs').href, fileURLToPath(testFile('backup-runner-killed.ts')), JSON.stringify(job)], { encoding: 'utf8', timeout: 60_000 });
  const reset = async () => {
    await rm(repoDir, { recursive: true });
    await cp(pristine, repoDir, { recursive: true, preserveTimestamps: true });
    await writeFile(paths.stateFile, savedState);
  };
  const job = { paths, time: Date.UTC(2030, 0, 3, 12) };

  const whole = start({ ...job, stopAt: 0, after: false });
  assert.equal(whole.status, 0, whole.stderr);
  const saves = Number(whole.stdout);
  assert.ok(saves >= 9, `${saves} saves`);

  for (let stopAt = 1; stopAt <= saves; stopAt++) {
    for (const after of [false, true]) {
      const where = `${after ? 'after' : 'before'} save ${stopAt} of ${saves}`;
      await reset();
      const killed = start({ ...job, stopAt, after });
      assert.notEqual(killed.status, 0, where);

      day(4);
      const next = make();
      const status = await next.status(BACKUP_KEY);
      assert.equal(status.folderProblem, null, where);
      const { name, status: done } = await next.backUp(request({ retention: oneADay }));
      // Nothing of its own is taken for another computer's, or for gone.
      assert.deepEqual([done.unknown, done.missing], [[], []], where);
      assert.deepEqual(await names(repoDir), [name], where);
      assert.deepEqual((await verifyBackups(await open(repoDir))).backups, [{ name, problem: null }], where);
      await assert.rejects(stat(join(paths.staging, 'backup-old')), { code: 'ENOENT' });
      assert.deepEqual(await readdir(paths.staging), [], where);
    }
  }
});

const drives = async (drive: string) => (await readdir(drive)).filter((n) => n.startsWith('redcolumn-backup-')).sort();

describe('choosing the folder', () => {
  const OTHER_KEY = Buffer.alloc(20, 9);

  test('makes a new store when the recovery key given does not open the one in use', async (t) => {
    const { runner, drive, repoDir } = await ready(t);
    const status = await runner.setUp({ parent: drive, backupKey: BACKUP_KEY, recoveryKey: OTHER_KEY });
    assert.notEqual(status.folder, repoDir);
    assert.equal((await drives(drive)).length, 2);
    assert.ok((await openWithRecoveryKey(status.folder!, OTHER_KEY)).backupKey.equals(BACKUP_KEY));
    // The old one is as it was.
    assert.ok(await openWithRecoveryKey(repoDir, RECOVERY_KEY));
  });

  test('makes no second store while the one in use cannot be looked at', async (t) => {
    const fault = { on: false, repo: '' };
    const set = await ready(t, {
      io: faultyIo((op, path) => {
        if (fault.on && op === 'lstat' && path.startsWith(fault.repo)) throw errno('EIO');
      }),
    });
    Object.assign(fault, { on: true, repo: set.repoDir });
    await assert.rejects(set.runner.setUp({ parent: set.drive, backupKey: BACKUP_KEY, recoveryKey: RECOVERY_KEY }), reason('io_error'));
    assert.equal((await drives(set.drive)).length, 1);
  });

  test('makes a new store when the one in use was deleted or has another key', async (t) => {
    const { runner, drive, repoDir } = await ready(t);
    await rm(repoDir, { recursive: true });
    const again = await runner.setUp({ parent: drive, backupKey: BACKUP_KEY, recoveryKey: RECOVERY_KEY });
    assert.notEqual(again.folder, repoDir);
    const keyed = await runner.setUp({ parent: drive, backupKey: Buffer.alloc(32, 8), recoveryKey: RECOVERY_KEY });
    assert.notEqual(keyed.folder, again.folder);
  });

  test('refuses a folder inside the host data, or holding it, also through a link', async (t) => {
    const { runner, root, drive, paths } = await ready(t);
    const link = join(drive, 'link');
    await symlink(paths.dataDir, link, 'junction');
    const before = await readdir(paths.dataDir);
    for (const parent of [paths.dataDir, paths.blobDir, root, link]) {
      await assert.rejects(runner.setUp({ parent, backupKey: BACKUP_KEY, recoveryKey: RECOVERY_KEY }), reason('folder_in_data'), parent);
    }
    assert.deepEqual(await readdir(paths.dataDir), before);
    assert.deepEqual((await readdir(root)).sort(), ['data', 'drive']);
  });
});

describe('a lost or damaged record', () => {
  test('is told apart from never having set up', async (t) => {
    const { runner, drive, paths } = await ready(t);
    await rm(paths.stateFile);
    const lost = reason('state_lost', 'data');
    await assert.rejects(runner.status(BACKUP_KEY, drive), lost);
    await assert.rejects(runner.backUp(request({ expectedFolder: drive })), lost);
    await assert.rejects(savedStatus(stateStore(paths.stateFile), drive), lost);
    assert.equal((await savedStatus(stateStore(paths.stateFile))).folder, null);
  });

  test('is put aside for a new store only when the person asks', async (t) => {
    const { runner, drive, paths, repoDir } = await ready(t);
    await writeFile(paths.stateFile, 'not json');
    const set = { parent: drive, backupKey: BACKUP_KEY, recoveryKey: RECOVERY_KEY };
    await assert.rejects(runner.setUp(set), reason('state_unreadable', 'data'));
    const status = await runner.setUp({ ...set, replaceDamagedState: true });
    assert.notEqual(status.folder, repoDir);
    const aside = (await readdir(paths.dataDir)).filter((n) => n.startsWith('backup-state.json.damaged-'));
    assert.equal(aside.length, 1);
    assert.equal(await readFile(join(paths.dataDir, aside[0]!), 'utf8'), 'not json');
    await runner.backUp(request());
  });

  test('is written also while another program is reading it', async (t) => {
    const { paths } = await ready(t);
    const store = stateStore(paths.stateFile);
    const state = await store.load();
    const reader = await openFile(paths.stateFile, 'r');
    const closed = new Promise<void>((resolve) => setTimeout(() => void reader.close().then(resolve), 300));
    await store.save({ ...state, failures: 3 });
    await closed;
    assert.equal((await store.load()).failures, 3);
  });
});

describe('a backup that ends the process', () => {
  test('has said so beforehand', async (t) => {
    let during: unknown;
    let shown: unknown;
    const set = await ready(t, {
      dump: async (dumpRequest) => {
        // As read by one who finds no run going on: what is left if the process ends here.
        during = (await savedStatus(stateStore(set.paths.stateFile))).lastError;
        shown = (await set.runner.status()).lastError;
        await fakeDump(() => 'a dump')(dumpRequest);
      },
    });
    await set.runner.backUp(request());
    assert.deepEqual(during, { code: 'process_crashed', at: 'data' });
    // While it runs, the one asking is told how the last one ended.
    assert.equal(shown, null);
    assert.equal((await set.state()).lastError, null);
  });

  test('leaves a dump that the next start removes', async (t) => {
    const { make, paths } = await ready(t);
    await mkdir(join(paths.staging, 'backup-old'), { recursive: true });
    await writeFile(join(paths.staging, 'backup-old', 'database.dump'), 'plain text');
    await make().clearStaging();
    assert.deepEqual(await readdir(paths.staging), []);
  });
});

test('nothing is dumped without room for the database and a reserve', async (t) => {
  let size: () => Promise<number> = async () => Number.MAX_SAFE_INTEGER;
  let dumped = 0;
  const { runner } = await ready(t, {
    databaseSize: () => size(),
    dump: async (dumpRequest) => {
      dumped++;
      await fakeDump(() => 'a dump')(dumpRequest);
    },
  });
  await assert.rejects(runner.backUp(request()), reason('disk_full', 'data'));
  size = () => Promise.reject(new Error('refused'));
  await assert.rejects(runner.backUp(request()), reason('database_unavailable', 'data'));
  assert.equal(dumped, 0);
  size = async () => 1000;
  await runner.backUp(request());
  assert.equal(dumped, 1);
});

test('a backup is dated when its dump was made', async (t) => {
  const set = await ready(t, {
    dump: async (dumpRequest) => {
      await fakeDump(() => 'a dump')(dumpRequest);
      // Writing it takes hours.
      set.day(2);
    },
  });
  const { name, status } = await set.runner.backUp(request());
  assert.equal(status.lastSuccess, '2030-01-01T12:00:00.000Z');
  assert.match(name, /^20300101T120000Z-/);
});

test('an object the daily check finds gone counts as damaged', async (t) => {
  const { runner, repoDir, state, day } = await ready(t);
  await runner.backUp(request({ kind: 'manual' }));
  // The first dump, which no later backup has the content of.
  const object = (await open(repoDir)).keys.objectName(Buffer.from(sha('dump 1'), 'hex'));
  await rm(join(repoDir, 'objects', object.slice(0, 2), object));
  for (let n = 2; n <= 27 && (await state()).damaged.length === 0; n++) {
    day(n);
    await runner.backUp(request());
  }
  assert.deepEqual((await state()).damaged, [object]);
});

test('clean-ups and checks that keep failing are counted', async (t) => {
  const fault = { on: true };
  const { runner, day } = await ready(t, {
    io: faultyIo((op, path) => {
      if (fault.on && op === 'readdir' && path.endsWith('objects')) throw errno('EIO');
    }),
  });
  const counts: number[] = [];
  for (const n of [1, 2, 3]) {
    day(n);
    counts.push((await runner.backUp(request({ retention: oneADay }))).status.cleanupFailures);
  }
  assert.deepEqual(counts, [1, 2, 3]);
  fault.on = false;
  day(4);
  const { status } = await runner.backUp(request({ retention: oneADay }));
  assert.deepEqual([status.cleanupFailures, status.checkFailures, status.cleanupError], [0, 0, null]);
});

describe('a stored file that is damaged or gone', () => {
  const PLAN = 'projects/alpha/plan';

  /** Two projects have the plan, and the first one's copy of it has gone bad. */
  async function withTwin(t: Parameters<typeof ready>[0], alsoLost: boolean) {
    const plan = 'Fictional plan A-101';
    const twin = 'projects/beta/plan';
    const blobs = { ...BLOBS, [twin]: plan };
    const listed = [{ path: PLAN, sha256: sha(plan), goodCopy: true }];
    if (alsoLost) listed.push({ path: 'projects/alpha/detail', sha256: sha(BLOBS['projects/alpha/detail']) } as never);
    const set = await ready(t, {
      dump: async ({ outDir, blobDir }) => {
        await makeSource(outDir, 'a dump', blobs);
        await mkdir(join(blobDir, 'projects', 'beta'), { recursive: true });
        await writeFile(join(blobDir, twin), plan);
        for (const { path } of listed) await writeFile(join(blobDir, path), 'Scribbled over');
        await writeFile(join(outDir, 'bad-files.json'), JSON.stringify(listed));
      },
    });
    return set;
  }

  test('is reported when another path has a good copy of it, which the backup reads', async (t) => {
    const { runner, repoDir, root } = await withTwin(t, false);
    const { name, status } = await runner.backUp(request());
    assert.deepEqual([status.badFiles, status.lostFiles, status.lastError], [1, 0, null]);
    assert.deepEqual(backupWarnings(status, new Date(Date.UTC(2030, 0, 1, 13))), ['files_repairable']);
    const out = join(root, 'restored');
    await restoreBackup(await open(repoDir), name, out);
    assert.equal(await readFile(join(out, 'blobs', PLAN), 'utf8'), 'Fictional plan A-101');
  });

  test('is counted, not as lost, beside one that no path or backup has', async (t) => {
    const { runner } = await withTwin(t, true);
    const { status } = await runner.backUp(request());
    assert.deepEqual([status.badFiles, status.lostFiles], [2, 1]);
  });

  test('is found in the manifest without going through it once for each', () => {
    let looks = 0;
    const manifest = Array.from({ length: 200 }, (_, i) => ({
      get path() {
        looks++;
        return `blobs/projects/alpha/${i}`;
      },
      sha256: sha(`file ${i}`),
      sizeBytes: 1,
    }));
    const bad = manifest.map((_, i) => ({ path: `projects/alpha/${i}`, sha256: sha(`file ${i}`) }));
    looks = 0;
    const wanted = wantedFiles(bad, manifest);
    assert.equal(wanted.get(sha('file 199')), manifest[199]);
    assert.ok(looks <= 2 * manifest.length, `${looks} looks`);
  });

  /** As the admin task does when asked: the manifest keeps what the database lists, and the bad are named. */
  async function withBadFiles(t: Parameters<typeof ready>[0]) {
    const bad: string[] = [];
    const asked: (boolean | undefined)[] = [];
    let dumps = 0;
    const set = await ready(t, {
      dump: async (dumpRequest) => {
        asked.push(dumpRequest.listBadFiles);
        await fakeDump(() => `dump ${++dumps}`)(dumpRequest);
        if (bad.length === 0) return;
        const listed = bad.map((path) => ({ path, sha256: sha(BLOBS[path as keyof typeof BLOBS]) }));
        await writeFile(join(dumpRequest.outDir, 'bad-files.json'), JSON.stringify(listed));
      },
    });
    const harm = async (path: string) => {
      bad.push(path);
      await writeFile(join(set.paths.blobDir, path), 'Scribbled over');
    };
    return { ...set, harm, asked };
  }

  test('is taken from an earlier backup, and the new one is complete', async (t) => {
    const { runner, repoDir, root, harm, asked, day } = await withBadFiles(t);
    await runner.backUp(request({ kind: 'manual' }));
    await harm(PLAN);
    day(2);
    const { name, status } = await runner.backUp(request({ kind: 'before-update' }));
    assert.deepEqual(asked, [true, true]);
    assert.deepEqual([status.badFiles, status.lostFiles, status.lastError], [1, 0, null]);
    const out = join(root, 'restored');
    await restoreBackup(await open(repoDir), name, out);
    assert.equal(await readFile(join(out, 'blobs', PLAN), 'utf8'), 'Fictional plan A-101');
    assert.deepEqual(backupWarnings(status, new Date(Date.UTC(2030, 0, 2, 13))), ['files_repairable']);
  });

  test('lists the file when there is no good copy, and says how many at once', async (t) => {
    const { runner, repoDir, harm, state } = await withBadFiles(t);
    await harm(PLAN);
    const { status } = await runner.backUp(request());
    assert.equal((await names(repoDir)).length, 1);
    assert.deepEqual([status.badFiles, status.lostFiles], [1, 1]);
    assert.deepEqual(backupWarnings(status, new Date(Date.UTC(2030, 0, 1, 13))), ['files_missing']);
    assert.equal((await state()).lastError, null);
  });

  test('is lost when the earlier copy is damaged too', async (t) => {
    const { runner, repoDir, harm, state } = await withBadFiles(t);
    await runner.backUp(request({ kind: 'manual' }));
    const object = (await open(repoDir)).keys.objectName(Buffer.from(sha('Fictional plan A-101'), 'hex'));
    const path = join(repoDir, 'objects', object.slice(0, 2), object);
    const bytes = await readFile(path);
    bytes[bytes.length - 1]! ^= 1;
    await writeFile(path, bytes);
    await harm(PLAN);
    const { status } = await runner.backUp(request({ kind: 'manual' }));
    assert.equal(status.lostFiles, 1);
    assert.deepEqual((await state()).damaged, [object]);
    assert.equal((await names(repoDir)).length, 2);
  });
});

describe('a stored file that is lost for good', () => {
  const PLAN = 'projects/alpha/plan';
  const PLAN_TEXT = BLOBS[PLAN];
  const USES = [{ project: 'Fictional Tower', document: 'A-101 Ground floor plan' }];

  /** The plan is gone or bad on disk, and the dump names it, as the admin task does. */
  async function losing(t: Parameters<typeof ready>[0], deps: Partial<Parameters<typeof ready>[1] & object> = {}) {
    const bad = { on: false, uses: USES };
    let dumps = 0;
    const set = await ready(t, {
      dump: async (dumpRequest) => {
        await fakeDump(() => `dump ${++dumps}`)(dumpRequest);
        if (bad.on) await writeFile(join(dumpRequest.outDir, 'bad-files.json'), JSON.stringify([{ path: PLAN, sha256: sha(PLAN_TEXT), uses: bad.uses }]));
      },
      ...deps,
    });
    const file = join(set.paths.blobDir, PLAN);
    const lose = async () => {
      bad.on = true;
      await rm(file, { force: true });
    };
    const putBack = async () => {
      bad.on = false;
      await writeFile(file, PLAN_TEXT);
    };
    const objectFile = async () => {
      const object = (await open(set.repoDir)).keys.objectName(Buffer.from(sha(PLAN_TEXT), 'hex'));
      return join(set.repoDir, 'objects', object.slice(0, 2), object);
    };
    const spoilObject = async () => {
      const path = await objectFile();
      const bytes = await readFile(path);
      bytes[bytes.length - 1]! ^= 1;
      await writeFile(path, bytes);
    };
    return { ...set, bad, file, lose, putBack, objectFile, spoilObject };
  }
  const warningsOn = (status: Parameters<typeof backupWarnings>[0], day: number) => backupWarnings(status, new Date(Date.UTC(2030, 0, day, 13)));

  test('does not stop the backup, which lists it, and a restore gets the rest', async (t) => {
    const { runner, repoDir, root, lose, state } = await losing(t);
    await lose();
    const { name, status } = await runner.backUp(request());
    assert.deepEqual([status.badFiles, status.lostFiles, status.lastError], [1, 1, null]);
    assert.deepEqual(status.leftOut, [{ sha256: sha(PLAN_TEXT), uses: USES, accepted: false, reason: 'missing' }]);
    assert.deepEqual(warningsOn(status, 1), ['files_missing']);
    assert.deepEqual((await state()).leftOut, status.leftOut);

    const out = join(root, 'restored');
    await restoreBackup(await open(repoDir), name, out);
    const manifest = JSON.parse(await readFile(join(out, 'manifest.json'), 'utf8'));
    assert.equal(manifest.version, 2);
    assert.deepEqual(manifest.lost, [{ path: PLAN, sha256: sha(PLAN_TEXT), sizeBytes: Buffer.byteLength(PLAN_TEXT) }]);
    assert.deepEqual(manifest.blobs.map((blob: { path: string }) => blob.path), ['projects/alpha/detail']);
    assert.equal(await readFile(join(out, 'blobs', 'projects', 'alpha', 'detail'), 'utf8'), BLOBS['projects/alpha/detail']);
    await assert.rejects(stat(join(out, 'blobs', PLAN)), { code: 'ENOENT' });
    assert.equal((await verifyBackups(await open(repoDir))).backups[0]!.problem, null);
  });

  test('is written in a form that a reader of the old form refuses as newer', async (t) => {
    const { runner, repoDir, lose } = await losing(t);
    const complete = await runner.backUp(request({ kind: 'manual' }));
    await rm(join(repoDir, 'snapshots', complete.name));
    await rm(join(repoDir, 'objects'), { recursive: true });
    await mkdir(join(repoDir, 'objects'));
    await lose();
    const { name } = await runner.backUp(request({ kind: 'manual' }));
    const { snapshot } = await readSnapshot(await open(repoDir), name);
    // A reader from before this refuses any snapshot above 1 as newer (docs/host-backup-format.md).
    assert.equal(snapshot.version, 2);
    assert.equal(JSON.parse(snapshot.manifest).version, 2);
  });

  test('keeps a backup with every file in the old form', async (t) => {
    const { runner, repoDir } = await losing(t);
    const { name } = await runner.backUp(request());
    const { snapshot } = await readSnapshot(await open(repoDir), name);
    assert.deepEqual([snapshot.version, JSON.parse(snapshot.manifest).version], [1, 1]);
  });

  test('stops a backup before an update until each lost file is accepted', async (t) => {
    const { runner, repoDir, lose } = await losing(t);
    await lose();
    await assert.rejects(runner.backUp(request({ kind: 'before-update' })), reason('files_lost', 'data'));
    assert.deepEqual(await names(repoDir), []);
    let status = await runner.status();
    assert.deepEqual(status.leftOut, [{ sha256: sha(PLAN_TEXT), uses: USES, accepted: false, reason: 'missing' }]);

    // A name that is not on the list accepts nothing.
    status = await runner.accept([{ sha256: sha('another file'), reason: 'missing', uses: [] }]);
    assert.equal(status.leftOut[0]!.accepted, false);
    status = await runner.accept((await runner.status()).leftOut);
    assert.equal(status.leftOut[0]!.accepted, true);

    await runner.backUp(request({ kind: 'before-update' }));
    status = await runner.status();
    assert.deepEqual([status.lostFiles, status.leftOut[0]!.accepted, status.lastError], [1, true, null]);
    assert.deepEqual(warningsOn(status, 1), ['files_missing_accepted']);
    assert.equal((await names(repoDir)).length, 1);
  });

  test('is forgotten when it is back, and asked about again if it goes again', async (t) => {
    const { runner, repoDir, lose, putBack } = await losing(t);
    await lose();
    await runner.backUp(request());
    await runner.accept((await runner.status()).leftOut);
    await putBack();
    const back = await runner.backUp(request({ kind: 'manual' }));
    assert.deepEqual([back.status.lostFiles, back.status.leftOut, warningsOn(back.status, 1)], [0, [], []]);
    assert.equal((await readSnapshot(await open(repoDir), back.name)).snapshot.version, 1);
    // Gone again from disk, but now the store has it: not lost.
    await lose();
    const again = await runner.backUp(request({ kind: 'manual' }));
    assert.deepEqual([again.status.badFiles, again.status.lostFiles], [1, 0]);
  });

  test('is taken from any backup in the store, also one this host does not list', async (t) => {
    const { runner, repoDir, root, paths, lose, state } = await losing(t);
    await runner.backUp(request({ kind: 'manual' }));
    await stateStore(paths.stateFile).save({ ...(await state()), known: [] });
    await lose();
    const { name, status } = await runner.backUp(request({ kind: 'manual' }));
    assert.deepEqual([status.badFiles, status.lostFiles], [1, 0]);
    const out = join(root, 'restored');
    await restoreBackup(await open(repoDir), name, out);
    assert.equal(await readFile(join(out, 'blobs', PLAN), 'utf8'), PLAN_TEXT);
  });

  test('is taken from the store when no backup names it any more', async (t) => {
    const { runner, repoDir, lose } = await losing(t);
    const first = await runner.backUp(request({ kind: 'manual' }));
    await rm(join(repoDir, 'snapshots', first.name));
    await lose();
    const { status } = await runner.backUp(request({ kind: 'manual' }));
    assert.deepEqual([status.badFiles, status.lostFiles], [1, 0]);
  });

  test('keeps the backups that may still hold a copy from being cleaned up', async (t) => {
    const { runner, repoDir, lose, spoilObject, day } = await losing(t);
    const first = await runner.backUp(request({ retention: oneADay }));
    await spoilObject();
    await lose();
    const made: string[] = [];
    for (const n of [2, 3, 4]) {
      day(n);
      made.push((await runner.backUp(request({ retention: oneADay }))).name);
    }
    // The one of day 1 names the lost file. Of those that do not, the retention still keeps one.
    assert.deepEqual(await names(repoDir), [first.name, made.at(-1)!].sort());
  });

  /** Reading the plan's object in the store fails, and everything else in the folder reads. */
  async function unreadableStore(t: Parameters<typeof ready>[0]) {
    const fault = { object: '' };
    const set = await losing(t, {
      io: faultyIo((op, path) => {
        if (fault.object && op === 'open' && path.endsWith(fault.object)) throw errno('EIO');
      }),
    });
    const spoil = async () => (fault.object = basename(await set.objectFile()));
    return { ...set, fault, spoil };
  }
  const leftOut = (reason: 'missing' | 'unreadable', accepted = false, uses = USES) => [{ sha256: sha(PLAN_TEXT), reason, uses, accepted }];

  test('lists a file whose copy the store cannot read, and goes on', async (t) => {
    const { runner, repoDir, root, lose, spoil, fault, state } = await unreadableStore(t);
    const first = await runner.backUp(request({ kind: 'manual' }));
    await lose();
    await spoil();
    const { status } = await runner.backUp(request());
    assert.deepEqual(status.leftOut, leftOut('unreadable'));
    assert.deepEqual([status.lostFiles, status.unreadableFiles], [0, 1]);
    assert.ok(warningsOn(status, 1).includes('files_unreadable'));
    assert.ok(!warningsOn(status, 1).includes('files_missing'));

    // Also once the backup that listed it has been removed.
    await runner.remove(BACKUP_KEY, first.name);
    assert.deepEqual((await runner.backUp(request({ kind: 'manual' }))).status.leftOut, leftOut('unreadable'));
    assert.ok(await stat(await (async () => join(repoDir, 'objects', fault.object.slice(0, 2), fault.object))()));

    // Readable again: used, and nothing is left of the warnings about it.
    fault.object = '';
    const back = await runner.backUp(request({ kind: 'manual' }));
    assert.deepEqual([back.status.leftOut, back.status.damaged, warningsOn(back.status, 1)], [[], 0, ['files_repairable']]);
    assert.deepEqual((await state()).damaged, []);
    const out = join(root, 'restored');
    await restoreBackup(await open(repoDir), back.name, out);
    assert.equal(await readFile(join(out, 'blobs', PLAN), 'utf8'), PLAN_TEXT);
  });

  test('still fails the backup when the whole folder cannot be read', async (t) => {
    const fault = { dir: '' };
    const { runner, repoDir, lose, state } = await losing(t, {
      io: faultyIo((_, path) => {
        if (fault.dir && path.startsWith(fault.dir)) throw errno('EIO');
      }),
    });
    await runner.backUp(request({ kind: 'manual' }));
    await lose();
    fault.dir = repoDir;
    await assert.rejects(runner.backUp(request()));
    assert.deepEqual((await state()).leftOut, []);
  });

  /** The plan is on disk and the dump found it bad; opening it here gives `code`. */
  async function heldFile(t: Parameters<typeof ready>[0], code: string, times = Infinity) {
    const fault = { left: 0 };
    const set = await losing(t, {
      io: faultyIo((op, path) => {
        // Only a file that is there can be held.
        if (fault.left > 0 && op === 'open' && path.endsWith('plan') && existsSync(path)) {
          fault.left--;
          throw errno(code);
        }
      }),
    });
    const hold = () => {
      set.bad.on = true;
      fault.left = times;
    };
    const release = () => {
      set.bad.on = false;
      fault.left = 0;
    };
    return { ...set, hold, release };
  }

  for (const code of ['EACCES', 'EPERM', 'EBUSY', 'UNKNOWN', 'EIO']) {
    test(`is made without a file that cannot be read now (${code}), and says so until it can`, async (t) => {
      const { runner, repoDir, hold, release } = await heldFile(t, code);
      hold();
      await assert.rejects(runner.backUp(request({ kind: 'before-update' })), reason('files_unreadable', 'data'));
      assert.deepEqual(await names(repoDir), []);
      let status = await runner.status();
      assert.deepEqual(status.leftOut, leftOut('unreadable'));
      assert.deepEqual(warningsOn(status, 1), ['files_unreadable']);

      status = await runner.accept((await runner.status()).leftOut);
      assert.deepEqual([status.lastError, warningsOn(status, 1)], [null, ['files_missing_accepted']]);
      await runner.backUp(request({ kind: 'before-update' }));

      release();
      const back = await runner.backUp(request({ kind: 'manual' }));
      assert.deepEqual([back.status.leftOut, warningsOn(back.status, 1)], [[], []]);
      assert.equal((await readSnapshot(await open(repoDir), back.name)).snapshot.version, 1);
    });
  }

  test('is not accepted for a reason or a use the person was not shown', async (t) => {
    const { runner, bad, hold, file } = await heldFile(t, 'EACCES');
    hold();
    const shown = (await runner.backUp(request())).status.leftOut;
    bad.uses = [...USES, { project: 'Fictional Annex', document: 'A-102 Roof plan' }];
    await runner.backUp(request());
    await assert.rejects(runner.accept(shown), reason('files_changed', 'data'));
    bad.uses = USES;
    await rm(file);
    await runner.backUp(request());
    await assert.rejects(runner.accept(shown), reason('files_changed', 'data'));
    assert.deepEqual((await runner.status()).leftOut, leftOut('missing'));
    // Shown the worse, a yes holds for the better.
    await runner.accept([{ sha256: sha(PLAN_TEXT), reason: 'missing', uses: USES }]);
    assert.deepEqual((await runner.status()).leftOut, leftOut('missing', true));
  });

  test('keeps the backup that holds a file a person has accepted as unreadable', async (t) => {
    // While copies are looked for, the store's one is not found, and is so neither read nor taken for
    // damaged. By the clean-up it is there again, and the backup that names it is a whole one.
    const fault = { object: '' };
    const file = { held: false };
    const set = await losing(t, {
      io: faultyIo((op, path) => {
        if (fault.object && op === 'lstat' && path.endsWith(fault.object)) throw errno('ENOENT');
        if (file.held && op === 'open' && path.endsWith('plan')) throw errno('EACCES');
      }),
    });
    const retention = { keepDaily: 1, keepWeekly: 1 };
    const first = await set.runner.backUp(request({ kind: 'manual', retention }));
    const object = basename(await set.objectFile());
    file.held = true;
    set.bad.on = true;
    const made: string[] = [];
    for (const n of [14, 15, 16]) {
      set.day(n);
      fault.object = object;
      const onProgress = ({ step }: { step: string }) => void (step === 'cleaning' && (fault.object = ''));
      made.push((await set.runner.backUp(request({ kind: 'manual', retention }), { onProgress })).name);
      await set.runner.accept((await set.runner.status()).leftOut);
    }
    assert.deepEqual((await set.runner.status()).leftOut, leftOut('unreadable', true));
    assert.deepEqual(await names(set.repoDir), [first.name, made.at(-1)!].sort());
  });

  for (const what of ['object', 'backup'] as const) {
    test(`is not called missing when a ${what} that may hold it is from a newer version`, async (t) => {
      const { runner, repoDir, lose, objectFile } = await losing(t);
      const first = await runner.backUp(request({ kind: 'manual' }));
      const newer = what === 'object' ? await objectFile() : join(repoDir, 'snapshots', first.name);
      const bytes = await readFile(newer);
      bytes[4] = 2;
      await writeFile(newer, bytes);
      if (what === 'backup') await rm(await objectFile());
      await lose();
      const { status } = await runner.backUp(request({ kind: 'manual' }));
      assert.deepEqual(status.leftOut, leftOut('unreadable'));
    });
  }

  test('is not called missing when an older backup that may hold it cannot be read', async (t) => {
    const fault = { backup: '' };
    const { runner, lose, objectFile } = await losing(t, {
      io: faultyIo((op, path) => {
        if (fault.backup && op === 'open' && path.endsWith(fault.backup)) throw errno('EIO');
      }),
    });
    fault.backup = (await runner.backUp(request({ kind: 'manual' }))).name;
    await rm(await objectFile());
    await lose();
    const { status } = await runner.backUp(request({ kind: 'manual' }));
    assert.deepEqual(status.leftOut, leftOut('unreadable'));
  });

  test('is not made while the folder of the stored files cannot be listed, also with a copy in the store', async (t) => {
    const fault = { dir: '' };
    const { runner, bad, paths } = await losing(t, {
      io: faultyIo((op, path) => {
        if (op === 'readdir' && path === fault.dir) throw errno('EACCES');
      }),
    });
    await runner.backUp(request({ kind: 'manual' }));
    fault.dir = paths.blobDir;
    bad.on = true;
    await assert.rejects(runner.backUp(request({ kind: 'manual' })), reason('io_error', 'data'));
  });

  test('names two files that are one to Windows in the error of the backup', async (t) => {
    const set = await ready(t, {
      dump: async (dumpRequest) => {
        await fakeDump(() => 'a dump')(dumpRequest);
        const path = join(dumpRequest.outDir, 'manifest.json');
        const manifest = JSON.parse(await readFile(path, 'utf8')) as { blobs: { path: string }[] };
        const plan = manifest.blobs.find((blob) => blob.path === PLAN)!;
        manifest.blobs.push({ ...plan, path: 'projects/alpha/PLAN' });
        await writeFile(path, JSON.stringify(manifest));
      },
    });
    await assert.rejects(set.runner.backUp(request()), (err) => {
      assert.deepEqual((err as RunnerError).reason.entries, [PLAN, 'projects/alpha/PLAN']);
      return true;
    });
  });

  test('waits for a lock that passes', async (t) => {
    const { runner, hold } = await heldFile(t, 'EBUSY', 2);
    hold();
    const { status } = await runner.backUp(request());
    assert.deepEqual(status.leftOut, []);
  });

  test('still fails for an error that says nothing of the file', async (t) => {
    const { runner, hold, repoDir, state } = await heldFile(t, 'EMFILE');
    hold();
    await assert.rejects(runner.backUp(request()), reason('io_error', 'data'));
    assert.deepEqual((await state()).leftOut, []);
    assert.deepEqual(await names(repoDir), []);
  });

  test('is asked about again for a new use, and once a file that could not be read is gone', async (t) => {
    const { runner, bad, hold, file } = await heldFile(t, 'EACCES');
    hold();
    await runner.backUp(request());
    await runner.accept((await runner.status()).leftOut);
    assert.deepEqual((await runner.backUp(request())).status.leftOut, leftOut('unreadable', true));
    const more = [...USES, { project: 'Fictional Annex', document: 'A-102 Roof plan' }];
    bad.uses = more;
    assert.deepEqual((await runner.backUp(request())).status.leftOut, leftOut('unreadable', false, more));
    await runner.accept((await runner.status()).leftOut);
    await rm(file);
    assert.deepEqual((await runner.backUp(request())).status.leftOut, leftOut('missing', false, more));
  });

  test('is asked about again after it was back, even when the run that saw that failed', async (t) => {
    const detail = 'projects/alpha/detail';
    const listed = { paths: [PLAN, detail] };
    const fault = { on: false };
    const set = await ready(t, {
      dump: async (dumpRequest) => {
        await fakeDump(() => 'a dump')(dumpRequest);
        const bad = listed.paths.map((path) => ({ path, sha256: sha(BLOBS[path as keyof typeof BLOBS]) }));
        await writeFile(join(dumpRequest.outDir, 'bad-files.json'), JSON.stringify(bad));
      },
      io: faultyIo((op, path) => {
        if (fault.on && op === 'open' && path.endsWith('detail')) throw errno('EMFILE');
      }),
    });
    for (const path of listed.paths) await rm(join(set.paths.blobDir, path));
    await set.runner.backUp(request());
    await set.runner.accept((await set.runner.status()).leftOut);

    // The plan is back, and the run that finds that out fails over the other.
    await writeFile(join(set.paths.blobDir, PLAN), PLAN_TEXT);
    listed.paths = [detail];
    await writeFile(join(set.paths.blobDir, detail), 'Scribbled over');
    fault.on = true;
    await assert.rejects(set.runner.backUp(request()), reason('io_error', 'data'));
    fault.on = false;
    await rm(join(set.paths.blobDir, PLAN));
    await rm(join(set.paths.blobDir, detail));
    await rm(join(set.repoDir, 'snapshots'), { recursive: true });
    await rm(join(set.repoDir, 'objects'), { recursive: true });
    await mkdir(join(set.repoDir, 'objects'));
    listed.paths = [PLAN, detail];
    const { status } = await set.runner.backUp(request());
    assert.deepEqual(status.leftOut.map((entry) => [entry.sha256, entry.accepted]), [[sha(PLAN_TEXT), false], [sha(BLOBS[detail]), true]]);
  });

  test('says when choosing a backup to restore how many files it lacks', async (t) => {
    const { runner, lose } = await losing(t);
    await runner.backUp(request({ kind: 'manual' }));
    await lose();
    const whole = await runner.list(BACKUP_KEY);
    assert.deepEqual([whole[0]!.missingFiles, whole[0]!.unreadableFiles], [undefined, undefined]);
    const { runner: other, lose: loseIt, repoDir } = await losing(t);
    await loseIt();
    await other.backUp(request());
    const [info] = await other.list(BACKUP_KEY);
    assert.deepEqual([info!.status, info!.missingFiles, info!.unreadableFiles], ['ok', 1, undefined]);
    const found = await other.restorable({ folder: dirname(repoDir), recoveryKey: RECOVERY_KEY });
    assert.equal(found.stores[0]!.backups[0]!.missingFiles, 1);
  });

  test('is on the record of the store that a restore makes, unaccepted', async (t) => {
    const { runner, repoDir, root, drive } = await losing(t);
    const stateFile = join(root, 'restored-state.json');
    await runner.newStore({
      folder: drive, store: basename(repoDir), recoveryKey: RECOVERY_KEY, backupKey: Buffer.alloc(32, 9), stateFile,
      leftOut: leftOut('missing'),
    });
    const status = await savedStatus(stateStore(stateFile));
    assert.deepEqual([status.leftOut, status.lostFiles], [leftOut('missing'), 1]);
    assert.ok(warningsOn(status, 1).includes('files_missing'));
  });

  test('is not declared lost when the folder of the stored files is not there', async (t) => {
    const { runner, bad, paths, repoDir, state } = await losing(t);
    bad.on = true;
    await rm(paths.blobDir, { recursive: true });
    await assert.rejects(runner.backUp(request()), reason('io_error', 'data'));
    assert.deepEqual((await state()).leftOut, []);
    assert.deepEqual(await names(repoDir), []);
  });

  test('is not one that reads well when looked at again', async (t) => {
    const { runner, bad, repoDir } = await losing(t);
    bad.on = true;
    const { name, status } = await runner.backUp(request());
    assert.deepEqual([status.badFiles, status.lostFiles], [1, 0]);
    assert.equal((await readSnapshot(await open(repoDir), name)).snapshot.version, 1);
  });
});
