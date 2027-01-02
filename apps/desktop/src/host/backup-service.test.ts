import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, test, type TestContext } from 'node:test';
import { BLOBS, makeSource, sha } from '../../test/backup-helpers';
import { inProcessBackups } from '../../test/backup-in-process';
import { FakeHost, SECRETS } from '../../test/fake-host';
import { testCipher } from '../../test/test-cipher';
import { makeTempDir, removeTempDir } from '../safe';
import type { Dump } from './backup-dump';
import { listBackups } from './backup-read';
import { openWithRecoveryKey } from './backup-repo';
import { BackupClient } from './backup-client';
import { RunnerError } from './backup-reason';
import { folderLabel, HostBackups } from './backup-service';
import { HostError, hostPaths } from './config';
import { holdsNothing } from './empty-database';
import { parseRecoveryKey, recoveryKeyGroups } from './recovery-key';

const INPUT = { displayName: 'Studio PC', name: 'Sam Example', email: 'sam@example.com', password: 'a long password' };

/** A set up host, its real files in a temporary folder, with a folder to back up to. */
/** Holds what the backup process opens of one folder of the store, until it is told to stop or let go. */
function heldStore() {
  let on = '';
  let wait = Promise.resolve();
  let release = () => {};
  return {
    hold(folder: 'objects' | 'snapshots', atMostMs = 5_000) {
      let reached!: () => void;
      const begun = new Promise<void>((resolve) => (reached = resolve));
      on = folder;
      let done!: () => void;
      wait = new Promise<void>((resolve) => (done = resolve));
      const timer = setTimeout(done, atMostMs);
      release = () => setImmediate(() => (clearTimeout(timer), done()));
      this.reached = reached;
      return begun;
    },
    release: () => release(),
    reached: () => {},
    async open(path: string) {
      if (!on || !path.split(/[\\/]/).includes(on)) return;
      this.reached();
      await wait;
    },
  };
}

async function host(t: TestContext, { empty = false, isEmpty = async () => empty }: { empty?: boolean; isEmpty?: () => Promise<boolean> } = {}) {
  const store = heldStore();
  const root = makeTempDir('redcolumn-service-test-');
  const paths = hostPaths(root);
  const drive = path.join(root, 'usb');
  await fs.mkdir(drive);
  for (const [name, data] of Object.entries(BLOBS)) {
    await fs.mkdir(path.dirname(path.join(paths.blobs, name)), { recursive: true });
    await fs.writeFile(path.join(paths.blobs, name), data);
  }
  const world = new FakeHost();
  world.parts.paths = paths;
  world.secrets = { ...SECRETS, backupKey: randomBytes(32).toString('base64url') };
  let dumps = 0;
  /** What the next dump does instead. */
  const dumping: { instead?: Dump } = {};
  const processes = inProcessBackups(async (request, signal) => {
    if (dumping.instead) return dumping.instead(request, signal);
    await makeSource(request.outDir, `dump ${++dumps}`, BLOBS);
  }, () => new Date(world.clock.now()), {
    open: (async (...args: Parameters<typeof fs.open>) => {
      await store.open(String(args[0]));
      return fs.open(...args);
    }) as typeof fs.open,
  });
  const logged: string[] = [];
  const open = () => new HostBackups({
    parts: world.parts,
    // Lets go of what is held once the process is told to stop it.
    startProcess: () => {
      const child = processes.start();
      return {
        ...child,
        post: (message) => {
          child.post(message);
          if ((message as { op?: string }).op === 'cancel') store.release();
        },
      };
    },
    admin: { node: process.execPath, args: [path.join(root, 'host-admin.mjs')] },
    cipher: testCipher,
    now: () => new Date(world.clock.now()),
    isEmpty,
    log: (event, code) => logged.push(`${event} ${code ?? ''}`),
  });
  const service = open();
  t.after(async () => {
    await service.shutdown();
    removeTempDir(root);
  });
  await service.initialize();
  await service.controller.setUp(INPUT);
  const shown = async () => (await service.recoveryKey())!;
  const chooseAndConfirm = async () => {
    assert.deepEqual(await service.chooseFolder(drive), { ok: true });
    const key = await shown();
    assert.deepEqual(await service.confirmRecoveryKey(key.split('-').at(-1)!), { ok: true });
    return key;
  };
  /** The backups in the folder in use, read with the recovery key. */
  const backups = async (key: string) => {
    const parsed = parseRecoveryKey(key);
    assert.ok(parsed.ok);
    const repo = await openWithRecoveryKey(world.config!.backup.folder!, parsed.key);
    return listBackups(repo);
  };
  return { store, open, root, paths, drive, world, service, processes, dumping, logged, shown, chooseAndConfirm, backups };
}

/** A dump that runs until it is told to stop, and says when it has begun. */
function endlessDump() {
  let began!: () => void;
  const started = new Promise<void>((resolve) => (began = resolve));
  let ended = false;
  const dump: Dump = (_request, signal) =>
    new Promise((_resolve, reject) => {
      began();
      signal!.addEventListener('abort', () => {
        ended = true;
        reject(new RunnerError('cancelled', 'data'));
      });
    });
  return { dump, started, ended: () => ended };
}

describe('choosing the folder and the recovery key', () => {
  test('shows one key until its last group confirms it, also after a restart', async (t) => {
    const h = await host(t);
    assert.equal(await h.service.recoveryKey(), null);
    assert.deepEqual(await h.service.chooseFolder(h.drive), { ok: true });
    const key = await h.shown();
    assert.match(key, /^([0-9A-Z]{4}-){8}[0-9A-Z]{4}$/);
    assert.equal(await h.shown(), key);
    // As the next run of the app reads it.
    assert.equal(await h.open().recoveryKey(), key);
    assert.deepEqual((await h.service.status()).warnings, ['recovery_key_unconfirmed']);
    assert.deepEqual(await h.service.confirmRecoveryKey('0000'), { ok: false, code: 'wrong_group' });
    assert.equal(await h.shown(), key);
    // Encrypted where it is kept.
    const kept = await fs.readFile(path.join(h.paths.instance, 'recovery.bin'));
    assert.equal(kept.subarray(0, 4).toString(), 'enc:');
    const parsed = parseRecoveryKey(key);
    assert.ok(parsed.ok && !kept.includes(parsed.key) && !kept.includes(parsed.key.toString('hex')));

    assert.deepEqual(await h.service.confirmRecoveryKey(key.split('-').at(-1)!.toLowerCase()), { ok: true });
    assert.equal(await h.service.recoveryKey(), null);
    await assert.rejects(fs.stat(path.join(h.paths.instance, 'recovery.bin')), { code: 'ENOENT' });
    assert.equal(h.world.config!.backup.recoveryKeyConfirmed, true);
    assert.equal((await h.service.status()).recoveryKey, 'confirmed');
    // It opens the backups.
    assert.deepEqual(await h.backups(key), []);
  });

  test('keeps the same key when the folder could not be used the first time', async (t) => {
    const h = await host(t);
    const missing = path.join(h.root, 'not-there');
    const failed = await h.service.chooseFolder(missing);
    assert.equal(failed.ok, false);
    const key = await h.shown();
    assert.deepEqual(await h.service.chooseFolder(h.drive), { ok: true });
    assert.equal(await h.shown(), key);
  });

  test('needs the written key, or a new one, to use another folder once confirmed', async (t) => {
    const h = await host(t);
    const key = await h.chooseAndConfirm();
    const first = h.world.config!.backup.folder;
    const other = path.join(h.root, 'share');
    await fs.mkdir(other);
    assert.deepEqual(await h.service.chooseFolder(other), { ok: false, code: 'recovery_key_needed' });
    assert.deepEqual(await h.service.chooseFolder(other, { recoveryKey: 'ABCD' }), { ok: false, code: 'recovery_key_typo' });
    const wrong = recoveryKeyGroups(Buffer.alloc(20, 9)).join(' ');
    assert.deepEqual(await h.service.chooseFolder(other, { recoveryKey: wrong }), { ok: false, code: 'wrong_recovery_key' });
    assert.equal(h.world.config!.backup.folder, first);

    assert.deepEqual(await h.service.chooseFolder(other, { recoveryKey: key }), { ok: true });
    assert.equal(path.dirname(h.world.config!.backup.folder!), other);
    assert.equal(h.world.config!.backup.recoveryKeyConfirmed, true);
    assert.equal(await h.service.recoveryKey(), null);
    // The one left behind is not touched.
    await fs.stat(path.join(first!, 'repo.json'));
  });

  test('a new key is unconfirmed, and is dropped if the folder cannot be used', async (t) => {
    const h = await host(t);
    const key = await h.chooseAndConfirm();
    const failed = await h.service.chooseFolder(path.join(h.root, 'not-there'), { newRecoveryKey: true });
    assert.equal(failed.ok, false);
    assert.equal(await h.service.recoveryKey(), null);
    assert.equal((await h.service.status()).recoveryKey, 'confirmed');

    assert.deepEqual(await h.service.chooseFolder(h.drive, { newRecoveryKey: true }), { ok: true });
    const next = await h.shown();
    assert.notEqual(next, key);
    assert.equal(h.world.config!.backup.recoveryKeyConfirmed, false);
    assert.deepEqual(await h.backups(next), []);
    await assert.rejects(h.backups(key), { code: 'wrong_recovery_key' });
  });
});

describe('replacing a recovery key that was never confirmed', () => {
  const replace = { newRecoveryKey: true };
  async function backedUp(t: TestContext) {
    const h = await host(t);
    assert.deepEqual(await h.service.chooseFolder(h.drive), { ok: true });
    const key = await h.shown();
    await h.service.controller.start();
    assert.deepEqual(await h.service.backUpNow(), { ok: true });
    return { h, key };
  }

  test('asks nothing where no backup was made with it', async (t) => {
    const h = await host(t);
    assert.deepEqual(await h.service.chooseFolder(h.drive), { ok: true });
    const key = await h.shown();
    assert.deepEqual(await h.service.chooseFolder(h.drive, replace), { ok: true });
    assert.notEqual(await h.shown(), key);
  });

  test('is refused where backups need it, until their loss is accepted', async (t) => {
    const { h, key } = await backedUp(t);
    assert.deepEqual(await h.service.chooseFolder(h.drive, replace), { ok: false, code: 'recovery_key_unconfirmed' });
    assert.equal(await h.shown(), key);
    assert.deepEqual(await h.service.chooseFolder(h.drive, { ...replace, loseKey: true }), { ok: true });
    const next = await h.shown();
    assert.notEqual(next, key);
    // Nothing was made with the new one.
    assert.deepEqual(await h.service.chooseFolder(h.drive, replace), { ok: true });
  });

  test('still counts the backups in a folder that was left', async (t) => {
    const { h, key } = await backedUp(t);
    const other = path.join(h.root, 'share');
    await fs.mkdir(other);
    assert.deepEqual(await h.service.chooseFolder(other), { ok: true });
    assert.equal((await h.service.status()).lastSuccess, null);
    assert.deepEqual(await h.service.chooseFolder(other, replace), { ok: false, code: 'recovery_key_unconfirmed' });
    assert.equal(await h.shown(), key);
  });

  test('keeps the earlier key where the folder cannot be used', async (t) => {
    const { h, key } = await backedUp(t);
    const failed = await h.service.chooseFolder(path.join(h.root, 'not-there'), { ...replace, loseKey: true });
    assert.equal(failed.ok, false);
    assert.equal(await h.shown(), key);
    assert.deepEqual(await h.service.chooseFolder(h.drive, replace), { ok: false, code: 'recovery_key_unconfirmed' });
  });
});

describe('backing up', () => {
  test('now, only while hosting, and the status says when without any path', async (t) => {
    const h = await host(t);
    const key = await h.chooseAndConfirm();
    assert.deepEqual(await h.service.backUpNow(), { ok: false, code: 'not_running' });
    await h.service.controller.start();
    assert.deepEqual(await h.service.backUpNow(), { ok: true });
    assert.deepEqual((await h.backups(key)).map((b) => [b.kind, b.status]), [['manual', 'ok']]);
    const status = await h.service.status();
    assert.equal(status.lastSuccess, new Date(h.world.clock.now()).toISOString());
    assert.equal(status.lastError, null);
    assert.deepEqual(status.warnings, []);
    assert.deepEqual(status.folder, folderLabel(h.world.config!.backup.folder!));
    assert.equal(status.folder!.name, 'usb');
    const told = JSON.stringify(status);
    for (const secret of [h.root, path.basename(h.root), ...Object.values(h.world.secrets!), key]) {
      assert.ok(!told.includes(JSON.stringify(secret).slice(1, -1)), 'the status holds a path or a secret');
    }
  });

  test('on the schedule while running, once for the day', async (t) => {
    const h = await host(t);
    const key = await h.chooseAndConfirm();
    await h.service.wake();
    assert.deepEqual(await h.backups(key), [], 'not while stopped');
    await h.service.controller.start();
    await h.service.wake();
    await h.service.wake();
    assert.deepEqual((await h.backups(key)).map((b) => b.kind), ['scheduled']);
    assert.equal(h.service.controller.state().phase, 'running');
  });

  test('a stop cancels a running backup and leaves the service usable', async (t) => {
    const h = await host(t);
    await h.chooseAndConfirm();
    await h.service.controller.start();
    const endless = endlessDump();
    h.dumping.instead = endless.dump;
    const backup = h.service.backUpNow();
    await endless.started;
    assert.equal((await h.service.stop()).phase, 'stopped');
    assert.equal(endless.ended(), true);
    assert.deepEqual(await backup, { ok: false, code: 'cancelled' });
    assert.equal(await h.service.mayStillRun(), false);
    h.dumping.instead = undefined;
    assert.equal((await h.service.controller.start()).phase, 'running');
    assert.deepEqual(await h.service.backUpNow(), { ok: true });
  });

  test('stopping cancels a running backup, waits for it, and then stops the server', async (t) => {
    const h = await host(t);
    await h.chooseAndConfirm();
    await h.service.controller.start();
    const endless = endlessDump();
    h.dumping.instead = endless.dump;
    const backup = h.service.backUpNow();
    await endless.started;
    h.world.log.length = 0;
    const order: string[] = [];
    void backup.then(() => order.push('backup'));
    const { server } = h.world;
    void server.ended.then(() => order.push(endless.ended() ? 'server after the dump ended' : 'server first'));
    const state = await h.service.shutdown();
    assert.equal(state.phase, 'stopped');
    assert.equal(state.mayStillRun, false);
    assert.deepEqual(await backup, { ok: false, code: 'cancelled' });
    assert.equal(order.includes('server after the dump ended'), true);
    assert.equal(h.processes.alive, 0);
    assert.equal(h.world.processes, 0);
  });
});

describe('what the screens ask of the backups', () => {
  test('are listed, checked and removed', async (t) => {
    const h = await host(t);
    await h.chooseAndConfirm();
    await h.service.controller.start();
    assert.deepEqual(await h.service.backUpNow(), { ok: true });
    const listed = await h.service.list();
    assert.ok(listed.ok, JSON.stringify(listed));
    const [backup] = listed.backups;
    assert.deepEqual([backup!.kind, backup!.status], ['manual', 'ok']);
    const checked = await h.service.verify();
    assert.ok(checked.ok, JSON.stringify(checked));
    assert.deepEqual(checked.result, { backups: [{ name: backup!.name, problem: null }], damaged: [], missing: [] });
    assert.deepEqual(await h.service.decide([]), { ok: true });
    assert.deepEqual(await h.service.remove(backup!.name), { ok: true });
    assert.deepEqual(await h.service.list(), { ok: true, backups: [] });
    assert.equal(h.processes.alive, 0);
  });

  // It would hang, not fail, if a call waited for the backup.
  test('are not touched while one is being made', { timeout: 60_000 }, async (t) => {
    const h = await host(t);
    await h.chooseAndConfirm();
    await h.service.controller.start();
    const endless = endlessDump();
    h.dumping.instead = endless.dump;
    const backup = h.service.backUpNow();
    await endless.started;
    const busy = { ok: false, code: 'busy' };
    assert.deepEqual(await h.service.list(), busy);
    assert.deepEqual(await h.service.verify(), busy);
    assert.deepEqual(await h.service.decide([]), busy);
    assert.deepEqual(await h.service.remove('20000101T000000Z-0011223344556677'), busy);
    await h.service.shutdown();
    await backup;
  });
});

describe('a check or a list that is under way', () => {
  const cancelled = { ok: false, code: 'cancelled' };
  async function backedUp(t: TestContext) {
    const h = await host(t);
    await h.chooseAndConfirm();
    await h.service.controller.start();
    assert.deepEqual(await h.service.backUpNow(), { ok: true });
    return h;
  }

  test('is stopped when the person cancels it', async (t) => {
    const h = await backedUp(t);
    const begun = h.store.hold('objects');
    const checking = h.service.verify();
    await begun;
    h.service.cancelVerify();
    assert.deepEqual(await checking, cancelled);
  });

  test('is stopped for an update, which does not wait for it', async (t) => {
    const h = await backedUp(t);
    await h.service.controller.stop();
    const begun = h.store.hold('objects');
    const checking = h.service.verify();
    await begun;
    h.world.behaviours = [{ kind: 'migrations-pending', count: 2 }];
    assert.equal((await h.service.controller.start()).phase, 'running');
    assert.deepEqual(await checking, cancelled);
  });

  test('is stopped for a restore', async (t) => {
    const h = await backedUp(t);
    const begun = h.store.hold('objects');
    const checking = h.service.verify();
    await begun;
    const restoring = h.service.restore({ folder: h.drive, store: 'none', name: 'none', recoveryKey: 'mistyped', confirmOldHostOff: true });
    assert.deepEqual(await checking, cancelled);
    await restoring;
  });

  const ASIDE = 'instance.before-restore-20260102T030405Z-0011aabb';
  const MARK = '2001-02-03T04:05:06.000Z';
  /** A second workspace, whose record of backups can be told from the live one's. */
  async function withAnother(t: TestContext, name = ASIDE) {
    const h = await backedUp(t);
    await h.service.controller.stop();
    // The stand-in host writes no files: a workspace is one with these.
    await fs.writeFile(path.join(h.paths.instance, 'host.json'), JSON.stringify(h.world.config));
    await fs.mkdir(path.join(h.paths.instance, 'pgdata'), { recursive: true });
    await fs.writeFile(path.join(h.paths.instance, 'pgdata', 'PG_VERSION'), '17');
    const aside = path.join(h.paths.root, name);
    await fs.cp(h.paths.instance, aside, { recursive: true });
    const record = path.join(aside, 'backup-state.json');
    await fs.writeFile(record, JSON.stringify({ ...JSON.parse(await fs.readFile(record, 'utf8')), lastSuccess: MARK }));
    const mark = async () => (JSON.parse(await fs.readFile(path.join(h.paths.instance, 'backup-state.json'), 'utf8')) as { lastSuccess: string }).lastSuccess;
    return { ...h, mark };
  }

  test('how a restore went is kept until the page has seen it', async (t) => {
    const { service, drive, world } = await host(t);
    assert.equal(await service.restoreOutcome(), null);
    await service.restore({ folder: drive, store: 'none', name: 'none', recoveryKey: 'mistyped', confirmOldHostOff: true });
    assert.deepEqual(await service.restoreOutcome(), { at: new Date(world.clock.now()).toISOString(), kind: 'result', result: { ok: false, code: 'recovery_key_typo' } });
    await service.clearRestoreOutcome();
    assert.equal(await service.restoreOutcome(), null);
  });

  for (const [left, phase, staging, outcome] of [
    ['while the new copy was being made', 'building', 'instance.restoring-0011aabbccddeeff', 'interrupted'],
    ['while the new copy was being put in place', 'switching', 'instance.restoring-0011aabbccddeeff', 'resumed'],
    ['while a workspace was being put back', 'switching', ASIDE, null],
  ] as const) {
    test(`a start after the app ended ${left} says ${outcome ?? 'nothing'}`, async (t) => {
      const h = await withAnother(t, staging);
      await h.service.shutdown();
      await fs.writeFile(path.join(h.paths.root, 'restore.json'), JSON.stringify({ version: 1, phase, staging, aside: 'instance.before-restore-20260103T030405Z-0011aabb', madeAt: null }));
      const again = h.open();
      await again.initialize();
      assert.equal((await again.restoreOutcome())?.kind ?? null, outcome);
      await again.shutdown();
    });
  }

  type Another = Awaited<ReturnType<typeof withAnother>>;
  const RESTORED = 'instance.restoring-0011aabbccddeeff';
  const moves: [string, string, (h: Another) => Promise<unknown>][] = [
    ['put back', ASIDE, (h) => h.service.putBack(ASIDE)],
    ['chosen after a restore that cannot be read', RESTORED, async (h) => {
      await fs.writeFile(path.join(h.paths.root, 'restore.json'), 'not a record');
      return h.service.chooseRestore(RESTORED);
    }],
  ];
  for (const [how, name, move] of moves) {
    for (const [what, folder] of [['check', 'objects'], ['list', 'snapshots']] as const) {
      test(`a ${what} never writes over the record of a workspace ${how}`, async (t) => {
        const h = await withAnother(t, name);
        // Only the test lets it go, or the process being told to.
        const begun = h.store.hold(folder, 30_000);
        const asked = what === 'check' ? h.service.verify() : h.service.list();
        await begun;
        assert.deepEqual(await move(h), { ok: true });
        h.store.release();
        await asked;
        assert.equal(await h.mark(), MARK);
      });
    }
  }
});

describe('stopping the whole of hosting', () => {
  /** A set up host with one backup, and a restore of it that is held in the backup process. */
  async function restoring(t: TestContext, running = false) {
    const made = await host(t);
    const key = await made.chooseAndConfirm();
    await made.service.controller.start();
    assert.deepEqual(await made.service.backUpNow(), { ok: true });
    await made.service.controller.stop();
    const found = await made.service.restorable(made.drive, key);
    assert.ok(found.ok);
    const [store] = found.stores;
    if (running) await made.service.controller.start();
    const begun = made.store.hold('objects', 60_000);
    const works: (string | null)[] = [];
    made.service.onActivity(() => works.push(made.service.working()));
    const done = made.service.restore({ folder: made.drive, store: store!.id, name: store!.backups[0]!.name, recoveryKey: key, confirmOldHostOff: true });
    await begun;
    return { ...made, done, works };
  }

  test('a stop calls a restore off, waits for it, and leaves the service usable', async (t) => {
    const { service, done, works } = await restoring(t);
    assert.equal(service.working(), 'restore');
    assert.equal(await service.mayStillRun(), true);
    const stopped = await service.stop();
    assert.equal(stopped.phase, 'stopped');
    assert.deepEqual(await done, { ok: false, code: 'cancelled' });
    assert.equal(service.working(), null);
    assert.equal(await service.mayStillRun(), false);
    assert.equal(works.at(-1), null);
    assert.equal((await service.controller.start()).phase, 'running');
    assert.deepEqual(await service.backUpNow(), { ok: true });
  });

  test('a shutdown calls a restore off and waits for it, and is final', async (t) => {
    const { service, done } = await restoring(t);
    const state = await service.shutdown();
    assert.equal(state.mayStillRun, false);
    assert.equal(service.working(), null);
    assert.deepEqual(await done, { ok: false, code: 'cancelled' });
    await assert.rejects(service.controller.start(), { code: 'shut_down' });
  });

  for (const running of [true, false]) {
    test(`a restore called off ${running ? 'on a running host starts hosting again' : 'on a stopped host leaves it stopped'}`, async (t) => {
      const made = await restoring(t, running);
      made.service.cancelRestore();
      assert.deepEqual(await made.done, { ok: false, code: 'cancelled' });
      for (let i = 0; running && i < 200 && made.service.controller.state().phase !== 'running'; i++) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(made.service.controller.state().phase, running ? 'running' : 'stopped');
    });
  }

  test('nothing else is read or started while a restore runs', async (t) => {
    const { service, done } = await restoring(t);
    await assert.rejects(service.initialize(), { code: 'busy' });
    await assert.rejects(service.controller.start(), { code: 'busy' });
    service.cancelRestore();
    await done;
  });

  for (const way of ['stop', 'shutdown'] as const) {
    test(`a ${way} waits for a workspace that is being deleted`, async (t) => {
      const { service, world } = await host(t);
      const id = 'instance.before-restore-20260101T000000Z-0011aabb';
      await fs.mkdir(path.join(world.parts.paths.root, id));
      let letGo!: () => void;
      const held = new Promise<void>((resolve) => (letGo = resolve));
      let reached!: () => void;
      const begun = new Promise<void>((resolve) => (reached = resolve));
      const rm = fs.rm;
      t.mock.method(fs, 'rm', async (...args: Parameters<typeof fs.rm>) => {
        if (/instance.deleting-/.test(String(args[0]))) {
          reached();
          await held;
        }
        return rm(...args);
      });
      const deleted = service.deleteSetAside(id);
      await begun;
      assert.equal(service.working(), 'workspace');
      assert.equal(await service.mayStillRun(), true);
      let ended = false;
      const stopping = service[way]().then(() => (ended = true));
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(ended, false);
      letGo();
      await stopping;
      assert.deepEqual(await deleted, { ok: true });
      assert.equal(service.working(), null);
    });
  }

  test('a backup due is made when the computer wakes', async (t) => {
    const { service, world, chooseAndConfirm, backups } = await host(t);
    const key = await chooseAndConfirm();
    await service.controller.start();
    await service.wake();
    const before = (await backups(key)).length;
    world.clock.time += 48 * 3600_000;
    await service.wake();
    assert.equal((await backups(key)).length, before + 1);
  });
});

describe('the backup before an update', () => {
  const pending = { kind: 'migrations-pending' as const, count: 2 };
  const migrated = (world: FakeHost) => world.servers.some((server) => server.settings.AUTO_MIGRATE === 'true');

  test('is made and can be read before the database is changed', async (t) => {
    const h = await host(t);
    const key = await h.chooseAndConfirm();
    h.world.behaviours = [pending];
    let atMigration: string[] = [];
    const { startServer } = h.world.parts;
    h.world.parts.startServer = async (binDir, settings, tls) => {
      // The schedule makes nothing while the update is under way.
      if (settings.AUTO_MIGRATE === 'true') await h.service.wake();
      if (settings.AUTO_MIGRATE === 'true') atMigration = (await h.backups(key)).map((b) => `${b.kind} ${b.status}`);
      return startServer(binDir, settings, tls);
    };
    assert.equal((await h.service.controller.start()).phase, 'running');
    assert.deepEqual(atMigration, ['before-update ok']);
  });

  const refusals: [string, string, (h: Awaited<ReturnType<typeof host>>) => Promise<void>][] = [
    ['no folder is chosen', 'no_folder', async () => {}],
    ['the folder cannot be reached', 'folder_unreachable', async (h) => {
      await h.chooseAndConfirm();
      await fs.rename(h.drive, `${h.drive}-pulled-out`);
    }],
    ['the disk is full', 'disk_full', async (h) => {
      await h.chooseAndConfirm();
      h.dumping.instead = async () => Promise.reject(new RunnerError('disk_full', 'data'));
    }],
    ['files are missing', 'files_missing', async (h) => {
      await h.chooseAndConfirm();
      h.dumping.instead = async () => Promise.reject(new RunnerError('files_missing', 'data'));
    }],
  ];
  for (const [when, reason, arrange] of refusals) {
    test(`is refused when ${when}, and the database is not changed`, async (t) => {
      const h = await host(t);
      await arrange(h);
      h.world.behaviours = [pending];
      const state = await h.service.controller.start();
      assert.equal(state.failure?.code, 'update_backup_failed');
      assert.equal(migrated(h.world), false);
      assert.equal(h.world.processes, 0);
      assert.equal((await h.service.status()).updateRefused, reason);
    });
  }

  test('no longer says that no folder is chosen once one is, though the start still waits', async (t) => {
    const h = await host(t);
    h.world.behaviours = [pending];
    await h.service.controller.start();
    await h.chooseAndConfirm();
    // The backup screens have nothing stale to say; the start step knows what it stopped for.
    assert.equal((await h.service.status()).updateRefused, null);
    assert.equal(h.service.updateRefused(), 'no_folder');
  });

  test('forgets why an earlier start was refused as soon as hosting starts again', async (t) => {
    const h = await host(t);
    h.world.behaviours = [pending];
    await h.service.controller.start();
    // This try ends before it gets to the update.
    h.world.parts.startServer = async () => Promise.reject(new Error('no server'));
    assert.notEqual((await h.service.controller.retry()).phase, 'running');
    assert.equal(h.service.updateRefused(), null);
    assert.equal((await h.service.status()).updateRefused, null);
  });

  test('can be put right by choosing a folder and trying again', async (t) => {
    const h = await host(t);
    h.world.behaviours = [pending, pending];
    assert.deepEqual((await h.service.controller.start()).failure, { code: 'update_backup_failed', canRetry: true });
    await h.chooseAndConfirm();
    assert.equal((await h.service.controller.retry()).phase, 'running');
    assert.equal((await h.service.status()).updateRefused, null);
  });

  test('waits, when a stored file is lost for good, until that is accepted', async (t) => {
    const h = await host(t);
    await h.chooseAndConfirm();
    const [lost, text] = Object.entries(BLOBS)[0]!;
    const uses = [{ project: 'Fictional Tower', document: 'A-101 Ground floor plan' }];
    h.dumping.instead = async (request) => {
      await makeSource(request.outDir, 'a dump', BLOBS);
      await fs.writeFile(path.join(request.outDir, 'bad-files.json'), JSON.stringify([{ path: lost, sha256: sha(text), uses }]));
    };
    await fs.rm(path.join(h.paths.blobs, lost));
    h.world.behaviours = [pending, pending];
    assert.equal((await h.service.controller.start()).failure?.code, 'update_backup_failed');
    assert.equal(migrated(h.world), false);
    let status = await h.service.status();
    assert.equal(status.updateRefused, 'files_lost');
    assert.deepEqual(status.filesLeftOut, [{ sha256: sha(text), uses, accepted: false, reason: 'missing' }]);
    assert.ok(status.warnings.includes('files_missing'));

    // Nothing is accepted by saying yes to nothing.
    assert.deepEqual(await h.service.acceptLeftOut([]), { ok: true });
    assert.equal((await h.service.status()).updateRefused, 'files_lost');
    assert.deepEqual(await h.service.acceptLeftOut(status.filesLeftOut), { ok: true });
    assert.equal((await h.service.status()).updateRefused, null);
    assert.equal((await h.service.controller.retry()).phase, 'running');
    status = await h.service.status();
    assert.deepEqual([status.filesLeftOut[0]!.accepted, status.updateRefused], [true, null]);
    assert.ok(!status.warnings.includes('files_missing'));
  });

  test('is not needed by a host proved to be empty', async (t) => {
    const h = await host(t, { empty: true });
    h.world.behaviours = [pending];
    assert.equal((await h.service.controller.start()).phase, 'running');
    assert.equal(migrated(h.world), true);
  });
});

describe('whether a host holds nothing', () => {
  const rows: Record<string, number> = { users: 1, sessions: 3, schema_migrations: 12, app_secret: 1, projects: 0, assets: 0 };
  const query = (counts: Record<string, number>) => async (sql: string) => {
    if (sql.includes('pg_tables')) return Object.keys(counts).map((name) => ['public', name]);
    const name = /FROM "public"\."(\w+)"/.exec(sql)![1]!;
    return Array.from({ length: Math.min(counts[name]!, 2) }, () => ['1']);
  };

  test('is so with only the first account and what signing in leaves', async (t) => {
    const dir = makeTempDir('redcolumn-empty-test-');
    t.after(() => removeTempDir(dir));
    const blobs = path.join(dir, 'blobs');
    assert.equal(await holdsNothing(query(rows), blobs), true);
    for (const changed of [{ projects: 1 }, { assets: 1 }, { users: 2 }, { takeoff_templates: 1 }]) {
      assert.equal(await holdsNothing(query({ ...rows, ...changed }), blobs), false, JSON.stringify(changed));
    }
    await fs.mkdir(path.join(blobs, 'projects'), { recursive: true });
    assert.equal(await holdsNothing(query(rows), blobs), true, 'empty folders');
    await fs.writeFile(path.join(blobs, 'projects', 'plan'), 'Fictional plan');
    assert.equal(await holdsNothing(query(rows), blobs), false);
  });
});

describe('workspaces set aside', () => {
  const ASIDE = 'instance.before-restore-20260102T030405Z-0011aabb';
  async function withOneAside(t: TestContext) {
    const h = await host(t);
    for (const [name, label] of [['instance', 'Studio PC'], [ASIDE, 'Old PC']] as const) {
      const at = path.join(h.paths.root, name);
      await fs.mkdir(path.join(at, 'pgdata'), { recursive: true });
      await fs.writeFile(path.join(at, 'host.json'), JSON.stringify({ displayName: label }));
      await fs.writeFile(path.join(at, 'pgdata', 'PG_VERSION'), '17');
    }
    const labelOf = async (name: string) => (JSON.parse(await fs.readFile(path.join(h.paths.root, name, 'host.json'), 'utf8')) as { displayName: string }).displayName;
    return { ...h, labelOf };
  }

  test('are listed, put back with hosting stopped first, and deleted by name', async (t) => {
    const { service, world, labelOf } = await withOneAside(t);
    await service.controller.start();
    assert.deepEqual((await service.setAside()).map((w) => [w.id, w.label]), [[ASIDE, 'Old PC']]);
    assert.deepEqual(await service.putBack(ASIDE), { ok: true });
    assert.equal(world.processes, 0);
    assert.equal(await labelOf('instance'), 'Old PC');
    const [now] = await service.setAside();
    assert.equal(now!.label, 'Studio PC');
    assert.deepEqual(await service.deleteSetAside(now!.id), { ok: true });
    assert.deepEqual(await service.setAside(), []);
  });

  test('tell that the workspace was replaced when one is put back, and not for a deletion', async (t) => {
    const { service } = await withOneAside(t);
    let told = 0;
    service.onReplaced(() => void told++);
    assert.deepEqual(await service.putBack(ASIDE), { ok: true });
    assert.equal(told, 1);
    const [now] = await service.setAside();
    assert.deepEqual(await service.deleteSetAside(now!.id), { ok: true });
    assert.equal(told, 1);
  });

  test('can be deleted while hosting goes on', async (t) => {
    const { service } = await withOneAside(t);
    await service.controller.start();
    assert.deepEqual(await service.deleteSetAside(ASIDE), { ok: true });
    assert.equal(service.controller.state().phase, 'running');
  });

  /** Holds the first call of `fs[method]` on a set-aside folder until let go. */
  function held(t: TestContext, method: 'rm' | 'rename') {
    let reach!: () => void;
    let go!: () => void;
    const reached = new Promise<void>((resolve) => (reach = resolve));
    const let_ = new Promise<void>((resolve) => (go = resolve));
    const real = fs[method] as (...args: unknown[]) => Promise<void>;
    let done = false;
    t.mock.method(fs, method, async (...args: unknown[]) => {
      if (!done && /instance.(before-restore|deleting)-/.test(String(args[0]))) {
        done = true;
        reach();
        await let_;
      }
      return real(...args);
    });
    return { reached, go };
  }

  test('one being deleted with hosting stopped keeps a start waiting its turn, as busy', async (t) => {
    const { service } = await withOneAside(t);
    const slow = held(t, 'rm');
    const deleting = service.deleteSetAside(ASIDE);
    await slow.reached;
    await assert.rejects(service.controller.start(), { code: 'busy' });
    await assert.rejects(service.controller.retry(), { code: 'busy' });
    slow.go();
    assert.deepEqual(await deleting, { ok: true });
    assert.equal((await service.controller.start()).phase, 'running');
  });

  test('are not deleted while hosting is starting', async (t) => {
    const { service } = await withOneAside(t);
    const starting = service.controller.start();
    assert.deepEqual(await service.deleteSetAside(ASIDE), { ok: false, code: 'busy' });
    assert.equal((await starting).phase, 'running');
  });

  test('one being put back holds hosting and its settings', async (t) => {
    const { service, labelOf } = await withOneAside(t);
    const slow = held(t, 'rename');
    const putting = service.putBack(ASIDE);
    await slow.reached;
    await assert.rejects(service.controller.start(), { code: 'busy' });
    await assert.rejects(service.controller.updateConfig((c) => c), { code: 'busy' });
    slow.go();
    assert.deepEqual(await putting, { ok: true });
    assert.equal(await labelOf('instance'), 'Old PC');
  });

  test('that hold the only copy of a recovery key are deleted only when that is said', async (t) => {
    const { service, paths } = await withOneAside(t);
    await fs.writeFile(path.join(paths.root, ASIDE, 'host.json'), JSON.stringify({ displayName: 'Old PC', backup: { folder: 'E:/Backups' } }));
    await fs.writeFile(path.join(paths.root, ASIDE, 'recovery.bin'), 'enc:key');
    assert.equal((await service.setAside())[0]!.unconfirmedKey, true);
    assert.deepEqual(await service.deleteSetAside(ASIDE), { ok: false, code: 'recovery_key_unconfirmed' });
    assert.equal((await service.setAside()).length, 1);
    assert.deepEqual(await service.deleteSetAside(ASIDE, true), { ok: true });
    assert.deepEqual(await service.setAside(), []);
  });

  test('are left alone when the name is not one of them, or a database is running', async (t) => {
    const { service, world, labelOf } = await withOneAside(t);
    assert.deepEqual(await service.deleteSetAside('instance'), { ok: false, code: 'files_failed' });
    world.stranger = 'yes';
    assert.deepEqual(await service.putBack(ASIDE), { ok: false, code: 'host_running' });
    assert.equal(await labelOf('instance'), 'Studio PC');
  });
});

describe('moving workspaces and everything else that goes on', () => {
  const ASIDE = 'instance.before-restore-20260102T030405Z-0011aabb';
  const RESTORED = 'instance.restoring-0011aabbccddeeff';
  async function withWorkspace(t: TestContext, name = ASIDE, options: Parameters<typeof host>[1] = {}) {
    const h = await host(t, options);
    for (const [folder, label] of [['instance', 'Studio PC'], [name, 'Old PC']] as const) {
      const at = path.join(h.paths.root, folder);
      await fs.mkdir(path.join(at, 'pgdata'), { recursive: true });
      await fs.writeFile(path.join(at, 'host.json'), JSON.stringify({ displayName: label }));
      await fs.writeFile(path.join(at, 'pgdata', 'PG_VERSION'), '17');
    }
    return h;
  }

  /** Asks for a start the moment the stop before a move or a restore has ended, and says how it went. */
  function startRightAfterStop(t: TestContext, service: HostBackups) {
    const { controller } = service;
    const stop = controller.stop.bind(controller);
    const answers: string[] = [];
    t.mock.method(controller, 'stop', async () => {
      const state = await stop();
      await controller.start().then(() => answers.push('started'), (err: { code: string }) => answers.push(err.code));
      return state;
    });
    return answers;
  }

  const moves: [string, string, (h: { paths: { root: string }; service: HostBackups }) => Promise<unknown>][] = [
    ['a put back', ASIDE, (h) => h.service.putBack(ASIDE)],
    ['a chosen restore', RESTORED, async (h) => {
      await fs.writeFile(path.join(h.paths.root, 'restore.json'), 'not a record');
      return h.service.chooseRestore(RESTORED);
    }],
  ];
  for (const [what, name, move] of moves) {
    test(`${what} holds hosting from before it stops it`, async (t) => {
      const h = await withWorkspace(t, name);
      await h.service.controller.start();
      const answers = startRightAfterStop(t, h.service);
      assert.deepEqual(await move(h), { ok: true });
      assert.deepEqual(answers, ['busy']);
      assert.equal(h.world.processes, 0);
      // And lets it go.
      assert.equal((await h.service.controller.start()).phase, 'running');
    });
  }

  test('a restore holds hosting from before it stops it', async (t) => {
    const h = await host(t);
    await h.service.controller.start();
    const answers = startRightAfterStop(t, h.service);
    const result = await h.service.restore({ folder: h.drive, store: 'none', name: 'none', recoveryKey: 'mistyped', confirmOldHostOff: true });
    assert.deepEqual(result, { ok: false, code: 'recovery_key_typo' });
    assert.deepEqual(answers, ['busy']);
    assert.equal((await h.service.controller.start()).phase, 'running');
  });

  test('a stop or a close that fails leaves hosting free to start', async (t) => {
    const h = await withWorkspace(t);
    const stop = t.mock.method(h.service.controller, 'stop', async () => { throw new Error('no'); });
    assert.equal((await h.service.putBack(ASIDE)).ok, false);
    assert.equal((await h.service.restore({ folder: h.drive, store: 'none', name: 'none', recoveryKey: 'mistyped', confirmOldHostOff: true })).ok, false);
    stop.mock.restore();
    let failed = false;
    const close = BackupClient.prototype.close;
    t.mock.method(BackupClient.prototype, 'close', async function (this: BackupClient) {
      await close.call(this);
      if (!failed) {
        failed = true;
        throw new Error('no');
      }
    });
    assert.equal((await h.service.putBack(ASIDE)).ok, false);
    assert.ok(failed);
    assert.equal((await h.service.controller.start()).phase, 'running');
  });

  test('a move forgets why the workspace that left was refused an update', async (t) => {
    const h = await withWorkspace(t);
    h.world.behaviours = [{ kind: 'migrations-pending', count: 2 }];
    await h.service.controller.start();
    assert.equal((await h.service.status()).updateRefused, 'no_folder');
    // Deleting another one changes nothing about this one.
    await fs.cp(path.join(h.paths.root, ASIDE), path.join(h.paths.root, ASIDE.replace('0011aabb', '0022aabb')), { recursive: true });
    assert.deepEqual(await h.service.deleteSetAside(ASIDE.replace('0011aabb', '0022aabb')), { ok: true });
    assert.equal((await h.service.status()).updateRefused, 'no_folder');
    assert.deepEqual(await h.service.putBack(ASIDE), { ok: true });
    assert.equal((await h.service.status()).updateRefused, null);
  });

  test('files are not accepted while an update is under way, or once the app is quitting', async (t) => {
    let reach!: () => void;
    let go!: () => void;
    const reached = new Promise<void>((resolve) => (reach = resolve));
    const let_ = new Promise<void>((resolve) => (go = resolve));
    const h = await host(t, { isEmpty: async () => (reach(), await let_, false) });
    h.world.behaviours = [{ kind: 'migrations-pending', count: 2 }];
    const starting = h.service.controller.start();
    await reached;
    assert.deepEqual(await h.service.acceptLeftOut([]), { ok: false, code: 'busy' });
    go();
    await starting;
    await h.service.shutdown();
    assert.deepEqual(await h.service.acceptLeftOut([]), { ok: false, code: 'cancelled' });
  });

  test('a list asked for just before a move began does not run beside it', async (t) => {
    const h = await withWorkspace(t);
    const read = h.world.parts.readSecrets.bind(h.world.parts);
    let reach!: () => void;
    let go!: () => void;
    const reached = new Promise<void>((resolve) => (reach = resolve));
    const let_ = new Promise<void>((resolve) => (go = resolve));
    let first = true;
    t.mock.method(h.world.parts, 'readSecrets', async () => {
      if (first) {
        first = false;
        reach();
        await let_;
      }
      return read();
    });
    const listing = h.service.list();
    await reached;
    // The move has said it is changing before this returns.
    const moving = h.service.putBack(ASIDE);
    go();
    assert.deepEqual(await listing, { ok: false, code: 'busy' });
    assert.deepEqual(await moving, { ok: true });
  });
});

test('a damaged host.json still gives a status, which says so', async (t) => {
  const { service, world, chooseAndConfirm } = await host(t);
  await chooseAndConfirm();
  world.failing('readConfig', new HostError('config_damaged'), Infinity);
  const status = await service.status();
  assert.equal(status.problem, 'config_damaged');
  assert.equal(status.folder, null);
  assert.deepEqual(status.warnings, []);
});

test('a folder is named without its path', () => {
  const at = (folder: string) => folderLabel(path.join(folder, 'redcolumn-backup-0a1b2c3d'));
  assert.deepEqual(at(path.join(path.sep, 'media', 'Backups')), { name: 'Backups', drive: null, network: false });
  if (process.platform === 'win32') {
    assert.deepEqual(at('E:\\'), { name: '', drive: 'E:', network: false });
    assert.deepEqual(at('e:\\Studio\\Backups'), { name: 'Backups', drive: 'E:', network: false });
    assert.deepEqual(at('\\\\nas\\share'), { name: '', drive: null, network: true });
    assert.deepEqual(at('\\\\nas\\share\\Studio'), { name: 'Studio', drive: null, network: true });
  }
});

describe('what the backup screens are told of the folder', () => {
  test('that it is on the drive the data is on, and when it is not there', async (t) => {
    const h = await host(t);
    let status = await h.service.status();
    assert.deepEqual([status.sameDrive, status.folderAway, status.unknownBackups, status.goneBackups], [false, false, [], []]);
    await h.chooseAndConfirm();
    status = await h.service.status();
    // The drive of this test is a folder beside the data.
    assert.deepEqual([status.sameDrive, status.folderAway], [true, false]);
    await fs.rename(h.drive, `${h.drive}-unplugged`);
    assert.equal((await h.service.status()).folderAway, true);
  });
});

describe('a folder on a share that does not answer', () => {
  // A stat that hangs holds one of the few threads every file operation shares.
  test('is looked at once however often the status is asked, and again once that look has ended', async (t) => {
    const h = await host(t);
    await h.chooseAndConfirm();
    const folder = h.world.config!.backup.folder!;
    const looked: string[] = [];
    let answer: (() => void) | undefined;
    const stat = fs.stat.bind(fs);
    t.mock.method(fs, 'stat', ((file: string) => {
      if (!file.startsWith(h.drive)) return stat(file);
      looked.push(file);
      return new Promise((_resolve, reject) => (answer = () => reject(new Error('gone'))));
    }) as typeof fs.stat);

    const several = await Promise.all([h.service.status(), h.service.status(), h.service.status()]);
    assert.deepEqual(several.map((s) => s.folderAway), [true, true, true]);
    assert.equal((await h.service.status()).folderAway, true);
    assert.deepEqual(looked, [folder]);

    // Another folder is not made to wait on that one.
    const other = path.join(h.drive, 'other');
    h.world.config!.backup.folder = other;
    assert.equal((await h.service.status()).folderAway, true);
    assert.deepEqual(looked, [folder, other]);

    h.world.config!.backup.folder = folder;
    answer = undefined;
    assert.equal((await h.service.status()).folderAway, true);
    assert.deepEqual(looked, [folder, other], 'still waiting on the first look');
  });

  test('is looked at again after its look came back', async (t) => {
    const h = await host(t);
    await h.chooseAndConfirm();
    let looked = 0;
    const answers: (() => void)[] = [];
    const stat = fs.stat.bind(fs);
    t.mock.method(fs, 'stat', ((file: string) => {
      if (!file.startsWith(h.drive)) return stat(file);
      looked++;
      return new Promise((resolve) => answers.push(() => resolve({})));
    }) as typeof fs.stat);

    assert.equal((await h.service.status()).folderAway, true);
    answers[0]!();
    const again = h.service.status();
    while (answers.length < 2) await new Promise((resolve) => setImmediate(resolve));
    answers[1]!();
    assert.equal((await again).folderAway, false);
    assert.equal(looked, 2);
  });
});

describe('saving the recovery key to a file', () => {
  const compose = (key: string) => `Keep this\n${key}\n`;

  test('writes the key shown, and not among the backups it opens', async (t) => {
    const h = await host(t);
    assert.deepEqual(await h.service.saveRecoveryKey(path.join(h.root, 'key.txt'), compose), { ok: false, code: 'no_recovery_key' });
    assert.deepEqual(await h.service.chooseFolder(h.drive), { ok: true });
    const key = await h.shown();
    for (const beside of [path.join(h.drive, 'key.txt'), path.join(h.world.config!.backup.folder!, 'key.txt')]) {
      assert.deepEqual(await h.service.saveRecoveryKey(beside, compose), { ok: false, code: 'key_beside_backups' });
      await assert.rejects(fs.stat(beside), { code: 'ENOENT' });
    }
    const file = path.join(h.root, 'key.txt');
    assert.deepEqual(await h.service.saveRecoveryKey(file, compose), { ok: true });
    assert.equal(await fs.readFile(file, 'utf8'), `Keep this\n${key}\n`);
  });
});

describe('taking hosting off this computer', () => {
  /** A running host with its files on disk, as removal reads them. */
  async function hosted(t: TestContext) {
    const h = await host(t);
    await fs.mkdir(h.paths.pgdata, { recursive: true });
    await fs.writeFile(h.paths.hostJson, JSON.stringify(h.world.config));
    await fs.writeFile(path.join(h.paths.pgdata, 'PG_VERSION'), '17');
    await h.service.controller.start();
    const works: (string | null)[] = [];
    h.service.onActivity(() => works.push(h.service.working()));
    return { ...h, works };
  }
  const exists = (file: string) => fs.stat(file).then(() => true, () => false);

  test('keeping the data stops hosting first and moves the workspace aside, to be taken up again', async (t) => {
    const { service, world, paths, works } = await hosted(t);
    let told = 0;
    service.onReplaced(() => void told++);
    assert.deepEqual(await service.removeHosting('keep'), { ok: true });
    assert.equal(world.processes, 0);
    assert.equal(await exists(paths.hostJson), false);
    assert.deepEqual([works[0], works.at(-1), told], ['remove', null, 1]);
    assert.equal((await service.kept())?.label, 'Studio PC');
    assert.deepEqual(await service.takeUp(), { ok: true });
    assert.equal(await exists(paths.hostJson), true);
    assert.equal(await service.kept(), null);
  });

  test('deleting everything leaves the backup folder alone', async (t) => {
    const { service, world, paths, drive } = await hosted(t);
    await fs.writeFile(path.join(drive, 'a backup'), 'kept');
    assert.deepEqual(await service.removeHosting('delete'), { ok: true });
    assert.equal(world.processes, 0);
    assert.equal(await exists(paths.root), false);
    assert.equal(await fs.readFile(path.join(drive, 'a backup'), 'utf8'), 'kept');
  });

  test('taking up is refused, with hosting left as it is, where this computer hosts already', async (t) => {
    const { service, world } = await hosted(t);
    assert.deepEqual(await service.takeUp(), { ok: false, code: 'already_set_up' });
    assert.deepEqual([service.controller.state().phase, world.processes > 0], ['running', true]);
  });

  test('is refused while a workspace is being changed', async (t) => {
    const { service, paths } = await hosted(t);
    const first = service.removeHosting('keep');
    assert.deepEqual(await service.removeHosting('delete'), { ok: false, code: 'busy' });
    assert.deepEqual(await first, { ok: true });
    assert.equal(await exists(paths.root), true);
  });
});
