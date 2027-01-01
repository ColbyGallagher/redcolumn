// Opening a server document while who is signed in changes: during the download, as the document
// starts, and once it is open, when its socket may come back with another person's cookie. The
// server and its socket are scripted. Fictional data only.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import type { ClientFrame, ServerFrame } from '@nb/sync';
import { ServerClientError, type ServerUser } from '../connect/client.ts';
import { describeOpenError, openRevision } from './openRevision.ts';
import { desktopServerConnection } from '../connect/desktopServer.ts';
import type { ReviewDocument } from './ReviewDocument.ts';
import { serverWorkspace } from './serverWorkspace.ts';

const user = (id: string, name: string): ServerUser => ({ id, email: `${id}@northbridge.example`, name, role: 'user', isAdmin: false });
const ADA = user('ada', 'Ada Admin');
const BEN = user('ben', 'Ben Reviewer');

const PDF = new TextEncoder().encode('%PDF-1.7 fictional');
const TARGET = { projectId: 'p1', documentId: 'd1', revisionId: 'r1' };

/** Who the session cookie names, which every window shares. */
let cookie: ServerUser | null = null;
/** Paths whose answers wait to be let go. */
const holding = new Map<string, (() => void) | null>();
/** Each request as `path name`, the name being who it said it was for. */
const requests: string[] = [];

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** Each request's whole address, for the tests where the window changes server. */
const addresses: string[] = [];

globalThis.fetch = (async (asked: string, init?: RequestInit) => {
  const url = new URL(asked, 'https://server.example');
  addresses.push(`${url.href} ${new Headers(init?.headers).get('authorization') ?? '-'}`);
  const input = url.pathname;
  const named = new Headers(init?.headers).get('x-redcolumn-user');
  requests.push(`${input} ${named ?? '-'}`);
  if (holding.has(input)) await new Promise<void>((resolve) => holding.set(input, resolve));
  const who = cookie;
  if (named !== null && who && who.id !== named) return json({ error: 'user_changed' }, 409);
  if (!who) return json({ error: 'unauthenticated' }, 401);
  if (input === '/auth/me') return json({ user: who });
  if (input === '/api/sessions') return json({ projects: [], sessions: [] });
  if (input.endsWith('/file')) return new Response(PDF);
  if (input.endsWith('/open')) {
    return json({
      project: { id: 'p1', name: 'Wharf Pavilion' },
      document: { id: 'd1', number: 'S-101', title: 'S-101.pdf' },
      revision: { id: 'r1', label: '1', fileSha256: createHash('sha256').update(PDF).digest('hex'), fileSize: PDF.length, pageCount: 1 },
      pages: ['page-1'],
      streamId: 'doc-1',
      projectStreamId: 'project-1',
      scopeId: 'scope-1',
      laneId: 'lane-1',
      role: 'reviewer',
      statuses: [{ id: 'open', name: 'Open', category: 'open' }],
      rules: { changeStatus: true, tick: true, close: 'none' },
      user: { id: who.id, name: who.name },
      members: [],
    });
  }
  return json({ error: 'not_found' }, 404);
}) as typeof fetch;

/** A socket that opens by itself and takes its welcome from the cookie as it is made. */
class ScriptedSocket {
  static made: ScriptedSocket[] = [];
  readonly who = cookie;
  readonly sent: ClientFrame[] = [];
  closed = false;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;

  constructor() {
    ScriptedSocket.made.push(this);
    setTimeout(() => this.onopen?.({}), 0);
  }

  send(data: string): void {
    const frame = JSON.parse(data) as ClientFrame;
    this.sent.push(frame);
    if (frame.type === 'hello') {
      this.receive({ type: 'welcome', protocolVersion: 1, user: { id: this.who!.id, name: this.who!.name }, connectionId: 'c1', maxOpBytes: 65_536, maxBatchBytes: 65_536 });
    } else if (frame.type === 'open') {
      const state = { markups: {}, placements: {}, issues: {}, responses: {}, statusEvents: {}, laneStatus: {}, releases: {} };
      this.receive({ type: 'sync', streamId: frame.streamId, message: { type: 'welcome', protocol: { ok: true, version: 1 }, snapshot: { state, cursor: 'sealed-1' } } });
    }
  }

  receive(frame: ServerFrame): void {
    queueMicrotask(() => this.onmessage?.({ data: JSON.stringify(frame) }));
  }

  close(): void {
    this.closed = true;
  }

  get types(): string[] {
    return this.sent.map((f) => f.type).filter((type) => type !== 'presence');
  }
}

Object.assign(globalThis, {
  WebSocket: ScriptedSocket,
  window: { location: { origin: 'https://server.example', protocol: 'https:', host: 'server.example' }, addEventListener: () => {}, removeEventListener: () => {} },
});

const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(done: () => boolean, what: string) {
  for (let i = 0; i < 300 && !done(); i++) await tick(2);
  assert.ok(done(), what);
}
const signedOut = (err: unknown) => (err as { status?: number }).status === 401;

/** This window signs `who` in. */
function signIn(who: ServerUser) {
  cookie = who;
  serverWorkspace.signedIn(who);
}

async function start(who: ServerUser = ADA) {
  serverWorkspace.signedOut();
  signIn(who);
  await tick();
  ScriptedSocket.made = [];
  requests.length = 0;
  holding.clear();
}

const open = () => openRevision(TARGET, 'ada', { onAdded: () => {} });

const markup = (id: string) => ({
  id,
  type: 'rect' as const,
  pageIndex: 0,
  points: [[10, 10], [90, 60]] as [number, number][],
  style: { stroke: '#d00000', fill: null, width: 2, opacity: 1 },
  status: 'none',
  author: 'Ada Admin',
  createdAt: 1,
  modifiedAt: 1,
});

for (const path of ['/open', '/file']) {
  test(`someone else signing in while ${path} is still on its way gives the open up`, async () => {
    await start();
    const full = `/api/projects/p1/documents/d1/revisions/r1${path}`;
    holding.set(full, null);
    const opening = open();
    const failed = assert.rejects(opening.then((opened) => opened.createStore()), signedOut);
    await until(() => !!holding.get(full), 'the request to be held');
    signIn(BEN);
    holding.get(full)!();
    holding.delete(full);
    await failed;
    await tick();
    assert.equal(ScriptedSocket.made.length, 0, 'no socket');
    assert.ok(requests.filter((r) => r.startsWith('/api/projects/')).every((r) => r.endsWith(' ada')), requests.join());
    assert.equal(serverWorkspace.userId, 'ben');
  });
}

test('a document whose file the server no longer has says so, and is not taken for lost access', () => {
  assert.equal(describeOpenError(new ServerClientError(404, 'file_not_found'), 'The server cannot be reached.'), 'The file of this document is missing from the server. Ask whoever hosts the workspace about it.');
  assert.equal(describeOpenError(new ServerClientError(404, 'revision_not_found'), 'The server cannot be reached.'), 'This document is not available. You may no longer have access to it.');
});

test('someone else signing in between the download and the document starting gives it up', async () => {
  await start();
  const opened = await open();
  signIn(BEN);
  await assert.rejects(opened.createStore(), signedOut);
  assert.equal(ScriptedSocket.made.length, 0);
});

test('someone else signing in while the document is starting gives it up', async () => {
  await start();
  const opened = await open();
  const starting = opened.createStore();
  signIn(BEN);
  await assert.rejects(starting, signedOut);
  await tick();
  assert.equal(ScriptedSocket.made.length, 0);
});

async function openDocument(): Promise<ReviewDocument> {
  await start();
  const doc = await (await open()).createStore();
  await until(() => doc.sync.connection === 'connected', 'the document to connect');
  return doc;
}

test('an open document is locked while anyone else is signed in, and carries on when its owner is back', async () => {
  const doc = await openDocument();
  signIn(BEN);
  assert.equal(doc.sessionEnded, true, 'at once');
  assert.equal(doc.readOnly, true);
  await tick();
  assert.ok(ScriptedSocket.made[0]!.closed);
  doc.add(markup('bens'));
  assert.equal(doc.sync.pendingCount, 0);
  assert.equal(ScriptedSocket.made.length, 1, 'nothing connects as Ben');

  signIn(ADA);
  await until(() => doc.sync.connection === 'connected', 'the document to connect again');
  assert.equal(doc.readOnly, false);
  assert.equal(ScriptedSocket.made.length, 2);
  await doc.destroy();
});

test("a reconnect that comes back with another person's cookie sends nothing, in a window that had not heard", async () => {
  const doc = await openDocument();
  const [first] = ScriptedSocket.made;
  // The connection drops, and Ada draws while offline.
  first!.onclose?.({ code: 1006 });
  doc.add(markup('adas-unsent'));
  const pending = doc.sync.pendingCount;
  assert.ok(pending > 0);
  // Another window signs Ben in. This one has not been told.
  cookie = BEN;
  doc.retryNow();
  await until(() => doc.sessionEnded, 'the session to be found changed');
  await until(() => serverWorkspace.userId === 'ben', 'the window to learn who it is');
  const second = ScriptedSocket.made[1]!;
  assert.deepEqual(second.types, ['hello'], 'no document opened and nothing sent as Ben');
  assert.ok(second.closed);
  assert.equal(doc.sync.pendingCount, pending, 'Ada\'s change is still waiting');
  assert.equal(doc.readOnly, true);
  assert.equal(ScriptedSocket.made.length, 2);

  // Ada is signed in again: her change goes now, on a socket of hers.
  signIn(ADA);
  await until(() => !!ScriptedSocket.made[2]?.types.includes('send'), 'the change to be sent');
  assert.equal(ScriptedSocket.made[2]!.who, ADA);
  await doc.destroy();
});

test('nothing is asked for in the name of someone who is no longer signed in', async () => {
  await start(BEN);
  await assert.rejects(open(), signedOut);
  assert.deepEqual(requests, []);
});

// ---- Keeping a PDF for offline use, for the session that asked ----------------------------------

test('a PDF read while someone signs out is not kept, and what was written for them is dropped', async () => {
  const { MemoryCacheBackend, OfflineCache } = await import('./offlineCache.ts');
  const { keepRevision } = await import('./openRevision.ts');
  class Slow extends MemoryCacheBackend {
    onPut: ((key: string) => void) | null = null;
    override async put(key: string, bytes: Uint8Array) {
      await super.put(key, bytes);
      this.onPut?.(key);
    }
  }
  const info = { revision: { id: 'r1', fileSha256: 'sha1' }, user: { id: 'ada', name: 'ada' } } as never;
  const bytes = new Uint8Array([1, 2, 3]).buffer;
  const make = () => {
    const backend = new Slow();
    const cache = new OfflineCache('https://rc.example', backend);
    let signedIn = true;
    const scope = {
      cache,
      userId: 'ada',
      current: () => signedIn,
      abandon: async () => {
        if (!signedIn) await cache.forget('ada');
      },
    };
    return { backend, cache, scope, signOut: () => void (signedIn = false) };
  };

  // Still signed in: it is kept.
  const kept = make();
  await keepRevision(kept.scope, TARGET, info, bytes);
  assert.notEqual(await kept.cache.loadRevision('ada', TARGET), null);

  // Signed out before anything is written: nothing is.
  const before = make();
  before.signOut();
  await keepRevision(before.scope, TARGET, info, bytes);
  assert.deepEqual([...before.backend.entries.keys()], []);

  // Signed out while the details are being written: the PDF is not written, and the details go.
  const during = make();
  during.backend.onPut = () => during.signOut();
  await keepRevision(during.scope, TARGET, info, bytes);
  assert.deepEqual([...during.backend.entries.keys()], []);

  // Signed out while the PDF is being written: what was written is dropped.
  const after = make();
  after.backend.onPut = (key) => key.includes('|file:') && after.signOut();
  await keepRevision(after.scope, TARGET, info, bytes);
  assert.deepEqual([...after.backend.entries.keys()], []);
  assert.equal(await after.cache.loadRevision('ada', TARGET), null);
});

test('the workspace scope stops being current at sign-out, and for anyone else signing in', async () => {
  const { MemoryCacheBackend, OfflineCache } = await import('./offlineCache.ts');
  const { ServerWorkspace } = await import('./serverWorkspace.ts');
  const cache = new OfflineCache('https://rc.example', new MemoryCacheBackend());
  let who: ServerUser | null = ADA;
  const workspace = new ServerWorkspace(
    (async (path: string) => {
      if (path === '/auth/me') return who ? json({ user: who }) : json({ error: 'unauthenticated' }, 401);
      if (path === '/auth/logout') {
        who = null;
        return json({ ok: true });
      }
      return json({ projects: [], sessions: [] });
    }) as never,
    undefined,
    null,
    null,
    cache,
  );
  await workspace.check();
  const scope = workspace.offlineScope('ada')!;
  assert.equal(scope.current(), true);
  await workspace.signOut();
  assert.equal(scope.current(), false);
  // The same person signing in again is a new session: work begun before is not theirs to write.
  who = ADA;
  await workspace.check();
  assert.equal(scope.current(), false);
  assert.equal(workspace.offlineScope('ada')!.current(), true);
});

// ---- The desktop app, moved to another server while a document is open --------------------------

// Last: it leaves the window in desktop mode.
test("a document asks its own server, not the one the window has moved to", async (t) => {
  const bridge = { accessToken: async (server: string) => ({ accessToken: `token-for-${server}`, expiresAt: 0, user: { ...ADA } }), signOut: async () => {} };
  Object.assign(window, { redcolumn: { servers: bridge } });
  const connect = (origin: string) => serverWorkspace.configureDesktopServer(desktopServerConnection({ storageKey: origin, origin }, bridge));
  connect('https://office.example');
  const doc = await openDocument();
  t.after(async () => {
    await doc.destroy();
    serverWorkspace.configureDesktopServer(null);
  });
  const history = () => doc.serverFetch!('/api/projects/p1/documents/d1/history');

  addresses.length = 0;
  await history();
  assert.deepEqual(addresses, ['https://office.example/api/projects/p1/documents/d1/history Bearer token-for-https://office.example']);

  connect('https://site.example');
  addresses.length = 0;
  requests.length = 0;
  await history();
  assert.deepEqual(addresses, ['https://office.example/api/projects/p1/documents/d1/history Bearer token-for-https://office.example']);
  // Still for the person who opened it, so the server refuses if that account is no longer theirs.
  assert.deepEqual(requests, ['/api/projects/p1/documents/d1/history ada']);
});
