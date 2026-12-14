import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import * as Y from 'yjs';
import type { EditRule, MarkupStore } from '@nb/markup';
import { startTestRelay } from '../../../../../services/relay/src/server.ts';
import { diskBacking, RelayStore } from '../../../../../services/relay/src/store.ts';
import { newIdentity, parseSecret } from '../crypto/keys';
import type { HostKeys } from '../crypto/store';
import { DriveForbiddenError } from './DriveApi';
import { DriveSession } from './DriveSession';
import { parseRelayId, parseRelayInvite, relayNeedsHttps, relayOrigin, relaySessionId } from './relay';
import { RelayDrive } from './relayDrive';

// Seat locks are per test here; Node's shared Web Locks would carry over between tests.
Object.defineProperty(globalThis, 'navigator', { value: undefined, configurable: true, writable: true });

/** Enough of EventSource for the relay's change stream, over fetch (Node has no EventSource). */
class FetchEventSource {
  onmessage: (() => void) | null = null;
  onerror: (() => void) | null = null;
  private handlers = new Map<string, (() => void)[]>();
  private ctrl = new AbortController();
  constructor(url: string) {
    void this.run(url);
  }
  addEventListener(type: string, fn: () => void) {
    this.handlers.set(type, [...(this.handlers.get(type) ?? []), fn]);
  }
  close() {
    this.ctrl.abort();
  }
  private async run(url: string) {
    try {
      const res = await fetch(url, { signal: this.ctrl.signal });
      const reader = res.body!.getReader();
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += new TextDecoder().decode(value);
        let i: number;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          if (!/^data:/m.test(block)) continue;
          const type = /^event: (.*)$/m.exec(block)?.[1];
          if (type) for (const fn of this.handlers.get(type) ?? []) fn();
          else this.onmessage?.();
        }
      }
    } catch {
      // Closed, or the relay went away.
    }
    if (!this.ctrl.signal.aborted) this.onerror?.();
  }
}
const ES = FetchEventSource as unknown as typeof EventSource;

/** Just the parts of a MarkupStore a session uses (as in DriveSession.test.ts). */
function fakeStore() {
  const doc = new Y.Doc();
  let rule: EditRule | null = null;
  return {
    store: { yjs: { doc }, setReadOnly: () => {}, setEditRule: (r: EditRule | null) => (rule = r) } as unknown as MarkupStore,
    mayEdit: (author: string) => !rule || rule({ author }),
    markups: doc.getMap<{ id: string; type: string; pageIndex: number; status: string; author: string; comment?: string }>('markups'),
  };
}

const memoryHostKeys = () => {
  const saved = new Map<string, HostKeys>();
  return { load: async (id: string) => saved.get(id) ?? null, save: async (id: string, k: HostKeys) => void saved.set(id, k) };
};
const person = () => {
  const id = newIdentity();
  return () => id;
};
const opts = { pollMs: 0, authorize: async () => {}, onRemoved: () => {} };
const PDF = new TextEncoder().encode('%PDF-1.7').buffer as ArrayBuffer;
const keyFor = (who: string) => who.repeat(43).slice(0, 43);

/** Resolves once `ready()` holds, re-checking whenever the session changes (no timers). */
function until(session: DriveSession, ready: () => boolean): Promise<void> {
  return new Promise((resolve) => {
    if (ready()) return resolve();
    const off = session.subscribe(() => {
      if (!ready()) return;
      off();
      resolve();
    });
  });
}

let relay: Awaited<ReturnType<typeof startTestRelay>>;
before(async () => {
  relay = await startTestRelay();
});
after(() => relay.close());

const drive = (who: string, origin: string | null = null, url = relay.url) => new RelayDrive(origin === null ? null : url, { key: keyFor(who), EventSource: ES });

test('relay addresses and session IDs', () => {
  assert.equal(relayOrigin('localhost:8787'), 'http://localhost:8787');
  assert.equal(relayOrigin('https://review.example/some/path'), 'https://review.example');
  assert.equal(relayOrigin('ftp://review.example'), null);
  assert.equal(relayOrigin('https://user:pw@review.example'), null);
  const cap = 'A'.repeat(22);
  const id = relaySessionId('https://review.example:8443', cap);
  assert.deepEqual(parseRelayId(id), { origin: 'https://review.example:8443', cap });
  assert.equal(parseRelayInvite(`https://app.example/?relay=${encodeURIComponent(id)}#rk=abc`), id);
  assert.equal(parseRelayInvite('https://app.example/?onedrive=u!abc'), null);
  assert.equal(relayNeedsHttps('http://192.168.1.20:8787'), true, 'browsers do not encrypt on plain http across a network');
  assert.equal(relayNeedsHttps('http://localhost:8787'), false);
  assert.equal(relayNeedsHttps('https://review.example'), false);
});

test('a relay drive keeps a session’s files, and attendees cannot touch each other’s', async () => {
  const host = drive('h', relay.url);
  const guest = drive('g');
  const id = await host.createFolder('Level 2 review');
  assert.equal(parseRelayId(id)?.origin, relay.url);
  const mf = await host.createFile(id, 'session.json', 'application/json', new Blob(['{"v":1}']), { nbRole: 'manifest' });
  const listed = await guest.list(id);
  assert.deepEqual(listed.map((f) => [f.name, f.properties.nbRole, f.version]), [['session.json', 'manifest', '1']]);
  assert.equal(await guest.ownedByMe(mf.id), false);
  assert.equal(await host.ownedByMe(mf.id), true);
  await assert.rejects(guest.updateContent(mf.id, new Blob(['{"v":2}'])), DriveForbiddenError);
  const seat = await guest.createFile(id, 'Guest (ab12).nbseat', 'application/json', new Blob(['{}']), { nbSeen: '1' });
  assert.equal(await guest.updateProperties(seat.id, { nbSeen: '2' }), '2');
  await assert.rejects(guest.remove(seat.id), /lock files/, 'only lock files are ever deleted');
  // A view-only link opens the session but takes no files.
  const viewId = await host.shareWithLink(id, 'reader');
  assert.notEqual(viewId, id);
  const viewer = drive('v');
  assert.equal((await viewer.list(viewId)).length, 2);
  await assert.rejects(viewer.createFile(viewId, 'V.nbseat', 'application/json', new Blob(['{}']), {}), DriveForbiddenError);
  // Ending: only the host may, and then the session is gone for everyone.
  await assert.rejects(guest.removeFolder(id), DriveForbiddenError);
  await host.removeFolder(id);
  await assert.rejects(guest.list(id), /could not find/);
});

async function relayPair(url: string, access?: Parameters<typeof DriveSession.create>[4]['access']) {
  const hostKeys = memoryHostKeys();
  const hana = await DriveSession.create(drive('h', url, url), 'Level 2', 'Hana', { markup: true, addDocuments: true }, { ...opts, linkCanEdit: true, encrypt: true, identity: person(), hostKeys, ...(access ? { access } : {}) });
  const secret = parseSecret(hana.getSnapshot().inviteLink);
  assert.ok(secret, 'the invite link carries the key after #');
  assert.equal(parseRelayInvite(hana.getSnapshot().inviteLink), hana.id);
  const sam = await DriveSession.join(drive('s', null, url), hana.id, 'Sam', { ...opts, interactive: true, secret, identity: person() });
  // The host lets Sam's seat in; Sam reads the key wrapped for it.
  await hana.poll();
  await sam.poll();
  return { hana, sam };
}

test('two attendees see each other’s markups the moment they are saved, and the relay holds only ciphertext', { timeout: 30_000 }, async () => {
  const { hana, sam } = await relayPair(relay.url);
  assert.equal(hana.backend, 'relay');
  assert.equal(hana.getSnapshot().isHost, true);
  assert.equal(sam.getSnapshot().isHost, false);
  const doc = await hana.addDocument('A-101.pdf', PDF);
  await until(sam, () => sam.meta.documents.length === 1);
  assert.equal(new TextDecoder().decode(await sam.fetchDocument(doc.id)), '%PDF-1.7');
  const a = fakeStore();
  const b = fakeStore();
  await hana.attach(doc.id, a.store);
  await sam.attach(doc.id, b.store);
  // No poll here: the relay announces the change and Sam's session reads it.
  a.markups.set('m1', { id: 'm1', type: 'cloud', pageIndex: 2, status: 'none', author: 'Hana' });
  await hana.flush();
  await until(sam, () => b.markups.get('m1')?.type === 'cloud');
  sam.sendChat('On it');
  await sam.flush();
  await until(hana, () => hana.getSnapshot().record.some((e) => e.author === 'Sam' && e.text === 'On it'));
  assert.deepEqual(new Set(hana.meta.attendees.map((x) => x.name)), new Set(['Hana', 'Sam']));

  const reader = drive('x');
  const everything: string[] = [];
  for (const f of await reader.list(hana.id)) everything.push(f.name, JSON.stringify(f.properties), new TextDecoder().decode(await reader.download(f.id)));
  const all = everything.join('\n');
  // As in OneDrive sessions, file names and the plain properties (who, where) stay readable; the content does not.
  for (const plain of ['%PDF', 'On it', 'cloud', 'Level 2']) assert.ok(!all.includes(plain), `"${plain}" is not on the relay in the clear`);
  hana.destroy();
  sam.destroy();
});

test('concurrent edits merge the same way for everyone', { timeout: 30_000 }, async () => {
  const access = { default: 'markupAny' as const, people: [], groups: [] };
  const { hana, sam } = await relayPair(relay.url, access);
  const doc = await hana.addDocument('A-101.pdf', PDF);
  await sam.poll();
  const a = fakeStore();
  const b = fakeStore();
  await hana.attach(doc.id, a.store);
  await sam.attach(doc.id, b.store);
  a.markups.set('m1', { id: 'm1', type: 'cloud', pageIndex: 0, status: 'none', author: 'Hana' });
  a.markups.set('m2', { id: 'm2', type: 'rect', pageIndex: 0, status: 'none', author: 'Hana' });
  await hana.flush();
  await until(sam, () => b.markups.size === 2);
  // Concurrent (made before either side saves or reads): both change m1; Hana edits m2 while Sam
  // deletes it; each adds one of their own.
  a.markups.set('m1', { ...a.markups.get('m1')!, status: 'accepted' });
  b.markups.set('m1', { ...b.markups.get('m1')!, comment: 'check the grid' });
  a.markups.set('m2', { ...a.markups.get('m2')!, status: 'rejected' });
  b.markups.delete('m2');
  a.markups.set('h1', { id: 'h1', type: 'text', pageIndex: 0, status: 'none', author: 'Hana' });
  b.markups.set('s1', { id: 's1', type: 'text', pageIndex: 0, status: 'none', author: 'Sam' });
  await Promise.all([hana.flush(), sam.flush()]);
  await Promise.all([hana.poll(), sam.poll()]);

  const merged = (m: ReturnType<typeof fakeStore>['markups']) => JSON.stringify([...m.entries()].sort(([x], [y]) => x.localeCompare(y)));
  assert.equal(merged(a.markups), merged(b.markups), 'everyone ends with the same markups');
  assert.deepEqual([...a.markups.keys()].sort(), ['h1', 'm1', 'm2', 's1'], 'both new markups kept; an edit outlives a delete made without seeing it');
  assert.equal(a.markups.get('m2')?.status, 'rejected');
  // A markup is one value: of two changes made at once, one whole version wins, the same one for everyone.
  const m1 = a.markups.get('m1')!;
  assert.ok((m1.status === 'accepted' && m1.comment === undefined) || (m1.status === 'none' && m1.comment === 'check the grid'));
  hana.destroy();
  sam.destroy();
});

test('an attendee who loses the relay keeps working and catches up when it comes back', { timeout: 30_000 }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'relay-session-'));
  let local = await startTestRelay({ store: new RelayStore(diskBacking(dir)) });
  const port = Number(new URL(local.url).port);
  try {
    const { hana, sam } = await relayPair(local.url);
    const doc = await hana.addDocument('A-101.pdf', PDF);
    await sam.poll();
    const a = fakeStore();
    const b = fakeStore();
    await hana.attach(doc.id, a.store);
    await sam.attach(doc.id, b.store);

    await local.close();
    b.markups.set('s1', { id: 's1', type: 'cloud', pageIndex: 0, status: 'none', author: 'Sam' });
    await sam.flush();
    await sam.poll();
    assert.equal(sam.getSnapshot().status, 'offline');
    assert.ok((sam.getSnapshot().pendingChanges ?? 0) > 0, 'the edit waits on this device');

    const store = new RelayStore(diskBacking(dir));
    await store.load();
    local = await startTestRelay({ store, port });
    // What the app does when the connection returns ('online').
    sam.retry();
    await until(sam, () => sam.getSnapshot().status === 'online' && sam.getSnapshot().pendingChanges === 0);
    await hana.poll();
    assert.equal(a.markups.get('s1')?.type, 'cloud', 'the host has the edit made while the relay was down');
    hana.destroy();
    sam.destroy();
  } finally {
    await local.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
