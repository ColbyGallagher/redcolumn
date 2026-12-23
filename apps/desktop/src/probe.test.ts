// Every server here listens on 127.0.0.1 only: listening elsewhere makes Windows add firewall rules.
import assert from 'node:assert/strict';
import { createHash, createPublicKey } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createTcpServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { test, type TestContext } from 'node:test';
import { createServer as createTlsServer } from 'node:tls';
import { createHostKey, issueCertificate } from './host/certificate';
import type { HostAddress } from './pins';
import { probeCandidates, probeHost, type ProbeResult } from './probe';

function identity() {
  const key = createHostKey();
  return {
    key,
    cert: issueCertificate({ privateKey: key, names: [], addresses: ['127.0.0.1'], now: new Date() }),
    pin: createHash('sha256').update(createPublicKey(key).export({ type: 'spki', format: 'der' })).digest('base64url'),
  };
}
const right = identity();
const other = identity();

/** Listens on a port of its own; everything is closed when the test ends. */
async function listen(t: TestContext, server: Server): Promise<HostAddress> {
  const sockets = new Set<Socket>();
  server.on('connection', (s: Socket) => sockets.add(s));
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => {
    for (const s of sockets) s.destroy();
    server.close();
  });
  return { host: '127.0.0.1', port: (server.address() as AddressInfo).port };
}

/** A TLS server, and how much application data had arrived once the first client had gone. */
async function tlsServer(t: TestContext, id: ReturnType<typeof identity>) {
  let settle!: (bytes: number) => void;
  const received = new Promise<number>((done) => (settle = done));
  const server = createTlsServer({ key: id.key, cert: id.cert }, (socket) => {
    let bytes = 0;
    socket.on('data', (d) => (bytes += d.length));
    socket.on('error', () => {});
    socket.on('close', () => settle(bytes));
  });
  // A client that drops as the handshake ends sent no data either.
  server.on('tlsClientError', () => settle(0));
  return { address: await listen(t, server), received };
}

/** A TCP server that keeps what it is sent. */
async function rawServer(t: TestContext, onData: (socket: Socket) => void) {
  const chunks: Buffer[] = [];
  const address = await listen(
    t,
    createTcpServer((socket) => {
      socket.on('error', () => {});
      socket.on('data', (d) => {
        chunks.push(d);
        onData(socket);
      });
    }),
  );
  return { address, sent: () => Buffer.concat(chunks) };
}

/** The types of the TLS records in what a client sent: 22 is handshake, 23 application data. */
function recordTypes(bytes: Buffer): number[] {
  const types: number[] = [];
  for (let at = 0; at + 5 <= bytes.length; at += 5 + bytes.readUInt16BE(at + 3)) types.push(bytes[at]!);
  return types;
}

test('the right key matches, and nothing is sent after the handshake', async (t) => {
  const server = await tlsServer(t, right);
  assert.equal(await probeHost(server.address, right.pin), 'match');
  assert.equal(await server.received, 0);
});

test('another key is reported, and nothing is sent to it', async (t) => {
  const server = await tlsServer(t, other);
  assert.equal(await probeHost(server.address, right.pin), 'wrong-key');
  assert.equal(await server.received, 0);
});

test('a plain HTTP server is not TLS and gets no request', async (t) => {
  let requests = 0;
  const address = await listen(
    t,
    createHttpServer((_req, res) => {
      requests++;
      res.end();
    }),
  );
  assert.equal(await probeHost(address, right.pin), 'not-tls');
  assert.equal(requests, 0);
  const raw = await rawServer(t, (socket) => socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'));
  assert.equal(await probeHost(raw.address, right.pin), 'not-tls');
  assert.deepEqual(recordTypes(raw.sent()), [22]);
});

test('silence ends at the time limit', async (t) => {
  const raw = await rawServer(t, () => {});
  const started = Date.now();
  assert.equal(await probeHost(raw.address, right.pin, { timeoutMs: 400 }), 'unreachable');
  assert.ok(Date.now() - started >= 350);
  assert.deepEqual(recordTypes(raw.sent()), [22]);
});

test('a connection that drops, and a port nothing listens on, are not reachable', async (t) => {
  const raw = await rawServer(t, (socket) => socket.destroy());
  assert.equal(await probeHost(raw.address, right.pin), 'unreachable');
  assert.deepEqual(recordTypes(raw.sent()), [22]);
  const closed = createTcpServer();
  await new Promise<void>((done) => closed.listen(0, '127.0.0.1', done));
  const { port } = closed.address() as AddressInfo;
  await new Promise((done) => closed.close(done));
  assert.equal(await probeHost({ host: '127.0.0.1', port }, right.pin), 'unreachable');
  assert.equal(await probeHost({ host: '127.0.0.1', port: 70_000 }, right.pin), 'unreachable');
});

test('candidates: a wrong key does not stop the others, and is reported when none matches', async (t) => {
  const wrong = (await tlsServer(t, other)).address;
  const good = (await tlsServer(t, right)).address;
  const silent = (await rawServer(t, () => {})).address;
  assert.deepEqual(await probeCandidates([wrong, good], right.pin), { result: 'match', address: good });
  assert.deepEqual(await probeCandidates([silent, wrong], right.pin, { timeoutMs: 400 }), { result: 'wrong-key' });
  assert.deepEqual(await probeCandidates([silent], right.pin, { timeoutMs: 100 }), { result: 'unreachable' });
  assert.deepEqual(await probeCandidates([], right.pin), { result: 'unreachable' });
});

/** A probe whose answers the test sets, recording what was started and stopped. */
function fakeProbe(answers: Record<string, ProbeResult | 'hang'>) {
  const started: string[] = [];
  const stopped: string[] = [];
  const probe: typeof probeHost = ({ host }, _hostId, options) => {
    started.push(host);
    const answer = answers[host]!;
    if (answer !== 'hang') return Promise.resolve(answer);
    return new Promise((done) =>
      options?.signal?.addEventListener('abort', () => {
        stopped.push(host);
        done('unreachable');
      }),
    );
  };
  return { probe, started, stopped };
}
const at = (host: string) => ({ host, port: 47321 });

test('candidates are tried in order, each at once after a failure', async () => {
  const fake = fakeProbe({ a: 'unreachable', b: 'not-tls', c: 'match', d: 'match' });
  const found = await probeCandidates(['a', 'b', 'c', 'd'].map(at), right.pin, { probe: fake.probe, staggerMs: 60_000 });
  assert.deepEqual(found, { result: 'match', address: at('c') });
  assert.deepEqual(fake.started, ['a', 'b', 'c']);
  const none = fakeProbe({ a: 'unreachable', b: 'not-tls' });
  assert.deepEqual(await probeCandidates(['a', 'b'].map(at), right.pin, { probe: none.probe }), { result: 'not-tls' });
});

test('a slow candidate is joined by the next after a short head start, and stopped on a match', async () => {
  const fake = fakeProbe({ a: 'hang', b: 'match' });
  const found = await probeCandidates(['a', 'b'].map(at), right.pin, { probe: fake.probe, staggerMs: 20 });
  assert.deepEqual(found, { result: 'match', address: at('b') });
  assert.deepEqual(fake.started, ['a', 'b']);
  assert.deepEqual(fake.stopped, ['a']);
});
