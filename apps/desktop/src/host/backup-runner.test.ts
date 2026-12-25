import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { describe } from 'node:test';
import { fileURLToPath } from 'node:url';
import { errno, faultyIo, makeSource, RECOVERY_KEY, sha } from '../../test/backup-helpers';
import { BACKUP_KEY, ready, request } from '../../test/backup-runner-helpers';
import type { Job } from '../../test/backup-runner-killed';
import { listBackups, restoreBackup, verifyBackups } from './backup-read';
import { RunnerError } from './backup-reason';
import { openRepository } from './backup-repo';
import type { BackupRunner, Progress } from './backup-runner';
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

  test('stops for a backup that has gone, until a person decides', async (t) => {
    const { runner, repoDir, state, made, day } = await days(t);
    const saved = await readFile(join(repoDir, 'snapshots', made[0]!));
    await rm(join(repoDir, 'snapshots', made[0]!));
    const first = await runner.backUp(request({ retention: oneADay }));
    assert.deepEqual(first.status.missing, [made[0]]);
    assert.ok((await state()).known.includes(made[0]!));
    assert.equal((await names(repoDir)).length, 3);

    // Back again: it is for the person to say so.
    await writeFile(join(repoDir, 'snapshots', made[0]!), saved);
    assert.deepEqual((await runner.backUp(request({ retention: oneADay }))).status.missing, [made[0]]);
    assert.equal((await names(repoDir)).length, 5);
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
