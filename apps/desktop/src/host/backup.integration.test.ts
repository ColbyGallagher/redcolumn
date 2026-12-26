// A backup with the real programs: PostgreSQL, the bundled server's host-admin.mjs, and the runner in a
// process of its own. Windows only, and skipped unless REDCOLUMN_PG_BIN names PostgreSQL's `bin` folder:
//
//   REDCOLUMN_PG_BIN=<folder>/bin pnpm --filter @nb/desktop test
import assert from 'node:assert/strict';
import { execFileSync, fork, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { makeTempDir, removeTempDir } from '../safe';
import { BackupClient } from './backup-client';
import { adminDump } from './backup-dump';
import { restoreBackup, verifyBackups } from './backup-read';
import { openRepository, openWithRecoveryKey } from './backup-repo';
import type { Progress, RunRequest } from './backup-runner';
import { hostPaths } from './config';
import { openSession } from './pgClient';
import { choosePort, Postgres } from './postgres';

const binDir = process.env.REDCOLUMN_PG_BIN;
const skip = process.platform !== 'win32' ? 'Windows only' : binDir ? false : 'REDCOLUMN_PG_BIN does not name a PostgreSQL bin folder';

const KEY = randomBytes(32);
const RECOVERY = randomBytes(20);
const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');

describe('a backup of a real database and its files', { skip, timeout: 900_000 }, () => {
  let root = '';
  let paths: ReturnType<typeof hostPaths>;
  let postgres: Postgres;
  let password = '';
  let port = 0;
  let bundle = '';
  const children: ChildProcess[] = [];
  let client: BackupClient;
  const url = (database: string) => `postgres://redcolumn:${password}@127.0.0.1:${port}/${database}`;

  async function sql(query: string, database = 'redcolumn') {
    const session = await openSession(port, password, database);
    try {
      return await session.query(query);
    } finally {
      session.close();
    }
  }

  /** As the server stores a file: in place first, then listed. */
  async function store(data: Buffer) {
    const hash = sha(data);
    await fs.mkdir(path.join(paths.blobs, 'projects', 'p1'), { recursive: true });
    await fs.writeFile(path.join(paths.blobs, 'projects', 'p1', hash), data);
    await sql(`INSERT INTO assets VALUES ('p1', '${hash}', ${data.length}, 'application/pdf', 'projects/p1/${hash}')`);
    return hash;
  }

  const admin = (request: object) =>
    JSON.parse(execFileSync(process.execPath, [path.join(bundle, 'dist', 'host-admin.mjs')], { input: JSON.stringify(request), encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] })) as { ok: boolean };

  const request = (changes: Partial<RunRequest> = {}): RunRequest => ({
    backupKey: KEY,
    databaseUrl: url('redcolumn'),
    pgBinDir: binDir!,
    settings: { tlsPrivateKey: 'fictional-tls-key', totpEncryptionKey: 'fictional-totp-secret' },
    kind: 'scheduled',
    retention: { keepDaily: 7, keepWeekly: 4 },
    ...changes,
  });

  before(async () => {
    root = makeTempDir('redcolumn-backup-real-');
    bundle = path.join(root, 'bundle');
    execFileSync(process.execPath, [fileURLToPath(new URL('../../scripts/build-host.mjs', import.meta.url)), `--out=${bundle}`], { stdio: 'ignore' });
    paths = hostPaths(root);
    password = randomBytes(32).toString('base64url');
    port = await choosePort();
    await fs.mkdir(paths.instance, { recursive: true });
    postgres = new Postgres({ binDir: binDir!, paths, password, port });
    await postgres.init();
    await postgres.start();
    assert.ok(admin({ task: 'createAdmin', databaseUrl: url('redcolumn'), email: 'ada@northbridge.example', name: 'Ada', password: 'fictional-Passw0rd' }).ok);
    await sql("INSERT INTO workspaces (id, name) VALUES ('w1', 'Northbridge'); INSERT INTO projects (id, workspace_id, name) VALUES ('p1', 'w1', 'Kestrel Road')");
    client = new BackupClient(
      () => {
        const child = fork(fileURLToPath(new URL('../../test/backup-child.ts', import.meta.url)), [], {
          execArgv: ['--experimental-strip-types', '--import', new URL('../../test/resolve-ts.mjs', import.meta.url).href],
          serialization: 'advanced',
          stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
        });
        children.push(child);
        return {
          post: (message) => void (child.connected && child.send(message as never)),
          onMessage: (listener) => void child.on('message', listener),
          onExit: (listener) => void child.once('exit', listener),
          kill: () => void child.kill(),
        };
      },
      { paths: { dataDir: paths.root, stateFile: path.join(paths.instance, 'backup-state.json'), blobDir: paths.blobs, staging: paths.staging }, admin: { node: process.execPath, args: [path.join(bundle, 'dist', 'host-admin.mjs')] } },
    );
  });

  after(async () => {
    client?.close();
    for (const child of children) child.kill();
    await postgres?.stop();
    for (let attempt = 0; ; attempt++) {
      try {
        removeTempDir(root);
        break;
      } catch (err) {
        if (attempt > 40) throw err;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
  });

  test('is made while writes are happening, and restores from what is in the store', async () => {
    const drive = path.join(root, 'drive');
    await fs.mkdir(drive);
    const first: string[] = [];
    for (let i = 0; i < 20; i++) first.push(await store(randomBytes(i === 0 ? 5 * 1024 * 1024 + 7 : 2000 + i)));
    // A file still arriving, which is not part of a backup.
    await fs.mkdir(path.join(paths.blobs, 'uploads', 'p1'), { recursive: true });
    const part = path.join(paths.blobs, 'uploads', 'p1', 'u1.part');
    await fs.writeFile(part, 'half a drawing');
    await client.setUp({ parent: drive, backupKey: KEY, recoveryKey: RECOVERY });

    let writing = true;
    let written = 0;
    const writer = (async () => {
      while (writing) {
        await store(randomBytes(3000));
        await fs.appendFile(part, randomBytes(1000));
        written++;
      }
    })();
    const writtenBefore = written;
    const { name, status } = await client.backUp(request());
    const during = written - writtenBefore;
    writing = false;
    await writer;
    assert.ok(during > 0, 'writes happened while the backup was made');
    assert.equal(status.lastError, null);
    assert.equal(status.cleanupError, null);
    assert.deepEqual(await fs.readdir(paths.staging), []);

    const repo = await openWithRecoveryKey(status.folder!, RECOVERY);
    assert.deepEqual((await verifyBackups(repo)).backups, [{ name, problem: null }]);
    const out = path.join(root, 'out');
    const restored = await restoreBackup(repo, name, out);
    assert.equal(restored.settings.totpEncryptionKey, 'fictional-totp-secret');
    const manifest = JSON.parse(await fs.readFile(path.join(out, 'manifest.json'), 'utf8'));
    assert.ok(manifest.blobs.every((b: { path: string }) => b.path.startsWith('projects/')));

    await sql('CREATE DATABASE scratch');
    const blobDir = path.join(root, 'scratch-blobs');
    // It verifies the database, its row counts and every listed file.
    assert.ok(admin({ task: 'restore', databaseUrl: url('scratch'), blobDir, fromDir: out, pgBinDir: binDir! }).ok);
    const rows = (await sql('SELECT sha256 FROM assets', 'scratch')).map((r) => r[0]!);
    assert.ok(first.every((hash) => rows.includes(hash)));
    assert.equal(rows.length, manifest.rowCounts.assets);
    for (const hash of rows) assert.equal(sha(await fs.readFile(path.join(blobDir, 'projects', 'p1', hash))), hash);
    console.log(`backed up with ${during} writes during it; ${rows.length} of ${20 + written} files in the dump`);
  });

  test('names a file the database lists that is missing everywhere, and is made without it', async () => {
    const data = randomBytes(500);
    const hash = await store(data);
    const file = path.join(paths.blobs, 'projects', 'p1', hash);
    await fs.rm(file);
    await assert.rejects(client.backUp(request({ kind: 'before-update' })), { message: 'files_lost' });
    const { status } = await client.backUp(request());
    assert.deepEqual([status.lostFiles, status.leftOut.map((lost) => [lost.sha256, lost.uses.length, lost.accepted])], [1, [[hash, 1, false]]]);
    await fs.writeFile(file, data);
    assert.deepEqual((await client.backUp(request())).status.leftOut, []);
    assert.deepEqual(await fs.readdir(paths.staging), []);
  });

  test('is complete when a damaged file is in an earlier backup', async () => {
    const data = randomBytes(700);
    const hash = await store(data);
    await client.backUp(request({ kind: 'manual' }));
    const file = path.join(paths.blobs, 'projects', 'p1', hash);
    await fs.writeFile(file, 'scribbled over');
    const { name, status } = await client.backUp(request({ kind: 'manual' }));
    assert.deepEqual([status.badFiles, status.lostFiles], [1, 0]);
    const out = path.join(root, 'out-repaired');
    await restoreBackup(await openRepository(status.folder!, KEY), name, out);
    assert.equal(sha(await fs.readFile(path.join(out, 'blobs', 'projects', 'p1', hash))), hash);
    await fs.writeFile(file, data);
  });

  /** Programs of this test still running, by name. */
  const processes = () => {
    const script = "Get-CimInstance Win32_Process | Where-Object { ($_.Name -eq 'pg_dump.exe' -or $_.CommandLine -like '*host-admin.mjs*') -and $_.CommandLine -like \"*$env:RC_ROOT*\" } | ForEach-Object Name";
    return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', env: { ...process.env, RC_ROOT: path.basename(root) } }).trim();
  };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 1000));

  test('survives the process ending during the dump, and leaves no program running', async () => {
    // pg_dump waits for this lock, so it is certainly running when the backup process is killed.
    const lock = await openSession(port, password, 'redcolumn');
    await lock.query('BEGIN; LOCK TABLE workspace_members IN ACCESS EXCLUSIVE MODE');
    const running = client.backUp(request());
    const failed = assert.rejects(running, { message: 'process_crashed' });
    while (!processes().includes('pg_dump.exe')) await settle();
    children.at(-1)!.kill('SIGKILL');
    await failed;
    for (let i = 0; i < 20 && processes(); i++) await settle();
    assert.equal(processes(), '');
    lock.close();
    const { status } = await client.backUp(request());
    assert.equal(status.lastError, null);
    assert.deepEqual(await fs.readdir(paths.staging), []);
  });

  test('can be cancelled while the dump runs', async () => {
    const lock = await openSession(port, password, 'redcolumn');
    await lock.query('BEGIN; LOCK TABLE workspace_members IN ACCESS EXCLUSIVE MODE');
    const controller = new AbortController();
    const failed = assert.rejects(client.backUp(request(), { signal: controller.signal }), { message: 'cancelled' });
    while (!processes().includes('pg_dump.exe')) await settle();
    controller.abort();
    await failed;
    for (let i = 0; i < 20 && processes(); i++) await settle();
    assert.equal(processes(), '');
    assert.deepEqual(await fs.readdir(paths.staging), []);
    lock.close();
  });

  test('names a drive that vanishes part way, and works when it is back', async () => {
    const usb = path.join(root, 'usb');
    await fs.mkdir(usb);
    const letter = 'TUVWXYZ'.split('').find((l) => !existsSync(`${l}:\\`))!;
    assert.ok(letter, 'no free drive letter');
    const subst = (...args: string[]) => execFileSync(path.join(process.env.SystemRoot!, 'System32', 'subst.exe'), args);
    subst(`${letter}:`, usb);
    let there = true;
    const pull = () => {
      if (there) subst(`${letter}:`, '/d');
      there = false;
    };
    try {
      for (let i = 0; i < 150; i++) await store(randomBytes(20_000));
      await client.setUp({ parent: `${letter}:\\`, backupKey: KEY, recoveryKey: RECOVERY });
      let at = 0;
      const running = client.backUp(request(), {
        onProgress: (p) => {
          if (p.step === 'encrypting' && (p.done ?? 0) >= 5 && there) {
            at = p.done!;
            pull();
          }
        },
      });
      await assert.rejects(running, { message: 'folder_unreachable' });
      assert.ok(at >= 5, 'pulled while writing');
      assert.deepEqual(await fs.readdir(paths.staging), []);
      subst(`${letter}:`, usb);
      there = true;
      const { name, status } = await client.backUp(request());
      const repo = await openRepository(status.folder!, KEY);
      assert.deepEqual((await verifyBackups(repo)).backups, [{ name, problem: null }]);
      console.log(`drive removed after ${at} of the new objects`);
    } finally {
      pull();
    }
  });
});
