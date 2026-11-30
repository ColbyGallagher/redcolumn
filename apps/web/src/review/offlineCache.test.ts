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
