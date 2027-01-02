// The hosted server (hosted.ts), run from source as its own process against a real Postgres, as the
// desktop app runs it: TLS, the IPC messages, stopping, and what it does about the database.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:https';
import { connect, createServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { connect as tlsConnect } from 'node:tls';
import { fileURLToPath, pathToFileURL } from 'node:url';
import pg from 'pg';
import { WebSocket } from 'ws';
import { createLocalUser } from './auth.ts';
import { createDb, createPool } from './db.ts';
import { createLogger } from './logger.ts';
import { spawnHosted, transcript, type Hosted, type SpawnOptions } from './hostTestKit.ts';
import { listMigrationFiles, runMigrations } from './migrate.ts';
import { startServer } from './serve.ts';
import { testCertificate } from './testCertificate.ts';
import { httpsFetch, signIn } from './testHttps.ts';
import { databaseProxy, IMPOSTORS } from './testImpostor.ts';
import { FrameInbox } from './testSupport.ts';
import { makeTempDir, removeTempDir } from '../../../scripts/lib/safe-node.mjs';

const DATABASE_URL = process.env.DATABASE_URL?.trim();
if (!DATABASE_URL && process.env.REQUIRE_POSTGRES_TESTS === '1') {
  throw new Error('REQUIRE_POSTGRES_TESTS=1 is set but DATABASE_URL is not configured');
}

const ENTRY = fileURLToPath(new URL('./hosted.ts', import.meta.url));
const NODE_ARGS = ['--experimental-strip-types'];
const ADA = { email: 'ada@northbridge.example', name: 'Ada', password: 'fictional-ada-Secret-41' };
const BEN = { email: 'ben@northbridge.example', name: 'Ben', password: 'fictional-ben-Secret-58' };
const TOTP_KEY = `fictional-totp-${randomBytes(16).toString('hex')}`;
/** The key `runMigrations` locks. */
const MIGRATION_LOCK = '724918302411891';
/** The key `acquireRecoveryLock` locks. */
const RECOVERY_LOCK = '724918302411893';
/** No wait in these tests is left without a limit. */
const within = (ms = 30_000) => ({ signal: AbortSignal.timeout(ms) });

describe('a server started without the app', () => {
  it('says it has no IPC channel and exits', async () => {
    const child = spawn(process.execPath, [...NODE_ARGS, ENTRY], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => (stderr += String(chunk)));
    const [code] = await once(child, 'close', within());
    assert.equal(code, 1);
    assert.match(stderr, /started by the redcolumn desktop app/);
  });

  it('still refuses a PDFium file it cannot use', async () => {
    const dir = makeTempDir('rc-hosted-wasm-');
    try {
      const empty = join(dir, 'empty.wasm');
      writeFileSync(empty, '');
      for (const path of [join(dir, 'absent.wasm'), empty]) {
        await assert.rejects(startServer({ DATABASE_URL: 'postgres://127.0.0.1:1/x', PDFIUM_WASM_PATH: path }), /Cannot load PDFium from/);
      }
    } finally {
      removeTempDir(dir);
    }
  });
});

describe('the hosted server (Postgres 17)', { skip: !DATABASE_URL ? 'DATABASE_URL is not set' : false }, () => {
  const tls = testCertificate();
  const databases: string[] = [];
  const running: Hosted[] = [];
  let dir: string;
  /** A database with every migration applied and two users in it. */
  let main: string;

  async function newDatabase(): Promise<string> {
    const name = `rc_hosted_${randomBytes(4).toString('hex')}`;
    const admin = createPool(DATABASE_URL!);
    await admin.query(`CREATE DATABASE ${name}`);
    await admin.end();
    databases.push(name);
    const url = new URL(DATABASE_URL!);
    url.pathname = `/${name}`;
    return url.toString();
  }

  async function query(databaseUrl: string, sql: string, values: unknown[] = []) {
    const pool = createPool(databaseUrl);
    try {
      return (await pool.query(sql, values)).rows;
    } finally {
      await pool.end();
    }
  }

  /** Waits until this many sessions of the database wait for `event`. */
  async function waiting(databaseUrl: string, event: 'advisory' | 'PgSleep', count: number) {
    const sql = `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event = $1`;
    for (const deadline = Date.now() + 30_000; (await query(databaseUrl, sql, [event])).length < count; await sleep(50)) {
      assert.ok(Date.now() < deadline, `nothing waits for ${event}`);
    }
  }

  function settings(databaseUrl: string, more: Record<string, string> = {}): Record<string, string> {
    return {
      DATABASE_URL: databaseUrl,
      HOST: '127.0.0.1',
      PORT: '0',
      BLOB_DIR: join(dir, 'blobs'),
      COOKIE_SECURE: 'true',
      TRUST_PROXY: 'false',
      TOTP_ENCRYPTION_KEY: TOTP_KEY,
      DESKTOP_DIRECT_AUTH: 'true',
      ...more,
    };
  }

  function launch(options: SpawnOptions = {}): Hosted {
    const hosted = spawnHosted([...NODE_ARGS, ENTRY], options);
    running.push(hosted);
    return hosted;
  }

  async function startReady(databaseUrl = main, options: SpawnOptions = {}, more: Record<string, string> = {}) {
    const hosted = launch(options);
    hosted.send({ type: 'start', env: settings(databaseUrl, more), tls });
    const { port } = await hosted.next('ready');
    return { hosted, port, base: `https://127.0.0.1:${port}` };
  }

  async function openSocket(base: string, cookie: string, ca = tls.cert) {
    const ws = new WebSocket(`${base.replace('https', 'wss')}/ws`, { ca, headers: { cookie } });
    const inbox = new FrameInbox(ws);
    // Bounded, so that a server that never closes it fails the test instead of hanging it.
    const closed = new Promise<number>((resolve, reject) => {
      const timer = setTimeout(reject, 30_000, new Error('the socket was not closed'));
      ws.once('close', (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
    closed.catch(() => {});
    await once(ws, 'open', within());
    ws.send(JSON.stringify({ type: 'ping' }));
    await inbox.next((frame) => frame.type === 'pong', 'a pong');
    return { ws, inbox, closed };
  }

  before(async () => {
    dir = makeTempDir('rc-hosted-');
    main = await newDatabase();
    const { db, pool, close } = createDb(main);
    await runMigrations(pool);
    await createLocalUser(db, ADA);
    await createLocalUser(db, BEN);
    await close();
  });

  after(async () => {
    for (const { child } of running) child.kill('SIGKILL');
    const admin = createPool(DATABASE_URL!);
    for (const name of databases) await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.end();
    removeTempDir(dir);
  });

  describe('over TLS', () => {
    let hosted: Hosted;
    let base: string;
    let port: number;

    before(async () => {
      // Environment settings pg would follow, which have no effect.
      ({ hosted, base, port } = await startReady(main, {
        env: {
          ...process.env,
          PGSSLMODE: 'require',
          PGOPTIONS: '-c default_transaction_read_only=on',
          DATABASE_URL: 'postgres://127.0.0.1:1/elsewhere',
          PORT: '1',
        },
      }));
    });
    after(async () => {
      hosted.send({ type: 'stop' });
      await hosted.ended();
    });

    it('answers HTTPS and signs a person in', async () => {
      assert.equal((await httpsFetch(`${base}/readyz`, tls.cert)).status, 200);
      assert.match((await httpsFetch(`${base}/`, tls.cert)).text, /redcolumn desktop app/);
      assert.ok(await signIn(base, tls.cert, ADA.email, ADA.password));
    });

    it('counts people and connections, and names nobody', async () => {
      const status = async () => {
        hosted.messages.splice(0);
        hosted.send({ type: 'status' });
        return hosted.next('status');
      };
      assert.deepEqual(await status(), { type: 'status', people: 0, connections: 0 });
      const ada = await signIn(base, tls.cert, ADA.email, ADA.password);
      const sockets = [await openSocket(base, ada), await openSocket(base, ada)];
      assert.deepEqual(await status(), { type: 'status', people: 1, connections: 2 });
      sockets.push(await openSocket(base, await signIn(base, tls.cert, BEN.email, BEN.password)));
      assert.deepEqual(await status(), { type: 'status', people: 2, connections: 3 });
      // Left out, with every connection of theirs.
      const rows = await query(main, 'SELECT id FROM users WHERE email = $1', [ADA.email]);
      hosted.messages.splice(0);
      hosted.send({ type: 'status', except: (rows[0] as { id: string }).id });
      assert.deepEqual(await hosted.next('status'), { type: 'status', people: 1, connections: 1 });
      for (const { ws, closed } of sockets) {
        ws.close();
        await closed;
      }
    });

    it('changes its certificate without dropping an open socket, and keeps it after a bad one', async () => {
      const cookie = await signIn(base, tls.cert, ADA.email, ADA.password);
      const open = await openSocket(base, cookie);
      const next = testCertificate();
      const served = () => certificateAt(port, [tls.cert, next.cert]);
      const fingerprint = (pem: string) => new X509Certificate(pem).fingerprint256;

      hosted.send({ type: 'tls', ...next });
      for (const deadline = Date.now() + 5000; (await served()) !== fingerprint(next.cert); await sleep(20)) {
        assert.ok(Date.now() < deadline, 'the certificate did not change');
      }
      open.ws.send(JSON.stringify({ type: 'ping' }));
      await open.inbox.next((frame) => frame.type === 'pong', 'a pong on the old connection');
      assert.equal((await httpsFetch(`${base}/healthz`, next.cert)).status, 200);

      // A key that does not fit the certificate, then a message of the wrong shape.
      hosted.send({ type: 'tls', key: testCertificate().key, cert: next.cert });
      hosted.send({ type: 'tls', key: 'none', cert: 'none' });
      hosted.send({ type: 'restart' });
      hosted.send({ type: 'status' });
      await hosted.next('status');
      assert.equal(await served(), fingerprint(next.cert));
      open.ws.close();
      await open.closed;
      hosted.send({ type: 'tls', ...tls });
    });
  });

  it('lets only a server admin create projects until the app says otherwise, without a restart', async () => {
    const hosted = launch();
    hosted.send({ type: 'start', env: settings(main), tls });
    // Said once the data has been looked at, before the port is open.
    await hosted.next('checked');
    const { port } = await hosted.next('ready');
    const base = `https://127.0.0.1:${port}`;
    const cookie = await signIn(base, tls.cert, ADA.email, ADA.password);
    const create = async (name: string) =>
      (await httpsFetch(`${base}/api/projects`, tls.cert, { method: 'POST', headers: { 'content-type': 'application/json', origin: base, cookie }, body: JSON.stringify({ name }) })).status;
    const change = async (value: string) => {
      hosted.messages.splice(0);
      hosted.send({ type: 'project-creation', value });
      assert.deepEqual(await hosted.next('project-creation'), { type: 'project-creation', value });
    };
    // A start message that says nothing about it is not a reason to let everyone.
    assert.equal(await create('Kestrel Road'), 403);
    await change('everyone');
    assert.equal(await create('Kestrel Road'), 201);
    await change('admins');
    assert.equal(await create('Quay Offices'), 403);
    hosted.send({ type: 'stop' });
    await hosted.ended();

    const open = launch();
    open.send({ type: 'start', env: settings(main), tls, projectCreation: 'everyone' });
    const second = await open.next('ready');
    const at = `https://127.0.0.1:${second.port}`;
    const again = await signIn(at, tls.cert, ADA.email, ADA.password);
    const made = await httpsFetch(`${at}/api/projects`, tls.cert, { method: 'POST', headers: { 'content-type': 'application/json', origin: at, cookie: again }, body: JSON.stringify({ name: 'Harbour Yard' }) });
    assert.equal(made.status, 201);
    open.send({ type: 'stop' });
    await open.ended();
  });

  it('says who it is in /config.json, from the start message on, and keeps it through a bad or other message', async () => {
    const id = 'h'.repeat(43);
    const first = { id, name: 'Studio PC', addresses: ['studio-pc:47321'] };
    const hosted = launch();
    hosted.send({ type: 'start', env: settings(main), tls, identity: first });
    const { port } = await hosted.next('ready');
    const host = async () => JSON.parse((await httpsFetch(`https://127.0.0.1:${port}/config.json`, tls.cert)).text).host;
    // Asked for from the first request: the start message carried it.
    assert.deepEqual(await host(), first);

    const moved = { id, name: 'Studio PC', addresses: ['10.0.0.7:47321', 'studio-pc:47321'] };
    hosted.send({ type: 'identity', ...moved });
    // Not an identity, and not taken for a certificate.
    hosted.send({ type: 'identity', id: 'short' });
    hosted.send({ type: 'status' });
    await hosted.next('status');
    assert.deepEqual(await host(), moved);
    assert.equal((await httpsFetch(`https://127.0.0.1:${port}/healthz`, tls.cert)).status, 200);
    assert.doesNotMatch(hosted.output(), /Kept the old certificate/);

    // No address another computer could use: the old ones are dropped, and that is said once.
    hosted.send({ type: 'identity', id, name: 'Studio PC', addresses: [] });
    hosted.send({ type: 'identity', id, name: 'Studio PC', addresses: ['example.com:47321'] });
    hosted.send({ type: 'status' });
    await hosted.next('status');
    assert.equal(await host(), undefined);
    hosted.send({ type: 'stop' });
    await hosted.ended();
    assert.equal(hosted.output().split('Saying nothing about where this computer is').length - 1, 1);
  });

  /**
   * The fingerprint of the certificate served, which has to be one of `expected`. Each is tried alone:
   * they share a name, and of two authorities with one name OpenSSL may look at the wrong one only.
   */
  async function certificateAt(port: number, expected: string[]): Promise<string> {
    let refused: unknown;
    for (const cert of expected) {
      try {
        return await new Promise((resolve, reject) => {
          const socket = tlsConnect({ host: '127.0.0.1', port, ca: cert }, () => {
            resolve(new X509Certificate(socket.getPeerCertificate().raw).fingerprint256);
            socket.end();
          });
          socket.on('error', reject);
          socket.setTimeout(10_000, () => socket.destroy(new Error('no handshake')));
        });
      } catch (err) {
        if (!['DEPTH_ZERO_SELF_SIGNED_CERT', 'CERT_SIGNATURE_FAILURE'].includes((err as NodeJS.ErrnoException).code ?? '')) throw err;
        refused = err;
      }
    }
    throw refused;
  }

  describe('its certificate', () => {
    it('is the one sent while the server was starting', async () => {
      const hosted = launch();
      const next = testCertificate();
      hosted.send({ type: 'start', env: settings(main), tls });
      hosted.send({ type: 'tls', ...next });
      const { port } = await hosted.next('ready');
      assert.equal(await certificateAt(port, [tls.cert, next.cert]), new X509Certificate(next.cert).fingerprint256);
      hosted.send({ type: 'stop' });
      await hosted.ended();
    });

    it('still takes nothing older than TLS 1.2 once it is replaced', async () => {
      // As Node started to allow TLS 1.0 would be, so that only the server's own minimum refuses it.
      const { hosted, port } = await startReady(main, {
        execArgv: ['--tls-min-v1.0', '--tls-cipher-list=DEFAULT@SECLEVEL=0'],
      });
      const next = testCertificate();
      hosted.send({ type: 'tls', ...next });
      for (const deadline = Date.now() + 5000; (await certificateAt(port, [tls.cert, next.cert])) !== new X509Certificate(next.cert).fingerprint256; ) {
        assert.ok(Date.now() < deadline, 'the certificate did not change');
        await sleep(20);
      }
      const old = new Promise<void>((resolve, reject) => {
        const socket = tlsConnect(
          { host: '127.0.0.1', port, ca: next.cert, minVersion: 'TLSv1', maxVersion: 'TLSv1.1', ciphers: 'DEFAULT@SECLEVEL=0' },
          () => {
            resolve();
            socket.end();
          },
        );
        socket.on('error', reject);
        socket.setTimeout(10_000, () => socket.destroy(new Error('no handshake')));
      });
      await assert.rejects(old, /protocol version/i);
      hosted.send({ type: 'stop' });
      await hosted.ended();
    });
  });

  describe('its limits', () => {
    it('gives a request ten minutes to arrive, and holds 1024 connections', async () => {
      const report = join(dir, 'limits.mjs');
      writeFileSync(
        report,
        `import net from 'node:net';
const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function (...args) {
  this.once('listening', () => process.stderr.write(\`limits \${this.requestTimeout} \${this.maxConnections}\\n\`));
  return listen.apply(this, args);
};
`,
      );
      const { hosted } = await startReady(main, { execArgv: ['--import', pathToFileURL(report).href] });
      assert.match(hosted.output(), /limits 600000 1024/);
      hosted.send({ type: 'stop' });
      await hosted.ended();
    });

    /** Raw connections that start no TLS, and whether the server has closed each. */
    async function connections(port: number, count: number) {
      const made = Array.from({ length: count }, () => {
        const socket = connect(port, '127.0.0.1');
        const state = { socket, closed: false };
        socket.on('error', () => {});
        socket.on('close', () => (state.closed = true));
        socket.resume();
        return state;
      });
      await Promise.all(made.map(({ socket }) => once(socket, 'connect', within()).catch(() => {})));
      await sleep(500);
      return made;
    }

    it('lets this machine hold more than one address may elsewhere, and says once when all are taken', async () => {
      const { hosted, port } = await startReady();
      const held = await connections(port, 1024);
      try {
        assert.equal(held.filter((c) => c.closed).length, 0);
        const more = await connections(port, 3);
        assert.equal(more.filter((c) => c.closed).length, 3);
        assert.equal(hosted.output().split('too many are open').length - 1, 1);
        assert.match(hosted.output(), /"address":"127\.0\.0\.1"[^\n]*too many are open/);
      } finally {
        for (const { socket } of held) socket.destroy();
        hosted.send({ type: 'stop' });
        await hosted.ended();
      }
    });

    it('cuts no WebSocket that stays longer than a request may', async () => {
      const server = await startServer(settings(main), {
        tls,
        logger: createLogger('silent'),
        requestTimeoutMs: 1000,
      });
      try {
        const base = `https://127.0.0.1:${(server.app.server.address() as AddressInfo).port}`;
        const socket = await openSocket(base, await signIn(base, tls.cert, ADA.email, ADA.password));
        await sleep(3500);
        socket.ws.send(JSON.stringify({ type: 'ping' }));
        await socket.inbox.next((frame) => frame.type === 'pong', 'a pong after the limit');
        socket.ws.close();
        await socket.closed;
      } finally {
        await server.stop();
      }
    });
  });

  describe('stopping', () => {
    /** A sign-in whose body arrives in two parts. */
    function slowSignIn(base: string) {
      const body = JSON.stringify({ email: ADA.email, password: ADA.password });
      const sent = request(`${base}/auth/login`, {
        ca: tls.cert,
        agent: false,
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': String(body.length), origin: base },
      });
      const answered = new Promise<number | string>((resolve) => {
        sent.on('response', (res) => {
          res.resume();
          resolve(res.statusCode!);
        });
        sent.on('error', (err) => resolve((err as NodeJS.ErrnoException).code ?? err.message));
      });
      sent.setTimeout(20_000, () => sent.destroy(new Error('no answer')));
      sent.write(body.slice(0, 10));
      return { answered, finish: () => sent.end(body.slice(10)) };
    }

    it('lets an open request finish, closes WebSockets with 1001, and takes a second stop quietly', async () => {
      const { hosted, base } = await startReady();
      const socket = await openSocket(base, await signIn(base, tls.cert, ADA.email, ADA.password));
      const slow = slowSignIn(base);
      await sleep(300);
      hosted.send({ type: 'stop' });
      hosted.send({ type: 'stop' });
      assert.equal(await socket.closed, 1001);
      slow.finish();
      assert.equal(await slow.answered, 200);
      await hosted.next('stopped');
      assert.equal(await hosted.ended(), 0);
      assert.equal(hosted.messages.filter((m) => m.type === 'stopped').length, 1);
    });

    it('does not wait for a request that never ends', async () => {
      const { hosted, base } = await startReady();
      const slow = slowSignIn(base);
      await sleep(300);
      const began = Date.now();
      hosted.send({ type: 'stop' });
      assert.equal(await hosted.ended(), 0);
      assert.ok(Date.now() - began < 5000, `${Date.now() - began} ms`);
      await hosted.next('stopped');
      assert.equal(typeof (await slow.answered), 'string');
    });

    it('stops by itself when the channel closes during a request and a WebSocket', async () => {
      const { hosted, base } = await startReady();
      const socket = await openSocket(base, await signIn(base, tls.cert, ADA.email, ADA.password));
      const slow = slowSignIn(base);
      await sleep(300);
      const began = Date.now();
      hosted.child.disconnect();
      assert.equal(await socket.closed, 1001);
      assert.equal(await hosted.ended(5000), 0);
      assert.ok(Date.now() - began < 5000);
      await slow.answered;
    });

    for (const how of ['stop', 'disconnect'] as const) {
      it(`ends cleanly on ${how} with a connection that never starts TLS`, async () => {
        const { hosted, port } = await startReady();
        const bare = connect(port, '127.0.0.1');
        bare.on('error', () => {});
        try {
          await once(bare, 'connect', within());
          await sleep(300);
          const began = Date.now();
          if (how === 'stop') hosted.send({ type: 'stop' });
          else hosted.child.disconnect();
          assert.equal(await hosted.ended(15_000), 0);
          assert.ok(Date.now() - began < 5000, `${Date.now() - began} ms`);
          if (how === 'stop') await hosted.next('stopped');
        } finally {
          bare.destroy();
        }
      });
    }

    it('ends within five seconds of its parent being killed', async () => {
      const parent = join(dir, 'parent.mjs');
      // Stands in for the app: starts the server and says when it is ready.
      writeFileSync(
        parent,
        `import { spawn } from 'node:child_process';
process.once('message', ({ args, start }) => {
  const child = spawn(process.execPath, args, { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  child.on('message', (m) => m.type === 'ready' && process.send({ pid: child.pid, port: m.port }));
  child.send(start);
});
`,
      );
      const app = spawn(process.execPath, [parent], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
      app.send({ args: [...NODE_ARGS, ENTRY], start: { type: 'start', env: settings(main), tls } });
      const [{ pid, port }] = (await once(app, 'message', within()).catch((err: unknown) => {
        app.kill('SIGKILL');
        throw err;
      })) as [{ pid: number; port: number }];
      const alive = () => {
        try {
          // In a container nobody may collect an orphan: ended, it stays listed as a zombie.
          if (process.platform === 'linux' && readFileSync(`/proc/${pid}/stat`, 'utf8').includes(') Z ')) return false;
          return process.kill(pid, 0);
        } catch {
          return false;
        }
      };
      try {
        assert.equal((await httpsFetch(`https://127.0.0.1:${port}/healthz`, tls.cert)).status, 200);
        app.kill('SIGKILL');
        const began = Date.now();
        while (alive()) {
          assert.ok(Date.now() - began < 5000, 'the server outlived its parent');
          await sleep(50);
        }
      } finally {
        app.kill('SIGKILL');
        if (alive()) process.kill(pid, 'SIGKILL');
      }
    });

    it('stops during startup, while waiting to migrate', async () => {
      const url = await newDatabase();
      const holder = createPool(url);
      const client = await holder.connect();
      try {
        await client.query('SELECT pg_advisory_lock($1::bigint)', [MIGRATION_LOCK]);
        for (const [i, end] of ['disconnect', 'stop'].entries()) {
          const hosted = launch();
          hosted.send({ type: 'start', env: settings(url, { AUTO_MIGRATE: 'true' }), tls });
          // The one that ended before may still be listed.
          await waiting(url, 'advisory', i + 1);
          const began = Date.now();
          if (end === 'stop') hosted.send({ type: 'stop' });
          else hosted.child.disconnect();
          await hosted.ended(end === 'stop' ? 15_000 : 5000);
          assert.ok(Date.now() - began < (end === 'stop' ? 12_000 : 5000), `${end}: ${Date.now() - began} ms`);
          assert.ok(!hosted.output().includes('Server listening'), hosted.output());
        }
      } finally {
        client.release();
        await holder.end();
      }
    });

    /** Holds the lock that `key` names while `run` runs, which may let it go sooner. */
    async function holding(url: string, key: string, run: (release: () => Promise<void>) => Promise<void>) {
      const holder = createPool(url);
      const client = await holder.connect();
      try {
        await client.query('SELECT pg_advisory_lock($1::bigint)', [key]);
        await run(async () => void (await client.query('SELECT pg_advisory_unlock($1::bigint)', [key])));
      } finally {
        client.release(true);
        await holder.end();
      }
    }

    /** Waits until this many sessions have asked for a lock that another holds, and not got it. */
    async function tried(databaseUrl: string) {
      const sql = `SELECT 1 FROM pg_stat_activity
        WHERE datname = current_database() AND query LIKE 'SELECT pg_try_advisory_lock%'`;
      for (const deadline = Date.now() + 30_000; (await query(databaseUrl, sql)).length === 0; await sleep(20)) {
        assert.ok(Date.now() < deadline, 'nothing asks for the recovery lock');
      }
    }

    /** A record of an attempt on a revision that is not there, which recovery removes. */
    function leftAttempt(name: string) {
      const blobDir = join(dir, name);
      const path = `${blobDir}.pdf-attempts.json`;
      writeFileSync(path, JSON.stringify({ gone: { count: 1, at: Date.now() } }));
      return { blobDir, there: () => readdirSync(dir).includes(`${name}.pdf-attempts.json`) };
    }

    async function emptyMigrated() {
      const url = await newDatabase();
      const pool = createPool(url);
      await runMigrations(pool);
      await pool.end();
      return url;
    }

    it('opens no port and recovers nothing when told to stop while starting', async () => {
      const url = await emptyMigrated();
      const attempt = leftAttempt('stopped-starting');
      await holding(url, RECOVERY_LOCK, async (release) => {
        const hosted = launch();
        hosted.send({ type: 'start', env: settings(url, { BLOB_DIR: attempt.blobDir }), tls });
        await tried(url);
        hosted.send({ type: 'stop' });
        // Before the server gives up on the lock.
        await sleep(200);
        await release();
        await hosted.next('stopped');
        assert.equal(await hosted.ended(), 0);
        assert.ok(!hosted.output().includes('Server listening'), hosted.output());
        assert.ok(attempt.there(), 'unfinished work was recovered');
      });
    });

    it('keeps a change of who may create projects that is sent while the server starts', async () => {
      await holding(main, RECOVERY_LOCK, async (release) => {
        const hosted = launch();
        hosted.send({ type: 'start', env: settings(main), tls });
        // The server has been built with the choice as it was, and now waits for the lock.
        await tried(main);
        hosted.send({ type: 'project-creation', value: 'everyone' });
        await hosted.next('project-creation');
        await release();
        const { port } = await hosted.next('ready');
        const base = `https://127.0.0.1:${port}`;
        const cookie = await signIn(base, tls.cert, ADA.email, ADA.password);
        const made = await httpsFetch(`${base}/api/projects`, tls.cert, { method: 'POST', headers: { 'content-type': 'application/json', origin: base, cookie }, body: JSON.stringify({ name: 'Mill Lane' }) });
        assert.equal(made.status, 201);
        hosted.send({ type: 'stop' });
        await hosted.ended();
      });
    });

    it('asks for no recovery lock once stopped', async () => {
      const url = await emptyMigrated();
      const logged: string[] = [];
      const logger = createLogger('info', { write: (line: string) => void logged.push(line) });
      await holding(url, RECOVERY_LOCK, async () => {
        await assert.rejects(startServer(settings(url), { logger, signal: AbortSignal.abort() }), { name: 'AbortError' });
      });
      assert.deepEqual(logged, []);
    });

    it('opens no port when told to stop while recovering', async () => {
      const url = await emptyMigrated();
      const stop = new AbortController();
      const logged: string[] = [];
      const logger = createLogger('info', { write: (line: string) => void logged.push(line) });
      const Client = class extends pg.Client {
        override query(...args: unknown[]): never {
          const text = typeof args[0] === 'string' ? args[0] : (args[0] as { text?: string }).text;
          // What recovery asks first.
          if (text?.includes('"document_uploads"')) stop.abort();
          return (super.query as (...all: unknown[]) => never).apply(this, args);
        }
      };
      const started = startServer(settings(url), { logger, signal: stop.signal, Client });
      await assert.rejects(
        started.then((server) => server.stop()),
        { name: 'AbortError' },
      );
      assert.ok(stop.signal.aborted);
      assert.ok(!logged.join('').includes('Server listening'), logged.join(''));
    });

    it('says the data is ready once its migrations are in, before it listens', async () => {
      const url = await newDatabase();
      const hosted = launch();
      hosted.send({ type: 'start', env: settings(url, { AUTO_MIGRATE: 'true' }), tls });
      await hosted.next('checked');
      assert.equal((await query(url, 'SELECT version FROM schema_migrations')).length, listMigrationFiles().length);
      await hosted.next('ready');
      hosted.send({ type: 'stop' });
      await hosted.next('stopped');
      assert.equal(await hosted.ended(), 0);
    });

    it('stops during a migration, starting no further one', async () => {
      const url = await newDatabase();
      await query(url, `
        CREATE SEQUENCE slow_once;
        CREATE FUNCTION slow_index() RETURNS event_trigger LANGUAGE plpgsql AS $$
          BEGIN IF nextval('public.slow_once') = 1 THEN PERFORM pg_sleep(2); END IF; END $$;
        CREATE EVENT TRIGGER slow ON ddl_command_start WHEN TAG IN ('CREATE INDEX') EXECUTE FUNCTION slow_index();`);
      const hosted = launch();
      hosted.send({ type: 'start', env: settings(url, { AUTO_MIGRATE: 'true' }), tls });
      await waiting(url, 'PgSleep', 1);
      // Not said while the data is still being changed.
      assert.ok(!hosted.messages.some((message) => message.type === 'checked'));
      hosted.send({ type: 'stop' });
      await hosted.next('stopped');
      assert.equal(await hosted.ended(), 0);
      assert.ok(!hosted.output().includes('Server listening'), hosted.output());
      const applied = await query(url, 'SELECT version FROM schema_migrations');
      assert.ok(applied.length < listMigrationFiles().length, `${applied.length} applied`);
    });

    it('leaves no migration half done when it ends during one', async () => {
      const url = await newDatabase();
      // The first index a migration creates takes longer than the server has.
      await query(url, `
        CREATE SEQUENCE slow_once;
        CREATE FUNCTION slow_index() RETURNS event_trigger LANGUAGE plpgsql AS $$
          BEGIN IF nextval('public.slow_once') = 1 THEN PERFORM pg_sleep(8); END IF; END $$;
        CREATE EVENT TRIGGER slow ON ddl_command_start WHEN TAG IN ('CREATE INDEX') EXECUTE FUNCTION slow_index();`);
      const hosted = launch();
      hosted.send({ type: 'start', env: settings(url, { AUTO_MIGRATE: 'true' }), tls });
      await waiting(url, 'PgSleep', 1);
      const began = Date.now();
      hosted.child.disconnect();
      await hosted.ended(5000);
      assert.ok(Date.now() - began < 5000);
      // PostgreSQL rolls the file back once its statement ends and finds nobody there.
      const sleeping = `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event = 'PgSleep'`;
      for (const deadline = Date.now() + 30_000; (await query(url, sleeping)).length > 0; await sleep(200)) {
        assert.ok(Date.now() < deadline);
      }
      await query(url, 'DROP EVENT TRIGGER slow');
      const pool = createPool(url);
      try {
        const result = await runMigrations(pool);
        assert.equal(result.alreadyApplied.length + result.appliedNow.length, listMigrationFiles().length);
        assert.ok(result.appliedNow.length > 0);
      } finally {
        await pool.end();
      }
    });

    it('starts no further migration once stopped', async () => {
      const url = await newDatabase();
      const two = join(dir, 'two');

      mkdirSync(two, { recursive: true });
      writeFileSync(join(two, '0001_first.sql'), 'SELECT pg_sleep(2); CREATE TABLE first (id int);');
      writeFileSync(join(two, '0002_second.sql'), 'CREATE TABLE second (id int);');
      const pool = createPool(url);
      const stop = new AbortController();
      const run = runMigrations(pool, two, stop.signal);
      const refused = assert.rejects(run, { name: 'AbortError' });
      await waiting(url, 'PgSleep', 1);
      stop.abort();
      await refused;
      await pool.end();
      assert.deepEqual(await query(url, 'SELECT version FROM schema_migrations'), [{ version: '0001' }]);
    });
  });

  describe('a database that stops answering, its connections still open', () => {
    async function frozen(run: (database: Awaited<ReturnType<typeof databaseProxy>>) => Promise<void>) {
      const database = await databaseProxy(main);
      try {
        await run(database);
      } finally {
        database.close();
      }
    }

    it('is reported lost by a running server, which then ends', () =>
      frozen(async (database) => {
        const { hosted } = await startReady(database.url);
        database.become('frozen');
        const failed = await hosted.next('failed', 60_000);
        assert.equal(failed.code, 'database');
        assert.equal(await hosted.ended(), 1);
      }));

    it('does not keep a stop from being answered', () =>
      frozen(async (database) => {
        const { hosted } = await startReady(database.url);
        database.become('frozen');
        hosted.send({ type: 'stop' });
        await hosted.next('stopped', 12_000);
        assert.equal(await hosted.ended(), 0);
      }));

    it('is noticed during the start', () =>
      frozen(async (database) => {
        // Once the start has made its first connection and more.
        database.becomeAfter('app_grant_reader', 'frozen');
        const hosted = launch();
        hosted.send({ type: 'start', env: settings(database.url), tls });
        assert.equal((await hosted.next('failed', 60_000)).code, 'database');
        assert.equal(await hosted.ended(), 1);
        assert.ok(!hosted.output().includes('Server listening'), hosted.output());
      }));
  });

  describe('a short loss of the database', () => {
    /** Ends every backend of the database that `where` matches, as a restart ends them all. */
    const terminate = (url: string, where: string) =>
      query(
        url,
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
         WHERE datname = current_database() AND pid <> pg_backend_pid() AND ${where}`,
      );

    it('fails the request under way, and the server carries on', async () => {
      const { hosted, base } = await startReady();
      const holder = createPool(main);
      const client = await holder.connect();
      try {
        await client.query('BEGIN');
        await client.query('LOCK TABLE users IN ACCESS EXCLUSIVE MODE');
        const answer = signIn(base, tls.cert, ADA.email, ADA.password).then(() => 'signed in', () => 'failed');
        for (const deadline = Date.now() + 10_000; (await terminate(main, `wait_event_type = 'Lock'`)).length === 0; await sleep(20)) {
          assert.ok(Date.now() < deadline, 'the sign-in never waited');
        }
        assert.equal(await answer, 'failed');
        await client.query('ROLLBACK');
        await sleep(200);
        assert.ok(await signIn(base, tls.cert, ADA.email, ADA.password));
        assert.ok(!hosted.messages.some((m) => m.type === 'failed'), JSON.stringify(hosted.messages));
      } finally {
        client.release(true);
        await holder.end();
        hosted.send({ type: 'stop' });
        await hosted.ended();
      }
    });

    it('during the start is reported as the database', async () => {
      const url = await newDatabase();
      const holder = createPool(url);
      const client = await holder.connect();
      try {
        await client.query('SELECT pg_advisory_lock($1::bigint)', [MIGRATION_LOCK]);
        const hosted = launch();
        hosted.send({ type: 'start', env: settings(url, { AUTO_MIGRATE: 'true' }), tls });
        await waiting(url, 'advisory', 1);
        await terminate(url, `wait_event = 'advisory'`);
        assert.equal((await hosted.next('failed')).code, 'database');
        assert.equal(await hosted.ended(), 1);
      } finally {
        client.release(true);
        await holder.end();
      }
    });
  });

  describe('a start that fails', () => {
    async function refused(env: Record<string, string>, pair = tls) {
      const hosted = launch();
      hosted.send({ type: 'start', env, tls: pair });
      const failed = await hosted.next('failed');
      assert.equal(await hosted.ended(), 1);
      // A start that fails after the data was looked at has said that first.
      assert.equal(hosted.messages.filter((message) => message.type !== 'checked').length, 1);
      return { ...failed, output: hosted.output() };
    }

    it('reports the number of pending migrations and does not listen', async () => {
      const url = await newDatabase();
      // AUTO_MIGRATE left out is false.
      const hosted = launch();
      hosted.send({ type: 'start', env: settings(url), tls });
      assert.deepEqual(await hosted.next('migrations-pending'), {
        type: 'migrations-pending',
        count: readdirSync(new URL('../migrations/', import.meta.url)).filter((f) => f.endsWith('.sql')).length,
      });
      assert.equal(await hosted.ended(), 0);
      assert.ok(!hosted.output().includes('Server listening'));
      assert.deepEqual(await query(url, `SELECT to_regclass('public.schema_migrations') AS t`), [{ t: null }]);
    });

    it('names a newer database, whether or not it may migrate', async () => {
      const url = await newDatabase();
      const pool = createPool(url);
      await runMigrations(pool);
      await pool.query(`INSERT INTO schema_migrations (version, name, checksum) VALUES ('9999', 'later', 'x')`);
      await pool.end();
      for (const AUTO_MIGRATE of ['false', 'true']) {
        assert.equal((await refused(settings(url, { AUTO_MIGRATE }))).code, 'newer_database');
      }
    });

    it('names a port that is taken', async () => {
      const taken = createServer();
      taken.listen(0, '127.0.0.1');
      await once(taken, 'listening', within());
      try {
        const port = String((taken.address() as AddressInfo).port);
        assert.equal((await refused(settings(main, { PORT: port }))).code, 'port_in_use');
      } finally {
        taken.close();
      }
    });

    it('names a database it cannot reach or sign in to', async () => {
      const nothing = new URL(main);
      nothing.port = '1';
      assert.equal((await refused(settings(nothing.toString()))).code, 'database');
      const wrong = new URL(main);
      wrong.password = 'fictional-wrong-password';
      assert.equal((await refused(settings(wrong.toString()))).code, 'database');
    });

    it('keeps a setting out of the log, stack and all, as sent or trimmed', async () => {
      const failed = await refused(settings(main, { HOST: '  fictional-host.invalid  ' }));
      assert.equal(failed.code, 'unknown', failed.message);
      // The stack is there, and the name is not.
      assert.match(failed.output, /"stack":"Error: getaddrinfo \S+ \[setting\]/);
      assert.doesNotMatch(failed.message + failed.output, /fictional-host/);
    });

    it('names settings that are not valid, without repeating them', async () => {
      for (const env of [
        settings(main, { PORT: 'fictional-port' }),
        settings(main, { PUBLIC_ORIGIN: 'https://someone:fictional-origin-secret@127.0.0.1/path' }),
        settings(main, { WEB_DIST_DIR: 'fictional-folder' }),
        settings('fictional-not-a-url'),
      ]) {
        const failed = await refused(env);
        assert.equal(failed.code, 'config', failed.message);
        assert.doesNotMatch(failed.message + failed.output, /fictional-(port|origin|folder|not)/);
      }
      assert.equal((await refused(settings(main), { key: testCertificate().key, cert: tls.cert })).code, 'config');
    });
  });

  describe('whatever answers on the database port', () => {
    for (const asked of IMPOSTORS) {
      it(`gets no password or query at startup when it answers "${asked}"`, async () => {
        const database = await databaseProxy(main);
        try {
          database.become(asked);
          const hosted = launch();
          hosted.send({ type: 'start', env: settings(database.url), tls });
          assert.equal((await hosted.next('failed')).code, 'database_sign_in_refused');
          assert.equal(await hosted.ended(), 1);
          database.assertNothingGiven(asked);
        } finally {
          database.close();
        }
      });
    }

    for (const asked of ['clear', 'forged', 'unknown'] as const) {
      it(`stops a running server at once when "${asked}" takes the port over`, async () => {
        const database = await databaseProxy(main);
        try {
          const { hosted, base } = await startReady(database.url);
          database.become(asked);
          // A request makes the server connect again at once.
          await httpsFetch(`${base}/readyz`, tls.cert).catch(() => {});
          // Not after several checks have failed, which takes fifteen seconds.
          const failed = await hosted.next('failed', 2000);
          assert.equal(failed.code, 'database_sign_in_refused');
          // Why, in the log.
          assert.match(hosted.output(), asked === 'forged' ? /"errorMessage":"SASL/ : /other than SCRAM-SHA-256/);
          assert.equal(await hosted.ended(), 1);
          database.assertNothingGiven(asked);
        } finally {
          database.close();
        }
      });
    }

    for (const [connection, marker] of [
      ['that checks the migrations', 'SELECT 1'],
      ['that holds the recovery lock', 'app_grant_reader'],
    ] as const) {
      it(`gets nothing when it appears at the connection ${connection}`, async () => {
        const database = await databaseProxy(main);
        try {
          database.becomeAfter(marker, 'clear');
          const hosted = launch();
          hosted.send({ type: 'start', env: settings(database.url), tls });
          assert.equal((await hosted.next('failed')).code, 'database_sign_in_refused');
          assert.equal(await hosted.ended(), 1);
          assert.ok(!hosted.output().includes('Server listening'), hosted.output());
          assert.equal(hosted.output().includes('Could not take the recovery lock'), marker !== 'SELECT 1');
          database.assertNothingGiven('clear');
        } finally {
          database.close();
        }
      });
    }

    it('stops when the database is gone for good', async () => {
      const database = await databaseProxy(main);
      try {
        const { hosted } = await startReady(database.url);
        database.become('gone');
        assert.equal((await hosted.next('failed', 40_000)).message, 'The connection to the database was lost.');
        assert.equal(await hosted.ended(), 1);
      } finally {
        database.close();
      }
    });
  });

  describe('its log pipe', () => {
    async function busy(base: string) {
      // More than a pipe and the parent's buffer hold.
      for (let i = 0; i < 80; i++) {
        const answers = await Promise.all(Array.from({ length: 10 }, () => httpsFetch(`${base}/healthz?${'x'.repeat(100)}`, tls.cert)));
        assert.ok(answers.every((answer) => answer.status === 200));
      }
    }

    it('may fill up: the server still answers and stops', async () => {
      const { hosted, base } = await startReady(main, { unread: true });
      await busy(base);
      hosted.send({ type: 'stop' });
      await hosted.next('stopped');
      await hosted.ended();
    });

    it('may be closed: the server carries on', async () => {
      const { hosted, base } = await startReady();
      hosted.child.stdout!.destroy();
      hosted.child.stderr!.destroy();
      await busy(base);
      hosted.send({ type: 'stop' });
      assert.equal(await hosted.ended(), 0);
    });
  });

  // Last, so that it reads what every server above wrote and sent.
  it('put no password or key in any log or message', () => {
    const everything = transcript.join('\n');
    assert.ok(everything.includes('Server listening'));
    const password = new URL(main).password;
    for (const secret of [password, TOTP_KEY, tls.key.split('\n')[1]!, 'fictional-wrong-password', ADA.password, BEN.password]) {
      assert.ok(!everything.includes(secret), `${secret.slice(0, 6)}... appears`);
    }
  });
});
