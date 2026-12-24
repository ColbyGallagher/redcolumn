// What a deliberate stop does to work under way and waiting. Everything here is fictional.
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { after, before, beforeEach, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { WebSocket } from 'ws';
import { buildServer, type ServerInstance } from './app.ts';
import { createLocalUser } from './auth.ts';
import { LocalDiskBlobStore } from './blobStore.ts';
import { loadConfig } from './config.ts';
import { createDb, createPool, type DbHandle } from './db.ts';
import { startServer } from './index.ts';
import { runMigrations } from './migrate.ts';
import { InProcessJobRunner } from './pdfJob.ts';
import { RELEASE_BATCH_JOB } from './releaseStore.ts';
import { blankPdf } from './testSupport.ts';
import { makeTempDir, removeTempDir } from '../../../scripts/lib/safe-node.mjs';

const DATABASE_URL = process.env.DATABASE_URL?.trim();
if (!DATABASE_URL && process.env.REQUIRE_POSTGRES_TESTS === '1') {
  throw new Error('REQUIRE_POSTGRES_TESTS=1 is set but DATABASE_URL is not configured');
}

const PDF = blankPdf([{ width: 612, height: 792 }]);
const SHA = createHash('sha256').update(PDF).digest('hex');
const DAY_MS = 24 * 60 * 60 * 1000;

/** A blob store whose reads never answer. */
class Stuck extends LocalDiskBlobStore {
  reads = 0;
  override resolveLocalPath(): string {
    return null as unknown as string;
  }
  override get(): Promise<Readable | null> {
    this.reads += 1;
    return new Promise(() => {});
  }
}

async function until(what: string, done: () => Promise<boolean> | boolean, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await sleep(20);
  }
}

/** Fails, rather than hanging the run, when a stop does not come back. */
async function promptly(what: string, stopping: Promise<unknown>): Promise<void> {
  let done = false;
  const settled = stopping.then(() => (done = true));
  await Promise.race([settled, sleep(5_000, undefined, { ref: false })]);
  assert.ok(done, `${what} did not finish within 5 seconds`);
}

describe('InProcessJobRunner when the server stops', () => {
  it('drops waiting jobs that are kept elsewhere, and finishes the others', async () => {
    const runner = new InProcessJobRunner();
    const ran: string[] = [];
    let finish = () => {};
    runner.register<string>(
      'kept',
      async (name, stop) => {
        ran.push(name);
        await new Promise<void>((done) => stop!.addEventListener('abort', () => done()));
      },
      { resumable: true },
    );
    runner.register<string>('only-here', async (name) => {
      ran.push(name);
      await new Promise<void>((done) => (finish = done));
    });
    await runner.enqueue('kept', 'first');
    await runner.enqueue('kept', 'second');
    await runner.enqueue('only-here', 'batch');
    await until('the first job', () => ran.length === 1);

    runner.stop();
    // A request still being answered may add work while the server stops.
    await runner.enqueue('kept', 'late');
    await runner.enqueue('only-here', 'late batch');
    const closed = runner.close();
    await until('the waiting batch', () => ran.length === 2);
    finish();
    await until('the late batch', () => ran.length === 3);
    finish();
    await promptly('close', closed);
    assert.deepEqual(ran, ['first', 'batch', 'late batch']);
    await assert.rejects(runner.enqueue('only-here', 'too late'), /closed/);
  });
});

describe('a deliberate stop (Postgres 17)', { skip: !DATABASE_URL ? 'DATABASE_URL is not set' : false }, () => {
  const dbName = `rc_stop_${randomBytes(4).toString('hex')}`;
  const projectId = 'prj-harbour-01';
  let adminPool: pg.Pool;
  let dbHandle: DbHandle;
  let env: NodeJS.ProcessEnv;
  let root: string;
  let blobDir: string;
  let userId: string;
  let cookie = '';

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
    await dbHandle?.close();
    if (adminPool) {
      await adminPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await adminPool.end();
    }
  });

  beforeEach(async () => {
    await dbHandle.pool.query(
      'TRUNCATE document_uploads, pages, sheets, revisions, documents, assets, project_members, projects, workspaces, sessions, users CASCADE',
    );
    root = makeTempDir('rc-stop-');
    blobDir = join(root, 'blobs');
    env.BLOB_DIR = blobDir;
    const user = await createLocalUser(dbHandle.db, {
      email: 'reviewer@harbour.example',
      name: 'Morgan Rivera',
      password: 'fictional-password-42',
      role: 'user',
    });
    userId = user.id;
    await dbHandle.db.insertInto('workspaces').values({ id: 'ws-harbour', name: 'Harbour Works' }).execute();
    await dbHandle.db.insertInto('projects').values({ id: projectId, workspace_id: 'ws-harbour', name: 'Harbour Bridge', number: 'HB-01' }).execute();
    await dbHandle.db.insertInto('project_members').values({ project_id: projectId, user_id: user.id, party_id: null, state: 'active' }).execute();
    cookie = '';
  });

  async function signIn(base: string): Promise<string> {
    if (!cookie) {
      const login = await fetch(`${base}/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: base },
        body: JSON.stringify({ email: 'reviewer@harbour.example', password: 'fictional-password-42' }),
      });
      cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;
    }
    return cookie;
  }

  /** Uploads the drawing and returns its revision. */
  async function upload(base: string, number: string): Promise<string> {
    const headers = { cookie: await signIn(base), origin: base };
    const uploads = `${base}/api/projects/${projectId}/uploads`;
    const created = await fetch(uploads, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ filename: `${number}.pdf`, totalBytes: PDF.byteLength, expectedSha256: SHA, documentNumber: number, revisionLabel: 'A' }),
    });
    const { uploadId } = (await created.json()) as { uploadId: string };
    await fetch(`${uploads}/${uploadId}/chunks`, {
      method: 'PUT',
      headers: { ...headers, 'content-type': 'application/octet-stream', 'x-upload-offset': '0' },
      body: new Uint8Array(PDF),
    });
    const done = await fetch(`${uploads}/${uploadId}/complete`, { method: 'POST', headers });
    assert.equal(done.status, 201);
    return ((await done.json()) as { revisionId: string }).revisionId;
  }

  const revision = (id: string) =>
    dbHandle.db.selectFrom('revisions').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
  const ready = (id: string) => until('the PDF to be read', async () => (await revision(id)).processing_status === 'ready');

  const attemptsPath = () => `${blobDir}.pdf-attempts.json`;
  type Attempts = Record<string, { count: number; at: number }>;
  const attempts = (): Attempts => {
    try {
      return JSON.parse(readFileSync(attemptsPath(), 'utf8')) as Attempts;
    } catch {
      return {};
    }
  };

  async function start(store?: LocalDiskBlobStore, hungAfterMs?: number) {
    return startServer(env, { blobStore: store, pdfReading: { hungAfterMs } });
  }

  async function uploadToStuckServer(): Promise<{ ids: string[]; stop: () => Promise<void> }> {
    const store = new Stuck(blobDir);
    const server = await start(store);
    const ids = [await upload(server.address, 'S-200'), await upload(server.address, 'S-300')];
    await until('the reading to start', () => store.reads === 1);
    return { ids, stop: server.stop };
  }

  it('does not wait for the PDF being read or take the next, and reads both at the next start', async () => {
    let server: Awaited<ReturnType<typeof start>> | undefined;
    try {
      const { ids, stop } = await uploadToStuckServer();
      await promptly('the stop', stop());
      assert.equal((await revision(ids[0]!)).processing_status, 'processing');
      assert.equal((await revision(ids[1]!)).processing_status, 'pending');
      assert.deepEqual(attempts(), {}, 'a deliberate stop is not an attempt');

      server = await start();
      for (const id of ids) await ready(id);
    } finally {
      await server?.stop();
      removeTempDir(root);
    }
  });

  it('keeps the count of earlier crashes, neither adding to it nor forgetting it', async () => {
    try {
      const store = new Stuck(blobDir);
      const first = await start(store);
      const id = await upload(first.address, 'S-200');
      await until('the reading to start', () => store.reads === 1);
      await promptly('the stop', first.stop());

      const before = { count: 2, at: Date.now() - 1000 };
      writeFileSync(attemptsPath(), JSON.stringify({ [id]: before }));
      const again = new Stuck(blobDir);
      const second = await start(again);
      await until('the reading to start', () => again.reads === 1);
      assert.equal(attempts()[id]!.count, 3, 'counted while it is being read, in case of a crash');
      await promptly('the stop', second.stop());
      assert.deepEqual(attempts()[id], before);
    } finally {
      removeTempDir(root);
    }
  });

  it('gives up on a PDF that was stopped after hanging three times, however far apart', async () => {
    let server: Awaited<ReturnType<typeof start>> | undefined;
    try {
      let id = '';
      for (let day = 0; day < 3; day++) {
        const store = new Stuck(blobDir);
        // Any read counts as hung.
        const running = await start(store, 0);
        id ||= await upload(running.address, 'S-200');
        await until('the reading to start', () => store.reads === 1);
        await promptly('the stop', running.stop());
        const entry = attempts()[id]!;
        assert.equal(entry.count, day + 1);
        // As if the next start were the following day.
        writeFileSync(attemptsPath(), JSON.stringify({ [id]: { ...entry, at: entry.at - DAY_MS } }));
      }
      server = await start();
      assert.equal((await revision(id)).processing_status, 'failed');
      assert.match((await revision(id)).processing_error ?? '', /stopped 3 times/);
    } finally {
      await server?.stop();
      removeTempDir(root);
    }
  });

  it('keeps counting a PDF whose reader dies, and leaves it for the next start', async () => {
    let server: Awaited<ReturnType<typeof start>> | undefined;
    try {
      const script = join(root, 'dies.mjs');
      writeFileSync(script, 'process.exit(1);');
      server = await startServer(env, { pdfReading: { workerUrl: pathToFileURL(script) } });
      const id = await upload(server.address, 'S-200');
      // PDFs are read one at a time, so the first reader is gone once the second has started.
      const next = await upload(server.address, 'S-300');
      await until('the next attempt', () => attempts()[next] !== undefined);
      await server.stop();
      assert.equal((await revision(id)).processing_status, 'processing');
      assert.equal(attempts()[id]!.count, 1);
      server = await start();
      await ready(id);
    } finally {
      await server?.stop();
      removeTempDir(root);
    }
  });

  it('ends a reader that is blocking its thread, and stops', async () => {
    try {
      const script = join(root, 'spins.mjs');
      writeFileSync(script, 'for (;;) {}');
      const server = await startServer(env, { pdfReading: { workerUrl: pathToFileURL(script) } });
      const id = await upload(server.address, 'S-200');
      await until('the attempt', () => attempts()[id] !== undefined);
      // Long enough for the thread to be spinning.
      await sleep(500);
      await promptly('the stop', server.stop());
      assert.deepEqual(attempts(), {});
    } finally {
      removeTempDir(root);
    }
  });

  async function stuckServer():Promise<{ server: ServerInstance; base: string; store: Stuck }> {
    const store = new Stuck(blobDir);
    const config = loadConfig({ ...env, AUTO_MIGRATE: 'false' });
    const server = buildServer({ config, db: dbHandle.db, pool: dbHandle.pool, blobStore: store });
    const base = await server.app.listen({ host: '127.0.0.1', port: 0 });
    return { server, base, store };
  }

  it('runs a release batch waiting behind a PDF rather than losing it', async () => {
    try {
      const { server, base, store } = await stuckServer();
      await upload(base, 'S-200');
      await until('the reading to start', () => store.reads === 1);
      await dbHandle.db.insertInto('scopes').values({ id: 'scope-1', project_id: projectId, kind: 'review', name: 'Deck' }).execute();
      await dbHandle.db
        .insertInto('release_batches')
        .values({ id: 'batch-1', project_id: projectId, scope_id: 'scope-1', gate_id: null, actor_user_id: userId, target_lane_ids: [], request_hash: 'x', completed_at: null })
        .execute();
      await server.jobRunner.enqueue(RELEASE_BATCH_JOB, {
        batchId: 'batch-1',
        projectId,
        scopeId: 'scope-1',
        gateId: 'gate-1',
        actorUserId: userId,
        targetLaneIds: [],
        items: [{ kind: 'markup', id: 'markup-1' }],
      });
      await promptly('the stop', server.app.close());
      const batch = await dbHandle.db.selectFrom('release_batches').select('status').executeTakeFirstOrThrow();
      assert.equal(batch.status, 'completed');
    } finally {
      removeTempDir(root);
    }
  });

  it('stops while a browser is still connected', async () => {
    let socket: WebSocket | undefined;
    try {
      const server = await start();
      socket = new WebSocket(`${server.address.replace(/^http/, 'ws')}/ws`, {
        headers: { cookie: await signIn(server.address), origin: server.address },
      });
      await new Promise((done, failed) => socket!.once('open', done).once('error', failed));
      await promptly('the stop', server.stop());
    } finally {
      socket?.terminate();
      removeTempDir(root);
    }
  });

  /**
   * A real process, told to stop while it reads a PDF and then killed, as a stopper out of patience
   * does. An unfinished request keeps the stop from completing first.
   */
  async function killWhileStopping(reader: 'never answers' | 'blocks its thread'): Promise<void> {
    const source = (name: string) => new URL(name, import.meta.url).href;
    const script = join(root, 'spin.mjs');
    // Written to the descriptor itself: a thread that spins never flushes its own stdout stream.
    writeFileSync(script, `import { writeSync } from 'node:fs'; writeSync(1, 'reading'); for (;;) {}`);
    const options =
      reader === 'blocks its thread'
        ? `{ pdfReading: { workerUrl: new URL('${pathToFileURL(script).href}') } }`
        : `{ blobStore: new (class extends LocalDiskBlobStore {
             resolveLocalPath() { return null; }
             get() { process.stdout.write('reading\\n'); return new Promise(() => {}); }
           })(process.env.BLOB_DIR) }`;
    const program = `
      import { startServer } from '${source('./index.ts')}';
      import { LocalDiskBlobStore } from '${source('./blobStore.ts')}';
      const { address, stop } = await startServer(process.env, ${options});
      process.stdin.once('data', () => void stop());
      process.stdout.write('listening ' + address + '\\n');
    `;
    let child: ChildProcess | undefined;
    let held: Socket | undefined;
    let server: Awaited<ReturnType<typeof start>> | undefined;
    const exited = () =>
      !child || child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : new Promise((done) => child!.once('exit', done));
    try {
      child = spawn(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', program], {
        env: { ...process.env, ...env },
      });
      let output = '';
      for (const stream of [child.stdout!, child.stderr!]) stream.on('data', (chunk) => (output += String(chunk)));
      await until('the address', () => /listening \S+\n/.test(output), 30_000);
      const base = /listening (\S+)/.exec(output)![1]!;
      const id = await upload(base, 'S-200');
      await until('the reading to start', () => output.includes('reading'), 30_000);
      assert.equal(attempts()[id]!.count, 1);

      held = connect(Number(new URL(base).port), '127.0.0.1');
      held.on('error', () => {});
      held.write('POST /auth/login HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{');
      await sleep(200);
      child.stdin!.write('stop\n');
      await until('the attempt to be taken back', () => attempts()[id] === undefined, 5_000);
      assert.equal(child.exitCode, null, 'still stopping');
      child.kill('SIGKILL');
      await exited();
      assert.equal((await revision(id)).processing_status, 'processing');
      assert.deepEqual(attempts(), {});

      server = await start();
      await ready(id);
    } finally {
      held?.destroy();
      child?.kill('SIGKILL');
      await exited();
      await server?.stop();
      removeTempDir(root);
    }
  }

  it('counts no attempt when killed part-way through stopping', { timeout: 60_000 }, () => killWhileStopping('never answers'));

  it('can still be stopped, and counts no attempt, while PDFium blocks its thread', { timeout: 60_000 }, () =>
    killWhileStopping('blocks its thread'));
});
