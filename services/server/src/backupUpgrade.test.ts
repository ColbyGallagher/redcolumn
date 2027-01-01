import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { PROTOCOL_VERSION, type Operation } from '@nb/ops';
import type pg from 'pg';
import { WebSocket } from 'ws';
import {
  collectBlobFiles,
  defaultExecPgDump,
  defaultExecPgRestore,
  hashFileSha256,
  MANIFEST_FILENAME,
  runBackup,
  runRestore,
  runVerify,
  type BackupManifest,
  type PgDumpExecutor,
  type PgRestoreExecutor,
} from './admin.ts';
import { buildServer, type ServerInstance } from './app.ts';
import { createLocalUser, type UserProfile } from './auth.ts';
import { loadConfig } from './config.ts';
import { createDb, type DbHandle } from './db.ts';
import { checkMigrations, DEFAULT_MIGRATIONS_DIR, listMigrationFiles, runMigrations } from './migrate.ts';
import { ensureReaderRole, READER_ROLE } from './syncFeed.ts';
import { blankPdf, FrameInbox } from './testSupport.ts';
import { makeTempDir } from '../../../scripts/lib/safe-node.mjs';

const execFileAsync = promisify(execFile);
const DATABASE_URL = process.env.DATABASE_URL?.trim();
const REQUIRE_POSTGRES = process.env.REQUIRE_POSTGRES_TESTS === '1';

if (!DATABASE_URL && REQUIRE_POSTGRES) {
  throw new Error('REQUIRE_POSTGRES_TESTS=1 is set but DATABASE_URL is not configured');
}

const PASSWORD = 'fictional-backup-pass-246810';

function sha256Hex(content: Buffer | string): string {
  return createHash('sha256').update(content).digest('hex');
}

type PgTools = { dump: PgDumpExecutor; restore: PgRestoreExecutor };

async function resolvePgTools(serverMajor: number): Promise<PgTools | string> {
  let localReason = 'pg_dump and pg_restore are not installed';
  try {
    const out = (await execFileAsync('pg_dump', ['--version'])).stdout;
    await execFileAsync('pg_restore', ['--version']);
    const major = Number(/(\d+)(?:\.\d+)?/.exec(out)?.[1]);
    if (major >= serverMajor) return { dump: defaultExecPgDump, restore: defaultExecPgRestore };
    localReason = `pg_dump ${major} is older than the server ${serverMajor}`;
  } catch {
    // Fall through to PG_TOOLS_DOCKER.
  }

  const container = process.env.PG_TOOLS_DOCKER?.trim();
  if (!container) return localReason;
  const user = new URL(DATABASE_URL!).username;
  const database = (url: string) => decodeURIComponent(new URL(url).pathname.slice(1));
  return {
    dump: async (url, outFile, opts) => {
      const args = ['exec', container, 'pg_dump', '-Fc', '--no-owner', '--no-acl'];
      if (opts?.snapshotId) args.push(`--snapshot=${opts.snapshotId}`);
      args.push('-U', user, '-d', database(url));
      const { stdout } = await execFileAsync('docker', args, {
        encoding: 'buffer',
        maxBuffer: 64 * 1024 * 1024,
      });
      await writeFile(outFile, stdout);
    },
    restore: (url, dumpFile) =>
      new Promise<void>((resolve, reject) => {
        const child = spawn(
          'docker',
          [
            'exec',
            '-i',
            container,
            'pg_restore',
            '--clean',
            '--if-exists',
            '--no-owner',
            '--no-acl',
            '--single-transaction',
            '--exit-on-error',
            '-U',
            user,
            '-d',
            database(url),
          ],
          { stdio: ['pipe', 'inherit', 'inherit'] },
        );
        child.on('error', reject);
        child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`pg_restore exited ${code}`))));
        const stream = createReadStream(dumpFile);
        stream.on('error', reject);
        stream.pipe(child.stdin);
      }),
  };
}

interface SessionUser {
  user: UserProfile;
  cookie: string;
}

async function loginAs(baseUrl: string, email: string, password: string): Promise<string> {
  const res = await fetch(`${baseUrl}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: baseUrl, connection: 'close' },
    body: JSON.stringify({ email, password }),
  });
  assert.equal(res.status, 200, `Login failed for ${email}: ${await res.text()}`);
  return (res.headers.get('set-cookie') ?? '').split(';')[0]!;
}

async function apiFetch(baseUrl: string, cookie: string, path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${baseUrl}${path}`, {
    ...init,
    headers: {
      cookie,
      origin: baseUrl,
      connection: 'close',
      ...(init.headers ?? {}),
    },
  });
}

async function sendWsOps(
  baseUrl: string,
  cookie: string,
  documentId: string,
  opBatches: readonly Operation[][],
): Promise<void> {
  const ws = new WebSocket(`${baseUrl.replace(/^http/, 'ws')}/ws`, {
    headers: { cookie, origin: baseUrl },
  });
  const inbox = new FrameInbox(ws);
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  try {
    ws.send(JSON.stringify({ type: 'hello', protocol: { min: PROTOCOL_VERSION, max: PROTOCOL_VERSION } }));
    await inbox.next((f) => f.type === 'welcome', 'welcome frame');

    ws.send(JSON.stringify({ type: 'open', streamId: documentId, cursor: null }));
    await inbox.sync('welcome');

    for (const ops of opBatches) {
      ws.send(JSON.stringify({ type: 'send', streamId: documentId, ops }));
      const ack = await inbox.sync('ack');
      const opIds = ack.opIds as string[];
      assert.deepEqual(
        opIds,
        ops.map((o) => o.opId),
      );
    }
  } finally {
    ws.close();
  }
}

async function createMigrationsPrefixDir(parentDir: string, maxVersion: string): Promise<string> {
  const dir = await mkdtemp(join(parentDir, `mig-up-to-${maxVersion}-`));
  for (const file of listMigrationFiles(DEFAULT_MIGRATIONS_DIR).filter((f) => f.version <= maxVersion)) {
    await copyFile(join(DEFAULT_MIGRATIONS_DIR, file.filename), join(dir, file.filename));
  }
  return dir;
}

describe('backup, restore, and schema upgrade lifecycle (Postgres 17)', { skip: !DATABASE_URL ? 'DATABASE_URL is not set' : false }, () => {
  const suffix = randomUUID().replaceAll('-', '').slice(0, 10);
  const createdDbs: string[] = [];
  let admin: DbHandle;
  let tempRoot: string;
  let tools: PgTools | string;

  const dbUrlFor = (dbName: string): string => {
    const u = new URL(DATABASE_URL!);
    u.pathname = `/${dbName}`;
    return u.toString();
  };

  async function createFreshDatabase(tag: string): Promise<{ name: string; url: string; handle: DbHandle }> {
    const name = `rc_bup_${tag}_${suffix}`;
    createdDbs.push(name);
    await admin.pool.query(`CREATE DATABASE ${name}`);
    const url = dbUrlFor(name);
    return { name, url, handle: createDb(url) };
  }

  async function recreateDatabase(name: string, prevHandle: DbHandle): Promise<DbHandle> {
    await prevHandle.close();
    await admin.pool.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.pool.query(`CREATE DATABASE ${name}`);
    return createDb(dbUrlFor(name));
  }

  function startApp(dbHandle: DbHandle, dbUrl: string, blobDir: string): ServerInstance {
    const config = loadConfig({
      DATABASE_URL: dbUrl,
      HOST: '127.0.0.1',
      PORT: '0',
      LOG_LEVEL: 'silent',
      COOKIE_SECURE: 'false',
      AUTO_MIGRATE: 'false',
      BLOB_DIR: blobDir,
    });
    return buildServer({ config, db: dbHandle.db, pool: dbHandle.pool });
  }

  async function asReader<T extends pg.QueryResultRow>(pool: pg.Pool, userId: string, sql: string): Promise<T[]> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.user_id', $1, true)`, [userId]);
      await client.query(`SET LOCAL ROLE ${READER_ROLE}`);
      return (await client.query<T>(sql)).rows;
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
  }

  before(async () => {
    admin = createDb(DATABASE_URL!);
    const { rows } = await admin.pool.query<{ major: number }>(
      `SELECT current_setting('server_version_num')::int / 10000 AS major`,
    );
    tools = await resolvePgTools(Number(rows[0]!.major));
    if (typeof tools === 'string' && process.env.CI) {
      throw new Error(`CI requires pg_dump and pg_restore for backup/restore tests: ${tools}`);
    }
    tempRoot = makeTempDir('rc-backup-upgrade-');
  });

  after(async () => {
    for (const name of createdDbs) {
      await admin?.pool.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    }
    await admin?.close();
    if (tempRoot) await rm(tempRoot, { recursive: true, force: true });
  });

  it('round-trips full API-seeded state through backup, wipe, restore, and verify with exact logical equality and RLS', async (t) => {
    if (typeof tools === 'string') return t.skip(tools);

    const dbInfo = await createFreshDatabase('roundtrip');
    let handle = dbInfo.handle;
    const blobDir = join(tempRoot, 'blobs-roundtrip');
    const backupDir = join(tempRoot, 'backup-roundtrip');
    await mkdir(blobDir, { recursive: true });

    let server: ServerInstance | undefined;
    try {
      await runMigrations(handle.pool);
      await ensureReaderRole(handle.pool);

      server = startApp(handle, dbInfo.url, blobDir);
      let baseUrl = await server.app.listen({ host: '127.0.0.1', port: 0 });

      const adaUser = await createLocalUser(handle.db, {
        email: 'ada.bup@example.test',
        name: 'Ada Admin',
        password: PASSWORD,
        role: 'admin',
      });
      const benUser = await createLocalUser(handle.db, {
        email: 'ben.bup@example.test',
        name: 'Ben Reviewer',
        password: PASSWORD,
      });
      const outsiderUser = await createLocalUser(handle.db, {
        email: 'cy.outsider@example.test',
        name: 'Cy Outsider',
        password: PASSWORD,
      });

      const ada: SessionUser = { user: adaUser, cookie: await loginAs(baseUrl, adaUser.email, PASSWORD) };
      const ben: SessionUser = { user: benUser, cookie: await loginAs(baseUrl, benUser.email, PASSWORD) };
      const outsider: SessionUser = {
        user: outsiderUser,
        cookie: await loginAs(baseUrl, outsiderUser.email, PASSWORD),
      };

      // 1. Create project via HTTP API
      const createProjRes = await apiFetch(baseUrl, ada.cookie, '/api/projects', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'Harbour Bridge Crossing',
          number: 'HB-001',
          description: 'Backup and restore round-trip fixture',
        }),
      });
      assert.equal(createProjRes.status, 201);
      const createdProj = (await createProjRes.json()) as {
        project: { id: string; name: string };
        scope: { id: string };
        lane: { id: string };
      };
      const projectId = createdProj.project.id;
      const scopeId = createdProj.scope.id;

      // 2. Invite Ben and accept via HTTP API
      const inviteRes = await apiFetch(baseUrl, ada.cookie, `/api/projects/${projectId}/invites`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: benUser.email, name: benUser.name, role: 'reviewer' }),
      });
      assert.equal(inviteRes.status, 201);
      const { token: inviteToken } = (await inviteRes.json()) as { token: string };

      const acceptRes = await apiFetch(baseUrl, ben.cookie, `/api/invites/${inviteToken}/accept`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(acceptRes.status, 200);

      // 3. Upload a real 2-page PDF via the chunked upload API
      const pdfBytes = blankPdf([
        { width: 842, height: 595 },
        { width: 1190, height: 842 },
      ]);
      const pdfSha = sha256Hex(pdfBytes);

      const startUploadRes = await apiFetch(baseUrl, ada.cookie, `/api/projects/${projectId}/uploads`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          filename: 'S-101-general-arrangement.pdf',
          totalBytes: pdfBytes.length,
          expectedSha256: pdfSha,
          documentNumber: 'S-101',
          documentTitle: 'General Arrangement',
          revisionLabel: 'A',
        }),
      });
      assert.equal(startUploadRes.status, 201);
      const { uploadId } = (await startUploadRes.json()) as { uploadId: string };

      const chunkRes = await apiFetch(baseUrl, ada.cookie, `/api/projects/${projectId}/uploads/${uploadId}/chunks`, {
        method: 'PUT',
        headers: {
          'content-type': 'application/octet-stream',
          'x-upload-offset': '0',
        },
        body: new Uint8Array(pdfBytes),
      });
      assert.equal(chunkRes.status, 200);

      const completeRes = await apiFetch(
        baseUrl,
        ada.cookie,
        `/api/projects/${projectId}/uploads/${uploadId}/complete`,
        { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}) },
      );
      assert.equal(completeRes.status, 201);
      const completed = (await completeRes.json()) as { documentId: string; revisionId: string };
      const { documentId, revisionId } = completed;

      // Wait for PDF inspection job to mark revision 'ready' and return page IDs via /open
      let pageIds: string[] = [];
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const openRes = await apiFetch(
          baseUrl,
          ada.cookie,
          `/api/projects/${projectId}/documents/${documentId}/revisions/${revisionId}/open`,
        );
        if (openRes.status === 200) {
          const openJson = (await openRes.json()) as { pages: string[] };
          pageIds = openJson.pages;
          break;
        }
        assert.equal(openRes.status, 409, `Unexpected /open status: ${openRes.status}`);
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(pageIds.length, 2, 'Expected uploaded 2-page PDF to finish processing');

      // 4. Submit markups, placements, issues, responses, and status transitions over WebSocket
      const markupId = randomUUID();
      const placementId = randomUUID();
      const issueId = randomUUID();
      const responseId = randomUUID();
      const statusEventId = randomUUID();

      await sendWsOps(baseUrl, ada.cookie, documentId, [
        [
          {
            schemaVersion: PROTOCOL_VERSION,
            opId: randomUUID(),
            batchId: 'b-seed-markup',
            batchSize: 2,
            streamId: documentId,
            type: 'markup.create',
            entityId: markupId,
            payload: {
              scopeId,
              type: 'cloud',
              content: {
                subject: 'Parapet',
                comment: 'Confirm balustrade post spacing at pier 2',
                style: { stroke: '#dc2626', fill: null, width: 2, opacity: 1 },
              },
            },
          },
          {
            schemaVersion: PROTOCOL_VERSION,
            opId: randomUUID(),
            batchId: 'b-seed-markup',
            batchSize: 2,
            streamId: documentId,
            type: 'placement.create',
            entityId: placementId,
            payload: {
              markupId,
              revisionId,
              pageId: pageIds[0]!,
              geometry: { points: [[120, 140], [320, 260]] },
              method: 'original',
              state: 'confirmed',
              confidence: 1,
            },
          },
        ],
        [
          {
            schemaVersion: PROTOCOL_VERSION,
            opId: randomUUID(),
            streamId: projectId,
            type: 'issue.create',
            entityId: issueId,
            payload: {
              scopeId,
              markupIds: [markupId],
              status: 'open',
              title: 'Balustrade spacing',
            },
          },
        ],
      ]);

      await sendWsOps(baseUrl, ben.cookie, documentId, [
        [
          {
            schemaVersion: PROTOCOL_VERSION,
            opId: randomUUID(),
            streamId: projectId,
            type: 'response.create',
            entityId: responseId,
            payload: {
              parent: { kind: 'issue', id: issueId },
              inReplyTo: null,
              kind: 'reply',
              body: 'Spacing verified at 1200mm centres on detail D-04.',
              answersRev: 1,
            },
          },
        ],
        [
          {
            schemaVersion: PROTOCOL_VERSION,
            opId: randomUUID(),
            streamId: projectId,
            type: 'status.transition',
            entityId: statusEventId,
            payload: {
              issueId,
              from: 'open',
              to: 'answered',
              note: 'Detail reference provided',
              revisionSeenId: revisionId,
            },
          },
        ],
      ]);

      // Helper to capture complete logical export via real HTTP API + blobs + event chains
      const captureLogicalExport = async (currentBaseUrl: string, currentCookie: string, currentPool: pg.Pool) => {
        const projectRes = await apiFetch(currentBaseUrl, currentCookie, `/api/projects/${projectId}`);
        assert.equal(projectRes.status, 200);
        const project = await projectRes.json();

        const membersRes = await apiFetch(currentBaseUrl, currentCookie, `/api/projects/${projectId}/members`);
        assert.equal(membersRes.status, 200);
        const members = await membersRes.json();

        const docsRes = await apiFetch(currentBaseUrl, currentCookie, `/api/projects/${projectId}/documents`);
        assert.equal(docsRes.status, 200);
        const documents = await docsRes.json();

        const openRes = await apiFetch(
          currentBaseUrl,
          currentCookie,
          `/api/projects/${projectId}/documents/${documentId}/revisions/${revisionId}/open`,
        );
        assert.equal(openRes.status, 200);
        const opened = await openRes.json();

        const regRes = await apiFetch(currentBaseUrl, currentCookie, `/api/projects/${projectId}/register`);
        assert.equal(regRes.status, 200);
        const register = (await regRes.json()) as Record<string, unknown>;
        delete register.generatedAt;

        const snapRes = await apiFetch(
          currentBaseUrl,
          currentCookie,
          `/api/projects/${projectId}/documents/${documentId}/revisions/${revisionId}/snapshot`,
        );
        assert.equal(snapRes.status, 200);
        const snapshot = await snapRes.json();

        const pdfRes = await apiFetch(
          currentBaseUrl,
          currentCookie,
          `/api/projects/${projectId}/documents/${documentId}/revisions/${revisionId}/file`,
        );
        assert.equal(pdfRes.status, 200);
        const downloadedPdf = Buffer.from(await pdfRes.arrayBuffer());

        const blobPaths = await collectBlobFiles(blobDir);
        const blobs: Record<string, { sha256: string; sizeBytes: number }> = {};
        for (const p of blobPaths) {
          blobs[p] = await hashFileSha256(join(blobDir, p));
        }

        const events = (
          await currentPool.query(
            `SELECT stream_id, seq::text, op_id, actor_id, op_type, entity_id, payload_json
             FROM events
             ORDER BY stream_id ASC, seq ASC`,
          )
        ).rows;

        return {
          project,
          members,
          documents,
          opened,
          register,
          snapshot,
          pdfSha256: sha256Hex(downloadedPdf),
          pdfSize: downloadedPdf.length,
          blobs,
          events,
        };
      };

      const beforeExport = await captureLogicalExport(baseUrl, ada.cookie, handle.pool);
      assert.equal(beforeExport.pdfSha256, pdfSha);
      assert.ok(beforeExport.events.length >= 5, 'Expected at least 5 events across document and project streams');

      // 5. Stop server and run backup
      await server.app.close();
      server = undefined;

      const manifest = await runBackup({
        databaseUrl: dbInfo.url,
        pool: handle.pool,
        blobDir,
        outDir: backupDir,
        execPgDump: tools.dump,
      });
      assert.equal(manifest.schemaVersion, '0017');
      const backedUpAssets = manifest.rowCounts?.assets ?? 0;
      assert.ok(backedUpAssets >= 1);
      assert.ok(manifest.blobs.length >= 1);

      // 6. Wipe BOTH the database (drop & recreate) and the blob directory
      handle = await recreateDatabase(dbInfo.name, handle);
      await rm(blobDir, { recursive: true, force: true });
      await mkdir(blobDir, { recursive: true });

      // 7. Restore and verify
      const restored = await runRestore({
        databaseUrl: dbInfo.url,
        pool: handle.pool,
        blobDir,
        fromDir: backupDir,
        execPgRestore: tools.restore,
      });
      assert.equal(restored.verification.ok, true, restored.verification.errors.join('; '));

      const verifyReport = await runVerify({ pool: handle.pool, blobDir });
      assert.equal(verifyReport.ok, true, verifyReport.errors.join('; '));
      assert.equal(verifyReport.migrations.pending.length, 0);
      assert.equal(verifyReport.assetsChecked, backedUpAssets);
      assert.ok(verifyReport.streamsChecked >= 2);

      // 8. Restart server on restored DB + blobs and compare logical export
      server = startApp(handle, dbInfo.url, blobDir);
      baseUrl = await server.app.listen({ host: '127.0.0.1', port: 0 });

      // Sessions were backed up and restored too — existing cookie still authenticates!
      const afterExport = await captureLogicalExport(baseUrl, ada.cookie, handle.pool);
      assert.deepEqual(afterExport, beforeExport);

      // 9. Verify RLS and redcolumn_reader enforcement after --no-acl restore
      assert.equal((await apiFetch(baseUrl, outsider.cookie, `/api/projects/${projectId}/register`)).status, 404);
      assert.equal(
        (
          await apiFetch(
            baseUrl,
            outsider.cookie,
            `/api/projects/${projectId}/documents/${documentId}/revisions/${revisionId}/snapshot`,
          )
        ).status,
        404,
      );
      await assert.rejects(asReader(handle.pool, outsiderUser.id, 'SELECT value FROM app_secret'), /permission denied/);
      const [benCanSee] = await asReader<{ seen: boolean }>(
        handle.pool,
        benUser.id,
        `SELECT app_can_see_of(app_my_lanes(), 'issue', '${issueId}', NULL, NULL) AS seen`,
      );
      assert.equal(benCanSee?.seen, true);
      const [outsiderCanSee] = await asReader<{ seen: boolean }>(
        handle.pool,
        outsiderUser.id,
        `SELECT app_can_see_of(app_my_lanes(), 'issue', '${issueId}', NULL, NULL) AS seen`,
      );
      assert.equal(outsiderCanSee?.seen, false);
    } finally {
      await server?.app.close().catch(() => undefined);
      await handle.close().catch(() => undefined);
    }
  });

  it('restores a backup taken at schema 0005 into a newer server (0008), migrates forward, verifies, and serves all fixture data', async (t) => {
    if (typeof tools === 'string') return t.skip(tools);

    const mig0005Dir = await createMigrationsPrefixDir(tempRoot, '0005');
    const dbInfo = await createFreshDatabase('restore_upgrade');
    let handle = dbInfo.handle;
    const blobDir = join(tempRoot, 'blobs-restore-upgrade');
    const backupDir = join(tempRoot, 'backup-0005');
    await mkdir(blobDir, { recursive: true });

    let server: ServerInstance | undefined;
    try {
      await runMigrations(handle.pool, mig0005Dir);

      // Seed fixture data at schema 0005 (before 0006 app_secret/RLS perf and 0007 desktop_auth)
      const ada = await createLocalUser(handle.db, {
        email: 'ada.v0005@example.test',
        name: 'Ada Legacy',
        password: PASSWORD,
        role: 'admin',
      });
      const wsId = randomUUID();
      const projectId = randomUUID();
      const scopeId = randomUUID();
      const laneId = randomUUID();
      const documentId = randomUUID();
      const revisionId = randomUUID();
      const pageId = randomUUID();
      const markupId = randomUUID();
      const placementId = randomUUID();
      const issueId = randomUUID();

      const pdfBytes = blankPdf([{ width: 842, height: 595 }]);
      const pdfSha = sha256Hex(pdfBytes);
      const storageKey = `projects/${projectId}/${pdfSha}`;
      await mkdir(dirname(join(blobDir, storageKey)), { recursive: true });
      await writeFile(join(blobDir, storageKey), pdfBytes);

      await handle.pool.query('INSERT INTO workspaces (id, name) VALUES ($1, $2)', [wsId, 'Northbridge Legacy']);
      await handle.pool.query('INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, $3)', [
        wsId,
        ada.id,
        'admin',
      ]);
      await handle.pool.query('INSERT INTO projects (id, workspace_id, name, description) VALUES ($1, $2, $3, $4)', [
        projectId,
        wsId,
        'Viaduct Upgrade Fixture',
        'Backed up at schema 0005',
      ]);
      await handle.pool.query(
        `INSERT INTO project_members (project_id, user_id, role, state) VALUES ($1, $2, 'project_admin', 'active')`,
        [projectId, ada.id],
      );
      await handle.pool.query(`INSERT INTO scopes (id, project_id, kind, name) VALUES ($1, $2, 'review', 'Review 1')`, [
        scopeId,
        projectId,
      ]);
      await handle.pool.query(`INSERT INTO lanes (id, project_id, scope_id, name) VALUES ($1, $2, $3, 'Team')`, [
        laneId,
        projectId,
        scopeId,
      ]);
      await handle.pool.query(
        `INSERT INTO lane_members (lane_id, subject_kind, subject_id) VALUES ($1, 'user', $2)`,
        [laneId, ada.id],
      );
      await handle.pool.query(
        `INSERT INTO statuses (project_id, id, name, category) VALUES ($1, 'open', 'Open', 'open'), ($1, 'closed', 'Closed', 'closed')`,
        [projectId],
      );
      await handle.pool.query(
        `INSERT INTO assets (project_id, sha256, size_bytes, media_type, storage_key) VALUES ($1, $2, $3, 'application/pdf', $4)`,
        [projectId, pdfSha, pdfBytes.length, storageKey],
      );
      await handle.pool.query(
        `INSERT INTO documents (id, project_id, number, title) VALUES ($1, $2, 'V-101', 'Viaduct Pier Elevation')`,
        [documentId, projectId],
      );
      await handle.pool.query(
        `INSERT INTO revisions (id, document_id, label, file_sha256, file_size, page_count, processing_status, issued_by)
         VALUES ($1, $2, 'A', $3, $4, 1, 'ready', $5)`,
        [revisionId, documentId, pdfSha, pdfBytes.length, ada.id],
      );
      await handle.pool.query(
        `INSERT INTO pages (id, revision_id, position, width, height, rotation) VALUES ($1, $2, 0, 842, 595, 0)`,
        [pageId, revisionId],
      );
      await handle.pool.query(`INSERT INTO streams (id, kind, seq, project_id) VALUES ($1, 'document', 1, $2)`, [
        documentId,
        projectId,
      ]);

      const markupRecord = {
        id: markupId,
        rev: 1,
        scopeId,
        type: 'cloud',
        owner: { userId: ada.id, partyId: null, groupId: null },
        content: {
          subject: 'Pier',
          comment: 'Check footing reinforcement cover',
          style: { stroke: '#dc2626', fill: null, width: 2, opacity: 1 },
        },
        createdAt: 1_700_000_000_000,
        modifiedAt: 1_700_000_000_000,
        deleted: false,
        versions: {},
        createdBy: ada.id,
        clientTime: null,
      };
      const placementRecord = {
        id: placementId,
        rev: 1,
        markupId,
        revisionId,
        pageId,
        geometry: { points: [[20, 20], [100, 80]] },
        method: 'original',
        state: 'confirmed',
        confidence: 1,
        createdAt: 1_700_000_000_000,
        modifiedAt: 1_700_000_000_000,
        deleted: false,
        versions: {},
        createdBy: ada.id,
        clientTime: null,
      };
      const issueRecord = {
        id: issueId,
        rev: 1,
        scopeId,
        originatingReviewId: scopeId,
        number: 1,
        title: 'Footing cover',
        owner: { userId: ada.id, partyId: null, groupId: null },
        raisedBy: { userId: ada.id, partyId: null, groupId: null },
        markupIds: [markupId],
        checked: false,
        createdAt: 1_700_000_001_000,
        modifiedAt: 1_700_000_001_000,
        deleted: false,
        versions: {},
        createdBy: ada.id,
        clientTime: null,
      };

      await handle.pool.query(
        `INSERT INTO markups (id, stream_id, scope_id, type, rev, owner_user_id, record_json, project_id, origin_lane_id)
         VALUES ($1, $2, $3, 'cloud', 1, $4, $5::jsonb, $6, $7)`,
        [markupId, documentId, scopeId, ada.id, JSON.stringify(markupRecord), projectId, laneId],
      );
      await handle.pool.query(
        `INSERT INTO placements (id, stream_id, markup_id, revision_id, page_id, rev, record_json, scope_id, origin_lane_id)
         VALUES ($1, $2, $3, $4, $5, 1, $6::jsonb, $7, $8)`,
        [placementId, documentId, markupId, revisionId, pageId, JSON.stringify(placementRecord), scopeId, laneId],
      );
      await handle.pool.query(
        `INSERT INTO issues (id, project_id, scope_id, origin_lane_id, number, title, owner_user_id, rev, record_json)
         VALUES ($1, $2, $3, $4, 1, 'Footing cover', $5, 1, $6::jsonb)`,
        [issueId, projectId, scopeId, laneId, ada.id, JSON.stringify(issueRecord)],
      );
      await handle.pool.query(`INSERT INTO issue_links (issue_id, markup_id) VALUES ($1, $2)`, [issueId, markupId]);
      await handle.pool.query(`INSERT INTO issue_lane_state (issue_id, lane_id, status) VALUES ($1, $2, 'open')`, [
        issueId,
        laneId,
      ]);
      await handle.pool.query(
        `INSERT INTO item_access (item_kind, item_id, version_rev, lane_id, kind, owner_party_id)
         VALUES ('markup', $1, 1, $4, 'internal', NULL),
                ('placement', $2, 1, $4, 'internal', NULL),
                ('issue', $3, 1, $4, 'internal', NULL)`,
        [markupId, placementId, issueId, laneId],
      );
      await handle.pool.query(
        `INSERT INTO events (stream_id, seq, op_id, actor_id, op_type, entity_id, payload_json, item_kind, version_rev, lane_id)
         VALUES ($1, 1, $2, $3, 'markup.create', $4, '{}'::jsonb, 'markup', 1, $5)`,
        [documentId, randomUUID(), ada.id, markupId, laneId],
      );

      // Backup at schema 0005
      const manifest = await runBackup({
        databaseUrl: dbInfo.url,
        pool: handle.pool,
        blobDir,
        outDir: backupDir,
        execPgDump: tools.dump,
      });
      assert.equal(manifest.schemaVersion, '0005');

      // Wipe DB + blobs
      handle = await recreateDatabase(dbInfo.name, handle);
      await rm(blobDir, { recursive: true, force: true });
      await mkdir(blobDir, { recursive: true });

      // Restore into clean DB using the CURRENT server (migrations 0001..0008)
      const restored = await runRestore({
        databaseUrl: dbInfo.url,
        pool: handle.pool,
        blobDir,
        fromDir: backupDir,
        execPgRestore: tools.restore,
      });
      assert.equal(restored.verification.ok, true);
      assert.deepEqual(restored.verification.migrations.pending, [
        '0006_access_checks_once_per_query.sql',
        '0007_desktop_auth.sql',
        '0008_auth_hardening.sql',
        '0009_release_batches.sql',
        '0010_notifications.sql',
        '0011_revision_sheet_matches.sql',
        '0012_derived_revisions.sql',
        '0013_project_admin_notification.sql',
        '0014_review_sessions.sql',
        '0015_project_notifications.sql',
        '0016_open_edit_any.sql', '0017_only_author_may_edit.sql',
      ]);

      // Upgrade restored DB to latest schema (0015) and refresh reader role grants
      const migrated = await runMigrations(handle.pool);
      assert.deepEqual(migrated.appliedNow, [
        '0006_access_checks_once_per_query.sql',
        '0007_desktop_auth.sql',
        '0008_auth_hardening.sql',
        '0009_release_batches.sql',
        '0010_notifications.sql',
        '0011_revision_sheet_matches.sql',
        '0012_derived_revisions.sql',
        '0013_project_admin_notification.sql',
        '0014_review_sessions.sql',
        '0015_project_notifications.sql',
        '0016_open_edit_any.sql', '0017_only_author_may_edit.sql',
      ]);
      await ensureReaderRole(handle.pool);

      const verified = await runVerify({ pool: handle.pool, blobDir });
      assert.equal(verified.ok, true, verified.errors.join('; '));
      assert.equal(verified.migrations.pending.length, 0);
      assert.equal(verified.assetsChecked, 1);

      // Read back every fixture entity through the current server HTTP API
      server = startApp(handle, dbInfo.url, blobDir);
      const baseUrl = await server.app.listen({ host: '127.0.0.1', port: 0 });
      const cookie = await loginAs(baseUrl, ada.email, PASSWORD);

      const projRes = await apiFetch(baseUrl, cookie, `/api/projects/${projectId}`);
      assert.equal(projRes.status, 200);
      const projJson = (await projRes.json()) as { project: { id: string; name: string } };
      assert.equal(projJson.project.name, 'Viaduct Upgrade Fixture');

      const docsRes = await apiFetch(baseUrl, cookie, `/api/projects/${projectId}/documents`);
      assert.equal(docsRes.status, 200);
      const docsJson = (await docsRes.json()) as { documents: { id: string; number: string }[] };
      assert.equal(docsJson.documents.length, 1);
      assert.equal(docsJson.documents[0]!.number, 'V-101');

      const snapRes = await apiFetch(
        baseUrl,
        cookie,
        `/api/projects/${projectId}/documents/${documentId}/revisions/${revisionId}/snapshot`,
      );
      assert.equal(snapRes.status, 200);
      const snapJson = (await snapRes.json()) as {
        state: {
          markups: Record<string, { id: string }>;
          placements: Record<string, { id: string }>;
          issues: Record<string, { id: string }>;
        };
      };
      assert.ok(snapJson.state.markups[markupId]);
      assert.ok(snapJson.state.placements[placementId]);
      assert.ok(snapJson.state.issues[issueId]);

      const regRes = await apiFetch(baseUrl, cookie, `/api/projects/${projectId}/register`);
      assert.equal(regRes.status, 200);
      const regJson = (await regRes.json()) as { entries: { markupId: string; issueNumber: number | null }[] };
      assert.equal(regJson.entries.length, 1);
      assert.equal(regJson.entries[0]!.markupId, markupId);
      assert.equal(regJson.entries[0]!.issueNumber, 1);

      const fileRes = await apiFetch(
        baseUrl,
        cookie,
        `/api/projects/${projectId}/documents/${documentId}/revisions/${revisionId}/file`,
      );
      assert.equal(fileRes.status, 200);
      assert.equal(sha256Hex(Buffer.from(await fileRes.arrayBuffer())), pdfSha);
    } finally {
      await server?.app.close().catch(() => undefined);
      await handle.close().catch(() => undefined);
    }
  });

  it('refuses downgrades cleanly on restore and migrations without corrupting existing data', async (t) => {
    if (typeof tools === 'string') return t.skip(tools);

    const dbInfo = await createFreshDatabase('downgrade');
    const handle = dbInfo.handle;
    const blobDir = join(tempRoot, 'blobs-downgrade');
    const backupDir = join(tempRoot, 'backup-future');
    await mkdir(blobDir, { recursive: true });

    try {
      await runMigrations(handle.pool);

      // Seed sentinel data in target DB and blob dir
      const sentinelWsId = randomUUID();
      await handle.pool.query('INSERT INTO workspaces (id, name) VALUES ($1, $2)', [
        sentinelWsId,
        'Sentinel Preserved Workspace',
      ]);
      const sentinelBlobPath = join(blobDir, 'sentinel.txt');
      await writeFile(sentinelBlobPath, 'must-remain-intact');

      // Create a valid backup, then rewrite its manifest to claim a future schema version 9999
      const manifest = await runBackup({
        databaseUrl: dbInfo.url,
        pool: handle.pool,
        blobDir,
        outDir: backupDir,
        execPgDump: tools.dump,
      });
      const futureManifest: BackupManifest = {
        ...manifest,
        schemaVersion: '9999',
        appliedMigrations: [...manifest.appliedMigrations, '9999'],
      };
      await writeFile(join(backupDir, MANIFEST_FILENAME), `${JSON.stringify(futureManifest, null, 2)}\n`, 'utf8');

      // 1. runRestore must refuse BEFORE invoking pg_restore or modifying blobs
      let restoreCalled = false;
      await assert.rejects(
        () =>
          runRestore({
            databaseUrl: dbInfo.url,
            pool: handle.pool,
            blobDir,
            fromDir: backupDir,
            execPgRestore: async () => {
              restoreCalled = true;
            },
          }),
        /Refusing to restore backup[\s\S]*9999[\s\S]*Downgrading is not supported/i,
      );
      assert.equal(restoreCalled, false, 'pg_restore must not be invoked when refusing a downgrade');

      // Sentinel DB row and blob remain intact
      const wsCheck = await handle.pool.query<{ name: string }>('SELECT name FROM workspaces WHERE id = $1', [
        sentinelWsId,
      ]);
      assert.equal(wsCheck.rows[0]?.name, 'Sentinel Preserved Workspace');
      assert.equal(await readFile(sentinelBlobPath, 'utf8'), 'must-remain-intact');

      // 2. checkMigrations and runMigrations refuse when DB has an unknown newer migration
      await handle.pool.query(
        `INSERT INTO schema_migrations (version, name, checksum) VALUES ('9999', 'future_feature', $1)`,
        ['f'.repeat(64)],
      );
      const status = await checkMigrations(handle.pool);
      assert.deepEqual(status.unknown, ['9999']);

      await assert.rejects(() => runMigrations(handle.pool), /9999[\s\S]*newer version/i);

      // Sentinel DB row is still intact
      const wsCheckAfter = await handle.pool.query<{ name: string }>('SELECT name FROM workspaces WHERE id = $1', [
        sentinelWsId,
      ]);
      assert.equal(wsCheckAfter.rows[0]?.name, 'Sentinel Preserved Workspace');
    } finally {
      await handle.close().catch(() => undefined);
    }
  });

  it('upgrades in-place from an earlier migration set (0005 -> 0008), passes verify, and serves fixture entities', async () => {
    const mig0005Dir = await createMigrationsPrefixDir(tempRoot, '0005');
    const dbInfo = await createFreshDatabase('inplace_upgrade');
    const handle = dbInfo.handle;
    const blobDir = join(tempRoot, 'blobs-inplace-upgrade');
    await mkdir(blobDir, { recursive: true });

    let server: ServerInstance | undefined;
    try {
      await runMigrations(handle.pool, mig0005Dir);

      const ada = await createLocalUser(handle.db, {
        email: 'ada.inplace@example.test',
        name: 'Ada Inplace',
        password: PASSWORD,
        role: 'admin',
      });
      const wsId = randomUUID();
      const projectId = randomUUID();
      const scopeId = randomUUID();
      const laneId = randomUUID();
      const documentId = randomUUID();
      const revisionId = randomUUID();
      const pageId = randomUUID();
      const pdfBytes = blankPdf([{ width: 595, height: 842 }]);
      const pdfSha = sha256Hex(pdfBytes);
      const storageKey = `projects/${projectId}/${pdfSha}`;
      await mkdir(dirname(join(blobDir, storageKey)), { recursive: true });
      await writeFile(join(blobDir, storageKey), pdfBytes);

      await handle.pool.query('INSERT INTO workspaces (id, name) VALUES ($1, $2)', [wsId, 'Northbridge Inplace']);
      await handle.pool.query('INSERT INTO projects (id, workspace_id, name) VALUES ($1, $2, $3)', [
        projectId,
        wsId,
        'Station Canopy',
      ]);
      await handle.pool.query(
        `INSERT INTO project_members (project_id, user_id, role, state) VALUES ($1, $2, 'project_admin', 'active')`,
        [projectId, ada.id],
      );
      await handle.pool.query(`INSERT INTO scopes (id, project_id, kind, name) VALUES ($1, $2, 'review', 'Review 1')`, [
        scopeId,
        projectId,
      ]);
      await handle.pool.query(`INSERT INTO lanes (id, project_id, scope_id, name) VALUES ($1, $2, $3, 'Team')`, [
        laneId,
        projectId,
        scopeId,
      ]);
      await handle.pool.query(`INSERT INTO lane_members (lane_id, subject_kind, subject_id) VALUES ($1, 'user', $2)`, [
        laneId,
        ada.id,
      ]);
      await handle.pool.query(
        `INSERT INTO assets (project_id, sha256, size_bytes, media_type, storage_key) VALUES ($1, $2, $3, 'application/pdf', $4)`,
        [projectId, pdfSha, pdfBytes.length, storageKey],
      );
      await handle.pool.query(
        `INSERT INTO documents (id, project_id, number, title) VALUES ($1, $2, 'C-201', 'Canopy Steelwork')`,
        [documentId, projectId],
      );
      await handle.pool.query(
        `INSERT INTO revisions (id, document_id, label, file_sha256, file_size, page_count, processing_status, issued_by)
         VALUES ($1, $2, 'A', $3, $4, 1, 'ready', $5)`,
        [revisionId, documentId, pdfSha, pdfBytes.length, ada.id],
      );
      await handle.pool.query(
        `INSERT INTO pages (id, revision_id, position, width, height, rotation) VALUES ($1, $2, 0, 595, 842, 0)`,
        [pageId, revisionId],
      );

      // Upgrade in-place from 0005 to 0015
      const res = await runMigrations(handle.pool);
      assert.deepEqual(res.appliedNow, [
        '0006_access_checks_once_per_query.sql',
        '0007_desktop_auth.sql',
        '0008_auth_hardening.sql',
        '0009_release_batches.sql',
        '0010_notifications.sql',
        '0011_revision_sheet_matches.sql',
        '0012_derived_revisions.sql',
        '0013_project_admin_notification.sql',
        '0014_review_sessions.sql',
        '0015_project_notifications.sql',
        '0016_open_edit_any.sql', '0017_only_author_may_edit.sql',
      ]);
      await ensureReaderRole(handle.pool);

      const verified = await runVerify({ pool: handle.pool, blobDir });
      assert.equal(verified.ok, true, verified.errors.join('; '));
      assert.equal(verified.assetsChecked, 1);

      // Verify current server reads back fixture cleanly
      server = startApp(handle, dbInfo.url, blobDir);
      const baseUrl = await server.app.listen({ host: '127.0.0.1', port: 0 });
      const cookie = await loginAs(baseUrl, ada.email, PASSWORD);

      const projRes = await apiFetch(baseUrl, cookie, `/api/projects/${projectId}`);
      assert.equal(projRes.status, 200);
      assert.equal(((await projRes.json()) as { project: { name: string } }).project.name, 'Station Canopy');

      const docsRes = await apiFetch(baseUrl, cookie, `/api/projects/${projectId}/documents`);
      assert.equal(docsRes.status, 200);
      const docsJson = (await docsRes.json()) as { documents: { number: string }[] };
      assert.equal(docsJson.documents[0]?.number, 'C-201');
    } finally {
      await server?.app.close().catch(() => undefined);
      await handle.close().catch(() => undefined);
    }
  });
});
