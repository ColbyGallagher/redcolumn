import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { test } from 'node:test';
import { createServer } from 'node:tls';
import { testCipher } from '../../test/test-cipher';
import { makeTempDir, removeTempDir } from '../safe';
import { createHostKey, issueCertificate } from './certificate';
import { createHostParts, probeReady } from './parts';

test('only a postmaster.pid that is not there means that no process is named', async () => {
  const root = makeTempDir('redcolumn-parts-');
  try {
    const parts = createHostParts({ localAppData: root, nodePath: process.execPath, hostDir: root, cipher: testCipher, fetch: async () => new Response() });
    const file = path.join(parts.paths.pgdata, 'postmaster.pid');
    assert.equal(await parts.postmasterPid(), null);
    await fs.mkdir(parts.paths.pgdata, { recursive: true });
    assert.equal(await parts.postmasterPid(), null);
    // This process, which was started long after the time the file gives.
    await fs.writeFile(file, `${process.pid}\n${parts.paths.pgdata}\n1000\n`);
    assert.equal(await parts.postmasterPid(), process.pid);
    assert.equal(await parts.checkPostmaster(process.pid), 'no');
    // There, and not to be read.
    await fs.rm(file);
    await fs.mkdir(file);
    await assert.rejects(parts.postmasterPid(), { code: 'files_failed' });
  } finally {
    removeTempDir(root);
  }
});

test('the server listens on this computer only unless it is told that the firewall allows more', async () => {
  const root = makeTempDir('redcolumn-parts-');
  const options = { localAppData: root, nodePath: process.execPath, hostDir: root, cipher: testCipher, fetch: async () => new Response() };
  try {
    const plain = await createHostParts(options).network();
    assert.equal(plain.listen, false);
    assert.equal(plain.reachable, undefined);
    const allowed = createHostParts({ ...options, listenOnNetwork: async () => true });
    assert.equal((await allowed.network(true)).listen, true);
    // Asked only as the server starts: a look at the firewall takes seconds.
    assert.equal((await allowed.network()).listen, false);
    // A test's address is the only one given out, and changes nothing about listening.
    assert.deepEqual(await createHostParts({ ...options, testAddress: 'studio-pc' }).network(), { candidates: ['studio-pc'], listen: false, reachable: true });
  } finally {
    removeTempDir(root);
  }
});

test('the server is told who this app is, so that it counts only others', async () => {
  const root = makeTempDir('redcolumn-parts-');
  try {
    // A server that says one person is connected only when it is asked to leave `u1` out.
    await fs.mkdir(path.join(root, 'dist'));
    await fs.writeFile(
      path.join(root, 'dist', 'hosted.mjs'),
      `process.on('message', (m) => {
        if (m.type === 'start') process.send({ type: 'ready', port: 1 });
        if (m.type === 'status') process.send({ type: 'status', people: m.except === 'u1' ? 1 : 0, connections: 0 });
        if (m.type === 'stop') process.send({ type: 'stopped' }, () => process.exit(0));
      });`,
    );
    const parts = createHostParts({ localAppData: root, nodePath: process.execPath, hostDir: root, cipher: testCipher, fetch: async () => new Response(), ownUserId: () => 'u1' });
    const server = await parts.startServer(root, {}, { key: 'k', cert: 'c' });
    try {
      assert.equal(await server.ready, true);
      assert.deepEqual(await server.status(), { people: 1, connections: 0 });
    } finally {
      await server.stop();
    }
  } finally {
    removeTempDir(root);
  }
});

test('the server is ready only if it has the certificate it was given, and says so', async () => {
  const issued = () => {
    const key = createHostKey();
    return { key, cert: issueCertificate({ privateKey: key, names: [], addresses: ['127.0.0.1'], now: new Date() }) };
  };
  const [ours, other] = [issued(), issued()];
  let status = '200 OK';
  let received = '';
  const server = createServer(ours, (socket) => {
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      received += chunk;
      socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
    });
  });
  server.on('tlsClientError', () => {});
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const { signal } = new AbortController();
  try {
    await assert.rejects(probeReady(port, other.cert, signal));
    assert.equal(received, '', 'nothing is sent to a server with another certificate');
    await probeReady(port, ours.cert, signal);
    assert.match(received, /^GET \/readyz /);
    status = '503 Service Unavailable';
    await assert.rejects(probeReady(port, ours.cert, signal));
  } finally {
    server.close();
  }
});
