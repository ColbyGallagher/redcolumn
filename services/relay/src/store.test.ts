import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { type Backing, diskBacking, FILE_OVERHEAD_BYTES, hashKey, MAX_PROPS_BYTES, memoryBacking, metaBytes, newToken, RelayError, RelayStore, TOKEN } from './store.ts';

const HOST = hashKey('h'.repeat(40));
const GUEST = hashKey('g'.repeat(40));
const OTHER = hashKey('o'.repeat(40));
const BIN = 'application/octet-stream';
const bytes = (...n: number[]) => new Uint8Array(n);

/** What a file costs the relay, worked out from its parts: bytes, plus a fixed overhead, name, type, owner key hash and properties as JSON. */
const cost = (name: string, props: Record<string, string>, size: number) => size + FILE_OVERHEAD_BYTES + Buffer.byteLength(name) + BIN.length + HOST.length + Buffer.byteLength(JSON.stringify(props));

/** A half of a surrogate pair with no partner. */
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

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
  assert.equal(store.totalBytes, cost('g.nbseat', { nbRole: 'seat' }, 3) + cost('doc.pdf', {}, 1));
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
  assert.equal(store.totalBytes, cost('g.nbseat', { nbSeen: '1' }, 2));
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
  // A one-letter file with no properties costs 326 bytes besides its content (its owner's 43-character key hash included), so room for two of them and 15 bytes is 667.
  const record = cost('a', {}, 0);
  assert.equal(record, 326);
  const store = new RelayStore(memoryBacking(), { maxFileBytes: 10, maxTotalBytes: 2 * record + 15, maxFolders: 2 });
  const { writeCap } = await store.createFolder('s', HOST);
  await assert.rejects(store.createFile(writeCap, HOST, 'big', BIN, {}, new Uint8Array(11)), status(413));
  assert.equal(store.totalBytes, 0);
  const a = await store.createFile(writeCap, HOST, 'a', BIN, {}, new Uint8Array(10));
  await assert.rejects(store.createFile(writeCap, HOST, 'b', BIN, {}, new Uint8Array(6)), status(507));
  // Growing a file is checked against its new size and the room left.
  await assert.rejects(store.replace(writeCap, HOST, a.id, new Uint8Array(11)), status(413));
  await store.createFile(writeCap, HOST, 'b', BIN, {}, new Uint8Array(5));
  assert.equal(store.totalBytes, 2 * record + 15);
  await store.deleteFile(writeCap, HOST, a.id);
  await store.createFile(writeCap, HOST, 'c', BIN, {}, bytes(1));
  await assert.rejects(store.createFile(writeCap, HOST, 'd', BIN, {}, bytes(1)), status(507));
  await store.createFolder('t', HOST);
  await assert.rejects(store.createFolder('u', HOST), status(507));
  const few = new RelayStore(memoryBacking(), { maxFilesPerFolder: 3 });
  const f = await few.createFolder('s', HOST);
  for (const n of 'abc') await few.createFile(f.writeCap, HOST, n, BIN, {}, bytes(1));
  await assert.rejects(few.createFile(f.writeCap, HOST, 'd', BIN, {}, bytes(1)), status(507));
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
    assert.equal(second.totalBytes, cost('a.nbsnap', { k: 'v' }, 3));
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

// ---- Hardening: the relay is internet-facing, so every caller is treated as hostile. ----

/** A backing whose `saveFolder` can be made to fail. */
function flaky() {
  const inner = memoryBacking();
  const state = { failSave: false, saves: 0 };
  const backing: Backing = {
    ...inner,
    async saveFolder(folder) {
      state.saves++;
      if (state.failSave) throw new Error('disk full');
      return inner.saveFolder(folder);
    },
  };
  return { backing, state };
}

test('queues do not outlive their work: create and end many sessions, nothing is left behind', async () => {
  const store = new RelayStore(memoryBacking());
  for (let i = 0; i < 25; i++) {
    const folder = await store.createFolder('s', HOST);
    await store.createFile(folder.writeCap, HOST, 'a', BIN, {}, bytes(1));
    await store.deleteFolder(folder.writeCap, HOST);
  }
  assert.equal(store.folderCount, 0);
  assert.equal(store.queueCount, 0);
  // A session that is kept holds no queue entry once its changes are done either.
  const kept = await store.createFolder('k', HOST);
  await store.createFile(kept.writeCap, HOST, 'a', BIN, {}, bytes(1));
  assert.equal(store.queueCount, 0);
});

test('a rejected change does not leave a queue entry either', async () => {
  const store = new RelayStore(memoryBacking());
  const { writeCap } = await store.createFolder('s', HOST);
  await assert.rejects(store.replace(writeCap, HOST, 'x'.repeat(22), bytes(1)), status(404));
  assert.equal(store.queueCount, 0);
});

test('concurrent createFolder calls cannot go past maxFolders', async () => {
  const store = new RelayStore(memoryBacking(), { maxFolders: 3 });
  const results = await Promise.allSettled(Array.from({ length: 40 }, () => store.createFolder('s', HOST)));
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 3);
  for (const r of results) if (r.status === 'rejected') assert.ok(status(507)(r.reason));
  assert.equal(store.folderCount, 3);
});

test('a createFolder whose record cannot be saved gives its slot back and leaves nothing reachable', async () => {
  const { backing, state } = flaky();
  const store = new RelayStore(backing, { maxFolders: 1 });
  state.failSave = true;
  await assert.rejects(store.createFolder('s', HOST), /disk full/);
  assert.equal(store.folderCount, 0);
  state.failSave = false;
  await store.createFolder('s', HOST);
  assert.equal(store.folderCount, 1);
});

test('an empty client key cannot create a session (it could never be ended)', async () => {
  const store = new RelayStore(memoryBacking());
  await assert.rejects(store.createFolder('s', ''), status(400));
  assert.equal(store.folderCount, 0);
});

test('metadata counts toward the limits: empty files with big properties fill a session', async () => {
  const props = { p: 'x'.repeat(2000) };
  // Each empty file costs its metadata, at least 2000 bytes: at most five fit in 10 000.
  const store = new RelayStore(memoryBacking(), { maxTotalBytes: 10_000 });
  const { writeCap } = await store.createFolder('s', HOST);
  let made = 0;
  await assert.rejects(async () => {
    for (let i = 0; i < 50; i++) {
      await store.createFile(writeCap, HOST, 'f', BIN, props, new Uint8Array(0));
      made++;
    }
  }, status(507));
  assert.ok(made >= 1 && made <= 5, `made ${made}`);
  assert.ok(store.totalBytes > made * 2000);
  assert.ok(store.totalBytes <= 10_000);
});

test('a session has its own byte cap, metadata included, and its bytes come back when files go', async () => {
  const store = new RelayStore(memoryBacking(), { maxBytesPerFolder: 3000 });
  const a = await store.createFolder('a', HOST);
  const f = await store.createFile(a.writeCap, HOST, 'x', BIN, {}, new Uint8Array(2000));
  await assert.rejects(store.createFile(a.writeCap, HOST, 'y', BIN, {}, new Uint8Array(2000)), status(507));
  // Another session is unaffected by the first one's usage.
  const b = await store.createFolder('b', HOST);
  await store.createFile(b.writeCap, HOST, 'x', BIN, {}, new Uint8Array(2000));
  await store.deleteFile(a.writeCap, HOST, f.id);
  await store.createFile(a.writeCap, HOST, 'y', BIN, {}, new Uint8Array(2000));
});

test('growing properties is charged too, and a refused change leaves the file as it was', async () => {
  const store = new RelayStore(memoryBacking(), { maxBytesPerFolder: 1500 });
  const { writeCap } = await store.createFolder('s', HOST);
  const f = await store.createFile(writeCap, HOST, 'x', BIN, {}, new Uint8Array(0));
  const before = store.totalBytes;
  await assert.rejects(store.setProperties(writeCap, HOST, f.id, { p: 'y'.repeat(2000) }), status(507));
  assert.equal(store.totalBytes, before);
  assert.deepEqual(f.properties, {});
  assert.equal(f.version, 1);
  // {"p":"yyy…"} is 8 bytes of JSON around the value; {} was 2.
  await store.setProperties(writeCap, HOST, f.id, { p: 'y'.repeat(100) });
  assert.equal(store.totalBytes, before + (8 + 100) - 2);
});

test('the byte count after a restart includes metadata, as before it', async () => {
  const dir = await tempDir();
  try {
    const first = new RelayStore(diskBacking(dir));
    const folder = await first.createFolder('Kept', HOST);
    await first.createFile(folder.writeCap, GUEST, 'a', BIN, { k: 'v'.repeat(500) }, bytes(1, 2, 3));
    const second = new RelayStore(diskBacking(dir));
    await second.load();
    assert.equal(second.totalBytes, first.totalBytes);
    assert.ok(second.totalBytes > 500);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('createFile validates properties like setProperties does', async () => {
  const store = new RelayStore(memoryBacking());
  const { writeCap } = await store.createFolder('s', HOST);
  await assert.rejects(store.createFile(writeCap, HOST, 'f', BIN, { a: 'x'.repeat(MAX_PROPS_BYTES) }, bytes(1)), status(400));
  await assert.rejects(store.createFile(writeCap, HOST, 'f', BIN, { a: 1 as unknown as string }, bytes(1)), status(400));
  await assert.rejects(store.createFile(writeCap, HOST, 'f', BIN, null as unknown as Record<string, string>, bytes(1)), status(400));
  assert.equal(store.totalBytes, 0);
});

test('properties are measured in UTF-8 bytes, not characters', async () => {
  const store = new RelayStore(memoryBacking());
  const { writeCap } = await store.createFolder('s', HOST);
  // 3000 three-byte characters: 3000 UTF-16 units, 9000 UTF-8 bytes (plus the JSON around them).
  const wide = '€'.repeat(3000);
  assert.ok(wide.length < MAX_PROPS_BYTES && Buffer.byteLength(wide) > MAX_PROPS_BYTES);
  await assert.rejects(store.createFile(writeCap, HOST, 'f', BIN, { a: wide }, bytes(1)), status(400));
  const f = await store.createFile(writeCap, HOST, 'f', BIN, {}, bytes(1));
  await assert.rejects(store.setProperties(writeCap, HOST, f.id, { a: wide }), status(400));
});

test('__proto__, constructor and prototype keys are dropped from properties', async () => {
  const store = new RelayStore(memoryBacking());
  const { writeCap } = await store.createFolder('s', HOST);
  const hostile = JSON.parse('{"__proto__":{"polluted":"1"},"constructor":"c","prototype":"p","ok":"1"}') as Record<string, string>;
  // The nested __proto__ value is not a string, so that key is not just dropped but would be refused: drop it first.
  const f = await store.createFile(writeCap, HOST, 'f', BIN, hostile, bytes(1));
  assert.deepEqual(Object.keys(f.properties), ['ok']);
  assert.equal(Object.getPrototypeOf(f.properties), Object.prototype);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  const g = await store.setProperties(writeCap, HOST, f.id, hostile);
  assert.deepEqual(Object.keys(g.properties), ['ok']);
  assert.equal(Object.getPrototypeOf(g.properties), Object.prototype);
});

test('mimeType and name are cut to a length', async () => {
  const store = new RelayStore(memoryBacking());
  const { writeCap } = await store.createFolder('s', HOST);
  const f = await store.createFile(writeCap, HOST, 'n'.repeat(9000), 'm'.repeat(9000), {}, bytes(1));
  assert.equal(f.name.length, 255);
  assert.equal(f.mimeType.length, 255);
});

test('replace is held to the total limit (507), and a smaller file gives its bytes back', async () => {
  const store = new RelayStore(memoryBacking(), { maxTotalBytes: 2000 });
  const { writeCap } = await store.createFolder('s', HOST);
  const a = await store.createFile(writeCap, HOST, 'a', BIN, {}, new Uint8Array(500));
  const b = await store.createFile(writeCap, HOST, 'b', BIN, {}, new Uint8Array(300));
  const used = store.totalBytes;
  await assert.rejects(store.replace(writeCap, HOST, a.id, new Uint8Array(1500)), status(507));
  assert.equal(store.totalBytes, used);
  assert.equal(a.size, 500);
  assert.equal(a.version, 1);
  const shrunk = await store.replace(writeCap, HOST, a.id, new Uint8Array(100));
  assert.equal(shrunk.size, 100);
  assert.equal(store.totalBytes, used - 400);
  assert.equal((await store.read(writeCap, a.id)).bytes.byteLength, 100);
  assert.equal(b.size, 300);
});

test('when the record cannot be saved the change is undone in memory', async () => {
  const { backing, state } = flaky();
  const store = new RelayStore(backing);
  const { writeCap } = await store.createFolder('s', HOST);
  const keep = await store.createFile(writeCap, HOST, 'keep', BIN, { a: '1' }, bytes(1, 2));
  const total = store.totalBytes;
  state.failSave = true;
  await assert.rejects(store.createFile(writeCap, HOST, 'new', BIN, {}, bytes(1)), /disk full/);
  await assert.rejects(store.replace(writeCap, HOST, keep.id, bytes(1, 2, 3, 4)), /disk full/);
  await assert.rejects(store.setProperties(writeCap, HOST, keep.id, { b: '2' }), /disk full/);
  await assert.rejects(store.deleteFile(writeCap, HOST, keep.id), /disk full/);
  assert.deepEqual(store.open(writeCap).folder.files.map((f) => f.id), [keep.id]);
  assert.deepEqual([keep.size, keep.version, keep.properties], [2, 1, { a: '1' }]);
  assert.equal(store.totalBytes, total);
  assert.deepEqual([...(await store.read(writeCap, keep.id)).bytes], [1, 2]);
  state.failSave = false;
  await store.deleteFile(writeCap, HOST, keep.id);
  assert.equal(store.totalBytes, 0);
});

test('disk: a failed write leaves no .tmp file behind', async () => {
  const dir = await tempDir();
  try {
    const disk = diskBacking(dir);
    const id = newToken();
    await disk.writeBlob(id, newToken(), bytes(1));
    // A directory where the record should go makes the final rename fail.
    await fs.mkdir(path.join(dir, id, 'folder.json'));
    await assert.rejects(disk.saveFolder({ id, name: '', owner: '', writeCap: '', readCap: '', createdTime: '', files: [] }));
    assert.deepEqual((await fs.readdir(path.join(dir, id))).filter((n) => n.endsWith('.tmp')), []);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('idle sessions expire: a sweep ends the ones nobody has touched for the TTL', async () => {
  let now = 1_000_000;
  const store = new RelayStore(memoryBacking(), { sessionTtlMs: 1000 }, { now: () => now });
  const idle = await store.createFolder('idle', HOST);
  const used = await store.createFolder('used', HOST);
  await store.createFile(idle.writeCap, HOST, 'a', BIN, {}, bytes(1, 2));
  now += 800;
  store.open(used.readCap);
  now += 800;
  assert.equal(await store.sweep(), 1);
  assert.throws(() => store.open(idle.writeCap), status(404));
  assert.equal(store.open(used.readCap).folder.id, used.id);
  assert.equal(store.queueCount, 0);
  now += 5000;
  assert.equal(await store.sweep(), 1);
  assert.equal(store.folderCount, 0);
  assert.equal(store.totalBytes, 0);
  // A TTL of 0 never expires anything.
  const forever = new RelayStore(memoryBacking(), { sessionTtlMs: 0 }, { now: () => now });
  await forever.createFolder('f', HOST);
  now += 10 ** 12;
  assert.equal(await forever.sweep(), 0);
});

test('a session has a bounded queue: past it a change is refused as busy, and the host can still end it', async () => {
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const inner = memoryBacking();
  const store = new RelayStore({ ...inner, writeBlob: async (f, id, b) => (await held, inner.writeBlob(f, id, b)) }, { maxQueuedPerFolder: 3 });
  const { writeCap } = await store.createFolder('s', HOST);
  const queued = Array.from({ length: 3 }, () => store.createFile(writeCap, HOST, 'f', BIN, {}, bytes(1)));
  await assert.rejects(store.createFile(writeCap, HOST, 'f', BIN, {}, bytes(1)), status(503));
  const ended = store.deleteFolder(writeCap, HOST);
  release();
  await Promise.all(queued);
  await ended;
  assert.equal(store.folderCount, 0);
  assert.equal(store.queueCount, 0);
});

test('a session cannot hold more file information than its metadata cap, however empty its files are', async () => {
  // Each empty file with no properties weighs 326 bytes of record: three fit in 1100, the fourth does not.
  const store = new RelayStore(memoryBacking(), { maxMetaBytesPerFolder: 1100 });
  const { writeCap } = await store.createFolder('s', HOST);
  for (const n of 'abc') await store.createFile(writeCap, HOST, n, BIN, {}, new Uint8Array(0));
  await assert.rejects(store.createFile(writeCap, HOST, 'd', BIN, {}, new Uint8Array(0)), status(507));
  assert.equal(store.open(writeCap).folder.files.length, 3);
  assert.equal(store.totalBytes, 3 * 326);
});

test('ending a session twice while the first end is running shares it: no second change queues behind a slow write', async () => {
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const inner = memoryBacking();
  const store = new RelayStore({ ...inner, writeBlob: async (f, id, b) => (await held, inner.writeBlob(f, id, b)) }, { maxQueuedPerFolder: 2 });
  const { writeCap } = await store.createFolder('s', HOST);
  const slow = store.createFile(writeCap, HOST, 'f', BIN, {}, bytes(1));
  const ends = Array.from({ length: 50 }, () => store.deleteFolder(writeCap, HOST));
  // One write running plus one end queued: the other 49 ends joined the first.
  assert.equal(store.queueCount, 1);
  release();
  await slow;
  const results = await Promise.all(ends);
  assert.equal(new Set(results.map((r) => r.id)).size, 1);
  assert.equal(store.folderCount, 0);
  assert.equal(store.queueCount, 0);
  await assert.rejects(store.deleteFolder(writeCap, HOST), status(404));
});

test('a reloaded session keeps its age: restarting the relay does not give idle sessions a new life', async () => {
  const dir = await tempDir();
  try {
    let now = Date.parse('2030-01-01T00:00:00Z');
    const first = new RelayStore(diskBacking(dir), { sessionTtlMs: 1000 }, { now: () => now });
    const old = await first.createFolder('old', HOST);
    now += 5000;
    const second = new RelayStore(diskBacking(dir), { sessionTtlMs: 1000 }, { now: () => now });
    await second.load();
    assert.equal(second.folderCount, 1);
    assert.equal(await second.sweep(), 1);
    assert.throws(() => second.open(old.writeCap), status(404));
    // A session younger than the TTL survives a reload and a sweep.
    const young = await first.createFolder('young', HOST);
    const third = new RelayStore(diskBacking(dir), { sessionTtlMs: 1000 }, { now: () => now + 500 });
    await third.load();
    assert.equal(await third.sweep(), 0);
    assert.equal(third.open(young.readCap).folder.id, young.id);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('names and types are measured as JSON writes them, escapes included', async () => {
  const store = new RelayStore(memoryBacking());
  const { writeCap } = await store.createFolder('s', HOST);
  // 255 NUL characters are 1 byte each raw, but \u0000 (6 bytes) in folder.json.
  const nul = '\0'.repeat(255);
  const f = await store.createFile(writeCap, HOST, nul, nul, {}, bytes(1));
  assert.equal(f.name.length, 255);
  const onDisk = Buffer.byteLength(JSON.stringify({ name: f.name, mimeType: f.mimeType }));
  const expected = FILE_OVERHEAD_BYTES + 2 * 255 * 6 + HOST.length + 2;
  assert.equal(store.totalBytes, 1 + expected);
  assert.ok(onDisk >= 2 * 255 * 6);
});

test('cutting a name never leaves half of a surrogate pair', async () => {
  const store = new RelayStore(memoryBacking());
  const { writeCap } = await store.createFolder('s', HOST);
  // 254 letters then an emoji (two UTF-16 units): a cut at 255 would keep only its first half.
  const name = 'a'.repeat(254) + '\u{1F600}';
  const f = await store.createFile(writeCap, HOST, name, name, {}, bytes(1));
  assert.equal(f.name, 'a'.repeat(254));
  assert.equal(f.mimeType, 'a'.repeat(254));
  assert.equal(LONE_SURROGATE.test(f.name), false);
  // An emoji that fits whole is kept.
  const fits = await store.createFile(writeCap, HOST, 'a'.repeat(253) + '\u{1F600}', BIN, {}, bytes(1));
  assert.equal(fits.name.length, 255);
  const folder = await store.createFolder('b'.repeat(199) + '\u{1F600}', HOST);
  assert.equal(LONE_SURROGATE.test(folder.name), false);
});

test('an oversized file fails with 413 at once, without waiting behind earlier changes or holding a queue slot', async () => {
  const inner = memoryBacking();
  // A write that never finishes keeps the folder's queue busy for ever.
  const store = new RelayStore({ ...inner, writeBlob: () => new Promise(() => {}) }, { maxFileBytes: 10 });
  const { writeCap } = await store.createFolder('s', HOST);
  void store.createFile(writeCap, HOST, 'f', BIN, {}, bytes(1));
  await assert.rejects(store.createFile(writeCap, HOST, 'big', BIN, {}, new Uint8Array(11)), status(413));
  const ok = new RelayStore(memoryBacking(), { maxFileBytes: 10 });
  const folder = await ok.createFolder('s', HOST);
  const made = await ok.createFile(folder.writeCap, HOST, 'f', BIN, {}, bytes(1));
  await assert.rejects(ok.replace(folder.writeCap, HOST, made.id, new Uint8Array(11)), status(413));
  assert.equal(ok.totalBytes, cost('f', {}, 1));
});

test('an overlong client key is refused, and a key hash counts toward the record', async () => {
  const store = new RelayStore(memoryBacking());
  await assert.rejects(store.createFolder('s', 'k'.repeat(129)), status(400));
  const { writeCap } = await store.createFolder('s', HOST);
  await assert.rejects(store.createFile(writeCap, 'k'.repeat(129), 'x', BIN, {}, bytes(1)), status(400));
  const f = await store.createFile(writeCap, HOST, 'x', BIN, {}, bytes(1));
  assert.equal(metaBytes(f), FILE_OVERHEAD_BYTES + 1 + BIN.length + HOST.length + 2);
});

test('a session whose record is still being saved is not ended by a sweep half-written', async () => {
  let now = 1_000_000;
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const inner = memoryBacking();
  const store = new RelayStore({ ...inner, saveFolder: () => held }, { sessionTtlMs: 100 }, { now: () => now });
  const pending = store.createFolder('slow', HOST);
  now += 500;
  const sweeping = store.sweep();
  release();
  const folder = await pending;
  assert.equal(await sweeping, 0);
  assert.equal(store.open(folder.writeCap).folder.id, folder.id);
});
