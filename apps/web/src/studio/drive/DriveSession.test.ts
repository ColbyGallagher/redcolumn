import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as Y from 'yjs';
import type { EditRule, MarkupStore } from '@nb/markup';
import type { RecordEntry } from '../protocol';
import { DriveAuthError, DriveForbiddenError, type DriveApi, type DriveFile, type DriveProps } from './DriveApi';
import { DriveSession } from './DriveSession';
import type { PendingRoom, SessionJournal } from './pending';
import { newIdentity, parseSecret } from '../crypto/keys';
import { SessionCrypto } from '../crypto/sessionCrypto';
import type { HostKeys } from '../crypto/store';

// Node 24+ has Web Locks, shared by every test in this file. Fake Drives reuse file ids from test to
// test, so seat locks left by one test's sessions would block the same seat in the next. Tests that
// need locks install their own (see `withLocks`).
Object.defineProperty(globalThis, 'navigator', { value: undefined, configurable: true, writable: true });

/** One shared in-memory "Drive", seen by each user through their own `FakeDrive`. */
class FakeStore {
  files = new Map<string, DriveFile & { parent: string; owner: string; body: Uint8Array }>();
  /** Users who may only view (the folder was shared read-only with them). */
  viewers = new Set<string>();
  /** Every write, in order: which file and how many bytes of content went up (0 for properties). */
  writes: { name: string; bytes: number }[] = [];
  /** Room files cannot be downloaded (the connection drops mid-read). */
  roomReadsFail = false;
  private n = 0;
  nextId = () => `f${++this.n}`;
  bump = (f: DriveFile) => (f.version = String(Number(f.version) + 1));
}

class FakeDrive implements DriveApi {
  signedIn = true;
  readonly store: FakeStore;
  readonly user: string;
  constructor(store: FakeStore, user: string) {
    this.store = store;
    this.user = user;
  }

  private auth() {
    if (!this.signedIn) throw new DriveAuthError('signed out');
  }

  async list(folderId: string): Promise<DriveFile[]> {
    return [...this.store.files.values()].filter((f) => f.parent === folderId).map((f) => ({ ...f, properties: { ...f.properties } }));
  }

  async download(fileId: string): Promise<ArrayBuffer> {
    const f = this.store.files.get(fileId);
    if (!f) throw new Error('404');
    if (this.store.roomReadsFail && /\.nb(snap|delta)$/.test(f.name)) throw new TypeError('offline');
    return f.body.slice().buffer;
  }

  async createFolder(name: string, properties: DriveProps): Promise<string> {
    this.auth();
    const id = this.store.nextId();
    this.store.files.set(id, { id, name, mimeType: 'folder', version: '1', size: 0, createdTime: new Date().toISOString(), properties, parent: 'root', owner: this.user, body: new Uint8Array() });
    return id;
  }

  async createFile(folderId: string, name: string, mimeType: string, body: Blob, properties: DriveProps): Promise<DriveFile> {
    this.auth();
    if (this.store.viewers.has(this.user)) throw new DriveForbiddenError('view only');
    const id = this.store.nextId();
    const bytes = new Uint8Array(await body.arrayBuffer());
    const f = { id, name, mimeType, version: '1', size: bytes.byteLength, createdTime: new Date().toISOString(), properties, parent: folderId, owner: this.user, body: bytes };
    this.store.files.set(id, f);
    this.store.writes.push({ name, bytes: bytes.byteLength });
    return { ...f };
  }

  private own(fileId: string) {
    this.auth();
    const f = this.store.files.get(fileId);
    if (!f) throw new Error('404');
    if (f.owner !== this.user) throw new DriveForbiddenError('not yours');
    return f;
  }

  async updateContent(fileId: string, body: Blob): Promise<string> {
    const f = this.own(fileId);
    f.body = new Uint8Array(await body.arrayBuffer());
    this.store.writes.push({ name: f.name, bytes: f.body.byteLength });
    return this.store.bump(f);
  }

  async updateProperties(fileId: string, properties: DriveProps): Promise<string> {
    const f = this.own(fileId);
    f.properties = { ...f.properties, ...properties };
    this.store.writes.push({ name: f.name, bytes: 0 });
    return this.store.bump(f);
  }

  async shareWithLink(): Promise<void> {
    this.auth();
  }

  async shareWithUser(): Promise<void> {
    this.auth();
  }

  async ownedByMe(fileId: string): Promise<boolean> {
    this.auth();
    return this.store.files.get(fileId)?.owner === this.user;
  }

  async removeFolder(folderId: string): Promise<void> {
    this.own(folderId);
    for (const [id, f] of this.store.files) if (id === folderId || f.parent === folderId) this.store.files.delete(id);
  }
}

/** Just the parts of a MarkupStore a session uses. */
function fakeStore() {
  const doc = new Y.Doc();
  let readOnly = false;
  let rule: EditRule | null = null;
  return {
    store: { yjs: { doc }, setReadOnly: (v: boolean) => (readOnly = v), setEditRule: (r: EditRule | null) => (rule = r) } as unknown as MarkupStore,
    doc,
    readOnly: () => readOnly,
    /** Whether this store lets its user edit a markup by `author` (beyond status and replies). */
    mayEdit: (author: string) => !rule || rule({ author }),
    markups: doc.getMap<{ id: string; type: string; pageIndex: number; status: string }>('markups'),
  };
}

const opts = { pollMs: 0, authorize: async () => {}, onRemoved: () => {} };
class MemoryJournal implements SessionJournal {
  saved = new Map<string, PendingRoom[]>();
  fail = false;
  failClear = false;
  failRead = false;
  async read(scope: string) {
    if (this.failRead) throw new Error('Local journal could not be read');
    return structuredClone(this.saved.get(scope) ?? []);
  }
  async write(scope: string, rooms: PendingRoom[]) {
    if (this.fail || (this.failClear && !rooms.length)) throw new Error('Local storage unavailable');
    this.saved.set(scope, structuredClone(rooms));
  }
  pending() { return [...this.saved.values()].flat(); }
}
const PDF = new TextEncoder().encode('%PDF-1.7').buffer as ArrayBuffer;

async function twoAttendees() {
  const drive = new FakeStore();
  const hana = await DriveSession.create(new FakeDrive(drive, 'hana'), 'Level 2', 'Hana', { markup: true, addDocuments: true }, { ...opts, linkCanEdit: true });
  const sam = await DriveSession.join(new FakeDrive(drive, 'sam'), hana.id, 'Sam', { ...opts, interactive: true });
  return { drive, hana, sam };
}

test('markups, chat and documents sync between attendees', async () => {
  const { hana, sam } = await twoAttendees();
  assert.equal(hana.getSnapshot().isHost, true);
  assert.equal(sam.getSnapshot().isHost, false);

  const doc = await hana.addDocument('A-101.pdf', PDF);
  await sam.poll();
  assert.deepEqual(sam.meta.documents.map((d) => d.name), ['A-101.pdf']);

  const a = fakeStore();
  const b = fakeStore();
  await hana.attach(doc.id, a.store);
  await sam.attach(doc.id, b.store);
  a.markups.set('m1', { id: 'm1', type: 'cloud', pageIndex: 2, status: 'none' });
  sam.sendChat('On it');
  await Promise.all([hana.flush(), sam.flush()]);
  await Promise.all([hana.poll(), sam.poll()]);

  assert.equal(b.markups.get('m1')?.type, 'cloud', 'Sam sees the cloud Hana drew');
  b.markups.set('m1', { ...b.markups.get('m1')!, status: 'accepted' });
  await sam.flush();
  await hana.poll();
  assert.equal(a.markups.get('m1')?.status, 'accepted', 'Hana sees Sam accept it');

  const lines = (s: DriveSession) => s.getSnapshot().record.map((e: RecordEntry) => `${e.author}: ${e.text}`);
  assert.ok(lines(hana).includes('Sam: On it'));
  assert.ok(lines(hana).includes('Hana: added Cloud on page 3 of A-101.pdf'));
  assert.ok(lines(hana).includes('Sam: accepted Cloud on page 3 of A-101.pdf'));
  assert.deepEqual(new Set(hana.meta.attendees.map((x) => x.name)), new Set(['Hana', 'Sam']));
});

test('invited emails are listed for everyone until they join', async () => {
  const { hana, sam } = await twoAttendees();
  await hana.invite(['kai@example.com', 'KAI@example.com', 'lee@example.com']);
  await sam.poll();
  assert.deepEqual(sam.meta.invited, ['kai@example.com', 'lee@example.com']);
});

test('the host can lock markups and finish; attendees become read-only', async () => {
  const { hana, sam } = await twoAttendees();
  const doc = await hana.addDocument('A-101.pdf', PDF);
  await sam.poll();
  const b = fakeStore();
  await sam.attach(doc.id, b.store);
  assert.equal(b.readOnly(), false);

  await assert.rejects(sam.update({ status: 'finished' }), /host/);
  await hana.update({ permissions: { markup: false } });
  await sam.poll();
  assert.equal(sam.canMarkup, false);
  assert.equal(b.readOnly(), true);
  assert.equal(hana.canMarkup, true, 'the host still can');

  await hana.update({ status: 'finished' });
  await sam.poll();
  assert.equal(sam.meta.status, 'finished');
  assert.equal(hana.canMarkup, false);
  assert.ok(sam.getSnapshot().record.some((e) => e.text === 'finished the session'));
});

test('only the host can end a session; ending finishes it, then removes its folder and files', async () => {
  const { drive, hana, sam } = await twoAttendees();
  await hana.addDocument('A-101.pdf', PDF);
  await sam.poll();
  await assert.rejects(sam.end(), /host/);
  assert.ok([...drive.files.values()].some((f) => f.parent === hana.id), 'nothing removed by the attempt');

  // Seen just before the folder goes: the session finished, with a line saying why.
  const removeFolder = FakeDrive.prototype.removeFolder;
  let before: { status: string; ended: boolean; told: boolean } | null = null;
  FakeDrive.prototype.removeFolder = async function (this: FakeDrive, id: string) {
    await sam.poll();
    before = { status: sam.meta.status, ended: !!sam.meta.ended, told: sam.getSnapshot().record.some((e) => e.text === 'ended the session and removed its files') };
    return removeFolder.call(this, id);
  };
  try {
    await hana.end();
  } finally {
    FakeDrive.prototype.removeFolder = removeFolder;
  }
  assert.deepEqual(before, { status: 'finished', ended: true, told: true });
  assert.equal(drive.files.has(hana.id), false, 'the folder is gone');
  assert.equal([...drive.files.values()].filter((f) => f.parent === hana.id).length, 0, 'and every file in it');

  // An attendee who missed the last read finds the folder gone and stops writing.
  const kai = await DriveSession.join(new FakeDrive(drive, 'kai'), hana.id, 'Kai', { ...opts, interactive: true }).catch(() => null);
  assert.equal(kai, null, 'nobody can join an ended session');
  await sam.poll();
  assert.equal(sam.getSnapshot().removed, true);
  assert.equal(sam.canMarkup, false);
});

test('removed documents disappear for everyone', async () => {
  const { hana, sam } = await twoAttendees();
  const removed: string[] = [];
  const doc = await sam.addDocument('B.pdf', PDF);
  const watcher = await DriveSession.join(new FakeDrive((sam as unknown as { api: FakeDrive }).api.store, 'kai'), hana.id, 'Kai', { ...opts, interactive: true, onRemoved: (id) => removed.push(id) });
  assert.equal(watcher.meta.documents.length, 1);
  await hana.poll();
  await hana.removeDocument(doc.id);
  await watcher.poll();
  assert.equal(watcher.meta.documents.length, 0);
  assert.deepEqual(removed, [doc.id]);
});

test('view-only attendees read but do not write; lapsed sign-in keeps edits until reconnect', async () => {
  const drive = new FakeStore();
  const hana = await DriveSession.create(new FakeDrive(drive, 'hana'), 'L2', 'Hana', { markup: true, addDocuments: true }, { ...opts, linkCanEdit: false });
  drive.viewers.add('vic');
  const vic = await DriveSession.join(new FakeDrive(drive, 'vic'), hana.id, 'Vic', { ...opts, interactive: true });
  assert.equal(vic.getSnapshot().viewOnly, true);
  assert.equal(vic.canMarkup, false);

  const hanaApi = (hana as unknown as { api: FakeDrive }).api;
  hanaApi.signedIn = false;
  hana.sendChat('while signed out');
  await hana.flush();
  assert.equal(hana.getSnapshot().needsAuth, true);
  await vic.poll();
  assert.ok(!vic.getSnapshot().record.some((e) => e.text === 'while signed out'));

  hanaApi.signedIn = true;
  await hana.reconnect();
  await vic.poll();
  assert.ok(vic.getSnapshot().record.some((e) => e.text === 'while signed out'), 'saved after reconnecting');
});

test('access levels: listed people and groups view, comment or stay out', async () => {
  const drive = new FakeStore();
  const access = {
    default: 'none' as const,
    people: [
      { name: 'Sam', access: 'markup' as const },
      { name: 'Vic', access: null },
    ],
    groups: [{ id: 'g', name: 'Reviewers', access: 'view' as const, members: ['Vic'] }],
  };
  const hana = await DriveSession.create(new FakeDrive(drive, 'hana'), 'L2', 'Hana', { markup: true, addDocuments: true }, { ...opts, linkCanEdit: true, access });
  const sam = await DriveSession.join(new FakeDrive(drive, 'sam'), hana.id, 'Sam', { ...opts, interactive: true });
  const vic = await DriveSession.join(new FakeDrive(drive, 'vic'), hana.id, 'Vic', { ...opts, interactive: true });
  await assert.rejects(DriveSession.join(new FakeDrive(drive, 'eve'), hana.id, 'Eve', { ...opts, interactive: true }), /do not have access/);
  assert.equal(sam.canMarkup, true);
  assert.equal(vic.canMarkup, false, 'Reviewers only view');
  assert.equal(vic.canAddDocuments, false);

  await hana.update({ access: { ...access, groups: [{ ...access.groups[0]!, access: 'markup' }] } });
  await vic.poll();
  assert.equal(vic.canMarkup, true, 'the group was given comment access');
});

type Markup = { id: string; type: string; pageIndex: number; status: string; comment?: string };
const seatOf = (s: DriveSession) => (s as unknown as { seatId: string }).seatId;
const fileNamed = (drive: FakeStore, name: string) => [...drive.files.values()].find((f) => f.name === name);
const roomFile = (s: DriveSession, room: string, kind: 'nbsnap' | 'nbdelta') => `${seatOf(s)}.${room}.${kind}`;

/** Makes this browser remember `seatId` for `folderId` while `fn` runs (as after a page reload). */
async function remembering<T>(folderId: string, seatId: string, fn: () => Promise<T>): Promise<T> {
  const g = globalThis as { localStorage?: unknown };
  g.localStorage = { getItem: (k: string) => (k === 'nb.drive.seats' ? JSON.stringify({ [folderId]: seatId }) : null), setItem() {}, removeItem() {} };
  try {
    return await fn();
  } finally {
    delete g.localStorage;
  }
}

test('an edit uploads only the delta of the room it touched; seats stay small', async () => {
  const { drive, hana, sam } = await twoAttendees();
  const d1 = await hana.addDocument('A-101.pdf', PDF);
  const d2 = await hana.addDocument('A-102.pdf', PDF);
  const a1 = fakeStore();
  const a2 = fakeStore();
  await hana.attach(d1.id, a1.store);
  await hana.attach(d2.id, a2.store);
  a1.markups.set('m1', { id: 'm1', type: 'cloud', pageIndex: 0, status: 'none' });
  a2.markups.set('m2', { id: 'm2', type: 'arrow', pageIndex: 0, status: 'none' });
  await hana.flush();

  drive.writes.length = 0;
  a1.markups.set('m1', { ...a1.markups.get('m1')!, status: 'accepted' });
  await hana.flush();
  const names = drive.writes.map((w) => w.name);
  assert.deepEqual(names.filter((n) => n.includes(d1.id)), [`${roomFile(hana, d1.id, 'nbdelta').replace(/\.nbdelta$/, '')}.1.nbdelta`], 'the edit goes in a new chunk of the edited document, and the first is left alone');
  assert.ok(!names.some((n) => n.includes(d2.id)), 'not the other document');
  assert.ok(!names.some((n) => n.endsWith('.nbseat')), 'not the seat');
  assert.ok(fileNamed(drive, `${seatOf(hana)}.${d1.id}.1.nbdelta`)!.body.byteLength < 1000);

  const seat = drive.files.get(seatOf(hana))!;
  assert.deepEqual(JSON.parse(new TextDecoder().decode(seat.body)), { v: 2 }, 'the seat holds no markups');
  assert.equal(seat.properties.nbV, '2');

  await sam.poll();
  const b = fakeStore();
  await sam.attach(d1.id, b.store);
  assert.equal(b.markups.get('m1')?.status, 'accepted');
});

test('a delta past its limit is folded into a snapshot, which late joiners read', async () => {
  const { drive, hana } = await twoAttendees();
  const doc = await hana.addDocument('A-101.pdf', PDF);
  const a = fakeStore();
  await hana.attach(doc.id, a.store);
  a.markups.set('first', { id: 'first', type: 'cloud', pageIndex: 0, status: 'none' });
  await hana.flush();
  assert.ok(fileNamed(drive, roomFile(hana, doc.id, 'nbdelta')));
  assert.equal(fileNamed(drive, roomFile(hana, doc.id, 'nbsnap')), undefined, 'no snapshot for a small change');

  const note = 'x'.repeat(1000);
  for (let i = 0; i < 80; i++) a.markups.set(`m${i}`, { id: `m${i}`, type: 'text', pageIndex: 0, status: 'none', comment: note });
  await hana.flush();
  const snapshot = fileNamed(drive, roomFile(hana, doc.id, 'nbsnap'));
  assert.ok(snapshot && snapshot.body.byteLength > 64 * 1024, 'a snapshot was written');
  assert.ok(fileNamed(drive, roomFile(hana, doc.id, 'nbdelta'))!.body.byteLength < 1000, 'the first delta is left as it was, its edit being in the snapshot too');

  a.markups.set('after', { id: 'after', type: 'cloud', pageIndex: 1, status: 'none' });
  drive.writes.length = 0;
  await hana.flush();
  assert.ok(!drive.writes.some((w) => w.name.endsWith('.nbsnap')), 'small edits go back to the delta');

  const kai = await DriveSession.join(new FakeDrive(drive, 'kai'), hana.id, 'Kai', { ...opts, interactive: true });
  const k = fakeStore();
  await kai.attach(doc.id, k.store);
  assert.equal(k.markups.size, 82, 'the snapshot and the delta together');
});

test('each save is its own chunk; a full set of chunks is folded into a snapshot and reused from the first', async () => {
  const { drive, hana, sam } = await twoAttendees();
  const doc = await hana.addDocument('A-101.pdf', PDF);
  const a = fakeStore();
  await hana.attach(doc.id, a.store);
  const chunk = (n: number) => fileNamed(drive, n ? `${seatOf(hana)}.${doc.id}.${n}.nbdelta` : roomFile(hana, doc.id, 'nbdelta'));
  for (let i = 0; i < 8; i++) {
    a.markups.set(`m${i}`, { id: `m${i}`, type: 'cloud', pageIndex: i, status: 'none' });
    await hana.flush();
  }
  for (let n = 0; n < 8; n++) assert.ok(chunk(n) && chunk(n)!.body.byteLength > 16, `chunk ${n} holds its own edit`);
  assert.equal(fileNamed(drive, roomFile(hana, doc.id, 'nbsnap')), undefined, 'no snapshot yet');
  const first = chunk(0)!.body.slice();

  a.markups.set('m8', { id: 'm8', type: 'cloud', pageIndex: 8, status: 'none' });
  await hana.flush();
  assert.ok(fileNamed(drive, roomFile(hana, doc.id, 'nbsnap')), 'the ninth save folds them into a snapshot');
  const stale = [1, 2, 3, 4, 5, 6, 7].map((n) => chunk(n)!.body.slice());
  assert.ok(Buffer.from(chunk(0)!.body).equals(Buffer.from(first)), 'the chunks are left as they were, not rewritten');

  await sam.poll();
  const b = fakeStore();
  await sam.attach(doc.id, b.store);
  assert.equal(b.markups.size, 9, 'a late joiner has every edit from the snapshot');
  a.markups.set('after', { id: 'after', type: 'cloud', pageIndex: 9, status: 'none' });
  drive.writes.length = 0;
  await hana.flush();
  assert.deepEqual(drive.writes.map((w) => w.name).filter((n) => n.includes(doc.id)), [roomFile(hana, doc.id, 'nbdelta')], 'small edits start again from the first chunk');
  assert.ok(!Buffer.from(chunk(0)!.body).equals(Buffer.from(first)), 'which is written over');
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7].map((n) => chunk(n)!.body), stale, 'and the rest wait their turn');
  await sam.poll();
  assert.equal(b.markups.size, 10);

  const kai = await DriveSession.join(new FakeDrive(drive, 'kai'), hana.id, 'Kai', { ...opts, interactive: true });
  const k = fakeStore();
  await kai.attach(doc.id, k.store);
  assert.equal(k.markups.size, 10, 'a late joiner reading the snapshot and the old chunks too gets exactly the same');
});

test('a snapshot holds only its seat’s own edits, and a late joiner still gets everyone’s', async () => {
  const { drive, hana, sam } = await twoAttendees();
  const doc = await hana.addDocument('A-101.pdf', PDF);
  await sam.poll();
  const a = fakeStore();
  const b = fakeStore();
  await hana.attach(doc.id, a.store);
  await sam.attach(doc.id, b.store);
  b.markups.set('sam1', { id: 'sam1', type: 'arrow', pageIndex: 0, status: 'none' });
  await sam.flush();
  await hana.poll();
  // Hana's saves fill her chunks, then fold into a snapshot, with Sam's markup already in her room.
  for (let i = 0; i < 9; i++) {
    a.markups.set(`h${i}`, { id: `h${i}`, type: 'cloud', pageIndex: i, status: 'none' });
    await hana.flush();
  }
  const snapshot = fileNamed(drive, roomFile(hana, doc.id, 'nbsnap'));
  assert.ok(snapshot, 'Hana folded');
  const only = new Y.Doc();
  Y.applyUpdate(only, snapshot!.body);
  assert.deepEqual([...only.getMap('markups').keys()].sort(), Array.from({ length: 9 }, (_, i) => `h${i}`).sort(), 'her snapshot has her markups and not Sam’s');

  const kai = await DriveSession.join(new FakeDrive(drive, 'kai'), hana.id, 'Kai', { ...opts, interactive: true });
  const k = fakeStore();
  await kai.attach(doc.id, k.store);
  assert.equal(k.markups.size, 10, 'a late joiner has Hana’s from her snapshot and Sam’s from his');
  assert.ok(k.markups.has('sam1'));
});

test('rejoining adds to the chunks it left rather than writing over them', async () => {
  const { drive, hana } = await twoAttendees();
  const doc = await hana.addDocument('A-101.pdf', PDF);
  const a = fakeStore();
  await hana.attach(doc.id, a.store);
  for (let i = 0; i < 3; i++) {
    a.markups.set(`m${i}`, { id: `m${i}`, type: 'cloud', pageIndex: i, status: 'none' });
    await hana.flush();
  }
  const seatId = seatOf(hana);
  hana.destroy();
  const before = [0, 1, 2].map((n) => fileNamed(drive, n ? `${seatId}.${doc.id}.${n}.nbdelta` : roomFile(hana, doc.id, 'nbdelta'))!.body.slice());

  const again = await remembering(hana.id, seatId, () => DriveSession.join(new FakeDrive(drive, 'hana'), hana.id, 'Hana', { ...opts, interactive: true }));
  const b = fakeStore();
  await again.attach(doc.id, b.store);
  b.markups.set('m3', { id: 'm3', type: 'arrow', pageIndex: 3, status: 'none' });
  drive.writes.length = 0;
  await again.flush();
  assert.deepEqual(drive.writes.map((w) => w.name).filter((n) => n.includes(doc.id)), [`${seatId}.${doc.id}.3.nbdelta`], 'the new edit is the fourth chunk');
  assert.deepEqual([0, 1, 2].map((n) => fileNamed(drive, n ? `${seatId}.${doc.id}.${n}.nbdelta` : roomFile(hana, doc.id, 'nbdelta'))!.body), before, 'the old chunks are untouched');

  const kai = await DriveSession.join(new FakeDrive(drive, 'kai'), hana.id, 'Kai', { ...opts, interactive: true });
  const k = fakeStore();
  await kai.attach(doc.id, k.store);
  assert.deepEqual([...k.markups.keys()].sort(), ['m0', 'm1', 'm2', 'm3']);
});

test('rejoining on the same seat keeps edits that were only in its delta', async () => {
  const { drive, hana } = await twoAttendees();
  const doc = await hana.addDocument('A-101.pdf', PDF);
  const a = fakeStore();
  await hana.attach(doc.id, a.store);
  a.markups.set('m1', { id: 'm1', type: 'cloud', pageIndex: 0, status: 'none' });
  await hana.flush();
  const seatId = seatOf(hana);
  hana.destroy();

  const again = await remembering(hana.id, seatId, () => DriveSession.join(new FakeDrive(drive, 'hana'), hana.id, 'Hana', { ...opts, interactive: true }));
  assert.equal(seatOf(again), seatId, 'back on the same seat');
  const b = fakeStore();
  await again.attach(doc.id, b.store);
  b.markups.set('m2', { id: 'm2', type: 'arrow', pageIndex: 0, status: 'none' });
  await again.flush();

  const kai = await DriveSession.join(new FakeDrive(drive, 'kai'), hana.id, 'Kai', { ...opts, interactive: true });
  const k = fakeStore();
  await kai.attach(doc.id, k.store);
  assert.deepEqual([...k.markups.keys()].sort(), ['m1', 'm2'], 'the edit from before the rejoin survives');
});

test('seats from before room files are read, and moved to room files by their owner', async () => {
  const { drive, hana, sam } = await twoAttendees();
  const old = new Y.Doc();
  old.getArray<RecordEntry>('record').push([{ id: 'r-old', at: 1, author: 'Olga', kind: 'chat', text: 'from an older version' }]);
  const rooms = { session: Buffer.from(Y.encodeStateAsUpdate(old)).toString('base64') };
  const id = drive.nextId();
  const body = new TextEncoder().encode(JSON.stringify({ v: 1, rooms }));
  drive.files.set(id, { id, name: 'Olga (wxyz).nbseat', mimeType: 'application/json', version: '1', size: body.byteLength, createdTime: new Date().toISOString(), properties: { nbRole: 'seat', nbName: 'Olga', nbSeen: '0' }, parent: hana.id, owner: 'olga', body });

  await sam.poll();
  assert.ok(sam.getSnapshot().record.some((e) => e.text === 'from an older version'), 'a v1 seat is still read');

  const olga = await remembering(hana.id, id, () => DriveSession.join(new FakeDrive(drive, 'olga'), hana.id, 'Olga', { ...opts, interactive: true }));
  assert.equal(seatOf(olga), id);
  await olga.flush();
  const seat = drive.files.get(id)!;
  assert.deepEqual(JSON.parse(new TextDecoder().decode(seat.body)), { v: 2 }, 'the seat was emptied');
  assert.equal(seat.properties.nbV, '2');
  assert.ok(fileNamed(drive, `${id}.session.nbsnap`), 'into a snapshot');

  const kai = await DriveSession.join(new FakeDrive(drive, 'kai'), hana.id, 'Kai', { ...opts, interactive: true });
  assert.ok(kai.getSnapshot().record.some((e) => e.text === 'from an older version'), 'nothing was lost on the way');
});

test('a damaged file is skipped rather than stopping the session', async () => {
  const { drive, hana, sam } = await twoAttendees();
  const junk = (name: string, properties: DriveProps) => {
    const id = drive.nextId();
    const body = new TextEncoder().encode('not what it should be');
    drive.files.set(id, { id, name, mimeType: 'application/octet-stream', version: '1', size: body.byteLength, createdTime: new Date().toISOString(), properties, parent: hana.id, owner: 'eve', body });
  };
  junk('zzzz.session.nbdelta', {});
  junk('Bad (0000).nbseat', { nbRole: 'seat', nbName: 'Bad', nbSeen: '0' });
  hana.sendChat('still working');
  await hana.flush();
  await sam.poll();
  assert.equal(sam.getSnapshot().status, 'online');
  assert.ok(sam.getSnapshot().record.some((e) => e.text === 'still working'));
});

test('a revised document reaches attendees as a new revision', async () => {
  const { hana, sam } = await twoAttendees();
  const doc = await hana.addDocument('A-101.pdf', PDF);
  await sam.poll();
  assert.equal(sam.meta.documents[0]?.version, 1);
  await hana.updateDocument(doc.id, new TextEncoder().encode('%PDF-1.7 rev B').buffer as ArrayBuffer);
  await sam.poll();
  assert.equal(sam.meta.documents[0]?.version, 2);
});

test('edits made before the folder could be read do not overwrite our unread delta', async () => {
  const { drive, hana } = await twoAttendees();
  const doc = await hana.addDocument('A-101.pdf', PDF);
  const a = fakeStore();
  await hana.attach(doc.id, a.store);
  a.markups.set('m1', { id: 'm1', type: 'cloud', pageIndex: 0, status: 'none' });
  await hana.flush();
  const seatId = seatOf(hana);
  hana.destroy();

  drive.roomReadsFail = true;
  const again = await remembering(hana.id, seatId, () => DriveSession.join(new FakeDrive(drive, 'hana'), hana.id, 'Hana', { ...opts, interactive: true }));
  assert.equal(again.getSnapshot().status, 'offline');
  const b = fakeStore();
  await again.attach(doc.id, b.store);
  b.markups.set('m2', { id: 'm2', type: 'arrow', pageIndex: 0, status: 'none' });
  await again.flush();

  drive.roomReadsFail = false;
  await again.poll();
  await again.flush();
  const kai = await DriveSession.join(new FakeDrive(drive, 'kai'), hana.id, 'Kai', { ...opts, interactive: true });
  const k = fakeStore();
  await kai.attach(doc.id, k.store);
  assert.deepEqual([...k.markups.keys()].sort(), ['m1', 'm2']);
});

/** Stands in for the browser's Web Locks while `fn` runs: `refuse` makes every request reject. */
async function withLocks<T>(fn: () => Promise<T>, refuse = false): Promise<T> {
  const held = new Set<string>();
  const locks = {
    request: async (name: string, _opts: unknown, cb: (lock: unknown) => unknown) => {
      if (refuse) throw new DOMException('locks are not allowed here', 'SecurityError');
      if (held.has(name)) return cb(null);
      held.add(name);
      try {
        return await cb({ name });
      } finally {
        held.delete(name);
      }
    },
  };
  const before = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { value: { locks }, configurable: true });
  try {
    return await fn();
  } finally {
    if (before) Object.defineProperty(globalThis, 'navigator', before);
    else delete (globalThis as { navigator?: unknown }).navigator;
  }
}

test('joining still works where locks are refused', async () => {
  await withLocks(async () => {
    const { hana, sam } = await twoAttendees();
    assert.ok(seatOf(hana) && seatOf(sam));
  }, true);
});

test('a failed join frees its seat, so trying again rejoins it', async () => {
  await withLocks(async () => {
    const { drive, hana } = await twoAttendees();
    const first = await DriveSession.join(new FakeDrive(drive, 'sam'), hana.id, 'Sam', { ...opts, interactive: true });
    const seatId = seatOf(first);
    first.destroy();

    const flaky = new FakeDrive(drive, 'sam');
    flaky.ownedByMe = async () => {
      throw new Error('OneDrive could not check the session host (500).');
    };
    await assert.rejects(remembering(hana.id, seatId, () => DriveSession.join(flaky, hana.id, 'Sam', { ...opts, interactive: true })), /500/);

    const again = await remembering(hana.id, seatId, () => DriveSession.join(new FakeDrive(drive, 'sam'), hana.id, 'Sam', { ...opts, interactive: true }));
    assert.equal(seatOf(again), seatId, 'the same seat, not a new one');
  });
});

test('attendees edit only their own markups unless allowed to edit anyone’s', async () => {
  const drive = new FakeStore();
  const access = { default: 'markup' as const, people: [{ name: 'Lee', access: 'markupAny' as const }], groups: [] };
  const hana = await DriveSession.create(new FakeDrive(drive, 'hana'), 'L2', 'Hana', { markup: true, addDocuments: true }, { ...opts, linkCanEdit: true, access });
  const sam = await DriveSession.join(new FakeDrive(drive, 'sam'), hana.id, 'Sam', { ...opts, interactive: true });
  const lee = await DriveSession.join(new FakeDrive(drive, 'lee'), hana.id, 'Lee', { ...opts, interactive: true });
  const doc = await hana.addDocument('A-101.pdf', PDF);
  await Promise.all([sam.poll(), lee.poll()]);
  const [h, s, l] = [fakeStore(), fakeStore(), fakeStore()];
  await hana.attach(doc.id, h.store);
  await sam.attach(doc.id, s.store);
  await lee.attach(doc.id, l.store);

  assert.equal(sam.canMarkup, true);
  assert.equal(sam.canEditAny, false);
  assert.equal(s.mayEdit('Sam'), true, 'their own');
  assert.equal(s.mayEdit('Hana'), false, 'not someone else’s');
  assert.equal(s.mayEdit(''), false, 'nor one without an author');
  assert.equal(l.mayEdit('Hana'), true, 'Lee may edit anyone’s');
  assert.equal(l.mayEdit(''), true);
  assert.equal(h.mayEdit('Sam'), true, 'and the host always may');

  await hana.update({ access: { ...access, people: [{ name: 'Sam', access: 'markupAny' }] } });
  await Promise.all([sam.poll(), lee.poll()]);
  assert.equal(s.mayEdit('Hana'), true, 'given the right, Sam may edit anyone’s');
  assert.equal(l.mayEdit('Hana'), false, 'and Lee, back to the default, only their own');

  await hana.update({ access: { ...access, default: 'view', people: [] } });
  await sam.poll();
  assert.equal(s.readOnly(), true, 'view access is still read-only');
});

// ---- End-to-end encrypted sessions ----

const memoryHostKeys = () => {
  const saved = new Map<string, HostKeys>();
  return { load: async (id: string) => saved.get(id) ?? null, save: async (id: string, k: HostKeys) => void saved.set(id, k) };
};
const person = () => {
  const id = newIdentity();
  return () => id;
};

async function encryptedPair(access?: Parameters<typeof DriveSession.create>[4]['access']) {
  const drive = new FakeStore();
  const hostKeys = memoryHostKeys();
  const hana = await DriveSession.create(new FakeDrive(drive, 'hana'), 'Level 2', 'Hana', { markup: true, addDocuments: true }, { ...opts, linkCanEdit: true, encrypt: true, identity: person(), hostKeys, ...(access ? { access } : {}) });
  const secret = parseSecret(hana.getSnapshot().inviteLink);
  assert.ok(secret, 'the invite link carries the key after #');
  const join = (user: string, name: string) => DriveSession.join(new FakeDrive(drive, user), hana.id, name, { ...opts, interactive: true, secret, identity: person() });
  const sam = await join('sam', 'Sam');
  // The host lets Sam's seat in.
  await hana.poll();
  await sam.poll();
  return { drive, hana, sam, join, secret: secret! };
}

const stored = (drive: FakeStore) => [...drive.files.values()].map((f) => new TextDecoder().decode(f.body)).join('\n');

test('encrypted: markups, chat and documents sync, and the drive holds only ciphertext', async () => {
  const { drive, hana, sam } = await encryptedPair();
  const doc = await hana.addDocument('A-101.pdf', PDF);
  await sam.poll();
  assert.equal(new TextDecoder().decode(await sam.fetchDocument(doc.id)), '%PDF-1.7');
  const a = fakeStore();
  const b = fakeStore();
  await hana.attach(doc.id, a.store);
  await sam.attach(doc.id, b.store);
  a.markups.set('m1', { id: 'm1', type: 'cloud', pageIndex: 2, status: 'none' });
  sam.sendChat('On it');
  await Promise.all([hana.flush(), sam.flush()]);
  await Promise.all([hana.poll(), sam.poll()]);
  assert.equal(b.markups.get('m1')?.type, 'cloud');
  assert.ok(hana.getSnapshot().record.some((e: RecordEntry) => e.author === 'Sam' && e.text === 'On it'));
  const all = stored(drive);
  for (const plain of ['%PDF', 'On it', 'cloud', 'Level 2']) assert.ok(!all.includes(plain), `"${plain}" is not stored in the clear`);
});

test('encrypted: a link without its key cannot join', async () => {
  const { drive, hana } = await encryptedPair();
  await assert.rejects(DriveSession.join(new FakeDrive(drive, 'eve'), hana.id, 'Eve', { ...opts, interactive: true, identity: person() }), /missing its key/);
});

test('encrypted: room files not signed by their seat are ignored', async () => {
  const { drive, hana, sam, secret } = await encryptedPair();
  const doc = await hana.addDocument('A-101.pdf', PDF);
  const a = fakeStore();
  await hana.attach(doc.id, a.store);
  // Eve has the link and write access, and writes a delta as if from Sam's seat.
  const eve = await SessionCrypto.create(secret, await newIdentity());
  const forged = new Y.Doc();
  forged.getMap('markups').set('x', { id: 'x', type: 'cloud', pageIndex: 0, status: 'none' });
  await new FakeDrive(drive, 'eve').createFile(hana.id, roomFile(sam, doc.id, 'nbdelta').replace('.nbdelta', ' 1.nbdelta'), 'application/octet-stream', new Blob([(await eve.sealRoom(Y.encodeStateAsUpdate(forged))) as Uint8Array<ArrayBuffer>]), {});
  await hana.poll();
  assert.equal(a.markups.get('x'), undefined, 'the forged markup is not merged');
});

test('encrypted: removing someone changes the key, so they cannot read what comes next', async () => {
  const access = { default: 'markup' as const, people: [] as { name: string; access: 'markup' | 'view' | 'none' | null }[], groups: [] };
  const { hana, sam, join } = await encryptedPair(access);
  const vic = await join('vic', 'Vic');
  await hana.poll();
  const doc = await hana.addDocument('A-101.pdf', PDF);
  await hana.update({ access: { ...access, people: [{ name: 'Sam', access: 'none' }] } });
  const a = fakeStore();
  const v = fakeStore();
  const s = fakeStore();
  await hana.attach(doc.id, a.store);
  await vic.poll();
  await vic.attach(doc.id, v.store);
  await sam.poll();
  await sam.attach(doc.id, s.store);
  a.markups.set('after', { id: 'after', type: 'cloud', pageIndex: 0, status: 'none' });
  await hana.flush();
  await Promise.all([vic.poll(), sam.poll()]);
  assert.equal(v.markups.get('after')?.type, 'cloud', 'Vic, still in, reads it');
  assert.equal(s.markups.get('after'), undefined, 'Sam, removed, cannot');
  await assert.rejects(sam.fetchDocument(doc.id), /newer key/);
});

test('encrypted: the invite email never carries the key, and a seat cannot borrow a name the drive says is not its own', async () => {
  const { drive, hana } = await encryptedPair();
  const sent: string[] = [];
  const api = (hana as unknown as { api: { shareWithUser: (...a: unknown[]) => Promise<void> } }).api;
  api.shareWithUser = async (_f: unknown, _e: unknown, message: unknown) => void sent.push(String(message));
  await hana.invite(['lee@x.com']);
  assert.ok(sent.length === 1 && !sent[0]!.includes('rk='), sent[0]);
  // Vic's seat claims to be Hana's guest "Sam", but the drive says Vic made it.
  const access = { default: 'view' as const, people: [{ name: 'Sam', access: 'markup' as const }], groups: [] };
  await hana.update({ access });
  const vicDrive = new FakeDrive(drive, 'vic');
  const vic = await DriveSession.join(vicDrive, hana.id, 'Sam', { ...opts, interactive: true, secret: parseSecret(hana.getSnapshot().inviteLink), identity: person() });
  const seat = [...drive.files.values()].find((f) => f.id === seatOf(vic))!;
  // FakeDrive does not report creators; say what a real drive would.
  const realList = vicDrive.list.bind(vicDrive);
  (hana as unknown as { api: FakeDrive }).api.list = async (id: string) => (await realList(id)).map((f) => (f.id === seat.id ? { ...f, createdBy: 'vic@x.com' } : f));
  await hana.poll();
  const enc = (hana as unknown as { manifest: { enc: { seats: Record<string, { email?: string; verified?: boolean }> } } }).manifest.enc;
  assert.deepEqual([enc.seats[seat.id]?.email, enc.seats[seat.id]?.verified], ['vic@x.com', true]);
  const may = (hana as unknown as { seatMay: (s: unknown, r: string) => boolean }).seatMay.bind(hana);
  assert.equal(may(enc.seats[seat.id], 'doc'), false, 'matched by the verified email, not the claimed name');
});

for (const encrypt of [false, true]) test(`pending chat and activity survive restart without duplicate IDs (encrypted=${encrypt})`, async () => {
  const drive = new FakeStore();
  const journal = new MemoryJournal();
  const api = new FakeDrive(drive, 'hana');
  const identity = person();
  const hostKeys = memoryHostKeys();
  const hana = await DriveSession.create(api, 'Review', 'Hana', { markup: true, addDocuments: true }, { ...opts, journal, encrypt, identity, hostKeys, linkCanEdit: true });
  const secret = encrypt ? parseSecret(hana.getSnapshot().inviteLink) : undefined;
  const doc = await hana.addDocument('plan.pdf', PDF);
  const a = fakeStore();
  await hana.attach(doc.id, a.store);
  await hana.flush();
  api.signedIn = false;
  hana.sendChat('Pending clearance question');
  a.markups.set('pending-markup', { id: 'pending-markup', type: 'cloud', pageIndex: 0, status: 'none' });
  await hana.saveLocally();
  const recordIds = hana.getSnapshot().record.map((e) => e.id).sort();
  assert.equal(hana.getSnapshot().localSave, 'saved');
  assert.ok(hana.getSnapshot().pendingChanges! > 0);
  assert.ok(journal.pending().length >= 2, 'both activity and document updates are durable');
  if (encrypt) {
    assert.ok(journal.pending().every((r) => r.sealed));
    assert.ok(!journal.pending().some((r) => new TextDecoder().decode(r.bytes).includes('clearance')));
  }
  await hana.flush();
  assert.ok(journal.pending().length, 'failed upload does not clear durable operations');
  const seat = seatOf(hana);
  hana.destroy();
  const again = await remembering(hana.id, seat, () => DriveSession.join(new FakeDrive(drive, 'hana'), hana.id, 'Hana', { ...opts, journal, identity, hostKeys, secret, interactive: true }));
  const b = fakeStore();
  await again.attach(doc.id, b.store);
  assert.ok(b.markups.has('pending-markup'));
  assert.deepEqual(again.getSnapshot().record.map((e) => e.id).sort(), recordIds);
  await again.flush();
  await again.poll();
  assert.equal(again.getSnapshot().pendingChanges, 0);
  assert.equal(journal.pending().length, 0);
  assert.deepEqual(again.getSnapshot().record.map((e) => e.id).sort(), recordIds);
  const observer = await DriveSession.join(new FakeDrive(drive, 'sam'), hana.id, 'Sam', { ...opts, secret, identity: person(), interactive: true });
  assert.equal(observer.getSnapshot().record.filter((e) => e.text === 'Pending clearance question').length, 1);
  again.destroy(); observer.destroy();
});

test('a crash after upload but before clearing the journal replays exactly once', async () => {
  const journal = new MemoryJournal();
  const drive = new FakeStore();
  const api = new FakeDrive(drive, 'hana');
  const hana = await DriveSession.create(api, 'Review', 'Hana', { markup: true, addDocuments: true }, { ...opts, journal, linkCanEdit: true });
  await hana.flush();
  hana.sendChat('Uploaded before crash');
  await hana.saveLocally();
  journal.failClear = true;
  await hana.flush();
  assert.equal(hana.getSnapshot().localSave, 'error');
  assert.ok(journal.pending().length);
  const seat = seatOf(hana);
  hana.destroy();
  journal.failClear = false;
  const again = await remembering(hana.id, seat, () => DriveSession.join(new FakeDrive(drive, 'hana'), hana.id, 'Hana', { ...opts, journal, interactive: true }));
  await again.flush();
  const observer = await DriveSession.join(new FakeDrive(drive, 'sam'), hana.id, 'Sam', { ...opts, interactive: true });
  assert.equal(observer.getSnapshot().record.filter((e) => e.text === 'Uploaded before crash').length, 1);
  assert.equal(journal.pending().length, 0);
  again.destroy(); observer.destroy();
});

test('local storage failure is visible, blocks closeout and retries without losing chat', async () => {
  const journal = new MemoryJournal();
  const drive = new FakeStore();
  const hana = await DriveSession.create(new FakeDrive(drive, 'hana'), 'Review', 'Hana', { markup: true, addDocuments: true }, { ...opts, journal, linkCanEdit: true });
  await hana.flush();
  const writes = drive.writes.length;
  journal.fail = true;
  hana.sendChat('Keep this open');
  await assert.rejects(hana.saveLocally(), /Local storage/);
  await hana.flush();
  assert.equal(drive.writes.length, writes, 'upload is gated on local durability');
  assert.equal(hana.getSnapshot().localSave, 'error');
  await assert.rejects(hana.prepareCloseout(), /Local storage/);
  journal.fail = false;
  await hana.prepareCloseout();
  assert.equal(hana.getSnapshot().localSave, 'saved');
  assert.equal(hana.getSnapshot().pendingChanges, 0);
  assert.equal(hana.getSnapshot().record.filter((e) => e.text === 'Keep this open').length, 1);
  hana.destroy();
});

test('an edit during upload stays durable after the earlier upload is acknowledged', async () => {
  const journal = new MemoryJournal();
  const drive = new FakeStore();
  const api = new FakeDrive(drive, 'hana');
  const hana = await DriveSession.create(api, 'Review', 'Hana', { markup: true, addDocuments: true }, { ...opts, journal, linkCanEdit: true });
  await hana.flush();
  const create = api.createFile.bind(api);
  let entered!: () => void;
  const started = new Promise<void>((r) => { entered = r; });
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  api.createFile = async (...args) => { entered(); await gate; return create(...args); };
  hana.sendChat('Earlier');
  const uploading = hana.flush();
  await started;
  hana.sendChat('During upload');
  await hana.saveLocally();
  release();
  await uploading;
  assert.ok(hana.getSnapshot().pendingChanges! > 0);
  assert.ok(journal.pending().length);
  const seat = seatOf(hana);
  hana.destroy();
  const again = await remembering(hana.id, seat, () => DriveSession.join(new FakeDrive(drive, 'hana'), hana.id, 'Hana', { ...opts, journal, interactive: true }));
  await again.flush();
  const observer = await DriveSession.join(new FakeDrive(drive, 'sam'), hana.id, 'Sam', { ...opts, interactive: true });
  for (const text of ['Earlier', 'During upload']) assert.equal(observer.getSnapshot().record.filter((e) => e.text === text).length, 1);
  again.destroy(); observer.destroy();
});

test('failed recovery does not replace the saved journal with an empty queue', async () => {
  const journal = new MemoryJournal();
  const drive = new FakeStore();
  const hana = await DriveSession.create(new FakeDrive(drive, 'hana'), 'Review', 'Hana', { markup: true, addDocuments: true }, { ...opts, journal, linkCanEdit: true });
  hana.sendChat('Retain through failed recovery');
  await hana.saveLocally();
  const before = structuredClone(journal.pending());
  const seat = seatOf(hana);
  hana.destroy();
  journal.failRead = true;
  await assert.rejects(remembering(hana.id, seat, () => DriveSession.join(new FakeDrive(drive, 'hana'), hana.id, 'Hana', { ...opts, journal, interactive: true })), /could not be read/);
  assert.deepEqual(journal.pending(), before);
  journal.failRead = false;
  const again = await remembering(hana.id, seat, () => DriveSession.join(new FakeDrive(drive, 'hana'), hana.id, 'Hana', { ...opts, journal, interactive: true }));
  assert.equal(again.getSnapshot().record.filter((e) => e.text === 'Retain through failed recovery').length, 1);
  await again.flush();
  assert.equal(journal.pending().length, 0);
  again.destroy();
});

test('a session on a drive with a change stream (a relay) polls only while the stream is down, at its poll interval', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const doc = { hidden: false, addEventListener() {}, removeEventListener() {} };
  Object.defineProperty(globalThis, 'document', { value: doc, configurable: true, writable: true });
  class StreamDrive extends FakeDrive {
    lists = 0;
    online: ((on: boolean) => void) | null = null;
    override async list(folderId: string) {
      this.lists++;
      return super.list(folderId);
    }
    watch(_folderId: string, _onChange: () => void, onOnline?: (online: boolean) => void) {
      this.online = onOnline ?? null;
      return () => {};
    }
  }
  const drive = new FakeStore();
  const hana = await DriveSession.create(new FakeDrive(drive, 'hana'), 'Level 2', 'Hana', { markup: true, addDocuments: true }, { ...opts, linkCanEdit: true });
  const api = new StreamDrive(drive, 'sam');
  const sam = await DriveSession.join(api, hana.id, 'Sam', { ...opts, pollMs: 7000, interactive: true });
  const settle = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
  try {
    await settle();
    // The stream has not connected yet: the folder is read every 7 s.
    const start = api.lists;
    t.mock.timers.tick(7000);
    await settle();
    assert.equal(api.lists, start + 1, 'polled after one interval');
    t.mock.timers.tick(6999);
    await settle();
    assert.equal(api.lists, start + 1, 'not before the next interval');
    t.mock.timers.tick(1);
    await settle();
    assert.equal(api.lists, start + 2);
    // Connected: no more polling, however long it stays up.
    api.online!(true);
    t.mock.timers.tick(7000);
    await settle();
    const whileOnline = api.lists;
    for (let i = 0; i < 5; i++) {
      t.mock.timers.tick(7000);
      await settle();
    }
    assert.equal(api.lists, whileOnline, 'no polls while the stream is up');
    // Dropped: polling starts again at once, then every 7 s.
    api.online!(false);
    await settle();
    assert.equal(api.lists, whileOnline + 1, 'read as soon as the stream drops');
    t.mock.timers.tick(7000);
    await settle();
    assert.equal(api.lists, whileOnline + 2);
  } finally {
    sam.destroy();
    hana.destroy();
    Object.defineProperty(globalThis, 'document', { value: undefined, configurable: true, writable: true });
  }
});
