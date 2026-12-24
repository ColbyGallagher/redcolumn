// What a deliberate stop does to work under way and waiting. Everything here is fictional.
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { Agent, request } from 'node:http';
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
import { InProcessJobRunner, runPdfInspectJob, type PdfReading } from './pdfJob.ts';
import { RELEASE_BATCH_JOB } from './releaseStore.ts';
import { blankPdf } from './testSupport.ts';
import { makeTempDir, removeTempDir } from '../../../scripts/lib/safe-node.mjs';

const DATABASE_URL = process.env.DATABASE_URL?.trim();
if (!DATABASE_URL && process.env.REQUIRE_POSTGRES_TESTS === '1') {
  throw new Error('REQUIRE_POSTGRES_TESTS=1 is set but DATABASE_URL is not configured');
}

const PDF = blankPdf([{ width: 612, height: 792 }]);
const SHA = createHash('sha256').update(PDF).digest('hex');

/** A blob store whose reads never answer. */
class Stuck extends LocalDiskBlobStore {
  reads = 0;
  override resolveLocalPath(): string {
    return null as unknown as string;
  }
  override get(_projectId: string, _sha256: string): Promise<Readable | null> {
    this.reads += 1;
    return new Promise(() => {});
  }
}

/** A blob store whose first read never answers. */
class HangsOnce extends Stuck {
  private readonly hung: () => void;
  constructor(dir: string, hung: () => void) {
    super(dir);
    this.hung = hung;
  }
  override get(projectId: string, sha256: string): Promise<Readable | null> {
    this.reads += 1;
    if (this.reads > 1) return LocalDiskBlobStore.prototype.get.call(this, projectId, sha256);
    this.hung();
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
    // Nor is the runner closed to work until the last of it has run.
    await runner.enqueue('only-here', 'during close');
    await until('the waiting batch', () => ran.length === 2);
    finish();
    await until('the late batch', () => ran.length === 3);
    finish();
    await until('the batch added during close', () => ran.length === 4);
    finish();
    await promptly('close', closed);
    assert.deepEqual(ran, ['first', 'batch', 'late batch', 'during close']);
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

  async function start(store?: LocalDiskBlobStore, reading?: PdfReading) {
    return startServer(env, { blobStore: store, pdfReading: reading });
  }

  const failedWith = (id: string, message: string) =>
    until(`the PDF to fail with "${message}"`, async () => {
      const found = await revision(id);
      return found.processing_status === 'failed' && found.processing_error === message;
    });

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

  it('never fails a healthy PDF, however long it was being read at each of many stops', async (t) => {
    // By the process's clock, each read has run for minutes when the stop reaches it.
    let elapsed = 0;
    const now = performance.now.bind(performance);
    t.mock.method(performance, 'now', () => now() + elapsed);
    let server: Awaited<ReturnType<typeof start>> | undefined;
    try {
      let id = '';
      for (let stopped = 0; stopped < 5; stopped++) {
        const store = new Stuck(blobDir);
        const running = await start(store);
        id ||= await upload(running.address, 'S-200');
        await until('the reading to start', () => store.reads === 1);
        elapsed += 3 * 60_000;
        await promptly('the stop', running.stop());
        assert.deepEqual(attempts(), {}, 'a deliberate stop is not an attempt');
      }
      server = await start();
      await ready(id);
    } finally {
      await server?.stop();
      removeTempDir(root);
    }
  });

  it('gives up on a read that runs past the time limit, and reads the next PDF', async () => {
    let server: Awaited<ReturnType<typeof start>> | undefined;
    try {
      const reading: PdfReading = { tickMs: 20, limitTicks: 3 };
      // The first read never answers; the ticks are slowed for the reads after it.
      server = await start(new HangsOnce(blobDir, () => (reading.tickMs = 60_000)), reading);
      const id = await upload(server.address, 'S-200');
      const next = await upload(server.address, 'S-300');
      await failedWith(id, 'PDF took more than 3 minutes to read');
      await ready(next);
      assert.deepEqual(attempts(), {});
    } finally {
      await server?.stop();
      removeTempDir(root);
    }
  });

  it('gives a PDF resumed at startup the same time limit', async () => {
    let server: Awaited<ReturnType<typeof start>> | undefined;
    try {
      const { ids, stop } = await uploadToStuckServer();
      await promptly('the stop', stop());
      const reading: PdfReading = { tickMs: 20, limitTicks: 3 };
      server = await start(new HangsOnce(blobDir, () => (reading.tickMs = 60_000)), reading);
      await failedWith(ids[0]!, 'PDF took more than 3 minutes to read');
      await ready(ids[1]!);
      assert.deepEqual(attempts(), {});
    } finally {
      await server?.stop();
      removeTempDir(root);
    }
  });

  it('does not start on a PDF when the stop comes while it is being claimed', async () => {
    try {
      const { ids, stop } = await uploadToStuckServer();
      await promptly('the stop', stop());
      const waiting = await revision(ids[1]!);
      const recorded: string[] = [];
      const controller = new AbortController();
      const job = runPdfInspectJob(
        {
          db: dbHandle.db,
          blobStore: new Stuck(blobDir),
          attempts: {
            begin: () => recorded.push('begin') > 0,
            end: () => recorded.push('end'),
            stopped: () => recorded.push('stopped'),
          },
        },
        { projectId, documentId: waiting.document_id, revisionId: waiting.id, sha256: SHA, sheetSuggestions: [] },
        controller.signal,
      );
      controller.abort();
      await promptly('the job', job);
      assert.deepEqual(recorded, []);
      assert.equal((await revision(waiting.id)).processing_status, 'processing');
    } finally {
      removeTempDir(root);
    }
  });

  it('fails a PDF whose reader runs out of memory, without waiting for a restart', async () => {
    let server: Awaited<ReturnType<typeof start>> | undefined;
    try {
      const script = join(root, 'hungry.mjs');
      writeFileSync(script, 'const kept = []; for (;;) kept.push(new Array(10_000).fill(1.5));');
      server = await start(undefined, { workerUrl: pathToFileURL(script), resourceLimits: { maxOldGenerationSizeMb: 32 } });
      const id = await upload(server.address, 'S-200');
      await failedWith(id, 'PDF needs too much memory to read');
      assert.deepEqual(attempts(), {});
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
      const beat = join(root, 'beat');
      // Blocks its thread, marking that it is alive. It ends by itself in the end, so that a thread
      // left running fails this test rather than holding the run open.
      writeFileSync(
        script,
        `import { appendFileSync } from 'node:fs';
         const end = Date.now() + 30_000;
         for (let next = 0; Date.now() < end; ) {
           if (Date.now() < next) continue;
           appendFileSync(${JSON.stringify(beat)}, '.');
           next = Date.now() + 20;
         }`,
      );
      const server = await startServer(env, { pdfReading: { workerUrl: pathToFileURL(script) } });
      const id = await upload(server.address, 'S-200');
      await until('the thread to be spinning', () => existsSync(beat));
      await promptly('the stop', server.stop());
      assert.deepEqual(attempts(), {});
      // Ending the thread is not waited for.
      await sleep(500);
      const marks = statSync(beat).size;
      await sleep(500);
      assert.equal(statSync(beat).size, marks, 'the reading thread is still running after the stop');
    } finally {
      removeTempDir(root);
    }
  });

  it('stops although a browser never answers the closing of its socket', async () => {
    let socket: Socket | undefined;
    let stopping: Promise<void> | undefined;
    try {
      const server = await start();
      const { port, host } = new URL(server.address);
      const session = await signIn(server.address);
      socket = connect(Number(port), '127.0.0.1');
      socket.on('error', () => {});
      const answer = new Promise<string>((done) => socket!.once('data', (chunk) => done(String(chunk))));
      socket.write(
        [
          'GET /ws HTTP/1.1',
          `Host: ${host}`,
          `Origin: ${server.address}`,
          `Cookie: ${session}`,
          'Connection: Upgrade',
          'Upgrade: websocket',
          'Sec-WebSocket-Version: 13',
          `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`,
          '',
          '',
        ].join('\r\n'),
      );
      assert.match(await answer, /^HTTP\/1\.1 101 /);
      stopping = server.stop();
      await promptly('the stop', stopping);
    } finally {
      socket?.destroy();
      await stopping;
      removeTempDir(root);
    }
  });

  it('answers a slow request on a kept-alive connection, and then does not wait for the connection', async () => {
    const agent = new Agent({ keepAlive: true });
    let stopping: Promise<void> | undefined;
    try {
      const server = await start();
      const body = JSON.stringify({ email: 'reviewer@harbour.example', password: 'fictional-password-42' });
      const slow = request(`${server.address}/auth/login`, {
        method: 'POST',
        agent,
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), origin: server.address },
      });
      const answered = new Promise<{ status?: number; connection?: string }>((done, failed) => {
        slow.on('error', failed).on('response', (response) => {
          response.resume();
          response.on('end', () => done({ status: response.statusCode, connection: response.headers.connection }));
        });
      });
      slow.write(body.slice(0, 1));
      await sleep(200);
      stopping = server.stop();
      await sleep(200);
      slow.end(body.slice(1));
      assert.deepEqual(await answered, { status: 200, connection: 'keep-alive' });
      await promptly('the stop', stopping);
    } finally {
      agent.destroy();
      await stopping;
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
