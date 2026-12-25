// What the server does at startup about work a stop interrupted. Everything here is fictional.
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { after, before, beforeEach, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { collectBlobFiles } from './admin.ts';
import { buildServer, type ServerInstance } from './app.ts';
import { createLocalUser } from './auth.ts';
import { LocalDiskBlobStore } from './blobStore.ts';
import { loadConfig } from './config.ts';
import { createDb, createPool, type DbHandle } from './db.ts';
import { startServer } from './index.ts';
import { runMigrations } from './migrate.ts';
import { acquireRecoveryLock, PdfAttemptLog, recoverInterruptedWork } from './recovery.ts';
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
    // Closed by hand: these stand for processes that died, not ones stopped with `app.close()`.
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
      await recoverInterruptedWork({ db: dbHandle.db, blobStore: store, jobRunner: server.jobRunner, blobDir });
      assert.equal(store.reads, 0);
      assert.equal((await revision(revisionId)).processing_status, 'pending');
    } finally {
      await cleanUp();
    }
  });

  const HOUR_MS = 60 * 60_000;
  const attemptsPath = () => `${blobDir}.pdf-attempts.json`;
  const fallbackPath = () => join(blobDir, '.pdf-attempts.json');
  const writeAttempts = (path: string, entries: Record<string, { count: number; at: number }>) =>
    writeFileSync(path, JSON.stringify(entries));
  const readAttempts = (path: string) =>
    JSON.parse(readFileSync(path, 'utf8')) as Record<string, { count: number; at: number }>;
  /** A folder where the new copy would be written, so that the file can no longer be replaced. */
  const block = (path: string) => mkdirSync(`${path}.tmp`, { recursive: true });

  /**
   * A start whose reads never answer, on a server that is never closed, as one whose process died:
   * a deliberate stop would take the attempt back.
   */
  async function recoverAndStick(): Promise<StoppingBlobStore> {
    const store = new StoppingBlobStore(blobDir);
    const { server } = await doomedServer(store);
    const recovered = await recoverInterruptedWork({ db: dbHandle.db, blobStore: store, jobRunner: server.jobRunner, blobDir });
    await recovered.queueRevisions();
    return store;
  }

  /** A revision committed and never read, on a server that has since stopped. */
  async function unread(number = 'S-200'): Promise<string> {
    const { base } = await doomedServer();
    return complete(base, await sendUpload(base, number));
  }

  async function freePort(): Promise<number> {
    const server = createServer();
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const { port } = server.address() as { port: number };
    await new Promise((done) => server.close(done));
    return port;
  }

  const accepts = (port: number) =>
    new Promise<boolean>((done) => {
      const socket = connect(port, '127.0.0.1');
      socket.once('connect', () => done((socket.destroy(), true)));
      socket.once('error', () => done(false));
    });

  /** Makes every update of one row fail, as a damaged row would, while `run` runs. */
  async function refusingUpdates(rows: { table: 'document_uploads' | 'revisions'; id: string }[], run: () => Promise<void>) {
    await dbHandle.pool.query(
      `CREATE OR REPLACE FUNCTION rc_refuse() RETURNS trigger LANGUAGE plpgsql AS
       $$ BEGIN IF OLD.id::text = TG_ARGV[0] THEN RAISE EXCEPTION 'refused'; END IF; RETURN NEW; END $$`,
    );
    for (const [i, { table, id }] of rows.entries()) {
      await dbHandle.pool.query(
        `CREATE TRIGGER rc_refuse_${i} BEFORE UPDATE ON ${table} FOR EACH ROW EXECUTE FUNCTION rc_refuse('${id}')`,
      );
    }
    try {
      await run();
    } finally {
      for (const [i, { table }] of rows.entries()) await dbHandle.pool.query(`DROP TRIGGER rc_refuse_${i} ON ${table}`);
    }
  }

  it('leaves everything for the next start when BLOB_DIR is missing', async () => {
    try {
      const { base } = await doomedServer();
      const revisionId = await complete(base, await sendUpload(base, 'S-100'));
      const completing = await sendUpload(base, 'S-200');
      await setUpload(completing, 'completing');
      const old = await sendUpload(base, 'S-300', 20);
      await setUpload(old, 'uploading', 8);
      const counted = { count: 2, at: Date.now() };
      writeAttempts(attemptsPath(), { [revisionId]: counted });
      renameSync(blobDir, `${blobDir}-away`);

      running = await startServer(env);
      assert.equal((await revision(revisionId)).processing_status, 'pending');
      assert.equal((await upload(completing)).state, 'completing');
      assert.equal((await upload(old)).state, 'uploading');
      assert.deepEqual(readAttempts(attemptsPath()), { [revisionId]: counted });
      await running.stop();
      running = undefined;

      renameSync(`${blobDir}-away`, blobDir);
      running = await startServer(env);
      await assertRead(revisionId);
      assert.equal((await upload(completing)).state, 'uploading');
      assert.equal((await upload(old)).state, 'aborted');
    } finally {
      await cleanUp();
    }
  });

  it('leaves a revision and a completing upload whose files cannot be looked at', async () => {
    class Unreadable extends LocalDiskBlobStore {
      override async stat(): Promise<never> {
        throw Object.assign(new Error('access denied'), { code: 'EACCES' });
      }
      override async statUpload(): Promise<never> {
        throw Object.assign(new Error('access denied'), { code: 'EACCES' });
      }
    }
    try {
      const { base } = await doomedServer();
      const revisionId = await complete(base, await sendUpload(base, 'S-100'));
      const completing = await sendUpload(base, 'S-200');
      await setUpload(completing, 'completing');

      running = await startServer(env, { blobStore: new Unreadable(blobDir) });
      // Long enough for a queued job to have run.
      await sleep(500);
      assert.equal((await revision(revisionId)).processing_status, 'pending');
      assert.equal((await upload(completing)).state, 'completing');
    } finally {
      await cleanUp();
    }
  });

  it('leaves a revision whose file is there but cannot be read, and reads it once it can be', async () => {
    let tried = 0;
    class Locked extends LocalDiskBlobStore {
      override resolveLocalPath(): string {
        return null as unknown as string;
      }
      override async get(): Promise<never> {
        tried += 1;
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      }
    }
    try {
      const { base } = await doomedServer();
      const revisionId = await complete(base, await sendUpload(base, 'S-100'));
      // More starts than a PDF that stops the server is given.
      for (let start = 1; start <= 4; start++) {
        running = await startServer(env, { blobStore: new Locked(blobDir) });
        await until('the file to be tried', () => tried === start);
        // Waits for the job to finish.
        await running.stop();
        running = undefined;
        assert.equal((await revision(revisionId)).processing_status, 'processing');
      }
      running = await startServer(env);
      await assertRead(revisionId);
    } finally {
      await cleanUp();
    }
  });

  for (const [when, offset] of [['more than an hour ago', -2 * HOUR_MS], ['by a clock since moved back', 2 * HOUR_MS]] as const) {
    it(`counts from one again when the last attempt began ${when}`, async () => {
      try {
        const revisionId = await unread();
        writeAttempts(attemptsPath(), { [revisionId]: { count: 3, at: Date.now() + offset } });
        const store = await recoverAndStick();
        await until('the reading to start', () => store.reads === 1);
        const entry = readAttempts(attemptsPath())[revisionId]!;
        assert.equal(entry.count, 1);
        assert.ok(Math.abs(Date.now() - entry.at) < 60_000);
      } finally {
        await cleanUp();
      }
    });
  }

  it('says how to upload the file again when it gives up', async () => {
    try {
      const revisionId = await unread();
      writeAttempts(attemptsPath(), { [revisionId]: { count: 3, at: Date.now() } });
      running = await startServer(env);
      assert.match(
        (await revision(revisionId)).processing_error ?? '',
        /upload the file again to the same document under another revision label/,
      );
    } finally {
      await cleanUp();
    }
  });

  it('keeps counting when the file beside the folder can no longer be replaced', async () => {
    try {
      const revisionId = await unread();
      writeAttempts(attemptsPath(), { [revisionId]: { count: 2, at: Date.now() } });
      block(attemptsPath());
      const store = await recoverAndStick();
      await until('the reading to start', () => store.reads === 1);
      assert.equal(readAttempts(fallbackPath())[revisionId]!.count, 3);

      running = await startServer(env);
      assert.equal((await revision(revisionId)).processing_status, 'failed');
    } finally {
      await cleanUp();
    }
  });

  it('does not let an old higher count hide a newer one', () => {
    const dir = makeTempDir('rc-attempts-');
    try {
      const blobs = join(dir, 'blobs');
      mkdirSync(blobs);
      writeAttempts(`${blobs}.pdf-attempts.json`, { 'rev-1': { count: 3, at: Date.now() - 2 * HOUR_MS } });
      block(`${blobs}.pdf-attempts.json`);
      const log = new PdfAttemptLog(blobs);
      assert.equal(log.begin('rev-1'), true);
      assert.equal(log.begin('rev-1'), true);
      assert.equal(readAttempts(join(blobs, '.pdf-attempts.json'))['rev-1']!.count, 2);
    } finally {
      removeTempDir(dir);
    }
  });

  it('starts, but does not resume a PDF, when an attempt cannot be recorded anywhere', async () => {
    try {
      const revisionId = await unread();
      block(attemptsPath());
      block(fallbackPath());

      running = await startServer(env);
      // Jobs run one at a time in order, so the resumed one has had its turn once this one is read.
      await assertRead(await complete(running.address, await sendUpload(running.address, 'S-300')));
      // Claimed, not read: a later start takes it up.
      assert.equal((await revision(revisionId)).processing_status, 'processing');
    } finally {
      await cleanUp();
    }
  });

  it('starts with a corrupt count file', async () => {
    try {
      const revisionId = await unread();
      writeFileSync(attemptsPath(), '{"cut off');
      running = await startServer(env);
      await assertRead(revisionId);
    } finally {
      await cleanUp();
    }
  });

  it('starts when one row cannot be settled, aborted or given up on, and handles the others', async () => {
    try {
      const { base } = await doomedServer();
      const badRevision = await complete(base, await sendUpload(base, 'S-100'));
      const goodRevision = await complete(base, await sendUpload(base, 'S-110'));
      const badCompleting = await sendUpload(base, 'S-200');
      await setUpload(badCompleting, 'completing');
      const goodCompleting = await sendUpload(base, 'S-210');
      await setUpload(goodCompleting, 'completing');
      const badOld = await sendUpload(base, 'S-300', 20);
      await setUpload(badOld, 'uploading', 8);
      const goodOld = await sendUpload(base, 'S-310', 20);
      await setUpload(goodOld, 'uploading', 8);
      const counted = { count: 3, at: Date.now() };
      writeAttempts(attemptsPath(), { [badRevision]: counted, [goodRevision]: counted });

      await refusingUpdates(
        [
          { table: 'document_uploads', id: badCompleting },
          { table: 'document_uploads', id: badOld },
          { table: 'revisions', id: badRevision },
        ],
        async () => {
          running = await startServer(env);
          assert.equal((await upload(badCompleting)).state, 'completing');
          assert.equal((await upload(goodCompleting)).state, 'uploading');
          assert.equal((await upload(badOld)).state, 'uploading');
          assert.equal((await upload(goodOld)).state, 'aborted');
          assert.equal((await revision(badRevision)).processing_status, 'pending');
          assert.equal((await revision(goodRevision)).processing_status, 'failed');
          assert.deepEqual(readAttempts(attemptsPath())[badRevision], counted, 'kept for the next start');
        },
      );
    } finally {
      await cleanUp();
    }
  });

  it('does not abort an upload touched after it was selected', async () => {
    let touched = '';
    class Touching extends LocalDiskBlobStore {
      override async statUpload(project: string, uploadId: string) {
        if (uploadId === touched) await setUpload(uploadId, 'failed');
        return super.statUpload(project, uploadId);
      }
    }
    try {
      const { base } = await doomedServer();
      touched = await sendUpload(base, 'S-200', 20);
      await setUpload(touched, 'failed', 8);

      running = await startServer(env, { blobStore: new Touching(blobDir) });
      assert.equal((await upload(touched)).state, 'failed');
      assert.equal(existsSync(partPath(touched)), true);
    } finally {
      await cleanUp();
    }
  });

  it('settles what was left before it listens', async () => {
    const holder = await dbHandle.pool.connect();
    try {
      const { base } = await doomedServer();
      const uploadId = await sendUpload(base, 'S-200');
      await setUpload(uploadId, 'completing');
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM document_uploads WHERE id = $1 FOR UPDATE', [uploadId]);

      const port = await freePort();
      const starting = startServer({ ...env, PORT: String(port) });
      await until('settling to wait for the row', async () => {
        const { rows } = await dbHandle.pool.query('SELECT 1 FROM pg_locks WHERE NOT granted');
        return rows.length > 0;
      });
      assert.equal(await accepts(port), false);

      await holder.query('COMMIT');
      running = await starting;
      assert.equal(await accepts(port), true);
      assert.equal((await upload(uploadId)).state, 'uploading');
    } finally {
      holder.release();
      await cleanUp();
    }
  });

  it('listens while a PDF is still being read', async () => {
    let finishReading = () => {};
    const slowly = new Promise<void>((done) => (finishReading = done));
    class Slow extends LocalDiskBlobStore {
      override resolveLocalPath(): string {
        return null as unknown as string;
      }
      override async get(project: string, sha256: string) {
        await slowly;
        return super.get(project, sha256);
      }
    }
    try {
      const revisionId = await unread();
      running = await startServer(env, { blobStore: new Slow(blobDir) });
      assert.equal((await fetch(`${running.address}/healthz`)).status, 200);
      await until('the reading to start', async () => (await revision(revisionId)).processing_status === 'processing');
      finishReading();
      await assertRead(revisionId);
    } finally {
      finishReading();
      await cleanUp();
    }
  });

  it('leaves a live server alone when a second start fails on the same port', async () => {
    try {
      running = await startServer(env);
      const completing = await sendUpload(running.address, 'S-200');
      await setUpload(completing, 'completing');
      const old = await sendUpload(running.address, 'S-300', 20);
      await setUpload(old, 'uploading', 8);

      await assert.rejects(startServer({ ...env, PORT: new URL(running.address).port }), /EADDRINUSE/);
      assert.equal((await upload(completing)).state, 'completing');
      assert.equal((await upload(old)).state, 'uploading');
      assert.equal(existsSync(partPath(old)), true);
    } finally {
      await cleanUp();
    }
  });

  const lockHolders = async () =>
    (
      await dbHandle.pool.query<{ pid: number }>(
        `SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND granted
         AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
      )
    ).rows.map((row) => row.pid);

  it('holds its lock until it stops or fails to start', async () => {
    try {
      running = await startServer(env);
      assert.equal((await lockHolders()).length, 1);
      await running.stop();
      running = undefined;
      await until('the lock to be freed', async () => (await lockHolders()).length === 0);

      const taken = createServer();
      await new Promise<void>((done) => taken.listen(0, '127.0.0.1', done));
      const { port } = taken.address() as { port: number };
      await assert.rejects(startServer({ ...env, PORT: String(port) }), /EADDRINUSE/);
      await new Promise((done) => taken.close(done));
      await until('the lock to be freed', async () => (await lockHolders()).length === 0);
    } finally {
      await cleanUp();
    }
  });

  it('waits a moment for a server that is still stopping', async () => {
    let held: { release: () => Promise<void> } | null = null;
    try {
      const { base } = await doomedServer();
      const revisionId = await complete(base, await sendUpload(base, 'S-100'));
      held = await acquireRecoveryLock(env.DATABASE_URL!);
      assert.ok(held);
      const starting = startServer(env);
      await sleep(700);
      await held.release();
      running = await starting;
      await assertRead(revisionId);
    } finally {
      await held?.release();
      await cleanUp();
    }
  });

  it('stays up when the connection holding its lock is dropped', async () => {
    try {
      running = await startServer(env);
      const [pid] = await lockHolders();
      assert.ok(pid);
      await dbHandle.pool.query('SELECT pg_terminate_backend($1)', [pid]);
      await until('the lock to be taken again', async () => {
        const holders = await lockHolders();
        return holders.length === 1 && holders[0] !== pid;
      });
      assert.equal((await fetch(`${running.address}/readyz`)).status, 200);
    } finally {
      await cleanUp();
    }
  });

  it('writes no revision when the upload is no longer completing', async () => {
    class Overtaken extends LocalDiskBlobStore {
      override async finalizeUpload(project: string, uploadId: string, sha256: string, bytes: number) {
        const stat = await super.finalizeUpload(project, uploadId, sha256, bytes);
        await setUpload(uploadId, 'failed');
        return stat;
      }
    }
    try {
      running = await startServer(env, { blobStore: new Overtaken(blobDir) });
      const uploadId = await sendUpload(running.address, 'S-200');
      const done = await call(running.address, 'POST', `/${uploadId}/complete`);
      assert.equal(done.status, 409);
      assert.deepEqual(done.json, { error: 'upload_not_active', state: 'failed' });
      assert.equal((await upload(uploadId)).state, 'failed');
      for (const table of ['revisions', 'documents'] as const) {
        assert.deepEqual(await dbHandle.db.selectFrom(table).select('id').execute(), []);
      }
    } finally {
      await cleanUp();
    }
  });

  it('keeps the attempt file out of backups', async () => {
    try {
      mkdirSync(join(blobDir, 'projects', projectId), { recursive: true });
      writeFileSync(join(blobDir, 'projects', projectId, SHA), PDF);
      writeFileSync(fallbackPath(), '{}');
      writeFileSync(`${fallbackPath()}.tmp`, '{');
      assert.deepEqual(await collectBlobFiles(blobDir), [`projects/${projectId}/${SHA}`]);
    } finally {
      await cleanUp();
    }
  });

  it('stores a plain message, without a server path, when the file cannot be read', async () => {
    class Failing extends LocalDiskBlobStore {
      override resolveLocalPath(): string {
        return null as unknown as string;
      }
      override async get(): Promise<never> {
        throw Object.assign(new Error(`EACCES: permission denied, open '${blobDir}'`), { code: 'EACCES' });
      }
    }
    try {
      const { base } = await doomedServer(new Failing(blobDir));
      const revisionId = await complete(base, await sendUpload(base, 'S-100'));
      await until('the reading to fail', async () => (await revision(revisionId)).processing_status === 'failed');
      assert.equal((await revision(revisionId)).processing_error, 'The server could not read this file');
    } finally {
      await cleanUp();
    }
  });

  it('keeps the reason a PDF could not be read', async () => {
    class Garbled extends LocalDiskBlobStore {
      override resolveLocalPath(): string {
        return null as unknown as string;
      }
      override async get() {
        return Readable.from([Buffer.from('not a drawing')]);
      }
    }
    try {
      const revisionId = await unread();
      running = await startServer(env, { blobStore: new Garbled(blobDir) });
      await until('the reading to fail', async () => (await revision(revisionId)).processing_status === 'failed');
      assert.match((await revision(revisionId)).processing_error ?? '', /^PDFium failed to open document/);
    } finally {
      await cleanUp();
    }
  });

  it('reads a PDF after its process was killed while reading it', { timeout: 60_000 }, async () => {
    const source = (name: string) => new URL(name, import.meta.url).href;
    // The server, with a blob store whose reads never answer.
    const stuck = `
      import { startServer } from '${source('./index.ts')}';
      import { LocalDiskBlobStore } from '${source('./blobStore.ts')}';
      class Stuck extends LocalDiskBlobStore {
        resolveLocalPath() { return null; }
        get() { process.stdout.write('reading\\n'); return new Promise(() => {}); }
      }
      const { address } = await startServer(process.env, { blobStore: new Stuck(process.env.BLOB_DIR) });
      process.stdout.write('listening ' + address + '\\n');
    `;
    const children: ChildProcess[] = [];
    function run(args: string[]) {
      const child = spawn(process.execPath, ['--experimental-strip-types', ...args], {
        env: { ...process.env, ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      children.push(child);
      const output = { text: '' };
      for (const stream of [child.stdout!, child.stderr!]) stream.on('data', (chunk) => (output.text += String(chunk)));
      return { child, output };
    }
    const exited = (child: ChildProcess) =>
      child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : new Promise((done) => child.once('exit', done));
    async function seen(what: string, child: ChildProcess, output: { text: string }, done: () => Promise<boolean> | boolean) {
      const deadline = Date.now() + 25_000;
      while (!(await done())) {
        if (child.exitCode !== null || Date.now() > deadline) throw new Error(`No ${what}. The server said:\n${output.text}`);
        await sleep(20);
      }
    }
    try {
      const first = run(['--input-type=module', '-e', stuck]);
      await seen('address', first.child, first.output, () => /listening \S+\n/.test(first.output.text));
      const base = /listening (\S+)/.exec(first.output.text)![1]!;
      const revisionId = await complete(base, await sendUpload(base, 'S-200'));
      await seen('reading', first.child, first.output, () => first.output.text.includes('reading'));
      first.child.kill('SIGKILL');
      await exited(first.child);
      assert.equal((await revision(revisionId)).processing_status, 'processing');
      assert.equal(readAttempts(attemptsPath())[revisionId]!.count, 1);

      const second = run([fileURLToPath(source('./index.ts'))]);
      await seen('ready revision', second.child, second.output, async () => (await revision(revisionId)).processing_status === 'ready');
      await assertRead(revisionId);
    } finally {
      for (const child of children) {
        child.kill('SIGKILL');
        await exited(child);
      }
      await cleanUp();
    }
  });
});
