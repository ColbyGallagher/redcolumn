// buildServer with a key and certificate. None of this reaches the database.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:https';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { after, before, describe, it } from 'node:test';
import tlsModule, { connect } from 'node:tls';
import { WebSocket } from 'ws';
import { buildServer, type ServerInstance } from './app.ts';
import { loadConfig } from './config.ts';
import { createDb, type DbHandle } from './db.ts';
import { createLogger } from './logger.ts';
import { httpsFetch } from './testHttps.ts';
import { testCertificate } from './testCertificate.ts';

describe('a server given a certificate', () => {
  const tls = testCertificate();
  const defaults = { minimum: tlsModule.DEFAULT_MIN_VERSION, ciphers: tlsModule.DEFAULT_CIPHERS };
  let database: DbHandle;
  let server: ServerInstance;
  let port: number;

  before(async () => {
    // As Node started to allow TLS 1.0 would be: the server sets its own minimum. OpenSSL's default
    // security level would refuse old versions by itself.
    tlsModule.DEFAULT_MIN_VERSION = 'TLSv1';
    tlsModule.DEFAULT_CIPHERS = 'DEFAULT@SECLEVEL=0';
    const config = loadConfig({ DATABASE_URL: 'postgres://127.0.0.1:1/x' });
    database = createDb(config.databaseUrl);
    server = buildServer({ config, ...database, logger: createLogger('silent'), tls, frontPage: true });
    await server.app.listen({ host: '127.0.0.1', port: 0 });
    port = (server.app.server.address() as AddressInfo).port;
  });

  after(async () => {
    tlsModule.DEFAULT_MIN_VERSION = defaults.minimum;
    tlsModule.DEFAULT_CIPHERS = defaults.ciphers;
    await server.app.close();
    await database.close();
  });

  function handshake(options: object) {
    return new Promise<{ protocol: string | null; alpn: string | false | null }>((resolve, reject) => {
      const socket = connect({ host: '127.0.0.1', port, ca: tls.cert, ...options }, () => {
        resolve({ protocol: socket.getProtocol(), alpn: socket.alpnProtocol });
        socket.end();
      });
      socket.on('error', reject);
    });
  }

  it('takes TLS 1.2 and nothing older, and speaks HTTP/1.1', async () => {
    const old = { minVersion: 'TLSv1', maxVersion: 'TLSv1.1', ciphers: 'DEFAULT@SECLEVEL=0' };
    await assert.rejects(handshake(old), /protocol version/i);
    assert.equal((await handshake({ maxVersion: 'TLSv1.2' })).protocol, 'TLSv1.2');
    assert.equal((await handshake({ ALPNProtocols: ['h2', 'http/1.1'] })).alpn, 'http/1.1');
  });

  it('answers HTTPS, and wss asks who is there', async () => {
    assert.equal((await httpsFetch(`https://127.0.0.1:${port}/healthz`, tls.cert)).status, 200);
    const socket = new WebSocket(`wss://127.0.0.1:${port}/ws`, { ca: tls.cert });
    const [err] = await once(socket, 'error', { signal: AbortSignal.timeout(20_000) });
    assert.match((err as Error).message, /401/);
  });

  it('sends a person at / to the desktop app, with the security headers and no script', async () => {
    const page = await httpsFetch(`https://127.0.0.1:${port}/`, tls.cert);
    assert.equal(page.status, 200);
    assert.match(page.text, /Open this workspace in the redcolumn desktop app\./);
    assert.doesNotMatch(page.text, /<script/i);
    assert.equal(page.headers['content-type'], 'text/html; charset=utf-8');
    assert.match(String(page.headers['content-security-policy']), /default-src 'none'/);
    assert.equal(page.headers['x-content-type-options'], 'nosniff');
    assert.equal(page.headers['x-frame-options'], 'DENY');
    assert.equal(page.headers['referrer-policy'], 'no-referrer');
    assert.match(String(page.headers['strict-transport-security']), /max-age=/);
  });
});

describe('the limits a server can be given', () => {
  const tls = testCertificate();

  async function listening(limits: { requestTimeoutMs?: number; maxConnections?: number }) {
    const config = loadConfig({ DATABASE_URL: 'postgres://127.0.0.1:1/x' });
    const database = createDb(config.databaseUrl);
    const { app } = buildServer({ config, ...database, logger: createLogger('silent'), tls, ...limits });
    // Sends for longer than the request has.
    app.get('/drip', async () =>
      Readable.from(
        (async function* () {
          for (let i = 0; i < 6; i++) {
            await sleep(500);
            yield 'drop;';
          }
        })(),
      ),
    );
    await app.listen({ host: '127.0.0.1', port: 0 });
    const port = (app.server.address() as AddressInfo).port;
    const close = async () => {
      app.server.closeAllConnections();
      await app.close();
      await database.close();
    };
    return { app, port, base: `https://127.0.0.1:${port}`, close };
  }

  it('has none unless given them', async () => {
    const { app, close } = await listening({});
    try {
      assert.equal(app.server.requestTimeout, 0);
      assert.equal(app.server.maxConnections, undefined);
    } finally {
      await close();
    }
  });

  it('cuts a body that takes too long, and not a long download', async () => {
    const { base, close } = await listening({ requestTimeoutMs: 1000 });
    try {
      const sent = request(`${base}/auth/login`, {
        ca: tls.cert,
        agent: false,
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': '100' },
      });
      const answered = new Promise<number | string>((resolve) => {
        sent.on('response', (res) => {
          res.resume();
          resolve(res.statusCode!);
        });
        sent.on('error', (err) => resolve((err as NodeJS.ErrnoException).code ?? err.message));
      });
      sent.setTimeout(10_000, () => sent.destroy(new Error('not cut')));
      sent.write('{');
      const [download, upload] = await Promise.all([httpsFetch(`${base}/drip`, tls.cert), answered]);
      assert.equal(download.text, 'drop;'.repeat(6));
      assert.ok(upload === 408 || upload === 'ECONNRESET', String(upload));
    } finally {
      await close();
    }
  });

  it('closes a connection over the limit', async () => {
    const { port, close } = await listening({ maxConnections: 1 });
    const open = () => connect({ host: '127.0.0.1', port, ca: tls.cert });
    const first = open();
    try {
      await once(first, 'secureConnect', { signal: AbortSignal.timeout(10_000) });
      const second = open();
      const [err] = await once(second, 'error', { signal: AbortSignal.timeout(10_000) });
      assert.match((err as Error).message, /disconnected|ECONNRESET/);
    } finally {
      first.destroy();
      await close();
    }
  });
});
