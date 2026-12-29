// Restoring with the real programs: PostgreSQL, host-admin.mjs, the server and the backup process. Windows
// only, and skipped unless REDCOLUMN_PG_BIN names PostgreSQL's `bin` folder:
//
//   REDCOLUMN_PG_BIN=<folder>/bin pnpm --filter @nb/desktop test
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { files } from '../../test/backup-helpers';
import { PORTS } from '../../test/own-ports';
import { INPUT, realWorld, sha, skipReal } from '../../test/real-host';
import { testCipher } from '../../test/test-cipher';
import { BackupClient } from './backup-client';
import { pathsOf } from './config';
import { restoreWorkspace, type RestoreInput } from './restore';

describe('restoring a real host', { skip: skipReal, timeout: 900_000 }, () => {
  let world: Awaited<ReturnType<typeof realWorld>>;
  type Computer = ReturnType<Awaited<ReturnType<typeof realWorld>>['workspace']>;
  let studio: Computer;
  let input: RestoreInput;
  let hostId: string;
  let hashes: Record<string, string>;
  before(async () => {
    world = await realWorld(PORTS.restore);
  });
  after(async () => {
    await world?.close();
  });

  const projects = async (on: Computer) => (await on.sql('SELECT name FROM projects ORDER BY name')).map((row) => row[0]);
  const stored = async (on: Computer) =>
    Object.fromEntries(Object.entries(await files(on.paths.blobs)).filter(([name]) => name.startsWith('projects/')));
  const restoring = async (on: Computer) => (await fs.readdir(on.paths.root)).filter((name) => name.startsWith('instance.'));

  test('a backup is made of a host with work in it', async () => {
    studio = world.workspace('studio');
    const service = studio.open();
    await service.initialize();
    assert.equal((await service.controller.setUp(INPUT)).phase, 'stopped');
    const drive = path.join(world.root, 'usb');
    await fs.mkdir(drive);
    assert.deepEqual(await service.chooseFolder(drive), { ok: true });
    const recoveryKey = (await service.recoveryKey())!;
    assert.deepEqual(await service.confirmRecoveryKey(recoveryKey.split('-').at(-1)!), { ok: true });
    assert.equal((await service.controller.start()).phase, 'running');
    ({ hashes } = await studio.addWork('Kestrel Road', 4));
    assert.equal(Object.keys(hashes).length, 4);
    assert.deepEqual(await service.backUpNow(), { ok: true });
    hostId = (await studio.parts.readConfig())!.hostId;
    // Made after the backup, so not in it.
    await studio.addWork('Later Work', 1);
    await service.shutdown();

    const reader = studio.open();
    await reader.initialize();
    const listed = await reader.restorable(drive, recoveryKey);
    assert.ok(listed.ok);
    assert.equal(listed.stores.length, 1);
    const [store] = listed.stores;
    input = { folder: drive, store: store!.id, name: store!.backups[0]!.name, recoveryKey, confirmOldHostOff: true };
    await reader.shutdown();
  });

  test('on an empty computer it starts, signs in and has every file', async () => {
    const laptop = world.workspace('laptop');
    const service = laptop.open();
    await service.initialize();
    const result = await service.restore(input);
    assert.ok(result.ok, JSON.stringify(result));
    assert.deepEqual(result.backups, { ok: true });
    assert.deepEqual(result.notices, ['later_work_lost', 'access_as_of_backup', 'old_host_must_stay_off', 'everyone_signs_in_again']);
    assert.deepEqual(result.admins, [{ name: INPUT.name, email: INPUT.email }]);
    assert.equal((await laptop.parts.readConfig())!.hostId, hostId);
    assert.equal((await service.controller.start()).phase, 'running');
    await laptop.signIn();
    assert.deepEqual(await projects(laptop), ['Kestrel Road']);
    assert.deepEqual(await stored(laptop), hashes);
    for (const [key, hash] of Object.entries(hashes)) assert.equal(sha(await fs.readFile(path.join(laptop.paths.blobs, ...key.split('/')))), hash);
    // The log the app had written here before is set aside; no staging folder is left.
    const [aside, ...others] = await restoring(laptop);
    assert.match(aside!, /^instance[.]before-restore-/);
    assert.deepEqual(others, []);
    assert.deepEqual(await fs.readdir(path.join(laptop.paths.root, aside!)), ['logs']);
    assert.deepEqual(await service.backUpNow(), { ok: true });
    await service.shutdown();
  });

  /** A restore over `studio` in a process of its own, ended at `stopAt`. */
  async function killedAt(stopAt: string) {
    const desktop = path.resolve(import.meta.dirname, '../..');
    const app = fork(path.join(desktop, 'test', 'restore-app.ts'), [], {
      cwd: desktop,
      execArgv: ['--experimental-strip-types', '--import', './test/resolve-ts.mjs'],
      env: {
        ...process.env,
        RC_ROOT: studio.localAppData,
        RC_HOST_DIR: world.bundle,
        RC_PG_BIN: process.env.REDCOLUMN_PG_BIN,
        RC_PORT: String(PORTS.restore),
        RC_INPUT: JSON.stringify(input),
        RC_STOP_AT: stopAt,
      },
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    });
    const said = await new Promise<string>((resolve) => {
      app.once('message', (message) => resolve(String(message)));
      app.once('exit', (code) => resolve(`exited ${code}`));
    });
    assert.equal(said, 'paused');
    const gone = once(app, 'exit');
    app.kill('SIGKILL');
    await gone;
  }

  test('ended at points of the switch and of its undoing, leaves the old or the new workspace, and the old can be put back', async () => {
    const all = await stored(studio);
    assert.equal(Object.keys(all).length, 5);
    for (const [stopAt, left] of [['moved-first', 'new'], ['moved-second', 'new'], ['undo-moved-back', 'new'], ['undo-deleting', 'old']] as const) {
      await killedAt(stopAt);
      const service = studio.open();
      await service.initialize();
      const started = await service.controller.start();
      assert.equal(started.phase, 'running', `${stopAt}: ${started.failure?.code}`);
      await studio.signIn();
      assert.deepEqual(await projects(studio), left === 'new' ? ['Kestrel Road'] : ['Kestrel Road', 'Later Work'], stopAt);
      assert.deepEqual(await stored(studio), left === 'new' ? hashes : all, stopAt);
      assert.deepEqual((await restoring(studio)).filter((name) => name.startsWith('instance.restoring-')), [], stopAt);
      if (left === 'new') {
        const [old, ...others] = await service.setAside();
        assert.deepEqual(others, [], stopAt);
        assert.deepEqual(await service.putBack(old!.id), { ok: true }, stopAt);
        assert.equal((await service.controller.start()).phase, 'running', stopAt);
        await studio.signIn();
        assert.deepEqual(await projects(studio), ['Kestrel Road', 'Later Work'], stopAt);
        assert.deepEqual(await stored(studio), all, stopAt);
        // The restored one is now the one set aside.
        const [restored] = await service.setAside();
        assert.deepEqual(await service.deleteSetAside(restored!.id), { ok: true }, stopAt);
      }
      assert.deepEqual(await service.setAside(), [], stopAt);
      await service.shutdown();
    }
  });

  test('over a workspace, one cut off while its database is running is cleared away, and the next one succeeds', async () => {
    // The app ends while the restored database is running in the folder beside the live one.
    let release!: () => Promise<void>;
    const client = new BackupClient(studio.startProcess, {
      paths: { dataDir: studio.paths.root, stateFile: path.join(studio.paths.instance, 'backup-state.json'), blobDir: studio.paths.blobs, staging: studio.paths.staging },
      admin: { node: process.execPath, args: [path.join(world.bundle, 'dist', 'host-admin.mjs')] },
    });
    const { lock } = studio.parts;
    let reached!: () => void;
    const there = new Promise<void>((resolve) => (reached = resolve));
    void restoreWorkspace(
      {
        parts: { ...studio.parts, lock: async () => ({ release: (release = (await lock()).release) }) },
        client,
        cipher: testCipher,
        at: (point) => (point === 'database.restore' ? (reached(), new Promise<void>(() => {})) : undefined),
      },
      input,
    );
    await there;
    const [left] = await restoring(studio);
    const staging = pathsOf(studio.paths.root, left);
    await fs.stat(path.join(staging.pgdata, 'postmaster.pid'));
    await release();
    await client.close();

    const service = studio.open();
    await service.initialize();
    await (await studio.parts.lock()).release();
    assert.deepEqual(await restoring(studio), []);
    const again = await service.controller.start();
    assert.equal(again.phase, 'running', JSON.stringify(again));
    assert.deepEqual(await projects(studio), ['Kestrel Road', 'Later Work']);

    // Restored while hosting: the service stops it first, and keeps what was there.
    const result = await service.restore(input);
    assert.ok(result.ok, JSON.stringify(result));
    assert.ok(result.notices.includes('old_data_kept'));
    assert.equal((await service.controller.start()).phase, 'running');
    await studio.signIn();
    assert.deepEqual(await projects(studio), ['Kestrel Road']);
    assert.deepEqual(await stored(studio), hashes);
    const aside = (await restoring(studio)).filter((name) => name.startsWith('instance.before-restore-'));
    assert.equal(aside.length, 1);
    await fs.stat(path.join(pathsOf(studio.paths.root, aside[0]).pgdata, 'PG_VERSION'));
    await service.shutdown();
  });

  test('with a file lost for good, a backup is made and restores everything else', async () => {
    const lossy = world.workspace('lossy');
    const service = lossy.open();
    await service.initialize();
    assert.equal((await service.controller.setUp(INPUT)).phase, 'stopped');
    const drive = path.join(world.root, 'usb-lossy');
    await fs.mkdir(drive);
    assert.deepEqual(await service.chooseFolder(drive), { ok: true });
    const recoveryKey = (await service.recoveryKey())!;
    assert.deepEqual(await service.confirmRecoveryKey(recoveryKey.split('-').at(-1)!), { ok: true });
    assert.equal((await service.controller.start()).phase, 'running');
    const work = await lossy.addWork('Kestrel Road', 3);
    const [lost, lostHash] = Object.entries(work.hashes)[1]!;
    await lossy.sql(`INSERT INTO documents (id, project_id, number, title) VALUES ('doc-lost', '${work.id}', 'A-101', 'Ground floor plan')`);
    await lossy.sql(
      `INSERT INTO revisions (id, document_id, label, file_sha256, file_size, page_count) VALUES ('rev-lost', 'doc-lost', '1', '${lostHash}', 4001, 1)`,
    );
    await fs.rm(path.join(lossy.paths.blobs, ...lost.split('/')));

    assert.deepEqual(await service.backUpNow(), { ok: true });
    const uses = [{ project: 'Kestrel Road', document: 'A-101 Ground floor plan' }];
    let status = await service.status();
    assert.deepEqual(status.filesLeftOut, [{ sha256: lostHash, uses, accepted: false, reason: 'missing' }]);
    assert.ok(status.warnings.includes('files_missing'));
    assert.deepEqual(await service.acceptLeftOut((await service.status()).filesLeftOut), { ok: true });
    status = await service.status();
    assert.ok(!status.warnings.includes('files_missing'));
    const listed = await service.restorable(drive, recoveryKey);
    assert.ok(listed.ok);
    const [store] = listed.stores;
    await service.shutdown();

    const replacement = world.workspace('replacement');
    const restored = replacement.open();
    await restored.initialize();
    const result = await restored.restore({ folder: drive, store: store!.id, name: store!.backups[0]!.name, recoveryKey, confirmOldHostOff: true });
    assert.ok(result.ok, JSON.stringify(result));
    assert.ok(result.notices.includes('files_missing'));
    assert.deepEqual(result.missing, uses);
    assert.equal((await restored.controller.start()).phase, 'running');
    assert.deepEqual(await projects(replacement), ['Kestrel Road']);
    const rest = Object.fromEntries(Object.entries(work.hashes).filter(([key]) => key !== lost));
    assert.deepEqual(await stored(replacement), rest);
    // Opening the document says which thing is wrong, and the server goes on.
    const cookie = await replacement.signIn();
    const file = await replacement.request('GET', `/api/projects/${work.id}/documents/doc-lost/revisions/rev-lost/file`, undefined, cookie);
    assert.deepEqual([file.status, file.body.error], [404, 'file_not_found']);
    assert.deepEqual(await restored.backUpNow(), { ok: true });
    await restored.shutdown();
  });

  test('a backup from a newer version is refused, with nothing changed', async () => {
    // The newer app: one more migration, and a backup of what it made.
    const migration = path.join(world.bundle, 'migrations', '9001_newer.sql');
    await fs.writeFile(migration, 'CREATE TABLE newer (id TEXT PRIMARY KEY);\n');
    const newer = world.workspace('newer');
    const service = newer.open();
    await service.initialize();
    assert.equal((await service.controller.setUp(INPUT)).phase, 'stopped');
    const drive = path.join(world.root, 'usb-newer');
    await fs.mkdir(drive);
    assert.deepEqual(await service.chooseFolder(drive), { ok: true });
    const recoveryKey = (await service.recoveryKey())!;
    assert.deepEqual(await service.confirmRecoveryKey(recoveryKey.split('-').at(-1)!), { ok: true });
    assert.equal((await service.controller.start()).phase, 'running');
    assert.deepEqual(await service.backUpNow(), { ok: true });
    const listed = await service.restorable(drive, recoveryKey);
    assert.ok(listed.ok);
    await service.shutdown();
    await fs.rm(migration);

    const old = world.workspace('old');
    const reader = old.open();
    await reader.initialize();
    const [store] = listed.stores;
    const result = await reader.restore({ folder: drive, store: store!.id, name: store!.backups[0]!.name, recoveryKey, confirmOldHostOff: true });
    assert.deepEqual(result, { ok: false, code: 'newer_version' });
    assert.deepEqual(await restoring(old), []);
    assert.equal(await old.parts.instanceExists(), false);
    await reader.shutdown();
  });
});
