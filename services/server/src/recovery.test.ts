// What the server does at startup about work a stop interrupted. Everything here is fictional.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { after, before, beforeEach, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import { buildServer, type ServerInstance } from './app.ts';
import { createLocalUser } from './auth.ts';
import { LocalDiskBlobStore } from './blobStore.ts';
import { loadConfig } from './config.ts';
import { createDb, createPool, type DbHandle } from './db.ts';
import { startServer } from './index.ts';
import { runMigrations } from './migrate.ts';
import { blankPdf } from './testSupport.ts';
import { makeTempDir, removeTempDir } from '../../../scripts/lib/safe-node.mjs';

const DATABASE_URL = process.env.DATABASE_URL?.trim();
if (!DATABASE_URL && process.env.REQUIRE_POSTGRES_TESTS === '1') {
  throw new Error('REQUIRE_POSTGRES_TESTS=1 is set but DATABASE_URL is not configured');
}

const SIZES = [
  { width: 612, height: 792 },
  { width: 842, height: 595 },
];
const SUGGESTIONS = [
  { pageIndex: 0, sheetNumber: 'S-201', title: 'Deck Plan' },
  { pageIndex: 1, sheetNumber: 'S-202', title: 'Pier Elevation' },
];
const PDF = blankPdf(SIZES);
const SHA = createHash('sha256').update(PDF).digest('hex');
const DAY_MS = 24 * 60 * 60 * 1000;

/** A blob store whose reads never answer: the process "stops" while it is reading a PDF. */
class StoppingBlobStore extends LocalDiskBlobStore {
  reads = 0;
  override resolveLocalPath(): string {
    return null as unknown as string;
  }
  override get(): Promise<Readable | null> {
    this.reads += 1;
    return new Promise(() => {});
  }
}

async function until(what: string, done: () => Promise<boolean> | boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await sleep(20);
  }
}

describe('recovery after an interrupted stop (Postgres 17)', { skip: !DATABASE_URL ? 'DATABASE_URL is not set' : false }, () => {
  const dbName = `rc_recovery_${randomBytes(4).toString('hex')}`;
  const projectId = 'prj-harbour-01';
  let adminPool: pg.Pool;
  let dbHandle: DbHandle;
  let env: NodeJS.ProcessEnv;
  let root: string;
  let blobDir: string;
  let running: { stop: () => Promise<void>; address: string } | undefined;
  const abandoned: ServerInstance[] = [];

  before(async () => {
    adminPool = createPool(DATABASE_URL!);
    await adminPool.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(DATABASE_URL!);
    url.pathname = `/${dbName}`;
    dbHandle = createDb(url.toString());
    await runMigrations(dbHandle.pool);
    env = { DATABASE_URL: url.toString(), HOST: '127.0.0.1', PORT: '0', LOG_LEVEL: 'silent', COOKIE_SECURE: 'false', LOGIN_RATE_LIMIT_MAX: '1000' };
  });

  after(async () => {
    // Not `app.close()`, which would wait for reads that never finish.
    for (const server of abandoned) {
      await server.ws.close();
      server.app.server.closeAllConnections();
      server.app.server.close();
    }
    await dbHandle?.close();
    if (adminPool) {
      await adminPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await adminPool.end();
    }
  });

  let cookie: string;

  beforeEach(async () => {
    await dbHandle.pool.query(
      'TRUNCATE document_uploads, pages, sheets, revisions, documents, assets, project_members, projects, workspaces, sessions, users CASCADE',
    );
    root = makeTempDir('rc-recovery-');
    blobDir = join(root, 'blobs');
    env.BLOB_DIR = blobDir;
    const user = await createLocalUser(dbHandle.db, {
      email: 'reviewer@harbour.example',
      name: 'Morgan Rivera',
      password: 'fictional-password-42',
      role: 'user',
    });
    await dbHandle.db.insertInto('workspaces').values({ id: 'ws-harbour', name: 'Harbour Works' }).execute();
    await dbHandle.db.insertInto('projects').values({ id: projectId, workspace_id: 'ws-harbour', name: 'Harbour Bridge', number: 'HB-01' }).execute();
    await dbHandle.db.insertInto('project_members').values({ project_id: projectId, user_id: user.id, party_id: null, state: 'active' }).execute();
    cookie = '';
  });

  async function cleanUp(): Promise<void> {
    await running?.stop();
    running = undefined;
    removeTempDir(root);
  }

  /** A server that stands for one whose process is about to stop: it is never closed. */
  async function doomedServer(blobStore?: LocalDiskBlobStore): Promise<{ server: ServerInstance; base: string }> {
    const config = loadConfig({ ...env, AUTO_MIGRATE: 'false' });
    const server = buildServer({
      config,
      db: dbHandle.db,
      pool: dbHandle.pool,
      blobStore,
      // Without a blob store that stops, the job is lost instead, as one still queued is.
      jobRunner: blobStore ? undefined : { register() {}, enqueue: async () => 'lost', drain: async () => {}, close: async () => {} },
    });
    abandoned.push(server);
    const base = await server.app.listen({ host: '127.0.0.1', port: 0 });
    return { server, base };
  }

  async function call(base: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    if (!cookie) {
      const login = await fetch(`${base}/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: base },
        body: JSON.stringify({ email: 'reviewer@harbour.example', password: 'fictional-password-42' }),
      });
      cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;
    }
    const raw = Buffer.isBuffer(body);
    const res = await fetch(`${base}/api/projects/${projectId}/uploads${path}`, {
      method,
      headers: {
        cookie,
        origin: base,
        ...(body === undefined ? {} : { 'content-type': raw ? 'application/octet-stream' : 'application/json' }),
        ...headers,
      },
      body: body === undefined ? undefined : raw ? new Uint8Array(body) : JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  }

  /** Starts an upload and sends its first `bytes` bytes. */
  async function sendUpload(base: string, number: string, bytes = PDF.byteLength): Promise<string> {
    const created = await call(base, 'POST', '', {
      filename: `${number}.pdf`,
      totalBytes: PDF.byteLength,
      expectedSha256: SHA,
      documentNumber: number,
      revisionLabel: 'A',
      sheetSuggestions: SUGGESTIONS,
    });
    assert.equal(created.status, 201);
    const uploadId = created.json.uploadId as string;
    if (bytes > 0) {
      const sent = await call(base, 'PUT', `/${uploadId}/chunks`, PDF.subarray(0, bytes), { 'x-upload-offset': '0' });
      assert.equal(sent.status, 200);
    }
    return uploadId;
  }

  async function complete(base: string, uploadId: string): Promise<string> {
    const done = await call(base, 'POST', `/${uploadId}/complete`);
    assert.equal(done.status, 201);
    return done.json.revisionId as string;
  }

  const revision = (id: string) =>
    dbHandle.db.selectFrom('revisions').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
  const upload = (id: string) =>
    dbHandle.db.selectFrom('document_uploads').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
  const partPath = (uploadId: string) => join(blobDir, 'uploads', projectId, `${uploadId}.part`);
  const setUpload = (id: string, state: 'uploading' | 'completing' | 'failed', ageDays = 0) =>
    dbHandle.db
      .updateTable('document_uploads')
      .set({ state, updated_at: new Date(Date.now() - ageDays * DAY_MS) })
      .where('id', '=', id)
      .execute();

  async function assertRead(revisionId: string): Promise<void> {
    await until('the PDF to be read', async () => !['pending', 'processing'].includes((await revision(revisionId)).processing_status));
    const rev = await revision(revisionId);
    assert.equal(rev.processing_status, 'ready', rev.processing_error ?? undefined);
    assert.equal(rev.page_count, 2);
    const pages = await dbHandle.db
      .selectFrom('pages')
      .innerJoin('sheets', 'sheets.id', 'pages.sheet_id')
      .select(['pages.width', 'pages.height', 'sheets.sheet_number', 'sheets.title'])
      .where('pages.revision_id', '=', revisionId)
      .orderBy('pages.position')
      .execute();
    assert.deepEqual(
      pages,
      SIZES.map((size, i) => ({ ...size, sheet_number: SUGGESTIONS[i]!.sheetNumber, title: SUGGESTIONS[i]!.title })),
    );
  }

  it('reads a revision that was committed but never queued', async () => {
    try {
      const { base } = await doomedServer();
      const revisionId = await complete(base, await sendUpload(base, 'S-200'));
      assert.equal((await revision(revisionId)).processing_status, 'pending');

      running = await startServer(env);
      await assertRead(revisionId);
    } finally {
      await cleanUp();
    }
  });

  it('reads a revision whose reading was cut off, and only once when started twice', async () => {
    try {
      const store = new StoppingBlobStore(blobDir);
      const { base } = await doomedServer(store);
      const revisionId = await complete(base, await sendUpload(base, 'S-200'));
      await until('the reading to start', () => store.reads === 1);
      assert.equal((await revision(revisionId)).processing_status, 'processing');

      running = await startServer(env);
      await assertRead(revisionId);
      await running.stop();
      running = await startServer(env);
      await assertRead(revisionId);
    } finally {
      await cleanUp();
    }
  });

  /** Stops the server `times` times while it is reading one revision's PDF. */
  async function crashWhileReading(times: number): Promise<string> {
    const store = new StoppingBlobStore(blobDir);
    const { base } = await doomedServer(store);
    const revisionId = await complete(base, await sendUpload(base, 'S-200'));
    await until('the reading to start', () => store.reads === 1);
    for (let i = 1; i < times; i++) {
      const next = new StoppingBlobStore(blobDir);
      const { server } = await doomedServer(next);
      const { recoverInterruptedWork } = await import('./recovery.ts');
      const recovered = await recoverInterruptedWork({ db: dbHandle.db, blobStore: next, jobRunner: server.jobRunner, blobDir });
      await recovered.queueRevisions();
      await until('the reading to start again', () => next.reads === 1);
    }
    return revisionId;
  }

  it('reads a PDF on the third attempt after two stops', async () => {
    try {
      const revisionId = await crashWhileReading(2);
      running = await startServer(env);
      await assertRead(revisionId);
    } finally {
      await cleanUp();
    }
  });

  it('gives up on a PDF after three attempts stopped the server, and still reads the others', async () => {
    try {
      const revisionId = await crashWhileReading(3);
      const { base } = await doomedServer();
      const other = await complete(base, await sendUpload(base, 'S-300'));

      running = await startServer(env);
      await assertRead(other);
      const rev = await revision(revisionId);
      assert.equal(rev.processing_status, 'failed');
      assert.match(rev.processing_error ?? '', /stopped 3 times/);
      assert.equal(existsSync(`${blobDir}.pdf-attempts.json`), false, 'nothing is left to remember');
      assert.equal(existsSync(join(blobDir, 'projects', projectId, SHA)), true, 'the file is kept');
    } finally {
      await cleanUp();
    }
  });

  it('gives back an upload stopped between claiming it and moving its complete file', async () => {
    try {
      const { base } = await doomedServer();
      const uploadId = await sendUpload(base, 'S-200');
      await setUpload(uploadId, 'completing', 10);

      running = await startServer(env);
      const row = await upload(uploadId);
      assert.equal(row.state, 'uploading');
      assert.equal(Number(row.received_bytes), PDF.byteLength);
      assert.equal(existsSync(partPath(uploadId)), true);
      // The client's retry goes through, on the server that recovered it.
      await assertRead(await complete(running.address, uploadId));

      await running.stop();
      running = await startServer(env);
      assert.equal((await upload(uploadId)).state, 'completed');
    } finally {
      await cleanUp();
    }
  });

  it('fails an upload stopped in completing whose staged file is short or gone', async () => {
    try {
      const { server, base } = await doomedServer();
      const short = await sendUpload(base, 'S-200', PDF.byteLength - 10);
      await setUpload(short, 'completing');
      // Stopped after the file was moved into place and before the revision was written.
      const moved = await sendUpload(base, 'S-300');
      await server.blobStore.finalizeUpload(projectId, moved, SHA, PDF.byteLength);
      await setUpload(moved, 'completing');

      for (let start = 0; start < 2; start++) {
        running = await startServer(env);
        assert.equal((await upload(short)).state, 'failed');
        assert.equal((await upload(moved)).state, 'failed');
        await running.stop();
        running = undefined;
      }
      assert.equal(existsSync(join(blobDir, 'projects', projectId, SHA)), true, 'a blob is never deleted');
    } finally {
      await cleanUp();
    }
  });

  it('clears the staged files of uploads untouched for seven days, and of no others', async () => {
    try {
      const { base } = await doomedServer();
      const done = await sendUpload(base, 'S-100');
      const doneRevision = await complete(base, done);
      await dbHandle.db.updateTable('document_uploads').set({ updated_at: new Date(Date.now() - 30 * DAY_MS) }).where('id', '=', done).execute();
      const old = await sendUpload(base, 'S-200', 20);
      await setUpload(old, 'uploading', 8);
      const oldFailed = await sendUpload(base, 'S-300', 20);
      await setUpload(oldFailed, 'failed', 8);
      const recent = await sendUpload(base, 'S-400', 20);
      await setUpload(recent, 'uploading', 6);

      for (let start = 0; start < 2; start++) {
        running = await startServer(env);
        await assertRead(doneRevision);
        for (const id of [old, oldFailed]) {
          assert.equal((await upload(id)).state, 'aborted');
          assert.equal(existsSync(partPath(id)), false);
        }
        assert.equal((await upload(recent)).state, 'uploading');
        assert.equal(existsSync(partPath(recent)), true);
        assert.equal((await upload(done)).state, 'completed');
        await running.stop();
        running = undefined;
      }
    } finally {
      await cleanUp();
    }
  });

  it('listens without waiting for the PDFs it has to read', async () => {
    try {
      const { server, base } = await doomedServer();
      const revisionId = await complete(base, await sendUpload(base, 'S-200'));
      const store = new StoppingBlobStore(blobDir);
      const { recoverInterruptedWork } = await import('./recovery.ts');
      await recoverInterruptedWork({ db: dbHandle.db, blobStore: store, jobRunner: server.jobRunner, blobDir });
      assert.equal(store.reads, 0);
      assert.equal((await revision(revisionId)).processing_status, 'pending');
    } finally {
      await cleanUp();
    }
  });
});
