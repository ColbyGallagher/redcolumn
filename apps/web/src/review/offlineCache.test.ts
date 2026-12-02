// What a device keeps of the server's projects for when it cannot be reached. Fictional data only.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ServerUser } from '../connect/client.ts';
import type { DocumentSummary } from './documentsApi.ts';
import { MAX_KEPT_FILES, MemoryCacheBackend, OfflineCache } from './offlineCache.ts';

const user = (id: string): ServerUser => ({ id, email: `${id}@northbridge.example`, name: id, role: 'user', isAdmin: false });
const list = { projects: [{ id: 'p1', name: 'Wharf Pavilion', number: null, role: 'reviewer' as const, createdAt: '2026-01-05T00:00:00Z' }], sessions: [] };
const docs: DocumentSummary[] = [{ id: 'd1', number: 'S-101', title: 'Roof', revisions: [] }];
const target = (n: number) => ({ projectId: 'p1', documentId: 'd1', revisionId: `r${n}` });
const open = (n: number) => ({ revision: { id: `r${n}`, fileSha256: `sha${n}` }, user: { id: 'ada', name: 'ada' } }) as never;

test('what is kept for one person is read back only for them', async () => {
  const backend = new MemoryCacheBackend();
  const cache = new OfflineCache('https://rc.example', backend);
  await cache.remember(user('ada'));
  await cache.saveList('ada', list);
  await cache.saveDocuments('ada', 'p1', docs);
  assert.equal((await cache.whoWasSignedIn())?.data.id, 'ada');
  assert.deepEqual((await cache.loadList('ada'))?.data, list);
  assert.deepEqual((await cache.loadDocuments('ada', 'p1'))?.data, docs);
  assert.equal(await cache.loadList('ben'), null);
  // Even an entry moved under another person's key is not theirs.
  const [key] = [...backend.entries.keys()].filter((k) => k.endsWith('|list'));
  backend.entries.set(key!.replace('|ada|', '|ben|'), backend.entries.get(key!)!);
  assert.equal(await cache.loadList('ben'), null);
});

test('signing out, or anyone else signing in, drops what was kept', async () => {
  const backend = new MemoryCacheBackend();
  const cache = new OfflineCache('https://rc.example', backend);
  await cache.remember(user('ada'));
  await cache.saveList('ada', list);
  await cache.forgetOthers('ben');
  assert.equal(await cache.loadList('ada'), null);
  await cache.saveList('ben', list);
  await cache.remember(user('ben'));
  await cache.forget('ben');
  assert.deepEqual([...backend.entries.keys()], []);
  assert.equal(await cache.whoWasSignedIn(), null);
});

test('another server is neither read nor dropped', async () => {
  const backend = new MemoryCacheBackend();
  const a = new OfflineCache('https://a.example', backend);
  const b = new OfflineCache('https://b.example', backend);
  await a.saveList('ada', list);
  assert.equal(await b.loadList('ada'), null);
  await b.forgetOthers('ben');
  assert.notEqual(await a.loadList('ada'), null);
});

test('a revision opens from the copy only with both its details and its PDF, and the oldest PDFs go first', async () => {
  const cache = new OfflineCache('https://rc.example', new MemoryCacheBackend());
  await cache.saveOpenInfo('ada', target(0), open(0));
  assert.equal(await cache.loadRevision('ada', target(0)), null);
  for (let n = 0; n < MAX_KEPT_FILES + 2; n++) {
    await cache.saveOpenInfo('ada', target(n), open(n));
    await cache.saveFile('ada', target(n), `sha${n}`, new Uint8Array([n, 1, 2]).buffer);
  }
  assert.equal(await cache.loadRevision('ada', target(0)), null);
  const kept = await cache.loadRevision('ada', target(MAX_KEPT_FILES + 1));
  assert.deepEqual([...new Uint8Array(kept!.bytes)], [MAX_KEPT_FILES + 1, 1, 2]);
  assert.equal(await cache.loadRevision('ben', target(MAX_KEPT_FILES + 1)), null);
});

test('entries are sealed when the app seals what it keeps', async () => {
  const backend = new MemoryCacheBackend();
  const sealer = { seal: (b: Uint8Array) => b.map((x) => x ^ 0x5a), open: (b: Uint8Array) => b.map((x) => x ^ 0x5a) };
  const cache = new OfflineCache('https://rc.example', backend, sealer);
  await cache.saveList('ada', list);
  const raw = new TextDecoder().decode([...backend.entries.values()][0]);
  assert.equal(raw.includes('Wharf'), false);
  assert.deepEqual((await cache.loadList('ada'))?.data, list);
});

// ---- Dropping, crashes, and room ---------------------------------------------------------------

/** A backend that can refuse deletes, or writes, and says in what order things were done. */
class Scripted extends MemoryCacheBackend {
  log: string[] = [];
  failDelete: (key: string) => boolean = () => false;
  failPut: (key: string, bytes: Uint8Array) => Error | null = () => null;
  override async delete(key: string) {
    if (this.failDelete(key)) throw new Error('delete refused');
    this.log.push(`delete ${key.split('|').slice(1).join('|')}`);
    return super.delete(key);
  }
  override async put(key: string, bytes: Uint8Array) {
    const refused = this.failPut(key, bytes);
    if (refused) throw refused;
    this.log.push(`put ${key.split('|').slice(1).join('|')}`);
    return super.put(key, bytes);
  }
}
const quota = () => Object.assign(new Error('full'), { name: 'QuotaExceededError' });
const bytes = (n: number, size = 3) => new Uint8Array(size).fill(n).buffer;
const limits = (files: number, totalBytes = 1000, fileBytes = 1000) => ({ files, totalBytes, fileBytes });
const keptRevisions = async (cache: OfflineCache, ns: number[]) => (await Promise.all(ns.map((n) => cache.loadRevision('ada', target(n))))).map((r) => r !== null);

test('signing out marks nobody as signed in before it deletes anything else', async () => {
  const backend = new Scripted();
  const cache = new OfflineCache('https://rc.example', backend);
  await cache.remember(user('ada'));
  await cache.saveList('ada', list);
  await cache.saveDocuments('ada', 'p1', docs);
  backend.log = [];
  await cache.forget('ada');
  assert.equal(backend.log[0], 'delete who');
  // A crash partway through (the next delete refused) leaves nothing to open as.
  await cache.remember(user('ada'));
  await cache.saveList('ada', list);
  backend.failDelete = (key) => key.endsWith('|list');
  await assert.rejects(cache.forget('ada'));
  assert.equal(await cache.whoWasSignedIn(), null);
});

test('signing out deletes the marker even when it cannot be read', async () => {
  const backend = new Scripted();
  const cache = new OfflineCache('https://rc.example', backend);
  await cache.remember(user('ada'));
  await cache.saveList('ada', list);
  const get = backend.get.bind(backend);
  backend.get = async (key) => {
    if (key.endsWith('|who')) throw new Error('read refused');
    return get(key);
  };
  await cache.forget('ada');
  backend.get = get;
  assert.equal(await cache.whoWasSignedIn(), null);
  assert.equal(await cache.loadList('ada'), null);
});

test('when dropping another person copy fails, nobody is marked as signed in and theirs is not shown to the next', async () => {
  const backend = new Scripted();
  const cache = new OfflineCache('https://rc.example', backend);
  await cache.remember(user('ada'));
  await cache.saveList('ada', list);
  backend.failDelete = (key) => key.includes('|ada|');
  await assert.rejects(cache.forgetOthers('ben'));
  assert.equal(await cache.whoWasSignedIn(), null);
  await cache.remember(user('ben'));
  assert.equal((await cache.whoWasSignedIn())?.data.id, 'ben');
  assert.equal(await cache.loadList('ben'), null);
  // Ben's own marker survives dropping others.
  backend.failDelete = () => false;
  await cache.forgetOthers('ben');
  assert.equal((await cache.whoWasSignedIn())?.data.id, 'ben');
  assert.equal(await cache.loadList('ada'), null);
});

test('a PDF opened again is the last to go: the one used longest ago is dropped first', async () => {
  const cache = new OfflineCache('https://rc.example', new MemoryCacheBackend(), null, Date.now, limits(3));
  for (const n of [0, 1, 2]) {
    await cache.saveOpenInfo('ada', target(n), open(n));
    await cache.saveFile('ada', target(n), `sha${n}`, bytes(n));
  }
  // Revision 0 is the oldest, and is used again.
  assert.equal(await cache.touchFile('ada', target(0), 'sha0'), true);
  assert.equal(await cache.touchFile('ada', target(9), 'sha9'), false);
  await cache.saveOpenInfo('ada', target(3), open(3));
  await cache.saveFile('ada', target(3), 'sha3', bytes(3));
  assert.deepEqual(await keptRevisions(cache, [0, 1, 2, 3]), [true, false, true, true]);
});

test('room is made before the new PDF is written, and the dropped PDFs take their details with them', async () => {
  const backend = new Scripted();
  const cache = new OfflineCache('https://rc.example', backend, null, Date.now, limits(2));
  for (const n of [0, 1]) {
    await cache.saveOpenInfo('ada', target(n), open(n));
    await cache.saveFile('ada', target(n), `sha${n}`, bytes(n));
  }
  backend.log = [];
  await cache.saveOpenInfo('ada', target(2), open(2));
  await cache.saveFile('ada', target(2), 'sha2', bytes(2));
  const evict = backend.log.findIndex((l) => l === 'delete ada|file:p1:d1:r0:sha0');
  const write = backend.log.findIndex((l) => l === 'put ada|file:p1:d1:r2:sha2');
  assert.ok(evict >= 0 && write > evict, backend.log.join('\n'));
  assert.equal(backend.entries.has('https://rc.example|ada|open:p1:d1:r0'), false);
  assert.equal(backend.entries.has('https://rc.example|ada|open:p1:d1:r1'), true);
});

test('details stay while another PDF kept for the same revision does', async () => {
  const cache = new OfflineCache('https://rc.example', new MemoryCacheBackend(), null, Date.now, limits(2));
  await cache.saveOpenInfo('ada', target(0), open(0));
  await cache.saveFile('ada', target(0), 'sha0', bytes(0));
  await cache.saveOpenInfo('ada', target(1), open(1));
  await cache.saveFile('ada', target(1), 'sha1', bytes(1));
  // A new PDF for revision 1 pushes out revision 0's, and the details just saved for 1 stay.
  await cache.saveOpenInfo('ada', target(1), { revision: { id: 'r1', fileSha256: 'sha1b' }, user: { id: 'ada', name: 'ada' } } as never);
  await cache.saveFile('ada', target(1), 'sha1b', bytes(7));
  assert.deepEqual(await keptRevisions(cache, [0, 1]), [false, true]);
});

test('when storage is full, the oldest PDF goes and the write is tried once more', async () => {
  const backend = new Scripted();
  const cache = new OfflineCache('https://rc.example', backend, null, Date.now, limits(5));
  for (const n of [0, 1]) {
    await cache.saveOpenInfo('ada', target(n), open(n));
    await cache.saveFile('ada', target(n), `sha${n}`, bytes(n));
  }
  let refusals = 1;
  backend.failPut = (key) => (key.endsWith('sha2') && refusals-- > 0 ? quota() : null);
  await cache.saveOpenInfo('ada', target(2), open(2));
  await cache.saveFile('ada', target(2), 'sha2', bytes(2));
  assert.deepEqual(await keptRevisions(cache, [0, 1, 2]), [false, true, true]);
});

test('when storage stays full the PDF is quietly not kept, and the cache carries on', async () => {
  const backend = new Scripted();
  const cache = new OfflineCache('https://rc.example', backend, null, Date.now, limits(5));
  await cache.saveOpenInfo('ada', target(0), open(0));
  await cache.saveFile('ada', target(0), 'sha0', bytes(0));
  backend.failPut = (key) => (key.endsWith('sha1') ? quota() : null);
  await cache.saveOpenInfo('ada', target(1), open(1));
  await cache.saveFile('ada', target(1), 'sha1', bytes(1));
  assert.deepEqual(await keptRevisions(cache, [0, 1]), [false, false]);
  // Other failures are still reported.
  backend.failPut = () => new Error('disk gone');
  await assert.rejects(cache.saveFile('ada', target(2), 'sha2', bytes(2)));
  // And it carries on afterwards.
  backend.failPut = () => null;
  await cache.saveOpenInfo('ada', target(3), open(3));
  await cache.saveFile('ada', target(3), 'sha3', bytes(3));
  assert.deepEqual(await keptRevisions(cache, [3]), [true]);
});

test('a PDF over the size for one is not kept, and the total holds', async () => {
  const cache = new OfflineCache('https://rc.example', new MemoryCacheBackend(), null, Date.now, limits(10, 10, 6));
  for (const n of [0, 1, 2]) {
    await cache.saveOpenInfo('ada', target(n), open(n));
    await cache.saveFile('ada', target(n), `sha${n}`, bytes(n, 4));
  }
  assert.deepEqual(await keptRevisions(cache, [0, 1, 2]), [false, true, true]);
  await cache.saveOpenInfo('ada', target(5), open(5));
  await cache.saveFile('ada', target(5), 'sha5', bytes(5, 7));
  assert.deepEqual(await keptRevisions(cache, [5]), [false]);
});

test('what a crash left behind is swept: PDFs the index does not name, and details with no PDF', async () => {
  const backend = new Scripted();
  const cache = new OfflineCache('https://rc.example', backend);
  await cache.saveOpenInfo('ada', target(0), open(0));
  await cache.saveFile('ada', target(0), 'sha0', bytes(0));
  // A file written, then a crash before the index named it; and details whose PDF was dropped.
  backend.entries.set('https://rc.example|ada|file:p1:d1:r7:sha7', new Uint8Array([1]));
  await cache.saveOpenInfo('ada', target(8), open(8));
  await cache.sweep('ada');
  const keys = [...backend.entries.keys()].map((k) => k.replace('https://rc.example|', '')).sort();
  assert.deepEqual(keys, ['ada|file:p1:d1:r0:sha0', 'ada|files', 'ada|open:p1:d1:r0']);
  assert.deepEqual(await keptRevisions(cache, [0]), [true]);
});
