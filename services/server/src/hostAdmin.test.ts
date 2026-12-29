import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { access, chmod, copyFile, mkdir, readdir, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { delimiter, dirname, join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { AdminError, defaultExecPgDump, pgToolPath, runRestore } from './admin.ts';
import { authenticateLocalUser, createLocalUser, createSession } from './auth.ts';
import { createDb, type DbHandle } from './db.ts';
import {
  MAX_REQUEST_BYTES,
  parseHostAdminRequest,
  runHostAdmin,
  type HostAdminRequest,
  type HostAdminResult,
  type HostAdminTools,
} from './hostAdmin.ts';
import { createLogger } from './logger.ts';
import { listMigrationFiles, runMigrations } from './migrate.ts';
import { databaseProxy, IMPOSTORS } from './testImpostor.ts';
import { createRestoreRole, ENDED_BY_RESTORE, KEPT_BY_RESTORE, refusedByRole, restoreUntrusted } from './untrustedRestore.ts';
import { makeTempDir, removeTempDir } from '../../../scripts/lib/safe-node.mjs';

const execFileAsync = promisify(execFile);
const HOST_ADMIN = fileURLToPath(new URL('./hostAdmin.ts', import.meta.url));

const DB_PASSWORD = 'fictional-db-Secret-41';
const ADMIN_PASSWORD = 'fictional-admin-Secret-73';
const FICTIONAL_URL = `postgres://redcolumn:${DB_PASSWORD}@127.0.0.1:5432/redcolumn`;

// Absolute on whichever system runs the test.
const folder = (name: string) => join(dirname(HOST_ADMIN), name);

/** Fails if any output holds a secret, or anything that looks like a connection string. */
function assertNoSecrets(output: string, extra: readonly string[] = []): void {
  for (const secret of [DB_PASSWORD, ADMIN_PASSWORD, ...extra]) {
    assert.ok(!output.includes(secret), `output holds a secret: ${output}`);
  }
  assert.doesNotMatch(output, /postgres(ql)?:\/\//);
}

/** Runs one request as the entry does and returns everything it wrote. */
async function run(
  request: unknown,
  tools?: HostAdminTools,
  secrets: readonly string[] = [],
): Promise<{ code: number; result: HostAdminResult; log: string }> {
  const out: string[] = [];
  const logged: string[] = [];
  const text = typeof request === 'string' ? request : JSON.stringify(request);
  const code = await runHostAdmin({
    stdin: (async function* () {
      yield Buffer.from(text);
    })(),
    stdout: (line) => out.push(line),
    log: createLogger('info', { write: (line: string) => void logged.push(line) }),
    tools,
  });
  assert.equal(out.length, 1, 'exactly one result');
  const result = JSON.parse(out[0]!) as HostAdminResult;
  assert.equal(code, result.ok ? 0 : 1);
  assertNoSecrets(out[0]! + logged.join(''), secrets);
  return { code, result, log: logged.join('') };
}

function expectFailure(result: HostAdminResult, code: string) {
  assert.ok(!result.ok, JSON.stringify(result));
  assert.equal(result.error.code, code, JSON.stringify(result));
  return result.error;
}

describe('host admin request validation', () => {
  const valid: HostAdminRequest[] = [
    { task: 'createAdmin', databaseUrl: FICTIONAL_URL, email: 'ada@northbridge.example', name: 'Ada', password: ADMIN_PASSWORD },
    { task: 'backup', databaseUrl: FICTIONAL_URL, blobDir: folder('blobs'), outDir: folder('out'), pgBinDir: folder('bin') },
    { task: 'restore', databaseUrl: FICTIONAL_URL, blobDir: folder('blobs'), fromDir: folder('from'), pgBinDir: folder('bin') },
    { task: 'verify', databaseUrl: FICTIONAL_URL, blobDir: folder('blobs') },
    { task: 'migrationStatus', databaseUrl: FICTIONAL_URL },
  ];

  it('accepts each task', () => {
    for (const request of valid) {
      assert.deepEqual(parseHostAdminRequest(JSON.stringify(request)), { ok: true, request });
    }
  });

  it('refuses text that is not one JSON object, without quoting it', async () => {
    for (const text of ['', `{"password":"${ADMIN_PASSWORD}"`, `"${ADMIN_PASSWORD}"`, '[]', 'null', '{} {}']) {
      expectFailure((await run(text)).result, 'invalid_request');
    }
  });

  it('refuses unknown tasks and fields, and missing or wrong values', async () => {
    const [createAdmin, backup, restore, verify, status] = valid as [
      HostAdminRequest,
      HostAdminRequest,
      HostAdminRequest,
      HostAdminRequest,
      HostAdminRequest,
    ];
    const cases: [unknown, string | undefined][] = [
      [{ databaseUrl: FICTIONAL_URL }, 'task'],
      [{ task: 'migrate', databaseUrl: FICTIONAL_URL }, 'task'],
      [{ task: 'toString' }, 'task'],
      [{ ...status, [ADMIN_PASSWORD]: 'x' }, undefined],
      [{ ...status, blobDir: folder('blobs') }, undefined],
      [{ ...verify, pgBinDir: folder('bin') }, undefined],
      [`{"task":"migrationStatus","databaseUrl":"${FICTIONAL_URL}","__proto__":{}}`, undefined],
      [{ task: 'migrationStatus' }, 'databaseUrl'],
      [{ ...status, databaseUrl: 7 }, 'databaseUrl'],
      [{ ...status, databaseUrl: 'http://redcolumn:pw@127.0.0.1:5432/redcolumn' }, 'databaseUrl'],
      [{ ...status, databaseUrl: `postgres://redcolumn@127.0.0.1:5432/redcolumn` }, 'databaseUrl'],
      [{ ...status, databaseUrl: `postgres://redcolumn:${DB_PASSWORD}@127.0.0.1/redcolumn` }, 'databaseUrl'],
      [{ ...status, databaseUrl: `postgres://redcolumn:${DB_PASSWORD}@127.0.0.1:5432` }, 'databaseUrl'],
      [{ ...status, databaseUrl: `${FICTIONAL_URL}?host=elsewhere.example` }, 'databaseUrl'],
      [{ ...status, databaseUrl: `${FICTIONAL_URL}?sslmode=require` }, 'databaseUrl'],
      [{ ...status, databaseUrl: `postgres://redcolumn:100%@127.0.0.1:5432/redcolumn` }, 'databaseUrl'],
      [{ ...createAdmin, email: 'ada' }, 'email'],
      [{ ...createAdmin, name: '  ' }, 'name'],
      [{ ...createAdmin, password: '1234567' }, 'password'],
      [{ ...createAdmin, setupUnfinished: 'yes' }, 'setupUnfinished'],
      [{ ...status, setupUnfinished: true }, undefined],
      [{ ...backup, outDir: 'relative/out' }, 'outDir'],
      [{ ...backup, blobDir: `${folder('blobs')}\0` }, 'blobDir'],
      [{ ...backup, pgBinDir: '' }, 'pgBinDir'],
      [{ ...backup, pgBinDir: undefined }, 'pgBinDir'],
      [{ ...restore, pgBinDir: undefined }, 'pgBinDir'],
      [{ ...restore, fromDir: undefined }, 'fromDir'],
    ];
    for (const [request, field] of cases) {
      const error = expectFailure((await run(request)).result, 'invalid_request');
      assert.equal(error.field, field, JSON.stringify(request));
    }
  });

  it('refuses a request that is not valid UTF-8', async () => {
    // A lone 0xff in the name: read leniently, this would be a good request with a different name.
    const [before, after] = JSON.stringify(valid[0]).split('Ada"') as [string, string];
    const out: string[] = [];
    const code = await runHostAdmin({
      stdin: (async function* () {
        yield Buffer.concat([Buffer.from(before), Buffer.from([0xff]), Buffer.from(`"${after}`)]);
      })(),
      stdout: (line) => out.push(line),
      log: createLogger('info', { write: () => {} }),
    });
    assert.equal(code, 1);
    assert.equal(out.length, 1);
    expectFailure(JSON.parse(out[0]!) as HostAdminResult, 'invalid_request');
  });

  it('refuses a request over the size limit', async () => {
    const request = JSON.stringify(valid[4]);
    // Trailing spaces are still JSON, so only the length differs between these.
    const atLimit = request.padEnd(MAX_REQUEST_BYTES, ' ');
    assert.equal(parseHostAdminRequest(atLimit).ok, true);
    expectFailure((await run(`${atLimit} `)).result, 'invalid_request');
  });
});

describe('whatever answers on the database port instead', () => {
  const url = FICTIONAL_URL;

  for (const asked of IMPOSTORS) {
    it(`is given no password or query when it answers "${asked}"`, async () => {
      const database = await databaseProxy(url);
      try {
        database.become(asked);
        const { result } = await run({ task: 'migrationStatus', databaseUrl: database.url });
        expectFailure(result, 'database_sign_in_refused');
        database.assertNothingGiven(asked);
      } finally {
        database.close();
      }
    });
  }
});

describe('PostgreSQL tool paths', () => {
  it('uses the bare name without a folder and the absolute executable with one', () => {
    assert.equal(pgToolPath('pg_dump'), 'pg_dump');
    assert.equal(pgToolPath('pg_restore', undefined, 'win32'), 'pg_restore');
    const bin = folder('pg tools');
    assert.equal(pgToolPath('pg_dump', bin, 'linux'), join(bin, 'pg_dump'));
    assert.equal(pgToolPath('pg_restore', bin, 'win32'), join(bin, 'pg_restore.exe'));
    assert.throws(() => pgToolPath('pg_dump', 'bin'), /absolute/);
  });
});

const DATABASE_URL = process.env.DATABASE_URL?.trim();
if (!DATABASE_URL && process.env.REQUIRE_POSTGRES_TESTS === '1') {
  throw new Error('REQUIRE_POSTGRES_TESTS=1 is set but DATABASE_URL is not configured');
}

/** True if the tools on PATH can dump and restore this server; an older pg_dump cannot. */
async function hasPgTools(serverMajor: number): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync('pg_dump', ['--version']);
    await execFileAsync('pg_restore', ['--version']);
    return Number(/(\d+)(?:\.\d+)?/.exec(stdout)?.[1]) >= serverMajor;
  } catch {
    return false;
  }
}

/** The folder on PATH holding pg_dump, for the requests that must name it. */
async function pgToolsFolder(): Promise<string> {
  const name = process.platform === 'win32' ? 'pg_dump.exe' : 'pg_dump';
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    try {
      await access(join(dir, name));
      return dir;
    } catch {
      // Not in this one.
    }
  }
  throw new Error('pg_dump is on PATH but its folder was not found');
}

/**
 * For a machine with no client tools: PG_TOOLS_DOCKER names a container running the server, whose own
 * tools are used with the same flags as defaultExecPgDump and defaultExecPgRestore.
 */
function containerTools(): HostAdminTools | undefined {
  const container = process.env.PG_TOOLS_DOCKER?.trim();
  if (!container) return undefined;
  const target = (url: string) => ['-U', new URL(url).username, '-d', decodeURIComponent(new URL(url).pathname.slice(1))];
  return {
    execPgDump: async (url, outFile, options) => {
      const { stdout } = await execFileAsync(
        'docker',
        ['exec', container, 'pg_dump', '-Fc', '--no-owner', '--no-acl', `--snapshot=${options!.snapshotId}`, ...target(url)],
        { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 },
      );
      await writeFile(outFile, stdout);
    },
    execPgRestore: async (url, dumpFile) => {
      const flags = ['--clean', '--if-exists', '--no-owner', '--no-acl', '--single-transaction', '--exit-on-error'];
      const child = spawn('docker', ['exec', '-i', container, 'pg_restore', ...flags, ...target(url)], {
        stdio: ['pipe', 'ignore', 'ignore'],
      });
      // It stops reading when it fails, so the rest of the write can fail too.
      child.stdin.on('error', () => {});
      child.stdin.end(await readFile(dumpFile));
      const [code] = await once(child, 'close');
      if (code !== 0) throw new Error(`pg_restore exited ${code}`);
    },
  };
}

describe('the account of an unfinished setup (Postgres)', { skip: !DATABASE_URL }, () => {
  const name = `rc_host_setup_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const databaseUrl = () => {
    const url = new URL(DATABASE_URL!);
    url.pathname = `/${name}`;
    url.port ||= '5432';
    return url.toString();
  };
  let admin: DbHandle;
  let handle: DbHandle;

  before(async () => {
    admin = createDb(DATABASE_URL!);
    await admin.pool.query(`CREATE DATABASE ${name}`);
    handle = createDb(databaseUrl());
  });

  after(async () => {
    await handle?.close();
    await admin.pool.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.close();
  });

  const CORRECTED = 'fictional-admin-Secret-99';
  const setUp = (email: string, person = 'Ada Lovelace', password = ADMIN_PASSWORD) =>
    run({ task: 'createAdmin', databaseUrl: databaseUrl(), email, name: person, password, setupUnfinished: true }, undefined, [
      new URL(DATABASE_URL!).password,
      CORRECTED,
    ]);
  const accounts = async () =>
    (await handle.pool.query('SELECT id, email, name, password_hash, is_admin FROM users ORDER BY email')).rows;

  it('makes the account, and a later try replaces its address, name and password', async () => {
    const first = (await setUp('adda@northbridge.example')).result;
    assert.ok(first.ok && first.task === 'createAdmin', JSON.stringify(first));
    const second = (await setUp(' Ada@Northbridge.example ', 'Ada King', CORRECTED)).result;
    assert.ok(second.ok && second.task === 'createAdmin', JSON.stringify(second));
    assert.equal(second.userId, first.userId);
    assert.equal(second.email, 'Ada@Northbridge.example');
    assert.deepEqual((await accounts()).map((u) => [u.email, u.name, u.is_admin]), [['Ada@Northbridge.example', 'Ada King', true]]);
    assert.equal(await authenticateLocalUser(handle.db, 'adda@northbridge.example', ADMIN_PASSWORD), null);
    assert.equal(await authenticateLocalUser(handle.db, 'ada@northbridge.example', ADMIN_PASSWORD), null);
    assert.equal((await authenticateLocalUser(handle.db, 'ada@northbridge.example', CORRECTED))?.id, first.userId);
  });

  const refused = async () => {
    const before = await accounts();
    expectFailure((await setUp('cy@northbridge.example', 'Cy')).result, 'account_in_use');
    assert.deepEqual(await accounts(), before);
  };

  it('refuses once the account has signed in', async () => {
    const [account] = await accounts();
    await createSession(handle.db, account.id, 60_000);
    await refused();
    await handle.pool.query('UPDATE sessions SET revoked_at = NOW()');
    await refused();
    await handle.pool.query('DELETE FROM sessions');
    await handle.pool.query(
      `INSERT INTO desktop_refresh_tokens (id, family_id, user_id, token_hash, expires_at) VALUES ('t', 'f', $1, 'h', NOW())`,
      [account.id],
    );
    await refused();
    await handle.pool.query('DELETE FROM desktop_refresh_tokens');
  });

  it('refuses beside a project', async () => {
    await handle.pool.query(`INSERT INTO workspaces (id, name) VALUES ('w', 'Northbridge')`);
    await handle.pool.query(`INSERT INTO projects (id, workspace_id, name) VALUES ('p', 'w', 'Harbour Street Depot')`);
    await refused();
    await handle.pool.query('DELETE FROM workspaces');
  });

  it('refuses once the account has a failed sign-in, a lock or a second factor', async () => {
    const [account] = await accounts();
    for (const [change, undo] of [
      ['UPDATE users SET failed_login_attempts = 1', 'UPDATE users SET failed_login_attempts = 0'],
      [`UPDATE users SET locked_until = NOW() - INTERVAL '1 day'`, 'UPDATE users SET locked_until = NULL'],
      [`INSERT INTO user_totp (user_id, secret_ciphertext) VALUES ('${account.id}', 'x')`, 'DELETE FROM user_totp'],
    ] as const) {
      await handle.pool.query(change);
      await refused();
      await handle.pool.query(undo);
    }
  });

  it('notes when the account was changed', async () => {
    await handle.pool.query(`UPDATE users SET updated_at = '2020-01-01'`);
    assert.ok((await setUp('ada@northbridge.example', 'Ada', CORRECTED)).result.ok);
    const { rows } = await handle.pool.query(`SELECT updated_at > '2021-01-01' AS changed FROM users`);
    assert.equal(rows[0].changed, true);
  });

  it('looks before it migrates, and changes nothing in a database that is in use', async () => {
    const { rows: [last] } = await handle.pool.query('SELECT * FROM schema_migrations ORDER BY version DESC LIMIT 1');
    await handle.pool.query(`INSERT INTO workspaces (id, name) VALUES ('w', 'Northbridge')`);
    await handle.pool.query(`INSERT INTO projects (id, workspace_id, name) VALUES ('p', 'w', 'Harbour Street Depot')`);
    await handle.pool.query('DELETE FROM schema_migrations WHERE version = $1', [last.version]);
    await refused();
    const applied = await handle.pool.query('SELECT 1 FROM schema_migrations WHERE version = $1', [last.version]);
    assert.equal(applied.rowCount, 0);
    await handle.pool.query('DELETE FROM workspaces');
    await handle.pool.query('INSERT INTO schema_migrations (version, name, checksum) VALUES ($1, $2, $3)', [last.version, last.name, last.checksum]);
  });

  it('refuses beside a second account', async () => {
    await createLocalUser(handle.db, { email: 'ben@northbridge.example', name: 'Ben', password: ADMIN_PASSWORD });
    await refused();
  });
});

describe('host admin tasks (Postgres)', { skip: !DATABASE_URL }, () => {
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
  const names = { main: `rc_host_${suffix}`, restored: `rc_host_dst_${suffix}`, lossy: `rc_host_lossy_${suffix}`, many: `rc_host_many_${suffix}` };
  const urlFor = (name: string) => {
    const url = new URL(DATABASE_URL!);
    url.pathname = `/${name}`;
    url.port ||= '5432';
    return url.toString();
  };
  // The server's own password is a secret too.
  const realPassword = () => new URL(DATABASE_URL!).password;
  const projectId = randomUUID();
  const sheet = Buffer.from('%PDF-1.7 fictional hosted sheet\n');
  const sheetSha = createHash('sha256').update(sheet).digest('hex');
  const storageKey = `projects/${projectId}/${sheetSha}`;
  const allMigrations = listMigrationFiles().map((file) => file.filename);

  let admin: DbHandle;
  let handle: DbHandle;
  let root: string;
  let blobDir: string;
  let realTools = false;
  let pgBinDir = folder('bin');
  /** Stand-ins where the machine has no PostgreSQL tools. */
  let tools: HostAdminTools | undefined;

  const call = (request: Record<string, unknown>, stand: HostAdminTools | undefined = tools) =>
    run(
      {
        databaseUrl: urlFor(names.main),
        ...(['backup', 'backupInPlace', 'restore'].includes(request.task as string) ? { pgBinDir } : {}),
        ...request,
      },
      stand,
      [realPassword()],
    );
  const count = async (table: 'users' | 'assets') =>
    Number((await handle.pool.query<{ n: string }>(`SELECT COUNT(*) AS n FROM ${table}`)).rows[0]!.n);

  before(async () => {
    admin = createDb(DATABASE_URL!);
    await admin.pool.query(`CREATE DATABASE ${names.main}`);
    await admin.pool.query(`CREATE DATABASE ${names.restored}`);
    await admin.pool.query(`CREATE DATABASE ${names.lossy}`);
    await admin.pool.query(`CREATE DATABASE ${names.many}`);
    handle = createDb(urlFor(names.main));
    root = makeTempDir('rc-hostadmin-');
    blobDir = join(root, 'blobs');
    const { rows } = await admin.pool.query<{ major: number }>(
      `SELECT current_setting('server_version_num')::int / 10000 AS major`,
    );
    realTools = await hasPgTools(Number(rows[0]!.major));
    if (realTools) pgBinDir = await pgToolsFolder();
    else {
      tools = {
        execPgDump: async (_url, outFile) => void (await writeFile(outFile, 'PGDMP-fictional-stand-in')),
        execPgRestore: async () => {},
      };
    }
  });

  after(async () => {
    await handle?.close();
    for (const name of Object.values(names)) await admin.pool.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.close();
    removeTempDir(root);
  });

  it('reports every migration as pending on an empty database and changes nothing', async () => {
    const { result } = await call({ task: 'migrationStatus' });
    assert.deepEqual(result, {
      ok: true,
      task: 'migrationStatus',
      state: 'pending',
      applied: [],
      pending: allMigrations,
      mismatched: [],
      unknown: [],
    });
    const table = await handle.pool.query(`SELECT to_regclass('public.schema_migrations') AS name`);
    assert.equal(table.rows[0].name, null);
  });

  it('creates an admin who can sign in, migrating first, and refuses the same address twice', async () => {
    const request = { task: 'createAdmin', email: 'ada@northbridge.example', name: 'Ada Lovelace', password: ADMIN_PASSWORD };
    const { result } = await call(request);
    assert.ok(result.ok && result.task === 'createAdmin', JSON.stringify(result));
    assert.equal(result.email, 'ada@northbridge.example');
    const user = await authenticateLocalUser(handle.db, 'ada@northbridge.example', ADMIN_PASSWORD);
    assert.equal(user?.id, result.userId);
    assert.equal(user?.isAdmin, true);

    expectFailure((await call(request)).result, 'user_exists');
    assert.equal(await count('users'), 1);

    const status = (await call({ task: 'migrationStatus' })).result;
    assert.ok(status.ok && status.task === 'migrationStatus');
    assert.equal(status.state, 'current');
    assert.deepEqual(status.applied, allMigrations);
  });

  it('verifies blobs, and names a missing one', async () => {
    const workspaceId = randomUUID();
    await handle.pool.query('INSERT INTO workspaces (id, name) VALUES ($1, $2)', [workspaceId, 'Northbridge']);
    await handle.pool.query('INSERT INTO projects (id, workspace_id, name) VALUES ($1, $2, $3)', [
      projectId,
      workspaceId,
      'Harbour Street Depot',
    ]);
    await handle.pool.query(
      'INSERT INTO assets (project_id, sha256, size_bytes, media_type, storage_key) VALUES ($1, $2, $3, $4, $5)',
      [projectId, sheetSha, sheet.length, 'application/pdf', storageKey],
    );

    const missing = expectFailure((await call({ task: 'verify', blobDir })).result, 'verification_failed');
    assert.deepEqual(missing.problems?.missingBlobs, { count: 1, first: [storageKey] });

    // 150 more assets with no file: all are counted, and the first 100 in digest order are named.
    await handle.pool.query(
      `INSERT INTO assets (project_id, sha256, size_bytes, media_type, storage_key)
       SELECT $1::text, lpad(n::text, 64, '0'), 1, 'application/pdf', 'absent/' || n FROM generate_series(1, 150) n`,
      [projectId],
    );
    const many = expectFailure((await call({ task: 'verify', blobDir })).result, 'verification_failed');
    assert.deepEqual(many.problems?.missingBlobs, {
      count: 151,
      first: Array.from({ length: 100 }, (_, i) => `absent/${i + 1}`),
    });
    await handle.pool.query(`DELETE FROM assets WHERE storage_key LIKE 'absent/%'`);

    await mkdir(dirname(join(blobDir, storageKey)), { recursive: true });
    await writeFile(join(blobDir, storageKey), sheet);
    const { result } = await call({ task: 'verify', blobDir });
    assert.deepEqual(result, { ok: true, task: 'verify' });
  });

  it('backs up and restores', async () => {
    const outDir = join(root, 'backup one');
    const backup = (await call({ task: 'backup', blobDir, outDir })).result;
    assert.ok(backup.ok && backup.task === 'backup', JSON.stringify(backup));
    assert.equal(backup.blobCount, 1);
    assert.equal(backup.schemaVersion, listMigrationFiles().at(-1)!.version);

    // With the real tools, into an empty database; a stand-in restores nothing, so into the source.
    const target = realTools ? names.restored : names.main;
    const restoredBlobs = join(root, 'restored blobs');
    const restore = (
      await call({ task: 'restore', databaseUrl: urlFor(target), blobDir: restoredBlobs, fromDir: outDir })
    ).result;
    assert.deepEqual(restore, {
      ok: true,
      task: 'restore',
      schemaVersion: backup.schemaVersion,
      blobCount: 1,
      pendingMigrations: [],
      admins: [{ name: 'Ada Lovelace', email: 'ada@northbridge.example' }],
    });
    assert.deepEqual(await readFile(join(restoredBlobs, storageKey)), sheet);
    if (realTools) {
      const restored = createDb(urlFor(names.restored));
      try {
        assert.ok(await authenticateLocalUser(restored.db, 'ada@northbridge.example', ADMIN_PASSWORD));
      } finally {
        await restored.close();
      }
    }
  });

  it('backs up with the files listed where they are', async () => {
    const part = join(blobDir, 'uploads', 'p1', 'unfinished.part');
    await mkdir(dirname(part), { recursive: true });
    await writeFile(part, 'half a sheet');
    const outDir = join(root, 'backup in place');
    const backup = (await call({ task: 'backupInPlace', blobDir, outDir })).result;
    assert.ok(backup.ok && backup.task === 'backupInPlace', JSON.stringify(backup));
    assert.equal(backup.blobCount, 1);
    assert.deepEqual((await readdir(outDir)).sort(), ['database.dump', 'manifest.json']);
    const manifest = JSON.parse(await readFile(join(outDir, 'manifest.json'), 'utf8'));
    assert.deepEqual(manifest.blobs.map((blob: { path: string }) => blob.path), [storageKey]);
    await rm(part);

    for (const changed of [null, Buffer.from('not what the database lists')]) {
      await (changed ? writeFile(join(blobDir, storageKey), changed) : rm(join(blobDir, storageKey)));
      expectFailure((await call({ task: 'backupInPlace', blobDir, outDir: join(root, `short ${changed === null}`) })).result, 'files_missing');
      await writeFile(join(blobDir, storageKey), sheet);
    }
  });

  it('lists the files that are bad, in place of failing, when asked to', async () => {
    for (const [name, changed] of [['gone', null], ['changed', Buffer.from('not what the database lists')]] as const) {
      await (changed ? writeFile(join(blobDir, storageKey), changed) : rm(join(blobDir, storageKey)));
      const outDir = join(root, `bad ${name}`);
      const { result } = await call({ task: 'backupInPlace', blobDir, outDir, badFiles: 'list' });
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.deepEqual(JSON.parse(await readFile(join(outDir, 'bad-files.json'), 'utf8')), [
        { path: storageKey, sha256: sheetSha, uses: [{ project: 'Harbour Street Depot' }] },
      ]);
      const manifest = JSON.parse(await readFile(join(outDir, 'manifest.json'), 'utf8'));
      assert.deepEqual(manifest.blobs, [{ path: storageKey, sha256: sheetSha, sizeBytes: sheet.length }]);
      await writeFile(join(blobDir, storageKey), sheet);
    }
    const outDir = join(root, 'nothing bad');
    assert.equal((await call({ task: 'backupInPlace', blobDir, outDir, badFiles: 'list' })).result.ok, true);
    assert.deepEqual((await readdir(outDir)).sort(), ['database.dump', 'manifest.json']);
    // Only that one task, and only in so many words.
    for (const request of [{ task: 'backup', badFiles: 'list' }, { task: 'backupInPlace', badFiles: 'yes' }]) {
      expectFailure((await call({ ...request, blobDir, outDir: join(root, 'refused') })).result, 'invalid_request');
    }
  });

  /** Two documents' files, of which the first is lost: what each backup step says of it. */
  it('names where a lost file is used, and restores the rest only for a caller that says so', async () => {
    const other = Buffer.from('%PDF-1.7 fictional detail\n');
    const otherSha = createHash('sha256').update(other).digest('hex');
    const otherKey = `projects/${projectId}/${otherSha}`;
    await handle.pool.query(
      'INSERT INTO assets (project_id, sha256, size_bytes, media_type, storage_key) VALUES ($1, $2, $3, $4, $5)',
      [projectId, otherSha, other.length, 'application/pdf', otherKey],
    );
    await writeFile(join(blobDir, otherKey), other);
    const documentId = randomUUID();
    await handle.pool.query('INSERT INTO documents (id, project_id, number, title) VALUES ($1, $2, $3, $4)', [
      documentId,
      projectId,
      'A-101',
      'Ground floor plan',
    ]);
    for (const label of ['A', 'B']) {
      await handle.pool.query(
        'INSERT INTO revisions (id, document_id, label, file_sha256, file_size, page_count) VALUES ($1, $2, $3, $4, $5, 1)',
        [randomUUID(), documentId, label, sheetSha, sheet.length],
      );
    }
    const uses = [{ project: 'Harbour Street Depot', document: 'A-101 Ground floor plan' }];
    try {
      await rm(join(blobDir, storageKey));
      const listed = join(root, 'lost listed');
      assert.equal((await call({ task: 'backupInPlace', blobDir, outDir: listed, badFiles: 'list' })).result.ok, true);
      assert.deepEqual(JSON.parse(await readFile(join(listed, 'bad-files.json'), 'utf8')), [
        { path: storageKey, sha256: sheetSha, uses },
      ]);
      await writeFile(join(blobDir, storageKey), sheet);

      // As the host's backup writes it when a file is lost.
      const fromDir = join(root, 'backup with a loss');
      const lossy = async () => {
        await rm(fromDir, { recursive: true, force: true });
        assert.equal((await call({ task: 'backup', blobDir, outDir: fromDir })).result.ok, true);
        const manifest = JSON.parse(await readFile(join(fromDir, 'manifest.json'), 'utf8'));
        const gone = (blob: { path: string }) => blob.path === storageKey;
        await writeFile(
          join(fromDir, 'manifest.json'),
          JSON.stringify({ ...manifest, version: 2, blobs: manifest.blobs.filter((b: { path: string }) => !gone(b)), lost: manifest.blobs.filter(gone) }),
        );
        await rm(join(fromDir, 'blobs', storageKey));
      };
      await lossy();
      // A restore takes only an empty database.
      const target = realTools ? names.lossy : names.main;

      // `redcolumn-admin restore` does not ask for it, and is told why before anything is changed.
      const pool = createDb(urlFor(target));
      try {
        await assert.rejects(
          runRestore({ databaseUrl: urlFor(target), pool: pool.pool, blobDir: join(root, 'refused blobs'), fromDir, execPgRestore: async () => assert.fail('restored') }),
          (err: unknown) => err instanceof AdminError && err.code === 'backup_invalid' && /1 file\(s\) .* lost/.test(err.message),
        );
      } finally {
        await pool.close();
      }

      // Every other file is checked as strictly as in any backup.
      await writeFile(join(fromDir, 'blobs', otherKey), 'changed');
      expectFailure((await call({ task: 'restore', databaseUrl: urlFor(target), blobDir: join(root, 'strict'), fromDir })).result, 'backup_invalid');
      await lossy();

      const restoredBlobs = join(root, 'restored with a loss');
      const { result } = await call({ task: 'restore', databaseUrl: urlFor(target), blobDir: restoredBlobs, fromDir });
      // The stand-in restores nothing, so the source database is what is there.
      assert.ok(result.ok && result.task === 'restore', JSON.stringify(result));
      assert.deepEqual(result.missing, uses);
      assert.deepEqual(await readFile(join(restoredBlobs, otherKey)), other);
      await assert.rejects(readFile(join(restoredBlobs, storageKey)), { code: 'ENOENT' });
    } finally {
      await writeFile(join(blobDir, storageKey), sheet);
      await handle.pool.query('DELETE FROM documents WHERE id = $1', [documentId]);
      await handle.pool.query('DELETE FROM assets WHERE sha256 = $1', [otherSha]);
      await rm(join(blobDir, otherKey), { force: true });
    }
  });

  /** The app keeps the last million characters the program writes: a longer result is no result. */
  it('answers on a short line however many files were lost and people can administer', async () => {
    const title = 'Fictional detail '.padEnd(250, 'x');
    const key = "'many/' || lpad(n::text, 64, '0')";
    try {
      await handle.pool.query(
        `INSERT INTO assets (project_id, sha256, size_bytes, media_type, storage_key)
         SELECT $1::text, lpad(n::text, 64, '0'), 1, 'application/pdf', ${key} FROM generate_series(1, 4000) n`,
        [projectId],
      );
      await handle.pool.query(
        `INSERT INTO documents (id, project_id, number, title)
         SELECT 'many-' || n, $1::text, 'L-' || lpad(n::text, 4, '0'), $2::text FROM generate_series(1, 4000) n`,
        [projectId, title],
      );
      await handle.pool.query(
        `INSERT INTO revisions (id, document_id, label, file_sha256, file_size, page_count)
         SELECT 'many-' || n, 'many-' || n, 'A', lpad(n::text, 64, '0'), 1, 1 FROM generate_series(1, 4000) n`,
      );
      await handle.pool.query(
        `INSERT INTO users SELECT (jsonb_populate_record(u, jsonb_build_object(
           'id', 'many-' || n, 'email', 'admin' || n || '@northbridge.example', 'email_lower', 'admin' || n || '@northbridge.example'))).*
         FROM users u, generate_series(1, 600) n WHERE u.email_lower = 'ada@northbridge.example'`,
      );
      const fromDir = join(root, 'backup with many losses');
      assert.equal((await call({ task: 'backup', blobDir, outDir: fromDir })).result.ok, true);
      const manifest = JSON.parse(await readFile(join(fromDir, 'manifest.json'), 'utf8'));
      const gone = Array.from({ length: 4000 }, (_, i) => {
        const sha256 = String(i + 1).padStart(64, '0');
        return { path: `many/${sha256}`, sha256, sizeBytes: 1 };
      });
      // Half have no copy at all, half could not be read: a restore lacks both.
      await writeFile(
        join(fromDir, 'manifest.json'),
        JSON.stringify({ ...manifest, version: 2, lost: gone.slice(0, 2000), unreadable: gone.slice(2000) }),
      );
      const target = realTools ? names.many : names.main;
      const { result } = await call({ task: 'restore', databaseUrl: urlFor(target), blobDir: join(root, 'restored without many'), fromDir });
      assert.ok(result.ok && result.task === 'restore', JSON.stringify(result).slice(0, 1000));
      assert.ok(JSON.stringify(result).length < 1_000_000, String(JSON.stringify(result).length));
      assert.deepEqual([result.missingCount, result.unreadableCount], [2000, 2000]);
      assert.deepEqual([result.missing!.length, result.unreadable!.length], [500, 500]);
      assert.equal(result.unreadable![0]!.document!.slice(0, 6), 'L-2001');
      assert.equal(result.missing![0]!.document!.length, 200);
      assert.equal(result.adminCount, 601);
      assert.equal(result.admins.length, 500);
      // Every file and its uses, for the record of backups of the restored host.
      const leftOut = JSON.parse(await readFile(join(fromDir, 'left-out.json'), 'utf8'));
      assert.equal(leftOut.length, 4000);
      assert.deepEqual(leftOut[2000], { sha256: gone[2000]!.sha256, reason: 'unreadable', uses: [{ project: 'Harbour Street Depot', document: `L-2001 ${title}`.slice(0, 200) }] });
      assert.deepEqual(leftOut[0], { sha256: gone[0]!.sha256, reason: 'missing', uses: [{ project: 'Harbour Street Depot', document: `L-0001 ${title}`.slice(0, 200) }] });
    } finally {
      await handle.pool.query(`DELETE FROM users WHERE id LIKE 'many-%'`);
      await handle.pool.query(`DELETE FROM documents WHERE id LIKE 'many-%'`);
      await handle.pool.query(`DELETE FROM assets WHERE storage_key LIKE 'many/%'`);
    }
  });

  it('gives a stable code for each bad folder and damaged or newer backup', async () => {
    const good = join(root, 'backup two');
    assert.equal((await call({ task: 'backup', blobDir, outDir: good })).result.ok, true);
    const aFile = join(root, 'a file');
    await writeFile(aFile, 'not a folder');

    expectFailure((await call({ task: 'backup', blobDir, outDir: good })).result, 'output_not_empty');
    expectFailure((await call({ task: 'backup', blobDir, outDir: aFile })).result, 'folder_unusable');
    expectFailure((await call({ task: 'backup', blobDir: aFile, outDir: join(root, 'unused') })).result, 'folder_unusable');
    expectFailure((await call({ task: 'verify', blobDir: aFile })).result, 'folder_unusable');

    const absent = expectFailure(
      (await call({ task: 'restore', blobDir, fromDir: join(root, 'no backup here') })).result,
      'backup_invalid',
    );
    assert.equal(absent.databaseChanged, false);

    const newer = join(root, 'newer backup');
    assert.equal((await call({ task: 'backup', blobDir, outDir: newer })).result.ok, true);
    const manifestPath = join(newer, 'manifest.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    manifest.appliedMigrations.push('9999');
    manifest.schemaVersion = '9999';
    await writeFile(manifestPath, JSON.stringify(manifest));
    expectFailure((await call({ task: 'restore', blobDir, fromDir: newer })).result, 'backup_newer');
  });

  it('says whether the database had been replaced when a restore fails, and never repeats a tool message', async () => {
    const fromDir = join(root, 'backup two');
    const leaky = async () => {
      throw Object.assign(new Error(`could not connect to ${urlFor(names.main)} password=${DB_PASSWORD}`), { code: 1 });
    };
    const early = expectFailure(
      (await call({ task: 'restore', blobDir, fromDir }, { execPgRestore: leaky })).result,
      'restore_failed',
    );
    assert.equal(early.databaseChanged, false);
    expectFailure(
      (await call({ task: 'backup', blobDir, outDir: join(root, 'leaky') }, { execPgDump: leaky })).result,
      'backup_failed',
    );

    // A file where a blob's folder must go stops the copy, after the database step.
    const blocked = join(root, 'blocked blobs');
    await mkdir(blocked);
    await writeFile(join(blocked, 'projects'), 'in the way');
    const late = expectFailure(
      (await call({ task: 'restore', blobDir: blocked, fromDir }, { execPgRestore: async () => {} })).result,
      'folder_unusable',
    );
    assert.equal(late.databaseChanged, true);
  });

  it('tells a refused password from a database that cannot be reached', async () => {
    const wrong = new URL(urlFor(names.main));
    wrong.password = 'fictional-wrong-Secret-19';
    const absent = new URL(urlFor(names.main));
    absent.port = '1';
    const noDatabase = urlFor(`rc_absent_${suffix}`);
    const tasks = [
      { task: 'createAdmin', email: 'ben@northbridge.example', name: 'Ben', password: ADMIN_PASSWORD },
      { task: 'backup', blobDir, outDir: join(root, 'never') },
      { task: 'restore', blobDir, fromDir: join(root, 'backup two') },
      { task: 'verify', blobDir },
      { task: 'migrationStatus' },
    ];
    for (const request of tasks) {
      for (const [databaseUrl, code] of [
        [wrong.toString(), 'database_auth_failed'],
        [absent.toString(), 'database_unavailable'],
        [noDatabase, 'database_unavailable'],
      ] as const) {
        const folderField = request.task === 'backup' || request.task === 'restore' ? { pgBinDir } : {};
        const { result } = await run({ ...folderField, ...request, databaseUrl }, tools, [wrong.password, realPassword()]);
        expectFailure(result, code);
      }
    }
  });

  /** A Terminate message: the first connection, which only signs in, says goodbye with it. */
  const GOODBYE = 'X\0\0\0\u0004';

  for (const asked of ['clear', 'md5'] as const) {
    it(`gives no password to one that answers "${asked}" once the address has been tried`, async () => {
      const database = await databaseProxy(urlFor(names.main));
      try {
        database.becomeAfter(GOODBYE, asked);
        const { result } = await run({ task: 'migrationStatus', databaseUrl: database.url }, undefined, [realPassword()]);
        expectFailure(result, 'database_sign_in_refused');
        database.assertNothingGiven(asked);
      } finally {
        database.close();
      }
    });
  }

  // Each tool connects for itself, so these need the real ones.
  for (const asked of ['clear', 'md5', 'trust'] as const) {
    it(`lets neither pg_dump nor pg_restore answer "${asked}"`, async (t) => {
      if (!realTools) return t.skip('pg_dump and pg_restore are not installed');
      const database = await databaseProxy(urlFor(names.main));
      // A restore needs an empty database.
      const empty = `rc_host_scram_${randomUUID().slice(0, 8)}`;
      await admin.pool.query(`CREATE DATABASE ${empty}`);
      const target = await databaseProxy(urlFor(empty));
      try {
        const fromDir = join(root, `for restore ${asked}`);
        assert.equal((await call({ task: 'backup', blobDir, outDir: fromDir })).result.ok, true);

        // pg_dump connects after the backup's own connection has taken its snapshot.
        database.becomeAfter('pg_export_snapshot', asked);
        const outDir = join(root, `refused ${asked}`);
        const backup = (await call({ task: 'backup', databaseUrl: database.url, blobDir, outDir })).result;
        expectFailure(backup, 'backup_failed');
        database.assertNothingGiven(asked);

        // pg_restore connects after its own role has been made.
        target.becomeAfter('CREATE ROLE rc_restore_', asked);
        const restore = (
          await call({ task: 'restore', databaseUrl: target.url, blobDir: join(root, 'not restored'), fromDir })
        ).result;
        assert.equal(expectFailure(restore, 'restore_failed').databaseChanged, false);
        target.assertNothingGiven(asked);
      } finally {
        database.close();
        target.close();
        await admin.pool.query(`DROP DATABASE IF EXISTS ${empty} WITH (FORCE)`);
      }
    });
  }

  it('holds the tools to SCRAM, and leaves the other admin commands as they were', async (t) => {
    if (process.platform === 'win32') return t.skip('needs a stand-in tool');
    await mkdir(join(root, 'empty'), { recursive: true });
    const bin = await standInTool(
      'pg dump that says how to sign in',
      'pg_dump',
      'while [ "$#" -gt 1 ]; do [ "$1" = -f ] && printf %s "${PGREQUIREAUTH-unset}" > "$2"; shift; done',
    );
    const outDir = join(root, 'how hosted');
    const hosted = await runProcess(
      { task: 'backup', databaseUrl: urlFor(names.main), blobDir, outDir, pgBinDir: bin },
      envWithPath(bin),
    );
    assert.equal(hosted.result.ok, true, JSON.stringify(hosted.result));
    assert.equal(await readFile(join(outDir, 'database.dump'), 'utf8'), 'scram-sha-256');
    const plain = join(root, 'how plain');
    await defaultExecPgDump(urlFor(names.main), plain, { binDir: bin });
    assert.equal(await readFile(plain, 'utf8'), process.env.PGREQUIREAUTH ?? 'unset');
  });

  /** Runs the entry as its caller will: a new process, with the request on stdin and nothing else. */
  async function runProcess(
    request: unknown,
    env: NodeJS.ProcessEnv,
    options: { script?: string; nodeArgs?: string[]; closeStderr?: boolean } = {},
  ) {
    const args = ['--experimental-strip-types', ...(options.nodeArgs ?? []), options.script ?? HOST_ADMIN];
    const child = spawn(process.execPath, args, { env, cwd: join(root, 'empty') });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    // Closed before the request is sent, so every log line meets a closed pipe.
    if (options.closeStderr) {
      child.stderr.destroy();
      await once(child.stderr, 'close');
    }
    // An oversized request is answered before it is all read, so the rest of the write can fail.
    child.stdin.on('error', () => {});
    child.stdin.end(typeof request === 'string' ? request : JSON.stringify(request));
    const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
    assertNoSecrets(stdout + stderr, [realPassword()]);
    const lines = stdout.split('\n').filter(Boolean);
    assert.equal(lines.length, 1, `stdout must be one line: ${stdout} ${stderr}`);
    return { code, result: JSON.parse(lines[0]!) as HostAdminResult, stderr };
  }

  /** This process's environment with `PATH` replaced, whatever its spelling, and no database address. */
  function envWithPath(path: string): NodeJS.ProcessEnv {
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'PATH' && key !== 'DATABASE_URL'),
    );
    return { ...env, PATH: path };
  }

  it('answers on stdout, logs on stderr and takes the address from the request alone', async () => {
    await mkdir(join(root, 'empty'), { recursive: true });
    const env = envWithPath(join(root, 'empty'));
    const ok = await runProcess(
      { task: 'migrationStatus', databaseUrl: urlFor(names.main) },
      { ...env, DATABASE_URL: 'postgres://nobody:fictional@127.0.0.1:1/none' },
    );
    assert.equal(ok.code, 0, ok.stderr);
    assert.equal(ok.result.ok, true);
    assert.match(ok.stderr, /task started/);

    const bad = await runProcess('not json', env);
    assert.equal(bad.code, 1);
    expectFailure(bad.result, 'invalid_request');

    const big = await runProcess(' '.repeat(MAX_REQUEST_BYTES * 4), env);
    assert.equal(big.code, 1);
    expectFailure(big.result, 'invalid_request');
  });

  /**
   * A folder with a stand-in for one PostgreSQL tool. Windows runs only real executables, so there it is
   * a copy of Node, which rejects the tool's arguments: a failed task shows it was found and run.
   */
  async function standInTool(dir: string, tool: 'pg_dump' | 'pg_restore', script: string): Promise<string> {
    const bin = join(root, dir);
    await mkdir(bin);
    if (process.platform === 'win32') {
      await copyFile(process.execPath, join(bin, `${tool}.exe`));
    } else {
      await writeFile(join(bin, tool), `#!/bin/sh\n${script}\n`);
      await chmod(join(bin, tool), 0o755);
    }
    return bin;
  }

  it('runs pg_dump from the given folder only, spaces and all', async () => {
    await mkdir(join(root, 'empty'), { recursive: true });
    const bin = await standInTool(
      'pg tools for test',
      'pg_dump',
      'while [ "$#" -gt 1 ]; do [ "$1" = -f ] && printf PGDMP > "$2"; shift; done',
    );
    let attempt = 0;
    const backup = (path: string, extra: Record<string, string>) =>
      runProcess(
        { task: 'backup', databaseUrl: urlFor(names.main), blobDir, outDir: join(root, `path ${++attempt}`), ...extra },
        envWithPath(path),
      );

    const { result } = await backup(join(root, 'empty'), { pgBinDir: bin });
    if (process.platform === 'win32') expectFailure(result, 'backup_failed');
    else {
      assert.ok(result.ok && result.task === 'backup', JSON.stringify(result));
      assert.equal(await readFile(join(root, 'path 1', 'database.dump'), 'utf8'), 'PGDMP');
    }
    // The given folder is the only place looked in, even with a working tool on PATH.
    expectFailure((await backup(bin, { pgBinDir: join(root, 'empty') })).result, 'pg_tools_unavailable');
    assert.equal(expectFailure((await backup(bin, {})).result, 'invalid_request').field, 'pgBinDir');
    assert.deepEqual(await readdir(join(root, 'empty')), []);
  });

  it('runs pg_restore from the given folder only', async () => {
    await mkdir(join(root, 'empty'), { recursive: true });
    const marker = join(root, 'pg_restore ran');
    const bin = await standInTool('pg restore for test', 'pg_restore', `: > '${marker}'\nexit 1`);
    const restore = (path: string, given: string) =>
      runProcess(
        {
          task: 'restore',
          databaseUrl: urlFor(names.main),
          blobDir: join(root, 'never restored'),
          fromDir: join(root, 'backup two'),
          pgBinDir: given,
        },
        envWithPath(path),
      );

    const found = expectFailure((await restore(join(root, 'empty'), bin)).result, 'restore_failed');
    assert.equal(found.databaseChanged, false);
    if (process.platform !== 'win32') await access(marker);
    expectFailure((await restore(bin, join(root, 'empty'))).result, 'pg_tools_unavailable');
  });

  it('keeps inherited PG* variables away from the connection', async () => {
    await mkdir(join(root, 'empty'), { recursive: true });
    const env = envWithPath(join(root, 'empty'));
    // Either of these, obeyed, fails the task: the test server has no TLS and no such schema.
    const { code, result } = await runProcess(
      { task: 'migrationStatus', databaseUrl: urlFor(names.main) },
      { ...env, PGSSLMODE: 'require', PGOPTIONS: '-c search_path=rc_nowhere' },
    );
    assert.equal(code, 0, JSON.stringify(result));
    assert.ok(result.ok && result.task === 'migrationStatus');
    assert.equal(result.state, 'current');
  });

  it('runs when started through a link to its folder', async () => {
    await mkdir(join(root, 'empty'), { recursive: true });
    const link = join(root, 'linked src');
    // A junction on Windows, which needs no extra rights; a symbolic link elsewhere.
    await symlink(dirname(HOST_ADMIN), link, 'junction');
    try {
      const { code, result } = await runProcess(
        { task: 'migrationStatus', databaseUrl: urlFor(names.main) },
        envWithPath(join(root, 'empty')),
        { script: join(link, 'hostAdmin.ts') },
      );
      assert.equal(code, 0);
      assert.equal(result.ok, true);
    } finally {
      await unlink(link);
    }
  });

  it('succeeds when nothing reads its log', async () => {
    await mkdir(join(root, 'empty'), { recursive: true });
    const { code, result } = await runProcess(
      { task: 'migrationStatus', databaseUrl: urlFor(names.main) },
      envWithPath(join(root, 'empty')),
      { closeStderr: true },
    );
    assert.equal(code, 0, JSON.stringify(result));
    assert.equal(result.ok, true);
  });

  it('gives one result and a failing exit code for an uncaught error', async () => {
    await mkdir(join(root, 'empty'), { recursive: true });
    // A database that accepts the connection and says nothing keeps the task waiting.
    const silent = createServer((socket) => socket.on('error', () => {}));
    silent.listen(0, '127.0.0.1');
    await once(silent, 'listening');
    // Loaded into the child: once the request has been read, something throws outside any handler.
    const thrower = join(root, 'throw-later.mjs');
    await writeFile(
      thrower,
      `process.stdin.once('end', () => setTimeout(() => {
        throw new Error(process.env.RC_TEST_THROW);
      }, 200));\n`,
    );
    try {
      const databaseUrl = `postgres://redcolumn:${DB_PASSWORD}@127.0.0.1:${(silent.address() as AddressInfo).port}/redcolumn`;
      const { code, result, stderr } = await runProcess(
        { task: 'migrationStatus', databaseUrl },
        { ...envWithPath(join(root, 'empty')), RC_TEST_THROW: `lost ${databaseUrl}` },
        { nodeArgs: ['--import', pathToFileURL(thrower).href] },
      );
      assert.equal(code, 1);
      expectFailure(result, 'internal_error');
      assert.ok(!result.ok && result.task === null);
      assert.match(stderr, /task failed/);
    } finally {
      silent.close();
    }
  });

  it('reports a backup whose database connection was lost as failed', async () => {
    const lose = async (_url: string, outFile: string) => {
      const ended = await admin.pool.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND state = 'idle in transaction'`,
        [names.main],
      );
      assert.equal(ended.rowCount, 1);
      // Long enough for the news to reach the client while no query is waiting for it.
      await new Promise((resolve) => setTimeout(resolve, 500));
      await writeFile(outFile, 'PGDMP-fictional-stand-in');
    };
    const { result } = await call({ task: 'backup', blobDir, outDir: join(root, 'lost') }, { execPgDump: lose });
    expectFailure(result, 'backup_failed');
  });

  it('gives a full disk its own code', async () => {
    const full = async () => {
      throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC', syscall: 'write' });
    };
    const { result } = await call({ task: 'backup', blobDir, outDir: join(root, 'full') }, { execPgDump: full });
    expectFailure(result, 'disk_full');
  });

  it('knows a full disk from what the PostgreSQL tool wrote, and repeats none of it', async () => {
    const full = async () => {
      const stderr = 'pg_dump: error: could not write to output file "fictional-dump": No space left on device';
      throw Object.assign(new Error('Command failed'), { code: 1, stderr });
    };
    const { result } = await call({ task: 'backup', blobDir, outDir: join(root, 'full-tool') }, { execPgDump: full });
    expectFailure(result, 'disk_full');
    assert.doesNotMatch(JSON.stringify(result), /fictional-dump/);
  });

  it('refuses to add an admin where an applied migration differs, and changes nothing', async () => {
    const first = 'SELECT version, checksum FROM schema_migrations ORDER BY version LIMIT 1';
    const { version, checksum } = (await handle.pool.query<{ version: string; checksum: string }>(first)).rows[0]!;
    const set = (value: string) =>
      handle.pool.query('UPDATE schema_migrations SET checksum = $2 WHERE version = $1', [version, value]);
    await set('fictional');
    try {
      const { result } = await call({
        task: 'createAdmin',
        email: 'dee@northbridge.example',
        name: 'Dee',
        password: ADMIN_PASSWORD,
      });
      expectFailure(result, 'migration_mismatch');
      assert.equal(await count('users'), 1);
    } finally {
      await set(checksum);
    }
  });

  it('leaves the old data in place when a restore fails partway', async (t) => {
    // Needs a pg_restore that really replaces tables: the one on PATH, or PG_TOOLS_DOCKER's.
    const real = realTools ? {} : containerTools();
    if (!real) {
      if (process.env.CI) throw new Error('this test needs pg_dump and pg_restore');
      return t.skip('pg_dump and pg_restore are not installed');
    }
    const fromDir = join(root, 'real backup');
    assert.equal((await call({ task: 'backup', blobDir, outDir: fromDir }, real)).result.ok, true);
    // What a restore would replace: an account added since the backup.
    await handle.pool.query(
      `INSERT INTO users (id, email, email_lower, name, password_hash, role, is_admin)
       VALUES ('later', 'eve@northbridge.example', 'eve@northbridge.example', 'Eve', 'fictional', 'user', false)`,
    );
    // The backup knows nothing of this view, so pg_restore cannot drop the table under it, and stops
    // after it has already dropped other things.
    await handle.pool.query('CREATE VIEW rc_in_the_way AS SELECT id FROM users');
    const constraints = async () =>
      (await handle.pool.query<{ n: string }>('SELECT COUNT(*) AS n FROM pg_constraint')).rows[0]!.n;
    try {
      const earlier = await constraints();
      const error = expectFailure(
        (await call({ task: 'restore', blobDir: join(root, 'not copied'), fromDir }, real)).result,
        'restore_failed',
      );
      assert.equal(error.databaseChanged, false);
      assert.equal(await count('users'), 2);
      assert.equal(await constraints(), earlier);
    } finally {
      await handle.pool.query('DROP VIEW rc_in_the_way');
      await handle.pool.query(`DELETE FROM users WHERE id = 'later'`);
    }
  });

  /** A backup of a database of its own, made from ours with \`change\` applied, restored into another empty one. */
  async function restoreChanged(change: string, migrations?: number, ask?: string) {
    const source = `rc_host_src_${randomUUID().slice(0, 8)}`;
    const target = `rc_host_to_${randomUUID().slice(0, 8)}`;
    await admin.pool.query(`CREATE DATABASE ${source}`);
    await admin.pool.query(`CREATE DATABASE ${target}`);
    const from = createDb(urlFor(source));
    const to = createDb(urlFor(target));
    try {
      const only = migrations === undefined ? undefined : new Set(listMigrationFiles().slice(0, migrations).map((m) => m.version));
      await runMigrations(from.pool, undefined, undefined, only);
      if (change) await from.pool.query(change);
      const fromDir = join(root, source);
      const made = (await call({ task: 'backup', databaseUrl: urlFor(source), blobDir: join(root, `${source} blobs`), outDir: fromDir })).result;
      assert.equal(made.ok, true, JSON.stringify(made));
      const result = (await call({ task: 'restore', databaseUrl: urlFor(target), blobDir: join(root, `${target} blobs`), fromDir })).result;
      const found = async (query: string) => (await to.pool.query(query)).rows;
      const objects = await found(
        `SELECT proname AS name FROM pg_proc WHERE proname LIKE 'rc_%' UNION ALL SELECT relname FROM pg_class WHERE relname LIKE 'rc_%'
         UNION ALL SELECT tgname FROM pg_trigger WHERE tgname LIKE 'rc_%'`,
      );
      const roles = await found(`SELECT 1 FROM pg_roles WHERE rolname LIKE 'rc_restore_%'`);
      const users = await found(`SELECT to_regclass('public.users') IS NOT NULL AS there`);
      const sessions = users[0].there ? await found('SELECT id FROM users') : [];
      return { result, objects, roles, users: sessions, counts: ask ? await found(ask) : [] };
    } finally {
      await from.close();
      await to.close();
      for (const name of [source, target]) await admin.pool.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    }
  }

  const PROGRAM = `CREATE FUNCTION rc_run() RETURNS integer LANGUAGE plpgsql AS 'BEGIN COPY (SELECT 1) TO PROGRAM ''exit 0''; RETURN 1; END';`;
  const HOSTILE: [string, string][] = [
    ['a materialized view that runs a program', `${PROGRAM} CREATE MATERIALIZED VIEW rc_view AS SELECT rc_run();`],
    ['a function of its own', PROGRAM],
    ['a view', 'CREATE VIEW rc_view AS SELECT id FROM users'],
    ['a trigger on one of our tables', `CREATE FUNCTION rc_run() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';
      CREATE TRIGGER rc_trigger BEFORE INSERT ON users FOR EACH ROW EXECUTE FUNCTION rc_run();`],
    ['an index on an expression', `CREATE FUNCTION rc_run(text) RETURNS text LANGUAGE sql IMMUTABLE AS 'SELECT $1';
      CREATE INDEX rc_index ON users (rc_run(email));`],
    ['an extension', 'CREATE EXTENSION pg_trgm'],
    ['a large object', "SELECT lo_from_bytea(0, 'rc')"],
  ];
  for (const [what, change] of HOSTILE) {
    it(`refuses to restore ${what}, and makes none of it`, async (t) => {
      if (!realTools) return t.skip('pg_dump and pg_restore are not installed');
      const { result, objects, roles } = await restoreChanged(change);
      expectFailure(result, 'backup_not_trusted');
      assert.deepEqual(objects, []);
      assert.deepEqual(roles, []);
    });
  }

  it('restores the rows of a backup into the schema of its own migrations', async (t) => {
    if (!realTools) return t.skip('pg_dump and pg_restore are not installed');
    const account = `INSERT INTO users (id, email, email_lower, name, password_hash, role, is_admin)
      VALUES ('one', 'ada@northbridge.example', 'ada@northbridge.example', 'Ada', 'fictional', 'admin', true)`;
    const all = listMigrationFiles().length;
    for (const count of [all, all - 2]) {
      const { result, users, roles } = await restoreChanged(account, count);
      assert.ok(result.ok && result.task === 'restore', JSON.stringify(result));
      assert.equal(result.pendingMigrations.length, all - count);
      assert.deepEqual(users, [{ id: 'one' }]);
      assert.deepEqual(roles, []);
    }
  });

  it('ends every session and open sign-in of a restored database, and keeps the accounts', async (t) => {
    if (!realTools) return t.skip('pg_dump and pg_restore are not installed');
    const later = "NOW() + INTERVAL '1 day'";
    const rows = `INSERT INTO users (id, email, email_lower, name, password_hash, role, is_admin)
        VALUES ('one', 'ada@northbridge.example', 'ada@northbridge.example', 'Ada', 'fictional', 'admin', true);
      INSERT INTO sessions (id, user_id, token_hash, expires_at) VALUES ('s', 'one', 's', ${later});
      INSERT INTO desktop_auth_codes (id, code_hash, user_id, redirect_uri, code_challenge, code_challenge_method, expires_at)
        VALUES ('c', 'c', 'one', 'http://127.0.0.1/', 'c', 'S256', ${later});
      INSERT INTO desktop_refresh_tokens (id, family_id, user_id, token_hash, expires_at) VALUES ('r', 'f', 'one', 'r', ${later});
      INSERT INTO totp_challenges (id, token_hash, user_id, expires_at) VALUES ('h', 'h', 'one', ${later});
      INSERT INTO invites (id, token_hash, email, email_lower, role, expires_at)
        VALUES ('open', 'o', 'eve@northbridge.example', 'eve@northbridge.example', 'admin', ${later});
      INSERT INTO invites (id, token_hash, email, email_lower, role, expires_at, accepted_at)
        VALUES ('used', 'u', 'ada@northbridge.example', 'ada@northbridge.example', 'admin', ${later}, NOW());
      INSERT INTO user_recovery_codes (id, user_id, code_hash) VALUES ('k', 'one', 'k')`;
    const { result, counts } = await restoreChanged(rows, undefined, `SELECT
      (SELECT COUNT(*) FROM sessions)::int AS sessions, (SELECT COUNT(*) FROM desktop_auth_codes)::int AS codes,
      (SELECT COUNT(*) FROM desktop_refresh_tokens)::int AS refresh, (SELECT COUNT(*) FROM totp_challenges)::int AS challenges,
      (SELECT string_agg(id, ',') FROM invites) AS invites, (SELECT COUNT(*) FROM users)::int AS users,
      (SELECT COUNT(*) FROM user_recovery_codes)::int AS recovery`);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(counts, [{ sessions: 0, codes: 0, refresh: 0, challenges: 0, invites: 'used', users: 1, recovery: 1 }]);
  });

  it('has decided, for every table that holds a way to sign in, whether a restore ends it', async () => {
    const name = `rc_host_tables_${randomUUID().slice(0, 8)}`;
    await admin.pool.query(`CREATE DATABASE ${name}`);
    const db = createDb(urlFor(name));
    try {
      await runMigrations(db.pool);
      const { rows } = await db.pool.query<{ name: string }>(
        `SELECT DISTINCT table_name AS name FROM information_schema.columns
         WHERE table_schema = 'public' AND (column_name ~ '(token|expires|challenge|secret|code_hash|refresh|device)'
           OR table_name ~ '(token|session|challenge|device|invite|code|secret|auth|totp)')`,
      );
      // A new one has to be added to one of the two lists (untrustedRestore.ts).
      const decided = new Set([...Object.keys(ENDED_BY_RESTORE), ...KEPT_BY_RESTORE]);
      assert.deepEqual(rows.map((r) => r.name).filter((table) => !decided.has(table)), []);
    } finally {
      await db.close();
      await admin.pool.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    }
  });

  it('loads rows as a role that can run nothing on the computer and make nothing', async () => {
    const name = `rc_host_role_${randomUUID().slice(0, 8)}`;
    await admin.pool.query(`CREATE DATABASE ${name}`);
    const db = createDb(urlFor(name));
    try {
      await runMigrations(db.pool);
      const role = await createRestoreRole(db.pool, urlFor(name));
      const as = createDb(role.databaseUrl);
      try {
        const [me] = (await as.pool.query(
          `SELECT rolsuper, rolcreaterole, rolcreatedb, pg_has_role('pg_execute_server_program', 'MEMBER') AS run,
             pg_has_role('pg_read_server_files', 'MEMBER') AS read, pg_has_role('pg_write_server_files', 'MEMBER') AS write
           FROM pg_roles WHERE rolname = current_user`,
        )).rows;
        assert.deepEqual(me, { rolsuper: false, rolcreaterole: false, rolcreatedb: false, run: false, read: false, write: false });
        for (const refused of [
          "COPY (SELECT 1) TO PROGRAM 'exit 0'",
          'CREATE FUNCTION public.rc_run() RETURNS integer LANGUAGE sql AS \'SELECT 1\'',
          'CREATE TABLE public.rc_table (id integer)',
          'ALTER TABLE users ADD COLUMN rc_column integer',
          'SELECT value FROM app_secret',
        ]) {
          await assert.rejects(as.pool.query(refused), { code: '42501' }, refused);
        }
        // Whatever the superuser is called here: it is not always postgres.
        const [owner] = (await admin.pool.query('SELECT quote_ident(current_user) AS name, rolsuper FROM pg_roles WHERE rolname = current_user')).rows;
        assert.equal(owner.rolsuper, true);
        await assert.rejects(as.pool.query(`RESET ROLE; SET ROLE ${owner.name}`), { code: '42501' });
      } finally {
        await as.close();
      }
      await role.drop();
    } finally {
      await db.close();
      await admin.pool.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    }
  });

  /** A backup of a database of its own with `change` applied, and an empty database to load it into. */
  async function dumped(change: string, migrations: number | undefined, check: (made: {
    fromDir: string;
    dump: string;
    source: ReturnType<typeof createDb>;
    target: ReturnType<typeof createDb>;
    url: string;
    blobDir: string;
  }) => Promise<void>) {
    const source = `rc_host_src_${randomUUID().slice(0, 8)}`;
    const target = `rc_host_to_${randomUUID().slice(0, 8)}`;
    await admin.pool.query(`CREATE DATABASE ${source}`);
    await admin.pool.query(`CREATE DATABASE ${target}`);
    const from = createDb(urlFor(source));
    const to = createDb(urlFor(target));
    try {
      const only = migrations === undefined ? undefined : new Set(listMigrationFiles().slice(0, migrations).map((m) => m.version));
      await runMigrations(from.pool, undefined, undefined, only);
      if (change) await from.pool.query(change);
      const fromDir = join(root, source);
      const blobDir = join(root, `${source} blobs`);
      const made = (await call({ task: 'backup', databaseUrl: urlFor(source), blobDir, outDir: fromDir })).result;
      assert.equal(made.ok, true, JSON.stringify(made));
      await check({ fromDir, dump: join(fromDir, 'database.dump'), source: from, target: to, url: urlFor(target), blobDir });
    } finally {
      await from.close();
      await to.close();
      for (const name of [source, target]) await admin.pool.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    }
  }

  /**
   * Writes `text` in place of the statement in the archive that starts and ends as given, padded to the
   * same length: every string there has a length prefix, and the data is found by its offset.
   */
  async function rewriteStatement(dump: string, start: string, end: string, text: string) {
    const archive = await readFile(dump);
    const from = archive.indexOf(start);
    assert.ok(from > 0, `the archive has no ${start}`);
    const length = archive.indexOf(end, from) + end.length - from;
    assert.ok(text.length + 1 <= length, `${text} does not fit in ${length}`);
    archive.write(`${text.padEnd(length - 1)}\n`, from, 'latin1');
    await writeFile(dump, archive);
  }
  const users = (dump: string, text: string) => rewriteStatement(dump, 'COPY public.users (', ') FROM stdin;\n', text);
  const ACCOUNT = `INSERT INTO users (id, email, email_lower, name, password_hash, role, is_admin)
    VALUES ('one', 'ada@northbridge.example', 'ada@northbridge.example', 'Ada', 'fictional', 'admin', true)`;
  const notTrusted = (err: unknown) => err instanceof AdminError && err.code === 'backup_not_trusted';

  it('runs what slips into the archive as the limited role, which can run no program', async (t) => {
    if (!realTools) return t.skip('pg_dump and pg_restore are not installed');
    await dumped(ACCOUNT, undefined, async ({ dump, target, url }) => {
      // Relative to the server's data folder.
      const marker = `rc-${randomUUID().slice(0, 6)}`;
      await users(dump, `COPY (SELECT 1) TO PROGRAM 'echo x>${marker}';COPY public.users FROM stdin;`);
      // Without the look at the text, so that it is the role that has to hold.
      await assert.rejects(restoreUntrusted(url, dump, { pool: target.pool, checkText: async () => {} }), notTrusted);
      const { rows } = await target.pool.query('SELECT pg_stat_file($1, true)::text AS found', [marker]);
      assert.deepEqual(rows, [{ found: null }]);
    });
  });

  for (const [what, edit] of [
    ['a second statement before its COPY', (dump: string) => users(dump, 'SELECT 1;COPY public.users FROM stdin;')],
    ['a search path of its own', (dump: string) => rewriteStatement(dump, "SELECT pg_catalog.set_config('search_path'", ');\n', "SELECT pg_catalog.set_config('search_path', '', true );")],
  ] as const) {
    it(`refuses an archive with ${what}, before loading anything`, async (t) => {
      if (!realTools) return t.skip('pg_dump and pg_restore are not installed');
      await dumped(ACCOUNT, undefined, async ({ dump, target, url }) => {
        await edit(dump);
        await assert.rejects(restoreUntrusted(url, dump, { pool: target.pool }), notTrusted);
        const { rows } = await target.pool.query(`SELECT to_regclass('public.users') AS users`);
        assert.deepEqual(rows, [{ users: null }]);
      });
    });
  }

  it("tells PostgreSQL's refusal of the role from a disk that refuses the server", () => {
    assert.equal(refusedByRole('pg_restore: error: could not execute query: ERROR:  permission denied to COPY to or from an external program'), true);
    assert.equal(refusedByRole('pg_restore: error: could not execute query: ERROR:  must be owner of table users'), true);
    assert.equal(refusedByRole('pg_restore: error: COPY failed: ERROR:  could not extend file "base/5/16399": Permission denied'), false);
  });

  it('applies only the migrations the backup had, puts the foreign keys back, and refuses a database that is not empty', async (t) => {
    if (!realTools) return t.skip('pg_dump and pg_restore are not installed');
    const older = listMigrationFiles().length - 2;
    await dumped(ACCOUNT, older, async ({ dump, source, target, url }) => {
      const applied = async (db: typeof source) => (await db.pool.query('SELECT version FROM schema_migrations ORDER BY version')).rows;
      const keys = async (db: typeof source) =>
        (await db.pool.query(`SELECT conname, pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE contype = 'f' ORDER BY 1, 2`)).rows;
      await restoreUntrusted(url, dump, { pool: target.pool });
      assert.equal((await applied(target)).length, older);
      assert.deepEqual(await applied(target), await applied(source));
      assert.ok((await keys(source)).length > 0);
      assert.deepEqual(await keys(target), await keys(source));
      await assert.rejects(restoreUntrusted(url, dump, { pool: target.pool }), /not empty/);
      assert.equal((await target.pool.query('SELECT id FROM users')).rows.length, 1);
    });
  });

  /**
   * A row in every table, made from the catalogue: a new table gets one too, or fails here by name.
   * Each text is 'x' and each number 1, so that every reference finds its row.
   */
  async function fillEveryTable(db: ReturnType<typeof createDb>, blobDir: string) {
    const file = Buffer.from('Fictional plan A-101');
    const sha = createHash('sha256').update(file).digest('hex');
    /** Where a check, or a file on disk, asks for more than a value of the type. */
    const values: Record<string, unknown> = {
      'users.role': 'admin',
      'users.is_admin': true,
      'assets.project_id': 'x',
      'assets.size_bytes': file.length,
      // A stream's number is that of its last event.
      'streams.seq': 1,
      'assets.storage_key': `projects/x/${sha}`,
      'desktop_auth_codes.code_challenge_method': 'S256',
      // A group belongs to a workspace or a project, and only a session has a review above it.
      'groups.project_id': null,
      'scopes.parent_review_id': null,
    };
    // A column held to a list takes the first of it.
    const { rows: lists } = await db.pool.query<{ table: string; definition: string }>(
      `SELECT conrelid::regclass::text AS table, pg_get_constraintdef(oid) AS definition FROM pg_constraint
       WHERE contype = 'c' AND connamespace = 'public'::regnamespace`,
    );
    for (const { table, definition } of lists) {
      const list = /^CHECK \(\(([a-z_]+) = ANY \(ARRAY\['([^']*)'/.exec(definition);
      if (list) values[`${table}.${list[1]}`] ??= list[2];
    }
    const byType: Record<string, unknown> = {
      text: 'x', integer: 1, bigint: 1, smallint: 1, boolean: false, numeric: 1, 'double precision': 1, real: 1,
      jsonb: '{}', json: '{}', bytea: Buffer.from('x'), ARRAY: '{}', uuid: '00000000-0000-4000-8000-000000000001',
      'timestamp with time zone': '2026-01-02T03:04:05Z', date: '2026-01-02',
    };
    await mkdir(join(blobDir, 'projects', 'x'), { recursive: true });
    await writeFile(join(blobDir, 'projects', 'x', sha), file);
    const { rows: tables } = await db.pool.query<{ name: string }>(
      `SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' AND tablename <> 'schema_migrations' ORDER BY 1`,
    );
    const client = await db.pool.connect();
    try {
      // No references are looked at while the rows go in: the restore puts every foreign key to them.
      await client.query('SET session_replication_role = replica');
      for (const { name } of tables) {
        const { rows: present } = await client.query(`SELECT 1 FROM "${name}" LIMIT 1`);
        if (present.length > 0) continue;
        const { rows: columns } = await client.query<{ name: string; type: string; needed: boolean }>(
          `SELECT c.column_name AS name, c.data_type AS type,
             (c.is_nullable = 'NO' AND c.column_default IS NULL) OR EXISTS (
               SELECT 1 FROM pg_constraint k JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = ANY(k.conkey)
               WHERE k.conrelid = format('public.%I', c.table_name)::regclass AND k.contype IN ('p', 'f') AND a.attname = c.column_name
             ) AS needed
           FROM information_schema.columns c WHERE c.table_schema = 'public' AND c.table_name = $1
             AND c.is_generated = 'NEVER' AND c.identity_generation IS DISTINCT FROM 'ALWAYS' ORDER BY c.ordinal_position`,
          [name],
        );
        const given = columns.filter((c) => c.needed || `${name}.${c.name}` in values);
        const row = given.map((c) => {
          if (`${name}.${c.name}` in values) return values[`${name}.${c.name}`];
          return c.name.endsWith('sha256') ? sha : byType[c.type];
        });
        const into = given.length
          ? `(${given.map((c) => `"${c.name}"`).join(', ')}) VALUES (${given.map((_, i) => `$${i + 1}`).join(', ')})`
          : 'DEFAULT VALUES';
        await client.query(`INSERT INTO "${name}" ${into}`, row).catch((err: Error) => assert.fail(`${name}: ${err.message}`));
      }
    } finally {
      await client.query('SET session_replication_role = origin');
      client.release();
    }
    return tables.map((table) => table.name);
  }

  it('restores a row of every table, lists the admins and moves the files in', async (t) => {
    if (!realTools) return t.skip('pg_dump and pg_restore are not installed');
    const source = `rc_host_src_${randomUUID().slice(0, 8)}`;
    const target = `rc_host_to_${randomUUID().slice(0, 8)}`;
    await admin.pool.query(`CREATE DATABASE ${source}`);
    await admin.pool.query(`CREATE DATABASE ${target}`);
    const from = createDb(urlFor(source));
    const to = createDb(urlFor(target));
    try {
      await runMigrations(from.pool);
      const { rows: triggers } = await from.pool.query(
        `SELECT tgrelid::regclass::text AS table, tgname AS trigger FROM pg_trigger
         WHERE NOT tgisinternal AND (tgtype & 4) <> 0 AND tgrelid::regclass::text NOT LIKE 'pg_%'`,
      );
      assert.deepEqual(
        triggers,
        [],
        'a restore loads rows as a role that may only insert: decide whether an insert trigger must run then, what rights it needs and whether it changes restored rows',
      );
      const blobDir = join(root, `${source} blobs`);
      const tables = await fillEveryTable(from, blobDir);
      const counts = async (db: typeof from) =>
        Object.fromEntries(
          await Promise.all(tables.map(async (name) => [name, (await db.pool.query(`SELECT COUNT(*)::int AS n FROM "${name}"`)).rows[0]!.n as number])),
        );
      const fromDir = join(root, source);
      assert.equal((await call({ task: 'backup', databaseUrl: urlFor(source), blobDir, outDir: fromDir })).result.ok, true);
      const restored = join(root, `${target} blobs`);
      const { result } = await call({ task: 'restore', databaseUrl: urlFor(target), blobDir: restored, fromDir });
      assert.ok(result.ok && result.task === 'restore', JSON.stringify(result));
      const before = await counts(from);
      assert.deepEqual(tables.filter((name) => before[name]! < 1), []);
      // Ways in are ended (the one invitation here is unused); everything else is there.
      const expected = Object.fromEntries(tables.map((name) => [name, name in ENDED_BY_RESTORE ? 0 : before[name]]));
      assert.deepEqual(await counts(to), expected);
      assert.deepEqual(result.admins, [{ name: 'x', email: 'x' }]);
      // Moved, not copied: a restore needs room for them once.
      const [asset] = (await to.pool.query<{ storage_key: string }>('SELECT storage_key FROM assets')).rows;
      assert.equal(await readFile(join(restored, asset!.storage_key), 'utf8'), 'Fictional plan A-101');
      await assert.rejects(access(join(fromDir, 'blobs', asset!.storage_key)), { code: 'ENOENT' });
    } finally {
      await from.close();
      await to.close();
      for (const name of [source, target]) await admin.pool.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    }
  });

  // Last: it leaves the database looking as a newer version would.
  it('reports a database from a newer version and leaves it alone', async () => {
    await handle.pool.query(
      `INSERT INTO schema_migrations (version, name, checksum) VALUES ('9999', 'from_the_future', 'fictional')`,
    );
    const rows = async () => (await handle.pool.query('SELECT * FROM schema_migrations ORDER BY version')).rows;
    const earlier = await rows();

    const status = (await call({ task: 'migrationStatus' })).result;
    assert.ok(status.ok && status.task === 'migrationStatus');
    assert.equal(status.state, 'newer');
    assert.deepEqual(status.unknown, ['9999']);
    assert.deepEqual(status.pending, []);

    expectFailure(
      (await call({ task: 'createAdmin', email: 'cy@northbridge.example', name: 'Cy', password: ADMIN_PASSWORD })).result,
      'database_newer',
    );
    const verify = expectFailure((await call({ task: 'verify', blobDir })).result, 'verification_failed');
    assert.deepEqual(verify.problems?.unknownMigrations, { count: 1, first: ['9999'] });
    assert.equal(await count('users'), 1);
    assert.deepEqual(await rows(), earlier);
  });
});
