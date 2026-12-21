// The backup tool dumps and restores with --no-acl (admin.ts), so no function or table privilege
// survives a restore. The lane-set probe that the signed lane sets close must stay closed on a
// restored database, so this migrates a database, dumps and restores it as the tool does, and
// probes the restored one as the reader role.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';
import type pg from 'pg';
import { defaultExecPgDump, defaultExecPgRestore, type PgDumpExecutor, type PgRestoreExecutor } from './admin.ts';
import { createLocalUser } from './auth.ts';
import { createDb, type DbHandle } from './db.ts';
import { runMigrations } from './migrate.ts';
import { ensureReaderRole, READER_ROLE } from './syncFeed.ts';
import { createDocumentFixture } from './testSupport.ts';
import { makeTempDir } from '../../../scripts/lib/safe-node.mjs';

const execFileAsync = promisify(execFile);
const DATABASE_URL = process.env.DATABASE_URL?.trim();
if (!DATABASE_URL && process.env.REQUIRE_POSTGRES_TESTS === '1') {
  throw new Error('REQUIRE_POSTGRES_TESTS=1 is set but DATABASE_URL is not configured');
}

type Tools = { dump: PgDumpExecutor; restore: PgRestoreExecutor };

/** The pg_dump and pg_restore on the path, if they can read this server (a client older than the server cannot). */
async function pgTools(serverMajor: number): Promise<Tools | string> {
  try {
    const out = (await execFileAsync('pg_dump', ['--version'])).stdout;
    await execFileAsync('pg_restore', ['--version']);
    const major = Number(/(\d+)(?:\.\d+)?/.exec(out)?.[1]);
    if (major >= serverMajor) return { dump: defaultExecPgDump, restore: defaultExecPgRestore };
    return `pg_dump ${major} is older than the server ${serverMajor}`;
  } catch {
    // For a machine with no client tools: PG_TOOLS_DOCKER names a container running the server,
    // whose own tools are used with the same flags as defaultExecPgDump and defaultExecPgRestore.
    const container = process.env.PG_TOOLS_DOCKER;
    if (!container) return 'pg_dump and pg_restore are not installed';
    const user = new URL(DATABASE_URL!).username;
    const database = (url: string) => decodeURIComponent(new URL(url).pathname.slice(1));
    return {
      dump: async (url, outFile) => {
        const { stdout } = await execFileAsync(
          'docker',
          ['exec', container, 'pg_dump', '-Fc', '--no-owner', '--no-acl', '-U', user, '-d', database(url)],
          { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 },
        );
        await writeFile(outFile, stdout);
      },
      restore: (url, dumpFile) =>
        new Promise<void>((resolve, reject) => {
          const child = spawn(
            'docker',
            ['exec', '-i', container, 'pg_restore', '--clean', '--if-exists', '--no-owner', '--no-acl', '--single-transaction', '--exit-on-error', '-U', user, '-d', database(url)],
            { stdio: ['pipe', 'inherit', 'inherit'] },
          );
          child.on('error', reject);
          child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`pg_restore exited ${code}`))));
          createReadStream(dumpFile).pipe(child.stdin);
        }),
    };
  }
}

describe('lane-set signing after a --no-acl dump and restore (Postgres)', { skip: !DATABASE_URL ? 'DATABASE_URL is not set' : false }, () => {
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
  const names = { source: `rc_acl_src_${suffix}`, restored: `rc_acl_dst_${suffix}` };
  const urlFor = (name: string) => {
    const url = new URL(DATABASE_URL!);
    url.pathname = `/${name}`;
    return url.toString();
  };
  let admin: DbHandle;
  let source: DbHandle | undefined;
  let restored: DbHandle | undefined;
  let tempDir: string | undefined;
  let tools: Tools | string;
  let probe: { itemId: string; laneId: string };
  let benId: string;

  before(async () => {
    admin = createDb(DATABASE_URL!);
    const { rows } = await admin.pool.query<{ major: number }>(`SELECT current_setting('server_version_num')::int / 10000 AS major`);
    tools = await pgTools(Number(rows[0]!.major));
    if (typeof tools === 'string') {
      // CI must have the tools: a skip there would hide the very regression this guards.
      if (process.env.CI) throw new Error(`the restore test needs pg_dump and pg_restore: ${tools}`);
      return;
    }
    tempDir = makeTempDir('rc-restore-access-');
    await admin.pool.query(`CREATE DATABASE ${names.source}`);
    await admin.pool.query(`CREATE DATABASE ${names.restored}`);
    source = createDb(urlFor(names.source));
    await runMigrations(source.pool);
    await ensureReaderRole(source.pool);
    const ada = await createLocalUser(source.db, { email: 'ada.restore@example.test', name: 'Ada Admin', password: 'fictional-pass-246810' });
    const ben = await createLocalUser(source.db, { email: 'ben.restore@example.test', name: 'Ben Reviewer', password: 'fictional-pass-246810' });
    const fixture = await createDocumentFixture(source.db, ada, [{ userId: ben.id, role: 'reviewer' }]);
    benId = ben.id;
    probe = { itemId: `issue-${suffix}`, laneId: fixture.laneId };
    await source.pool.query(
      `INSERT INTO item_access (item_kind, item_id, version_rev, lane_id, kind, owner_party_id) VALUES ('issue', $1, 1, $2, 'internal', NULL)`,
      [probe.itemId, probe.laneId],
    );
    const dumpFile = join(tempDir, 'database.dump');
    await tools.dump(urlFor(names.source), dumpFile);
    await tools.restore(urlFor(names.restored), dumpFile);
    restored = createDb(urlFor(names.restored));
    // As at every server start, and so after a restore.
    await ensureReaderRole(restored.pool);
  });

  after(async () => {
    await source?.close();
    await restored?.close();
    for (const name of Object.values(names)) await admin?.pool.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin?.close();
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
  });

  async function asReader<T extends pg.QueryResultRow>(userId: string, text: string): Promise<T[]> {
    const client = await restored!.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.user_id', $1, true)`, [userId]);
      await client.query(`SET LOCAL ROLE ${READER_ROLE}`);
      return (await client.query<T>(text)).rows;
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
  }

  it('leaves the reader nothing to sign a lane set with, and a forged set sees nothing', async (t) => {
    if (typeof tools === 'string') return t.skip(tools);
    const nobody = randomUUID();
    const seen = (my: string) => asReader<{ seen: boolean }>(nobody, `SELECT app_can_see_of('${my}'::jsonb, 'issue', '${probe.itemId}', NULL, NULL) AS seen`);
    // The access row is there to be found: the restored database has the one inserted before the dump.
    assert.equal((await restored!.pool.query(`SELECT 1 FROM item_access WHERE item_id = $1`, [probe.itemId])).rowCount, 1);
    // No function whose privileges a restore could reset is left to make a signature.
    assert.equal((await restored!.pool.query(`SELECT 1 FROM pg_proc WHERE proname = 'app_lanes_sig'`)).rowCount, 0);
    await assert.rejects(asReader(nobody, `SELECT app_lanes_sig('[]'::jsonb)`), /does not exist/);
    await assert.rejects(asReader(nobody, 'SELECT value FROM app_secret'), /permission denied/);
    assert.deepEqual(await seen(JSON.stringify({ lanes: [[probe.laneId, null]] })), [{ seen: false }]);
    assert.deepEqual(await seen(JSON.stringify({ lanes: [[probe.laneId, null]], sig: 'forged' })), [{ seen: false }]);
    // A genuine signature, for no lanes, moved onto a set naming the probe's lane.
    const [mine] = await asReader<{ my: { sig: string } }>(nobody, 'SELECT app_my_lanes() AS my');
    assert.deepEqual(await seen(JSON.stringify({ lanes: [[probe.laneId, null]], sig: mine!.my.sig })), [{ seen: false }]);
    // Ben's own signed set still works on the restored database, as the secret is restored with the data.
    const [genuine] = await asReader<{ seen: boolean }>(benId, `SELECT app_can_see_of(app_my_lanes(), 'issue', '${probe.itemId}', NULL, NULL) AS seen`);
    assert.equal(genuine!.seen, true);
  });
});
