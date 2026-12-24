// Postgres restarting, or dropping connections, under a running server. Real backends are ended with
// pg_terminate_backend, as a restart ends them. Everything here is fictional.
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { connect, createServer, Socket, type AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { PROTOCOL_VERSION } from '@nb/ops';
import { Kysely, PostgresDialect, sql } from 'kysely';
import pg from 'pg';
import WebSocket from 'ws';
import { buildServer, type ServerInstance } from './app.ts';
import { createLocalUser } from './auth.ts';
import type { LocalDiskBlobStore } from './blobStore.ts';
import { loadConfig } from './config.ts';
import { createDb, createPool, onConnectionLost, type Database, type DbHandle } from './db.ts';
import { createLogger } from './logger.ts';
import { runMigrations } from './migrate.ts';
import { InProcessJobRunner, PDF_INSPECT_JOB, registerPdfJobs } from './pdfJob.ts';
import { acquireRecoveryLock } from './recovery.ts';
import { ensureReaderRole } from './syncFeed.ts';
import { blankPdf, createDocumentFixture, FrameInbox } from './testSupport.ts';
import { makeTempDir, removeTempDir } from '../../../scripts/lib/safe-node.mjs';

const DATABASE_URL = process.env.DATABASE_URL?.trim();
if (!DATABASE_URL && process.env.REQUIRE_POSTGRES_TESTS === '1') {
  throw new Error('REQUIRE_POSTGRES_TESTS=1 is set but DATABASE_URL is not configured');
}

const PASSWORD = 'fictional-pass-246810';

const PDF = blankPdf([{ width: 612, height: 792 }]);

/** Stands between a server and Postgres, so that the database can be taken away and given back. */
async function proxy(databaseUrl: string) {
  const target = new URL(databaseUrl);
  const sockets = new Set<Socket>();
  const server = createServer((from) => {
    const to = connect(Number(target.port || 5432), target.hostname);
    for (const [one, other] of [[from, to], [to, from]] as const) {
      sockets.add(one);
      one.on('error', () => {}).on('close', () => {
        sockets.delete(one);
        other.destroy();
      });
      one.pipe(other);
    }
  });
  const listen = async (port: number) => {
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');
  };
  await listen(0);
  const { port } = server.address() as AddressInfo;
  const through = new URL(databaseUrl);
  through.hostname = '127.0.0.1';
  through.port = String(port);
  return {
    url: through.toString(),
    down: () => {
      server.close();
      for (const socket of sockets) socket.destroy();
    },
    up: () => listen(port),
  };
}

/** A connection that loses the answer to its next COMMIT, which the database has carried out. */
class LosesCommitAnswer extends pg.Client {
  static armed = false;
  override query(...args: unknown[]): never {
    const run = super.query as (...all: unknown[]) => Promise<unknown>;
    const result = run.apply(this, args);
    if (!LosesCommitAnswer.armed || args[0] !== 'commit') return result as never;
    LosesCommitAnswer.armed = false;
    return result.then(() => {
      (this as unknown as { connection: { stream: Socket } }).connection.stream.destroy();
      throw new Error('Connection terminated unexpectedly');
    }) as never;
  }
}

async function until(what: string, condition: () => Promise<boolean> | boolean): Promise<void> {
  const deadline = Date.now() + 8000;
  while (!(await condition())) {
    if (Date.now() > deadline) assert.fail(`Timed out waiting for ${what}`);
    await sleep(10);
  }
}

describe('Postgres dropping connections (Postgres 17)', { skip: !DATABASE_URL ? 'DATABASE_URL is not set' : false }, () => {
  const dbName = `rc_restart_${randomBytes(4).toString('hex')}`;
  let adminPool: pg.Pool;
  let handle: DbHandle;
  let blobDir: string;
  let server: ServerInstance;
  let baseUrl: string;
  let databaseUrl: string;
  const logged: string[] = [];

  before(async () => {
    adminPool = createPool(DATABASE_URL!);
    await adminPool.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(DATABASE_URL!);
    url.pathname = `/${dbName}`;
    databaseUrl = url.toString();
    handle = createDb(databaseUrl);
    await runMigrations(handle.pool);
    await ensureReaderRole(handle.pool);
    await handle.pool.query('CREATE TABLE halves (n INTEGER)');
    blobDir = makeTempDir('rc-restart-');
    const config = loadConfig({
      DATABASE_URL: url.toString(),
      HOST: '127.0.0.1',
      PORT: '0',
      COOKIE_SECURE: 'false',
      AUTO_MIGRATE: 'false',
      BLOB_DIR: blobDir,
    });
    server = buildServer({
      config,
      db: handle.db,
      pool: handle.pool,
      logger: createLogger('warn', { write: (line: string) => void logged.push(line) }),
    });
    baseUrl = await server.app.listen({ host: '127.0.0.1', port: 0 });
  });

  after(async () => {
    await server?.app.close();
    await handle?.close();
    if (adminPool) {
      await adminPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await adminPool.end();
    }
    if (blobDir) removeTempDir(blobDir);
  });

  /** Ends this database's backends that match, as a restart ends all of them. */
  async function terminate(where = 'TRUE'): Promise<number> {
    const { rowCount } = await adminPool.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND ${where}`,
      [dbName],
    );
    return rowCount ?? 0;
  }

  const backends = async (where: string) =>
    Number(
      (await adminPool.query(`SELECT count(*) AS n FROM pg_stat_activity WHERE datname = $1 AND ${where}`, [dbName])).rows[0].n,
    );

  const lossesLogged = () => logged.filter((line) => line.includes('Lost a database connection'));

  async function halves(): Promise<number> {
    return Number((await handle.pool.query('SELECT count(*) AS n FROM halves')).rows[0].n);
  }

  it('fails a query under way and carries on', async () => {
    const client = await handle.pool.connect();
    const query = assert.rejects(client.query('SELECT pg_sleep(30)'));
    await until('the query to start', async () => (await backends(`query LIKE 'SELECT pg_sleep%' AND state = 'active'`)) === 1);
    await terminate(`query LIKE 'SELECT pg_sleep%'`);
    await query;
    // The socket closes after the query has failed, with the client still checked out.
    await sleep(100);
    client.release();
    assert.equal(await halves(), 0);
  });

  it('applies nothing of a transaction cut off between two queries', async () => {
    const client = await handle.pool.connect();
    await client.query('BEGIN');
    await client.query('INSERT INTO halves VALUES (1)');
    const before = lossesLogged().length;
    assert.equal(await terminate(`state = 'idle in transaction'`), 1);
    await until('the loss to be logged', () => lossesLogged().length > before);
    await assert.rejects(client.query('INSERT INTO halves VALUES (2)'));
    client.release();
    assert.equal(await halves(), 0);
    assert.equal(lossesLogged().length, before + 1, 'once for one lost connection');
    assert.ok(!logged.some((line) => line.includes(new URL(DATABASE_URL!).password)));
  });

  it('applies nothing of a transaction cut off during a query', async () => {
    const work = assert.rejects(
      handle.db.transaction().execute(async (trx) => {
        await trx.insertInto('workspaces').values({ id: 'ws-harbour', name: 'Harbour Works' }).execute();
        await sql`SELECT pg_sleep(30)`.execute(trx);
      }),
    );
    await until('the query to start', async () => (await backends(`query LIKE 'SELECT pg_sleep%' AND state = 'active'`)) === 1);
    await terminate(`query LIKE 'SELECT pg_sleep%'`);
    await work;
    await sleep(100);
    assert.deepEqual(await handle.db.selectFrom('workspaces').selectAll().execute(), []);
  });

  it('logs the loss of an idle connection and makes another', async () => {
    await handle.pool.query('SELECT 1');
    await sleep(50);
    const before = lossesLogged().length;
    const ended = await terminate();
    assert.ok(ended >= 1);
    await until('the losses to be logged', () => lossesLogged().length >= before + ended);
    assert.equal(lossesLogged().length, before + ended);
    assert.equal(await halves(), 0);
  });

  it('answers 500 to the request that was waiting, and serves the next', async () => {
    const email = 'morgan@harbour.example';
    await createLocalUser(handle.db, { email, name: 'Morgan Rivera', password: PASSWORD });
    const signIn = () =>
      fetch(`${baseUrl}/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: baseUrl },
        body: JSON.stringify({ email, password: PASSWORD }),
      });
    const locks = createPool(Object.assign(new URL(DATABASE_URL!), { pathname: `/${dbName}` }).toString());
    const holder = await locks.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('LOCK TABLE users IN ACCESS EXCLUSIVE MODE');
      const answer = signIn();
      await until('the request to wait', async () => (await backends(`wait_event_type = 'Lock'`)) === 1);
      await terminate(`wait_event_type = 'Lock'`);
      assert.equal((await answer).status, 500);
      await holder.query('ROLLBACK');
    } finally {
      holder.release();
      await locks.end();
    }
    assert.equal((await fetch(`${baseUrl}/readyz`)).status, 200);
    assert.equal((await signIn()).status, 200);
  });

  it('keeps a WebSocket open, and sends it what is written afterwards', async () => {
    const email = 'ada@harbour.example';
    const user = await createLocalUser(handle.db, { email, name: 'Ada Admin', password: PASSWORD });
    const fixture = await createDocumentFixture(handle.db, user);
    const res = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl },
      body: JSON.stringify({ email, password: PASSWORD }),
    });
    const cookie = (res.headers.get('set-cookie') ?? '').split(';')[0]!;
    const socket = new WebSocket(`${baseUrl.replace(/^http/, 'ws')}/ws`, { headers: { cookie, origin: baseUrl } });
    const inbox = new FrameInbox(socket);
    try {
      await new Promise((resolve, reject) => socket.once('open', resolve).once('error', reject));
      socket.send(JSON.stringify({ type: 'hello', protocol: { min: PROTOCOL_VERSION, max: PROTOCOL_VERSION } }));
      await inbox.next((f) => f.type === 'welcome', 'the welcome');
      socket.send(JSON.stringify({ type: 'open', streamId: fixture.documentId, cursor: null }));
      await inbox.sync('welcome');

      assert.ok((await terminate()) >= 1);
      // For the pool to hear of it: a dead connection handed out before that would fail the write.
      await sleep(200);

      // Written once the database is back: the open stream must bring it.
      const result = await server.pipeline.submitOperation(
        {
          opId: randomUUID(),
          schemaVersion: PROTOCOL_VERSION,
          streamId: fixture.documentId,
          type: 'markup.create',
          entityId: randomUUID(),
          payload: {
            scopeId: fixture.scopeId,
            type: 'rect',
            content: { style: { stroke: '#d00000', fill: null, width: 2, opacity: 1 } },
          },
        },
        { userId: user.id, partyId: null, groupId: null },
        undefined,
        { clientWrite: true },
      );
      assert.equal(result.ok, true, JSON.stringify(result));
      await inbox.sync('event');
      assert.equal(socket.readyState, WebSocket.OPEN);
    } finally {
      socket.close();
    }
  });

  function serverOn(db: Kysely<Database>, pool: pg.Pool, lines: string[] = []): ServerInstance {
    const config = loadConfig({ DATABASE_URL: databaseUrl, COOKIE_SECURE: 'false', AUTO_MIGRATE: 'false', BLOB_DIR: blobDir });
    return buildServer({ config, db, pool, logger: createLogger('warn', { write: (line: string) => void lines.push(line) }) });
  }

  /** A document with a revision uploaded and not yet read, and the job that reads it. */
  async function unreadRevision(name: string) {
    const owner = await createLocalUser(handle.db, { email: `${name}@harbour.example`, name: 'Robin Vale', password: PASSWORD });
    const fixture = await createDocumentFixture(handle.db, owner);
    const { sha256 } = await server.blobStore.put(fixture.projectId, PDF);
    const revisionId = randomUUID();
    await handle.db
      .insertInto('revisions')
      .values({
        id: revisionId,
        document_id: fixture.documentId,
        label: '2',
        file_sha256: sha256,
        file_size: PDF.byteLength,
        page_count: 0,
        processing_status: 'pending',
        processing_error: null,
        issued_by: owner.id,
        issued_at: new Date(),
      })
      .execute();
    const job = { projectId: fixture.projectId, documentId: fixture.documentId, revisionId, sha256, sheetSuggestions: [] };
    return { revisionId, documentId: fixture.documentId, job };
  }

  const statusOf = async (revisionId: string) =>
    (await handle.db.selectFrom('revisions').select('processing_status').where('id', '=', revisionId).executeTakeFirstOrThrow())
      .processing_status;

  /** Holds the document's row, so that the job that reads its PDF waits part-way through saving it. */
  async function holdDocument(documentId: string) {
    const client = await handle.pool.connect();
    await client.query('BEGIN');
    await client.query('SELECT id FROM documents WHERE id = $1 FOR UPDATE', [documentId]);
    return async () => {
      await client.query('ROLLBACK');
      client.release();
    };
  }

  it('reads a PDF again when the connection is dropped while its pages are saved', async () => {
    const { revisionId, documentId, job } = await unreadRevision('drop');
    const free = await holdDocument(documentId);
    try {
      await server.jobRunner.enqueue(PDF_INSPECT_JOB, job);
      await until('the job to wait', async () => (await backends(`wait_event_type = 'Lock'`)) === 1);
      assert.equal(await terminate(`wait_event_type = 'Lock'`), 1);
    } finally {
      await free();
    }
    await until('the PDF to be read', async () => (await statusOf(revisionId)) === 'ready');
    await server.jobRunner.drain();
  });

  it('reads a PDF once a database that went away during it is back', async () => {
    const { revisionId, documentId, job } = await unreadRevision('away');
    const between = await proxy(databaseUrl);
    const through = createDb(between.url);
    const lines: string[] = [];
    const other = serverOn(through.db, through.pool, lines);
    let free: (() => Promise<void>) | undefined;
    try {
      free = await holdDocument(documentId);
      await other.jobRunner.enqueue(PDF_INSPECT_JOB, job);
      await until('the job to wait', async () => (await backends(`wait_event_type = 'Lock'`)) === 1);
      between.down();
      await terminate(`wait_event_type = 'Lock'`);
      await free();
      free = undefined;
      // Long enough for a few tries, each of which finds nothing listening.
      await sleep(2500);
      assert.equal(await statusOf(revisionId), 'processing');
      assert.equal(lines.filter((line) => line.includes('Lost the database while reading a PDF')).length, 1);
      await between.up();
      await until('the PDF to be read', async () => (await statusOf(revisionId)) === 'ready');
    } finally {
      await free?.();
      await other.app.close();
      await through.close();
      between.down();
    }
  });

  it('does not read a PDF again once it is saved, though the answer to its COMMIT was lost', async (t) => {
    const { revisionId, job } = await unreadRevision('saved');
    const pool = new pg.Pool({ connectionString: databaseUrl, Client: LosesCommitAnswer });
    pool.on('error', () => {});
    pool.on('connect', (client) => void client.on('error', () => {}));
    const db = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });
    const lines: string[] = [];
    const other = serverOn(db, pool, lines);
    const reads = t.mock.method(other.blobStore as LocalDiskBlobStore, 'resolveLocalPath');
    try {
      LosesCommitAnswer.armed = true;
      await other.jobRunner.enqueue(PDF_INSPECT_JOB, job);
      await other.jobRunner.drain();
      assert.equal(LosesCommitAnswer.armed, false, 'a COMMIT was cut off');
      assert.equal(await statusOf(revisionId), 'ready');
      assert.equal(reads.mock.callCount(), 1);
      // Nor was it taken for a failure: the next try found nothing to claim, and said nothing.
      assert.deepEqual(lines.filter((line) => line.includes('inspection failed') || line.includes('Background job failed')), []);
    } finally {
      LosesCommitAnswer.armed = false;
      await other.app.close();
      await db.destroy();
    }
  });

  it('gives up waiting for the database at once when the server stops', async () => {
    // Nothing listens on port 1.
    const gone = createDb('postgres://nobody:nothing@127.0.0.1:1/none');
    const runner = new InProcessJobRunner();
    const lines: string[] = [];
    registerPdfJobs(runner, {
      db: gone.db,
      blobStore: server.blobStore,
      logger: createLogger('warn', { write: (line: string) => void lines.push(line) }),
    });
    await runner.enqueue(PDF_INSPECT_JOB, { projectId: 'p', documentId: 'd', revisionId: 'r', sha256: 'a'.repeat(64), sheetSuggestions: [] });
    await until('the first try to fail', () => lines.length === 1);
    const stopped = performance.now();
    await runner.close();
    assert.ok(performance.now() - stopped < 500, 'the wait was sat out');
    await gone.close();
  });

  it('does not take a file’s connection error for the database’s', async () => {
    const { revisionId, job } = await unreadRevision('share');
    const runner = new InProcessJobRunner();
    let reads = 0;
    const blobStore = {
      resolveLocalPath: () => null,
      get: () => {
        reads += 1;
        return Promise.reject(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }));
      },
    } as unknown as ServerInstance['blobStore'];
    registerPdfJobs(runner, { db: handle.db, blobStore });
    await runner.enqueue(PDF_INSPECT_JOB, job);
    await runner.drain();
    assert.equal(await statusOf(revisionId), 'failed');
    assert.equal(reads, 1);
  });

  it('reads an upload whose COMMIT succeeded though its answer was lost', async () => {
    const pool = new pg.Pool({ connectionString: databaseUrl, Client: LosesCommitAnswer });
    pool.on('error', () => {});
    pool.on('connect', (client) => void client.on('error', () => {}));
    const db = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });
    const other = serverOn(db, pool);
    try {
      const url = await other.app.listen({ host: '127.0.0.1', port: 0 });
      const email = 'kit@harbour.example';
      const owner = await createLocalUser(handle.db, { email, name: 'Kit Marsh', password: PASSWORD });
      const { projectId } = await createDocumentFixture(handle.db, owner);
      const login = await fetch(`${url}/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: url },
        body: JSON.stringify({ email, password: PASSWORD }),
      });
      const headers = { cookie: (login.headers.get('set-cookie') ?? '').split(';')[0]!, origin: url };
      const uploads = `${url}/api/projects/${projectId}/uploads`;
      const created = await fetch(uploads, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({
          filename: 'S-400.pdf',
          totalBytes: PDF.byteLength,
          expectedSha256: createHash('sha256').update(PDF).digest('hex'),
          documentNumber: 'S-400',
          revisionLabel: 'A',
        }),
      });
      const { uploadId } = (await created.json()) as { uploadId: string };
      await fetch(`${uploads}/${uploadId}/chunks`, {
        method: 'PUT',
        headers: { ...headers, 'content-type': 'application/octet-stream', 'x-upload-offset': '0' },
        body: new Uint8Array(PDF),
      });
      LosesCommitAnswer.armed = true;
      const done = await fetch(`${uploads}/${uploadId}/complete`, { method: 'POST', headers });
      assert.equal(done.status, 500);
      assert.equal(LosesCommitAnswer.armed, false, 'a COMMIT was cut off');
      const { revision_id: revisionId } = await handle.db
        .selectFrom('document_uploads')
        .select('revision_id')
        .where('id', '=', uploadId)
        .executeTakeFirstOrThrow();
      await until('the PDF to be read', async () => (await statusOf(revisionId!)) === 'ready');
    } finally {
      LosesCommitAnswer.armed = false;
      await other.app.close();
      await db.destroy();
    }
  });

  const lockHolders = async () =>
    (
      await adminPool.query(
        `SELECT l.pid FROM pg_locks l JOIN pg_database d ON d.oid = l.database WHERE l.locktype = 'advisory' AND l.granted AND d.datname = $1`,
        [dbName],
      )
    ).rows.map((row) => row.pid as number);

  it('asks for keepalive probes on the connection holding the recovery lock, soon enough to matter', async (t) => {
    const keepAlive = t.mock.method(Socket.prototype, 'setKeepAlive');
    const lock = await acquireRecoveryLock(databaseUrl);
    assert.ok(lock);
    await lock.release();
    assert.deepEqual(keepAlive.mock.calls.map((call) => call.arguments), [[true, 10_000]]);
  });

  it('has the database probe the lock’s session, so that it drops one whose server it cannot reach', async (t) => {
    const query = pg.Client.prototype.query as (...args: unknown[]) => Promise<unknown>;
    let holder: pg.Client | undefined;
    t.mock.method(pg.Client.prototype, 'query', function (this: pg.Client, ...args: unknown[]) {
      if (String(args[0]).includes('pg_try_advisory_lock')) holder = this;
      return query.apply(this, args);
    } as never);
    const lock = await acquireRecoveryLock(databaseUrl);
    assert.ok(lock);
    try {
      const show = async (name: string) =>
        ((await query.call(holder, `SHOW ${name}`)) as { rows: Record<string, string>[] }).rows[0]![name];
      assert.deepEqual(
        [await show('tcp_keepalives_idle'), await show('tcp_keepalives_interval'), await show('tcp_keepalives_count')],
        ['10', '5', '3'],
      );
    } finally {
      await lock.release();
    }
  });

  it('leaves no lock behind when released while taking it again', async (t) => {
    const lock = await acquireRecoveryLock(databaseUrl);
    assert.ok(lock);
    let releasing: Promise<void> | undefined;
    const query = pg.Client.prototype.query as (...args: unknown[]) => Promise<unknown>;
    t.mock.method(pg.Client.prototype, 'query', function (this: pg.Client, ...args: unknown[]) {
      const result = query.apply(this, args);
      if (releasing || !String(args[0]).includes('pg_try_advisory_lock')) return result;
      // The server stops just as the database grants the lock, before the answer is heard.
      return result.then(async (answer) => {
        releasing = lock.release();
        await sleep(300);
        return answer;
      });
    } as never);
    const [pid] = await lockHolders();
    await adminPool.query('SELECT pg_terminate_backend($1)', [pid]);
    await until('the release', () => releasing !== undefined);
    await releasing;
    assert.deepEqual(await lockHolders(), []);
  });

  it('asks less often for a lock that another server has taken, and still stops at once', async (t) => {
    const lines: string[] = [];
    const lock = await acquireRecoveryLock(databaseUrl, createLogger('warn', { write: (line: string) => void lines.push(line) }));
    assert.ok(lock);
    const rival = new pg.Client({ connectionString: databaseUrl });
    await rival.connect();
    try {
      const [pid] = await lockHolders();
      // Waiting for it already, so that the rival has it the moment the first connection goes.
      const taken = rival.query('SELECT pg_advisory_lock($1::bigint)', ['724918302411893']);
      await until('the rival to wait', async () => (await backends(`wait_event_type = 'Lock'`)) === 1);
      await adminPool.query('SELECT pg_terminate_backend($1)', [pid]);
      await taken;
      await until('the warning', () => lines.some((line) => line.includes('Another server has taken')));
      const connects = t.mock.method(pg.Client.prototype, 'connect');
      await sleep(1500);
      assert.equal(connects.mock.callCount(), 0);
      const stopped = performance.now();
      await lock.release();
      assert.ok(performance.now() - stopped < 1000, 'the wait was sat out');
    } finally {
      await lock.release();
      await rival.end();
    }
  });

  it('stops listening for lost connections when it closes', async () => {
    const lines: string[] = [];
    const own = createDb(databaseUrl);
    try {
      await serverOn(own.db, own.pool, lines).app.close();
      await own.pool.query('SELECT 1');
      await sleep(50);
      let lost = 0;
      const stop = onConnectionLost(own.pool, () => (lost += 1));
      await terminate();
      await until('the loss', () => lost > 0);
      stop();
      assert.deepEqual(lines, []);
    } finally {
      await own.close();
    }
  });
});
