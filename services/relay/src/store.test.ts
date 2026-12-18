import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { diskBacking, hashKey, MAX_PROPS_BYTES, memoryBacking, newToken, RelayError, RelayStore, TOKEN } from './store.ts';

const HOST = hashKey('h'.repeat(40));
const GUEST = hashKey('g'.repeat(40));
const OTHER = hashKey('o'.repeat(40));
const BIN = 'application/octet-stream';
const bytes = (...n: number[]) => new Uint8Array(n);

const status = (code: number) => (err: unknown) => err instanceof RelayError && err.status === code;

async function tempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'relay-test-'));
}

test('tokens are 22 url-safe characters and differ each time', () => {
  const a = newToken();
  assert.match(a, TOKEN);
  assert.equal(a.length, 22);
  assert.notEqual(a, newToken());
  assert.equal(TOKEN.test('A'.repeat(21)), false);
  assert.equal(TOKEN.test('../'.padEnd(22, 'a')), false);
});

test('a folder keeps files; the write link adds, the read link only views', async () => {
  const store = new RelayStore(memoryBacking());
  const folder = await store.createFolder('Level 2 review', HOST);
  const made = await store.createFile(folder.writeCap, GUEST, 'g.nbseat', BIN, { nbRole: 'seat' }, bytes(1, 2, 3));
  assert.equal(made.size, 3);
  assert.equal(made.version, 1);
  assert.equal(made.owner, GUEST);
  assert.equal(store.open(folder.writeCap).canWrite, true);
  assert.equal(store.open(folder.readCap).canWrite, false);
  assert.deepEqual([...(await store.read(folder.readCap, made.id)).bytes], [1, 2, 3]);
  await assert.rejects(store.createFile(folder.readCap, GUEST, 'x', BIN, {}, bytes(1)), status(403));
  // The host writes through either link.
  await store.createFile(folder.readCap, HOST, 'doc.pdf', BIN, {}, bytes(9));
  await assert.rejects(store.createFile(folder.writeCap, null, 'x', BIN, {}, bytes(1)), status(401));
  assert.equal(store.totalBytes, 4);
});

test('a wrong, malformed or traversing token is the same 404', async () => {
  const store = new RelayStore(memoryBacking());
  for (const cap of ['A'.repeat(22), 'not-a-token', '', '../../etc/passwd'.padEnd(22, 'a'), `${'a'.repeat(21)}\0`]) {
    assert.throws(() => store.open(cap), status(404));
  }
});

test('only the one who made a file, or the host, may change or delete it', async () => {
  const store = new RelayStore(memoryBacking());
  const { writeCap } = await store.createFolder('s', HOST);
  const seat = await store.createFile(writeCap, GUEST, 'g.nbseat', BIN, { nbSeen: '1' }, bytes(1));
  await assert.rejects(store.replace(writeCap, OTHER, seat.id, bytes(2)), status(403));
  assert.equal((await store.replace(writeCap, GUEST, seat.id, bytes(2, 2))).version, 2);
  assert.equal(store.totalBytes, 2);
  await assert.rejects(store.setProperties(writeCap, OTHER, seat.id, { nbSeen: '2' }), status(403));
  const patched = await store.setProperties(writeCap, HOST, seat.id, { nbSeen: '2' });
  assert.deepEqual([patched.version, patched.properties.nbSeen], [3, '2']);
  await assert.rejects(store.deleteFile(writeCap, OTHER, seat.id), status(403));
  await store.deleteFile(writeCap, GUEST, seat.id);
  assert.deepEqual(store.open(writeCap).folder.files, []);
  assert.equal(store.totalBytes, 0);
  await assert.rejects(store.read(writeCap, seat.id), status(404));
});

test('only the host may end a session, and it is gone for every link', async () => {
  const store = new RelayStore(memoryBacking());
  const { writeCap, readCap } = await store.createFolder('s', HOST);
  await store.createFile(writeCap, GUEST, 'g', BIN, {}, bytes(1, 2));
  await assert.rejects(store.deleteFolder(writeCap, GUEST), status(403));
  await assert.rejects(store.deleteFolder(writeCap, null), status(403));
  await store.deleteFolder(writeCap, HOST);
  assert.throws(() => store.open(writeCap), status(404));
  assert.throws(() => store.open(readCap), status(404));
  assert.equal(store.folderCount, 0);
  assert.equal(store.totalBytes, 0);
});

test('limits: file size, total size, files per session, sessions', async () => {
  const store = new RelayStore(memoryBacking(), { maxFileBytes: 10, maxTotalBytes: 15, maxFilesPerFolder: 3, maxFolders: 2 });
  const { writeCap } = await store.createFolder('s', HOST);
  await assert.rejects(store.createFile(writeCap, HOST, 'big', BIN, {}, new Uint8Array(11)), status(413));
  assert.equal(store.totalBytes, 0);
  const a = await store.createFile(writeCap, HOST, 'a', BIN, {}, new Uint8Array(10));
  await assert.rejects(store.createFile(writeCap, HOST, 'b', BIN, {}, new Uint8Array(6)), status(507));
  // Growing a file is checked against its new size and the room left.
  await assert.rejects(store.replace(writeCap, HOST, a.id, new Uint8Array(11)), status(413));
  await store.createFile(writeCap, HOST, 'b', BIN, {}, new Uint8Array(5));
  await store.deleteFile(writeCap, HOST, a.id);
  await store.createFile(writeCap, HOST, 'c', BIN, {}, bytes(1));
  await store.createFile(writeCap, HOST, 'd', BIN, {}, bytes(1));
  await assert.rejects(store.createFile(writeCap, HOST, 'e', BIN, {}, bytes(1)), status(507));
  await store.createFolder('t', HOST);
  await assert.rejects(store.createFolder('u', HOST), status(507));
});

test('names are cut to a length, so a hostile name cannot grow a record', async () => {
  const store = new RelayStore(memoryBacking());
  const folder = await store.createFolder('n'.repeat(5000), HOST);
  assert.equal(folder.name.length, 200);
  const f = await store.createFile(folder.writeCap, HOST, 'f'.repeat(5000), BIN, {}, bytes(1));
  assert.equal(f.name.length, 255);
});

test('properties added one change at a time are held to the limit of one change', async () => {
  const store = new RelayStore(memoryBacking());
  const { writeCap } = await store.createFolder('s', HOST);
  const seat = await store.createFile(writeCap, GUEST, 'g.nbseat', BIN, {}, bytes(1));
  // Each value is a bit over half the limit: fine alone, too much together.
  const value = 'x'.repeat(MAX_PROPS_BYTES / 2);
  await store.setProperties(writeCap, GUEST, seat.id, { a: value });
  await assert.rejects(store.setProperties(writeCap, GUEST, seat.id, { b: value }), status(400));
  // Replacing a value does not grow the set.
  assert.equal((await store.setProperties(writeCap, GUEST, seat.id, { a: 'short' })).properties.a, 'short');
});

test('sessions kept on disk are there after a restart, with their sizes', async () => {
  const dir = await tempDir();
  try {
    const first = new RelayStore(diskBacking(dir));
    const folder = await first.createFolder('Kept', HOST);
    const f = await first.createFile(folder.writeCap, GUEST, 'a.nbsnap', BIN, { k: 'v' }, bytes(97, 98, 99));
    const second = new RelayStore(diskBacking(dir));
    await second.load();
    assert.equal(second.folderCount, 1);
    assert.equal(second.totalBytes, 3);
    const got = await second.read(folder.readCap, f.id);
    assert.equal(Buffer.from(got.bytes).toString(), 'abc');
    assert.deepEqual(got.file.properties, { k: 'v' });
    await second.deleteFolder(folder.writeCap, HOST);
    await assert.rejects(fs.stat(path.join(dir, folder.id)));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('the disk only follows ids that are tokens: no path can leave the data folder', async () => {
  const dir = await tempDir();
  try {
    const disk = diskBacking(dir);
    await assert.rejects(disk.saveFolder({ id: '../escape', name: '', owner: '', writeCap: '', readCap: '', createdTime: '', files: [] }), /bad folder id/);
    await assert.rejects(disk.writeBlob(newToken(), '../../x', bytes(1)), /bad file id/);
    assert.equal(await disk.readBlob(newToken(), newToken()), null);
    // A stray directory or a half-written record is skipped on load rather than failing it.
    await fs.mkdir(path.join(dir, 'not-a-token'));
    await fs.mkdir(path.join(dir, newToken()));
    assert.deepEqual(await disk.load(), []);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('a change that waited behind the end of a session is refused, and does not bring the session back on disk', async () => {
  const dir = await tempDir();
  try {
    const disk = diskBacking(dir);
    // Holds the first upload's bytes until released, so the end of the session queues behind it.
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let hold = true;
    const store = new RelayStore({
      ...disk,
      async writeBlob(f, id, b) {
        if (hold) {
          hold = false;
          await held;
        }
        return disk.writeBlob(f, id, b);
      },
    });
    const folder = await store.createFolder('Ends', HOST);
    const first = store.createFile(folder.writeCap, HOST, 'a.nbsnap', BIN, {}, bytes(1));
    const ended = store.deleteFolder(folder.writeCap, HOST);
    const late = store.createFile(folder.writeCap, HOST, 'b.nbsnap', BIN, {}, bytes(2, 3));
    release();
    await first;
    await ended;
    await assert.rejects(late, status(404));
    assert.equal(store.totalBytes, 0);
    const reloaded = new RelayStore(diskBacking(dir));
    await reloaded.load();
    assert.equal(reloaded.folderCount, 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
