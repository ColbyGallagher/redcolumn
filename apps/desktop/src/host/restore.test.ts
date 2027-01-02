// Restoring, with real files and real encrypted backups, and fake PostgreSQL and admin task. Most of it
// is about crashes: at every step the computer is left with what it had, or with all of the backup.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, test, type TestContext } from 'node:test';
import { BLOBS, files, makeSource, sha } from '../../test/backup-helpers';
import { inProcessBackups } from '../../test/backup-in-process';
import { FakeHost, SECRETS } from '../../test/fake-host';
import { testCipher } from '../../test/test-cipher';
import { makeTempDir, removeTempDir } from '../safe';
import { BackupClient } from './backup-client';
import type { Dump } from './backup-dump';
import { RunnerError } from './backup-reason';
import { stateStore } from './backup-state';
import { parseRecoveryKey, recoveryKeyGroups } from './recovery-key';
import { HostBackups } from './backup-service';
import { createHostKey, issueCertificate, spkiPin } from './certificate';
import { HostError, hostPaths, readHostConfig, readSecrets, writeHostConfig, writeSecrets, type HostConfig, type HostPaths, type HostSecrets } from './config';
import type { HostParts } from './controller';
import { restoreWorkspace, type RestoreDeps, type RestoreInput } from './restore';
import { finishRestore, lockAndFinish, readRecord, restoreUnfinished } from './restore-switch';

const INPUT = { displayName: 'Studio PC', name: 'Sam Example', email: 'sam@example.com', password: 'a long password' };
const ADMIN = (root: string) => ({ node: process.execPath, args: [path.join(root, 'host-admin.mjs')] });

async function writeFiles(dir: string, contents: Record<string, string>) {
  for (const [name, data] of Object.entries(contents)) {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await fs.writeFile(path.join(dir, name), data);
  }
}

const tmp = (t: TestContext) => {
  const dir = makeTempDir('redcolumn-restore-test-');
  t.after(() => removeTempDir(dir));
  return dir;
};

const HOST_KEY = createHostKey();
const ADMINS = [{ name: 'Sam Example', email: 'sam@example.com' }];
/** 1 GiB to spare, the dump and eight times that for its database, and each stored file once. */
const ROOM_NEEDED =
  1024 ** 3 + 9 * 'the database of Studio PC'.length + Object.values(BLOBS).reduce((sum, data) => sum + data.length, 0);

/** A backup of a host called "Studio PC", made by the service, on a "drive". */
async function backedUpHost(t: TestContext) {
  const root = tmp(t);
  const paths = hostPaths(root);
  const drive = path.join(root, 'usb');
  await fs.mkdir(drive);
  await writeFiles(paths.blobs, BLOBS);
  const world = new FakeHost();
  world.parts.paths = paths;
  world.secrets = { ...SECRETS, tlsPrivateKey: HOST_KEY, backupKey: randomBytes(32).toString('base64url') };
  const dump: Dump = async ({ outDir }) => void (await makeSource(outDir, 'the database of Studio PC', BLOBS));
  const service = new HostBackups({
    parts: world.parts,
    startProcess: inProcessBackups(dump, () => new Date(world.clock.now())).start,
    admin: ADMIN(root),
    cipher: testCipher,
    now: () => new Date(world.clock.now()),
  });
  t.after(() => service.shutdown());
  await service.initialize();
  await service.controller.setUp(INPUT);
  await service.chooseFolder(drive);
  const recoveryKey = (await service.recoveryKey())!;
  await service.confirmRecoveryKey(recoveryKey.split('-').at(-1)!);
  await service.controller.start();
  assert.deepEqual(await service.backUpNow(), { ok: true });
  const madeAt = new Date(world.clock.now()).toISOString();
  await service.shutdown();
  return { root, drive, recoveryKey, madeAt, store: world.config!.backup.folder!, hostId: world.config!.hostId, port: world.config!.port };
}
type Source = Awaited<ReturnType<typeof backedUpHost>>;

/** Another computer, or the same one later: real files, fake programs. */
async function computer(t: TestContext, source: Source, { hosting = false } = {}) {
  const root = tmp(t);
  const paths = hostPaths(root);
  const world = new FakeHost();
  const { log } = world;
  const adminResult: { error?: string; crash?: boolean; restore?: (fromDir: string) => Promise<void>; missing?: unknown; counts?: { missingCount?: number; adminCount?: number; unreadable?: unknown; unreadableCount?: number } } = {};
  const lockedByApp = { held: false };
  const stopStaging = async () => void log.push('stopStaging');
  const parts: HostParts = {
    ...world.parts,
    paths,
    // As parts.ts does it, with a lock that a killed app drops.
    lock: () =>
      lockAndFinish(
        async () => {
          if (lockedByApp.held) return Promise.reject(new HostError('instance_locked'));
          await fs.mkdir(paths.instance, { recursive: true });
          lockedByApp.held = true;
          return { release: async () => void (lockedByApp.held = false) };
        },
        () => finishRestore(paths, { stopStaging }),
      ),
    restoreUnfinished: () => restoreUnfinished(paths),
    readConfig: () => readHostConfig(paths),
    writeConfig: (config) => writeHostConfig(paths, config),
    instanceExists: () => fs.stat(paths.hostJson).then(() => true, () => false),
    readSecrets: () => readSecrets(paths, testCipher),
    postmasterPid: async () => (world.stranger ? 42 : null),
    processAlive: () => world.stranger !== null,
    checkPostmaster: async () => world.stranger ?? 'no',
    // As the real one does it: from the file beside the database.
    readDatabasePort: () => fs.readFile(path.join(paths.pgdata, 'redcolumn.conf'), 'utf8').then((conf) => Number(/port = (\d+)/.exec(conf)![1]), () => null),
    database: (_binDir, _password, port, at = paths) => ({
      inspect: async () => 'ready' as const,
      init: async () => void (await writeFiles(at.pgdata, { PG_VERSION: '17', 'redcolumn.conf': `port = ${port}\n` })),
      start: async () => void log.push('database.start'),
      stop: async () => void log.push('database.stop'),
    }),
    runAdmin: async (_binDir, request) => {
      if (request.task !== 'restore') return { ok: true };
      if (adminResult.error) return { ok: false, error: { code: adminResult.error } };
      await adminResult.restore?.(request.fromDir);
      const dump = await fs.readFile(path.join(request.fromDir, 'database.dump'), 'utf8');
      await writeFiles(path.join(path.dirname(request.blobDir), 'pgdata'), { restored: dump });
      await fs.cp(path.join(request.fromDir, 'blobs'), request.blobDir, { recursive: true });
      return { ok: true, admins: ADMINS, ...(adminResult.missing !== undefined && { missing: adminResult.missing }), ...adminResult.counts };
    },
  };
  if (hosting) {
    // A workspace of its own, which the restore must not mix with the other.
    await writeSecrets(paths, testCipher, { ...SECRETS, backupKey: randomBytes(32).toString('base64url') });
    await writeHostConfig(paths, config('Old PC'));
    await writeFiles(paths.instance, { 'pgdata/redcolumn.conf': 'port = 5001\n', 'pgdata/PG_VERSION': '17', 'pgdata/restored': 'the database of Old PC', 'blobs/projects/old/plan': 'Old plan' });
  }
  /** What the file system says is free, if a test says. */
  const space: { free?: number } = {};
  const processes = inProcessBackups(async () => assert.fail('nothing is dumped'), undefined, {
    statfs: (async (dir: string) => (space.free === undefined ? fs.statfs(dir) : { bavail: space.free, bsize: 1, blocks: 1 })) as typeof fs.statfs,
  });
  const client = () => new BackupClient(processes.start, { paths: { dataDir: paths.root, stateFile: path.join(paths.instance, 'backup-state.json'), blobDir: paths.blobs, staging: paths.staging }, admin: ADMIN(root) });
  const deps: RestoreDeps = { parts, client: client(), cipher: testCipher };
  const real = deps.client as BackupClient;
  t.after(() => real.close());
  const list = await (deps.client as BackupClient).restorable({ folder: source.drive, recoveryKey: keyOf(source) });
  const input: RestoreInput = { folder: source.drive, store: list.stores[0]!.id, name: list.stores[0]!.backups[0]!.name, recoveryKey: source.recoveryKey, confirmOldHostOff: true };
  const old = hosting ? await files(paths.instance) : {};
  return { root, paths, parts, world, deps, input, adminResult, lockedByApp, old, client, space };
}
type Computer = Awaited<ReturnType<typeof computer>>;

function keyOf(source: Source): Buffer {
  const parsed = parseRecoveryKey(source.recoveryKey);
  assert.ok(parsed.ok);
  return parsed.key;
}

function config(displayName: string): HostConfig {
  return {
    version: 1,
    hostId: spkiPin(issueCertificate({ privateKey: SECRETS.tlsPrivateKey, names: [], addresses: ['127.0.0.1'], now: new Date() })),
    displayName,
    createdAt: '2026-01-02T03:04:05.000Z',
    port: 47321,
    postgres: { build: '17.12-1', port: 5001 },
    startWithWindows: false,
    keepAwake: true,
    projectCreation: 'admins',
    backup: { folder: null, time: '12:30', keepDaily: 7, keepWeekly: 4, lastSuccess: null, lastError: null, recoveryKeyConfirmed: false },
  };
}

const instances = async (paths: HostPaths) => (await fs.readdir(paths.root).catch(() => [])).filter((name) => name.startsWith('instance')).sort();
const siblings = async (paths: HostPaths, kind: string) => (await instances(paths)).filter((name) => name.startsWith(`instance.${kind}-`));

/** All of the backup is in place: database, every file, and the identity and secrets that go with them. */
async function assertNew(paths: HostPaths, source: Source) {
  const restored = (await readHostConfig(paths))!;
  assert.equal(restored.displayName, 'Studio PC');
  assert.equal(restored.hostId, source.hostId);
  assert.equal(restored.port, source.port);
  // A backup does not carry the choice: only the host creates projects until they say otherwise.
  assert.equal(restored.projectCreation, 'admins');
  assert.equal(await fs.readFile(path.join(paths.pgdata, 'restored'), 'utf8'), 'the database of Studio PC');
  const expected = Object.fromEntries(Object.entries(BLOBS).map(([name, data]) => [name, sha(data)]));
  assert.deepEqual(await files(paths.blobs), expected);
  const secrets = await readSecrets(paths, testCipher);
  assert.equal(secrets.tlsPrivateKey, HOST_KEY);
  assert.equal(secrets.totpEncryptionKey, SECRETS.totpEncryptionKey);
  await assert.rejects(fs.stat(paths.setupJson), { code: 'ENOENT' });
}

/** What was there is, whole, either still in place or set aside. */
async function assertOneOrTheOther(c: Computer, source: Source, hosting: boolean, expected: 'old' | 'new') {
  if (expected === 'old') {
    if (hosting) assert.deepEqual(await files(c.paths.instance), c.old);
    else assert.deepEqual(await files(c.paths.instance).catch(() => ({})), {});
    assert.deepEqual(await siblings(c.paths, 'before-restore'), []);
  } else {
    await assertNew(c.paths, source);
    const aside = await siblings(c.paths, 'before-restore');
    assert.equal(aside.length, hosting ? 1 : 0);
    if (hosting) assert.deepEqual(await files(path.join(c.paths.root, aside[0]!)), c.old);
  }
  assert.deepEqual(await siblings(c.paths, 'restoring'), []);
  assert.equal(await readRecord(c.paths), null);
}

describe('restoring a backup', () => {
  test('on another computer gives the same host, with new database and backup secrets and a new store', async (t) => {
    const source = await backedUpHost(t);
    const before = await files(source.store);
    const c = await computer(t, source);
    const result = await restoreWorkspace(c.deps, c.input);
    assert.deepEqual(result, { ok: true, madeAt: source.madeAt, kept: null, backups: { ok: true }, admins: ADMINS, notices: ['later_work_lost', 'access_as_of_backup', 'old_host_must_stay_off', 'everyone_signs_in_again'] });
    await assertOneOrTheOther(c, source, false, 'new');
    // Only read.
    assert.deepEqual(await files(source.store), before);
    const restored = (await readHostConfig(c.paths))!;
    assert.notEqual(restored.backup.folder, source.store);
    assert.equal(path.dirname(restored.backup.folder!), source.drive);
    assert.equal(restored.backup.recoveryKeyConfirmed, true);
    const secrets: HostSecrets = await readSecrets(c.paths, testCipher);
    for (const name of ['postgresPassword', 'backupKey'] as const) assert.notEqual(secrets[name], SECRETS[name]);
    // The host pin, worked out from the key the old host had.
    assert.equal(restored.hostId, spkiPin(issueCertificate({ privateKey: HOST_KEY, names: [], addresses: ['127.0.0.1'], now: new Date() })));
    // The dump is not left lying about.
    assert.deepEqual(await fs.readdir(c.paths.staging).catch(() => []), []);
    // The new store opens with the same recovery key, and has no backup yet.
    const list = await c.client().restorable({ folder: restored.backup.folder!, recoveryKey: keyOf(source) });
    assert.deepEqual(list.stores[0]!.backups, []);
  });

  test('says where the files the backup lacks are used', async (t) => {
    const source = await backedUpHost(t);
    const c = await computer(t, source);
    const uses = [{ project: 'Fictional Tower', document: 'A-101 Ground floor plan' }, { project: 'Fictional Annex' }];
    // As the admin program lists them; anything else among them is not passed on.
    c.adminResult.missing = [...uses, { document: 'no project' }, 'text'];
    const result = await restoreWorkspace(c.deps, c.input);
    assert.ok(result.ok, JSON.stringify(result));
    assert.deepEqual(result.missing, uses);
    assert.ok(result.notices.includes('files_missing'));
  });

  test('says how long the lists are that are cut short', async (t) => {
    const source = await backedUpHost(t);
    const c = await computer(t, source);
    c.adminResult.missing = [{ project: 'Fictional Tower' }];
    c.adminResult.counts = { missingCount: 4000, adminCount: 601 };
    const result = await restoreWorkspace(c.deps, c.input);
    assert.ok(result.ok, JSON.stringify(result));
    assert.deepEqual([result.missingCount, result.adminCount], [4000, 601]);
  });

  test('starts the record of backups with the files the restored data lacks, so no update is refused unsaid', async (t) => {
    const source = await backedUpHost(t);
    const c = await computer(t, source);
    const uses = [{ project: 'Fictional Tower', document: 'A-101 Ground floor plan' }];
    const gone = sha('a sheet that is gone');
    const shut = sha('a sheet that could not be read');
    c.adminResult.missing = uses;
    c.adminResult.restore = (fromDir) =>
      fs.writeFile(path.join(fromDir, 'left-out.json'), JSON.stringify([
        { sha256: gone, reason: 'missing', uses },
        { sha256: shut, reason: 'unreadable', uses },
        { sha256: 'not one', reason: 'missing', uses },
        'text',
      ]));
    assert.ok((await restoreWorkspace(c.deps, c.input)).ok);
    const state = (await stateStore(path.join(c.paths.instance, 'backup-state.json')).load())!;
    assert.deepEqual(state.leftOut, [{ sha256: gone, reason: 'missing', uses, accepted: false }, { sha256: shut, reason: 'unreadable', uses, accepted: false }]);
    assert.deepEqual([state.badFiles, state.lostFiles, state.unreadableFiles], [2, 1, 1]);
  });

  test('says apart which files could not be read, as the old computer may still have them', async (t) => {
    const source = await backedUpHost(t);
    const c = await computer(t, source);
    const uses = [{ project: 'Fictional Annex', document: 'A-102 Roof plan' }];
    c.adminResult.counts = { unreadable: uses, unreadableCount: 700 };
    const result = await restoreWorkspace(c.deps, c.input);
    assert.ok(result.ok, JSON.stringify(result));
    assert.deepEqual([result.unreadable, result.unreadableCount, result.missing], [uses, 700, undefined]);
    assert.ok(result.notices.includes('files_unreadable') && !result.notices.includes('files_missing'));
  });

  test('over a workspace sets it aside, unchanged', async (t) => {
    const source = await backedUpHost(t);
    const c = await computer(t, source, { hosting: true });
    const result = await restoreWorkspace(c.deps, c.input);
    assert.ok(result.ok);
    assert.ok(result.notices.includes('old_data_kept'));
    // Which one.
    assert.deepEqual(await siblings(c.paths, 'before-restore'), [result.kept]);
    await assertOneOrTheOther(c, source, true, 'new');
  });

  for (const [whose, same, kept] of [['the same host', true, true], ['another host', false, undefined]] as const) {
    test(`over ${whose} ${same ? 'keeps' : 'does not take over'} who may connect, and waits for a device anew`, async (t) => {
      const source = await backedUpHost(t);
      const c = await computer(t, source, { hosting: true });
      const live = config('Old PC');
      await writeHostConfig(c.paths, { ...live, ...(same && { hostId: source.hostId }), allowNetwork: true, deviceConnected: true, startWithWindows: true, keepAwake: false });
      assert.ok((await restoreWorkspace(c.deps, c.input)).ok);
      const restored = (await readHostConfig(c.paths))!;
      assert.equal(restored.allowNetwork, kept);
      // So are starting at sign-in and keeping the computer awake, which the backup does not carry.
      assert.deepEqual([restored.startWithWindows, restored.keepAwake], same ? [true, false] : [false, true]);
      assert.equal(restored.deviceConnected, undefined);
    });
  }

  test('restores with just the room it needs, and says how much that is when there is less', async (t) => {
    const source = await backedUpHost(t);
    const c = await computer(t, source, { hosting: true });
    c.space.free = ROOM_NEEDED - 1;
    assert.deepEqual(await restoreWorkspace(c.deps, c.input), { ok: false, code: 'disk_full', needed: ROOM_NEEDED });
    await assertOneOrTheOther(c, source, true, 'old');
    c.space.free = ROOM_NEEDED;
    assert.ok((await restoreWorkspace(c.deps, c.input)).ok);
  });

  test('says when the port of the invite links is taken', async (t) => {
    const source = await backedUpHost(t);
    const c = await computer(t, source);
    c.parts.serverPortFree = async () => false;
    const result = await restoreWorkspace(c.deps, c.input);
    assert.ok(result.ok && result.notices.includes('server_port_busy'));
    assert.equal((await readHostConfig(c.paths))!.port, source.port);
  });

  const refusals: [string, string, (c: Computer, source: Source) => Promise<Partial<RestoreInput> | void>][] = [
    ['a mistyped recovery key', 'recovery_key_typo', async (c) => ({ recoveryKey: `${c.input.recoveryKey.slice(0, -1)}${c.input.recoveryKey.endsWith('0') ? '1' : '0'}` })],
    ['another recovery key', 'wrong_recovery_key', async () => ({ recoveryKey: recoveryKeyGroups(Buffer.alloc(20, 9)).join('-') })],
    ['no word that the old host is off', 'confirm_old_host_off', async () => ({ confirmOldHostOff: false })],
    ['a database running here', 'host_running', async (c) => void (c.world.stranger = 'yes')],
    ['another copy of the app at work', 'host_running', async (c) => void (c.lockedByApp.held = true)],
    ['a drive that is not there', 'folder_unreachable', async (_c, source) => void (await fs.rename(source.drive, `${source.drive}-pulled`))],
    ['a backup that is not there', 'missing', async () => ({ name: '20000101T000000Z-0011223344556677' })],
    ['a damaged backup', 'damaged', async (_c, source) => {
      const objects = path.join(source.store, 'objects');
      for (const entry of await fs.readdir(objects, { withFileTypes: true, recursive: true })) {
        if (!entry.isFile()) continue;
        const file = path.join(entry.parentPath, entry.name);
        const data = await fs.readFile(file);
        data[data.length - 1]! ^= 1;
        await fs.writeFile(file, data);
      }
    }],
    ['a backup with a part missing', 'missing', async (_c, source) => {
      const objects = path.join(source.store, 'objects');
      const entry = (await fs.readdir(objects, { withFileTypes: true, recursive: true })).find((e) => e.isFile())!;
      await fs.rm(path.join(entry.parentPath, entry.name));
    }],
    ['a backup from a newer version', 'newer_version', async (c) => void (c.adminResult.error = 'backup_newer')],
    // Room for the backup's own files, but not for a database and the reserve beside them.
    ['a backup that is not to be trusted', 'backup_not_trusted', async (c) => void (c.adminResult.error = 'backup_not_trusted')],
    ['a full disk', 'disk_full', async (c) => void (c.adminResult.error = 'disk_full')],
    ['files that do not check out', 'verification_failed', async (c) => void (c.adminResult.error = 'verification_failed')],
    ['a database that cannot be made', 'initdb_failed', async (c) => {
      const { database } = c.parts;
      c.parts.database = (...args) => ({ ...database(...args), init: async () => Promise.reject(new HostError('initdb_failed')) });
    }],
  ];
  for (const hosting of [false, true]) {
    for (const [what, code, arrange] of refusals) {
      test(`refuses ${what}${hosting ? ', leaving the workspace here as it was' : ''}`, async (t) => {
        const source = await backedUpHost(t);
        const c = await computer(t, source, { hosting });
        const input = { ...c.input, ...(await arrange(c, source)) };
        assert.deepEqual(await restoreWorkspace(c.deps, input), { ok: false, code });
        await assertOneOrTheOther(c, source, hosting, 'old');
      });
    }
  }

  test('keeps the data when no new backup store can be made, and says so', async (t) => {
    const source = await backedUpHost(t);
    const c = await computer(t, source);
    const client = c.deps.client;
    c.deps.client = { extract: (...args) => client.extract(...args), newStore: async () => Promise.reject(new RunnerError('folder_not_writable')) };
    const result = await restoreWorkspace(c.deps, c.input);
    assert.ok(result.ok);
    assert.deepEqual(result.backups, { ok: false, code: 'folder_not_writable' });
    assert.equal((await readHostConfig(c.paths))!.backup.folder, null);
  });

  const points = [
    'lock', 'folders', 'install', 'record.building', 'staging', 'extract', 'secrets', 'database.port', 'database.init', 'database.start',
    'database.restore', 'database.stop', 'extract.remove', 'store', 'config', 'flush', 'record.switching', 'switch',
  ];
  for (const hosting of [false, true]) {
    for (const point of points) {
      test(`cancelled at ${point}${hosting ? ' over a workspace' : ''}`, async (t) => {
        const source = await backedUpHost(t);
        const c = await computer(t, source, { hosting });
        const abort = new AbortController();
        c.deps.at = (now) => void (now === point && abort.abort());
        const result = await restoreWorkspace(c.deps, c.input, { signal: abort.signal });
        // Once the switch is on disk it is carried out.
        const late = point === 'record.switching' || point === 'switch';
        assert.equal(result.ok, late);
        if (!late) assert.equal(!result.ok && result.code, 'cancelled');
        // The empty store it may have made on the drive is gone again.
        if (!late) assert.deepEqual(await fs.readdir(path.dirname(source.store)), [path.basename(source.store)]);
        await assertOneOrTheOther(c, source, hosting, late ? 'new' : 'old');
      });

      test(`the app ending at ${point}${hosting ? ' over a workspace' : ''} leaves one or the other for the next start`, async (t) => {
        const source = await backedUpHost(t);
        const c = await computer(t, source, { hosting });
        await crashAt(c, point);
        await (await c.parts.lock()).release();
        await assertOneOrTheOther(c, source, hosting, point === 'switch' ? 'new' : 'old');
        // And it can be tried again.
        if (point !== 'switch') {
          delete c.deps.at;
          assert.ok((await restoreWorkspace(c.deps, c.input)).ok);
          await assertOneOrTheOther(c, source, hosting, 'new');
        }
      });
    }
  }

  /** Runs a restore up to `point`, where it stays for ever, as if the app had been ended there. */
  async function crashAt(c: Computer, point: string) {
    let reached!: () => void;
    const there = new Promise<void>((resolve) => (reached = resolve));
    c.deps.at = (now) => (now === point ? (reached(), new Promise<void>(() => {})) : undefined);
    void restoreWorkspace(c.deps, c.input);
    await there;
    c.lockedByApp.held = false;
  }

  // Between the two renames, and during the recovery that follows.
  const moves = [
    { name: 'before the old workspace is moved', stopsAt: 1 },
    { name: 'between the two renames', stopsAt: 2 },
    { name: 'after both renames', stopsAt: 3 },
  ];
  for (const { name, stopsAt } of moves) {
    test(`the app ending ${name} is finished by the next start, also one that is ended too`, async (t) => {
      const source = await backedUpHost(t);
      const c = await computer(t, source, { hosting: true });
      /** Carries out `count - 1` renames and then never returns. */
      const upTo = (count: number, reached: () => void) => {
        let done = 0;
        return async (from: string, to: string) => {
          if (++done === count) return reached(), new Promise<void>(() => {});
          await fs.rename(from, to);
          if (done === count - 1 && count === 3) return reached(), new Promise<void>(() => {});
        };
      };
      await new Promise<void>((resolve) => {
        c.deps.rename = upTo(stopsAt, resolve);
        void restoreWorkspace(c.deps, c.input);
      });
      c.lockedByApp.held = false;
      // The next start is cut off too, at its first move, if it has one left.
      if (stopsAt < 3) {
        await new Promise<void>((resolve) => void finishRestore(c.paths, { stopStaging: async () => {}, rename: upTo(1, resolve) }));
      }
      await (await c.parts.lock()).release();
      await assertOneOrTheOther(c, source, true, 'new');
    });
  }

  test('puts the old workspace back when the new one cannot be moved into place', async (t) => {
    const source = await backedUpHost(t);
    const c = await computer(t, source, { hosting: true });
    c.deps.rename = async (from, to) => {
      if (path.basename(from).startsWith('instance.restoring-')) throw Object.assign(new Error(), { code: 'EIO' });
      await fs.rename(from, to);
    };
    assert.deepEqual(await restoreWorkspace(c.deps, c.input), { ok: false, code: 'files_failed' });
    await assertOneOrTheOther(c, source, true, 'old');
  });

  test('is left for the next start when it can be neither finished nor undone', async (t) => {
    const source = await backedUpHost(t);
    const c = await computer(t, source, { hosting: true });
    let moves = 0;
    c.deps.rename = async (from, to) => {
      // The old one moves aside, and then nothing moves.
      if (++moves > 1) throw Object.assign(new Error(), { code: 'EIO' });
      await fs.rename(from, to);
    };
    assert.deepEqual(await restoreWorkspace(c.deps, c.input), { ok: false, code: 'restore_unfinished' });
    await (await c.parts.lock()).release();
    await assertOneOrTheOther(c, source, true, 'new');
  });

  test('a record that cannot be understood is put by, and moves nothing that is whole', async (t) => {
    const source = await backedUpHost(t);
    const c = await computer(t, source, { hosting: true });
    await fs.writeFile(path.join(c.paths.root, 'restore.json'), '{"version":1,"phase":"switching","staging":"..","aside":".."}');
    await (await c.parts.lock()).release();
    assert.deepEqual(await files(c.paths.instance), c.old);
    assert.equal(await readRecord(c.paths), null);
  });

  test('leaves a new store that has come to hold something', async (t) => {
    const source = await backedUpHost(t);
    const c = await computer(t, source);
    const parent = path.dirname(source.store);
    const abort = new AbortController();
    c.deps.at = async (now) => {
      if (now !== 'config') return;
      const made = (await fs.readdir(parent)).find((name) => name !== path.basename(source.store))!;
      await writeFiles(path.join(parent, made), { 'objects/aa/something': 'not ours to delete' });
      abort.abort();
    };
    assert.deepEqual(await restoreWorkspace(c.deps, c.input, { signal: abort.signal }), { ok: false, code: 'cancelled' });
    assert.equal((await fs.readdir(parent)).length, 2);
  });

  test('the service lets nothing start hosting or change settings while it restores', async (t) => {
    const source = await backedUpHost(t);
    const c = await computer(t, source, { hosting: true });
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let reached!: () => void;
    const there = new Promise<void>((resolve) => (reached = resolve));
    c.parts.serverPortFree = async () => (reached(), await held, true);
    const service = new HostBackups({ parts: c.parts, startProcess: inProcessBackups(async () => {}).start, admin: ADMIN(c.root), cipher: testCipher });
    t.after(() => service.shutdown());
    await service.initialize();
    const restoring = service.restore(c.input);
    await there;
    await assert.rejects(service.controller.start(), { code: 'busy' });
    await assert.rejects(service.controller.retry(), { code: 'busy' });
    await assert.rejects(service.controller.setUp(INPUT), { code: 'busy' });
    await assert.rejects(service.controller.updateConfig((config) => config), { code: 'busy' });
    release();
    assert.ok((await restoring).ok);
    assert.equal((await service.controller.start()).phase, 'running');
  });

  test('the service finishes a switch before it reads anything, and says when it cannot', async (t) => {
    const source = await backedUpHost(t);
    const c = await computer(t, source, { hosting: true });
    let moves = 0;
    c.deps.rename = async (from, to) => {
      if (++moves > 1) throw Object.assign(new Error(), { code: 'EIO' });
      await fs.rename(from, to);
    };
    assert.equal((await restoreWorkspace(c.deps, c.input)).ok, false);
    const open = () => {
      const service = new HostBackups({ parts: c.parts, startProcess: inProcessBackups(async () => {}).start, admin: ADMIN(c.root), cipher: testCipher });
      t.after(() => service.shutdown());
      return service;
    };
    // The switch cannot go on: something that is not a folder has the place.
    await fs.writeFile(c.paths.instance, 'in the way');
    const stuck = open();
    await stuck.initialize();
    assert.equal((await stuck.status()).restoreUnfinished, true);
    await stuck.shutdown();

    await fs.rm(c.paths.instance);
    const service = open();
    let told = 0;
    service.onReplaced(() => void told++);
    await service.initialize();
    assert.equal(told, 1);
    assert.equal((await service.status()).restoreUnfinished, false);
    await assertOneOrTheOther(c, source, true, 'new');
  });

  test('the service stops hosting, restores, and hosts the restored workspace', async (t) => {
    const source = await backedUpHost(t);
    const c = await computer(t, source, { hosting: true });
    // The fake host's own secrets and database, as the restored files have them after the restore.
    const service = new HostBackups({
      parts: c.parts,
      startProcess: inProcessBackups(async ({ outDir }) => void (await makeSource(outDir, 'dump', BLOBS))).start,
      admin: ADMIN(c.root),
      cipher: testCipher,
    });
    t.after(() => service.shutdown());
    await service.initialize();
    const started = await service.controller.start();
    assert.equal(started.phase, 'running', JSON.stringify(started));
    const listed = await service.restorable(source.drive, source.recoveryKey);
    assert.ok(listed.ok);
    assert.equal(listed.stores[0]!.backups[0]!.createdAt, source.madeAt);
    const told: string[] = [];
    service.onReplaced(() => told.push(service.controller.state().phase));
    const result = await service.restore(c.input);
    assert.ok(result.ok, JSON.stringify(result));
    assert.deepEqual(told, ['stopped'], 'once, before the call answered');
    assert.equal(c.world.processes, 0, 'hosting was stopped');
    assert.equal(service.controller.state().phase, 'stopped');
    await assertNew(c.paths, source);
    assert.equal((await service.status()).recoveryKey, 'confirmed');
    assert.ok(!JSON.stringify(result).includes(path.basename(c.root)));
  });
});
