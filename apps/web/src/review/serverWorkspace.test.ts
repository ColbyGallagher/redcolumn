// What the sign-in screen and the Projects panel share about the server: the session, the project
// list, uploads and documents being opened. Fictional data only.
import { onSignOut, signOutCount } from './signOutMarks.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ServerClientError, type ServerUser } from '../connect/client.ts';
import { serverFileId, type FetchLike } from './documentsApi.ts';
import { projectsTabSections } from './projectsTabSections.ts';
import { leaveView, NO_SERVER_VIEWS, OVERVIEW, projectView, showView, viewKey } from './serverViews.ts';
import { parseViews, serializeViews, type ViewStore } from './serverViewsStore.ts';
import { ANSWER_LIMIT_MS, mayAddDocuments, ServerWorkspace, type SessionChannel } from './serverWorkspace.ts';
import type { uploadPdf, UploadOptions } from './upload.ts';

const user = (id: string, name: string): ServerUser => ({
  id,
  email: `${id}@northbridge.example`,
  name,
  role: 'user',
  isAdmin: false,
});
const ADA = user('ada', 'Ada Admin');
const BEN = user('ben', 'Ben Reviewer');

const project = (id: string, name: string) => ({ id, name, number: null, role: 'reviewer' as const, createdAt: '2026-01-05T00:00:00Z' });

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

interface FakeServer {
  user: ServerUser | null;
  reachable: boolean;
  projects: ReturnType<typeof project>[];
  asked: string[];
  /** Each request as `METHOD path name`, the name being who it said it was for. */
  named: string[];
  /** Projects whose documents are no longer this person's to read. */
  removed: Set<string>;
  /** Paths whose answers are held back until released. */
  hold: Set<string>;
  held: Map<string, (() => void)[]>;
  release: (path: string) => void;
  fetch: FetchLike;
}

/** A stand-in server: who the cookie says is signed in, and their projects. */
function fakeServer(): FakeServer {
  const documents = [{ id: 'd1', number: 'S-101', title: 'S-101 roof.pdf', revisions: [] }];
  const server: FakeServer = {
    user: null,
    reachable: true,
    projects: [project('p1', 'Wharf Pavilion')],
    asked: [],
    named: [],
    removed: new Set(),
    held: new Map(),
    hold: new Set(),
    release(path) {
      server.hold.delete(path);
      for (const go of server.held.get(path)?.splice(0) ?? []) go();
    },
    fetch: async (path, init) => {
      server.asked.push(path);
      const named = new Headers(init?.headers).get('x-redcolumn-user');
      server.named.push(`${init?.method ?? 'GET'} ${path} ${named ?? '-'}`);
      if (!server.reachable) throw new TypeError('Failed to fetch');
      // What the server knew when the request arrived.
      const who = server.user;
      const projects = [...server.projects];
      if (server.hold.has(path)) {
        await new Promise<void>((resolve) => server.held.set(path, [...(server.held.get(path) ?? []), resolve]));
      }
      // As the server does: a request naming someone else is refused, whatever it asks.
      if (named !== null && who && who.id !== named) return json({ error: 'user_changed' }, 409);
      if (!who) return json({ error: 'unauthenticated' }, 401);
      if (path === '/auth/me') return json({ user: who });
      if (path === '/auth/logout') {
        server.user = null;
        return json({ ok: true });
      }
      if (path === '/api/sessions') return json({ projects, sessions: [] });
      if (path.endsWith('/documents')) {
        return server.removed.has(path.split('/')[3]!) ? json({ error: 'project_not_found' }, 404) : json({ documents });
      }
      return json({ error: 'not_found' }, 404);
    },
  };
  return server;
}

const settled = () => new Promise((resolve) => setTimeout(resolve, 0));
const names = (workspace: ServerWorkspace) => workspace.getSnapshot().list?.projects.map((p) => p.name);

async function signedIn(who: ServerUser = ADA, upload?: typeof uploadPdf) {
  const server = fakeServer();
  server.user = who;
  const workspace = new ServerWorkspace(server.fetch, upload);
  await workspace.activate();
  await settled();
  return { server, workspace };
}

test('the Projects panel shows the server in server mode on both web and desktop', () => {
  assert.deepEqual(projectsTabSections({ serverMode: true, desktop: false }), { server: true, local: null });
  assert.deepEqual(projectsTabSections({ serverMode: false, desktop: false }), { server: false, local: 'desktop-only' });
  assert.deepEqual(projectsTabSections({ serverMode: false, desktop: true }), { server: false, local: 'projects' });
  assert.deepEqual(projectsTabSections({ serverMode: true, desktop: true }), { server: true, local: 'projects' });
});

test('admins and reviewers may add documents; viewers and non-members may not', () => {
  assert.equal(mayAddDocuments('project_admin'), true);
  assert.equal(mayAddDocuments('reviewer'), true);
  assert.equal(mayAddDocuments('viewer'), false);
  assert.equal(mayAddDocuments(null), false);
});

test('a server tab id names the document and revision', () => {
  assert.equal(serverFileId({ documentId: 'd1', revisionId: 'r2' }), 'server:d1:r2');
});

test('signed out: no project list is asked for', async () => {
  const server = fakeServer();
  const workspace = new ServerWorkspace(server.fetch);
  assert.equal(workspace.getSnapshot().phase, 'unknown');
  await workspace.activate();
  assert.equal(workspace.getSnapshot().phase, 'signed-out');
  assert.deepEqual(server.asked, ['/auth/me']);
});

test('two views appearing at once ask once who is signed in, and read the list', async () => {
  const server = fakeServer();
  server.user = ADA;
  const workspace = new ServerWorkspace(server.fetch);
  await Promise.all([workspace.activate(), workspace.activate()]);
  await settled();
  assert.equal(workspace.getSnapshot().phase, 'signed-in');
  assert.deepEqual(names(workspace), ['Wharf Pavilion']);
  assert.deepEqual(server.asked, ['/auth/me', '/api/sessions']);

  // A view appearing later reads the list again, keeping what is shown meanwhile.
  server.projects.push(project('p2', 'Harbor Footbridge'));
  const again = workspace.activate();
  assert.deepEqual(names(workspace), ['Wharf Pavilion']);
  await again;
  assert.deepEqual(names(workspace), ['Wharf Pavilion', 'Harbor Footbridge']);
});

test('a server that does not answer is not taken as signed out, and can be asked again', async () => {
  const server = fakeServer();
  server.reachable = false;
  const workspace = new ServerWorkspace(server.fetch);
  await workspace.activate();
  assert.equal(workspace.getSnapshot().phase, 'unreachable');
  server.reachable = true;
  server.user = ADA;
  await workspace.refreshAll();
  await settled();
  assert.equal(workspace.getSnapshot().phase, 'signed-in');
});

test('losing the connection while signed in keeps the list and says it is offline', async () => {
  const { server, workspace } = await signedIn();
  server.reachable = false;
  await workspace.refresh();
  await workspace.check();
  const state = workspace.getSnapshot();
  assert.equal(state.phase, 'signed-in');
  assert.deepEqual(names(workspace), ['Wharf Pavilion']);
  // It is said to be offline, not as an error: what is shown is what was read last.
  assert.ok(state.offline);
  assert.equal(state.listError, null);
});

test('any API request answered "not signed in" ends the session', async () => {
  for (const ask of [
    (w: ServerWorkspace) => w.refresh(),
    (w: ServerWorkspace) => w.listDocuments('p1'),
    (w: ServerWorkspace) => w.client.listProjectMembers('p1'),
  ]) {
    const { server, workspace } = await signedIn();
    server.user = null;
    await ask(workspace).catch((err: unknown) => assert.ok(err instanceof ServerClientError));
    assert.equal(workspace.getSnapshot().phase, 'signed-out');
    assert.equal(workspace.getSnapshot().list, null);
    assert.equal(workspace.getSnapshot().user, null);
  }
});

test('answers to questions asked before signing in change nothing afterwards', async () => {
  const server = fakeServer();
  const workspace = new ServerWorkspace(server.fetch);
  server.hold.add('/auth/me');
  server.hold.add('/api/projects/p1/documents');
  const asked = workspace.check();
  const documents = workspace.listDocuments('p1').catch(() => {});
  await settled();
  server.user = ADA;
  workspace.signedIn(ADA);
  server.release('/auth/me');
  server.release('/api/projects/p1/documents');
  await Promise.all([asked, documents]);
  await settled();
  assert.equal(workspace.getSnapshot().phase, 'signed-in');
});

test('a slower earlier list does not replace a newer one', async () => {
  const { server, workspace } = await signedIn();
  server.hold.add('/api/sessions');
  const earlier = workspace.refresh();
  await settled();
  server.projects.push(project('p2', 'Harbor Footbridge'));
  const heldEarlier = server.held.get('/api/sessions')!.splice(0);
  server.hold.delete('/api/sessions');
  await workspace.refresh();
  for (const go of heldEarlier) go();
  await earlier;
  assert.deepEqual(names(workspace), ['Wharf Pavilion', 'Harbor Footbridge']);
  assert.equal(workspace.getSnapshot().listing, false);
});

test('Refresh reads the list and counts, so shown documents are read again', async () => {
  const { server, workspace } = await signedIn();
  server.asked.length = 0;
  await workspace.refreshAll();
  assert.equal(workspace.getSnapshot().refreshes, 1);
  assert.deepEqual(server.asked, ['/auth/me', '/api/sessions']);
});

/** The view tabs, as their keys. */
const viewTabs = (workspace: ServerWorkspace) => workspace.getSnapshot().views.tabs.map(viewKey);

test('view tabs outlast an ended session for the same person only', async () => {
  const { workspace } = await signedIn();
  workspace.showView(projectView('p1'));
  workspace.showView(projectView('p2'));
  workspace.closeView(viewKey(projectView('p2')));
  workspace.showView(projectView('p1'));
  await workspace.listDocuments('p1');
  assert.equal(workspace.cachedDocuments('p1')?.length, 1);

  workspace.signedOut();
  assert.equal(workspace.cachedDocuments('p1'), null);
  workspace.signedIn(ADA);
  assert.deepEqual(viewTabs(workspace), ['view:project:p1']);
  assert.equal(workspace.getSnapshot().views.front, 'view:project:p1');

  workspace.signedOut();
  workspace.signedIn(BEN);
  assert.deepEqual(workspace.getSnapshot().views, NO_SERVER_VIEWS);
});

test('signing out closes the view tabs', async () => {
  const { server, workspace } = await signedIn();
  workspace.showView(projectView('p1'));
  await workspace.signOut();
  assert.equal(server.user, null);
  assert.equal(workspace.getSnapshot().phase, 'signed-out');
  assert.equal(workspace.getSnapshot().signOutFailed, false);
  workspace.signedIn(ADA);
  assert.deepEqual(workspace.getSnapshot().views, NO_SERVER_VIEWS);
});

test('a sign-out the server did not hear of ends the session here, and says so until someone signs in', async () => {
  const { server, workspace } = await signedIn();
  server.reachable = false;
  await assert.rejects(workspace.signOut());
  assert.equal(workspace.getSnapshot().phase, 'signed-out');
  assert.equal(workspace.getSnapshot().signOutFailed, true);
  server.reachable = true;
  await workspace.refreshAll();
  await settled();
  assert.equal(workspace.getSnapshot().phase, 'signed-in', 'the cookie was never revoked');
  assert.equal(workspace.getSnapshot().signOutFailed, false);
});

test('a view asked for is announced each time, and a document takes its place without closing its tab', async () => {
  const { workspace } = await signedIn();
  let shown = 0;
  const stop = workspace.onViewShown(() => (shown += 1));
  workspace.showView(OVERVIEW);
  // Again, when it is in front already: a drawer may be covering it.
  workspace.showView(OVERVIEW);
  assert.equal(shown, 2);
  workspace.leaveView();
  assert.equal(workspace.getSnapshot().views.front, null);
  assert.deepEqual(viewTabs(workspace), ['view:projects']);
  workspace.showRecentView();
  assert.equal(workspace.getSnapshot().views.front, 'view:projects');
  assert.equal(shown, 3);
  workspace.closeAllViews();
  assert.deepEqual(workspace.getSnapshot().views, NO_SERVER_VIEWS);
  workspace.showRecentView();
  assert.equal(shown, 3, 'there is no view to go back to');
  stop();
  workspace.showView(OVERVIEW);
  assert.equal(shown, 3);
});

test('a project made for one person is not shown to the next', async () => {
  const { server, workspace } = await signedIn();
  server.named.length = 0;
  workspace.showNewProject('ada', 'p7');
  assert.equal(workspace.getSnapshot().views.front, 'view:project:p7');
  // The list is being read as the view appears, so the new project is not reported as missing.
  assert.equal(workspace.getSnapshot().listing, true);
  await settled();

  server.user = BEN;
  workspace.signedIn(BEN);
  await settled();
  // The server answers after the change.
  workspace.showNewProject('ada', 'p8');
  assert.deepEqual(workspace.getSnapshot().views, NO_SERVER_VIEWS);
});

/** Everything `onSession` says, with nobody as a dash. */
function sessionHeard(workspace: ServerWorkspace) {
  const heard: string[] = [];
  const stop = workspace.onSession((userId) => heard.push(userId ?? '-'));
  return { heard, stop };
}

test('whoever holds the session is announced, again each time they are confirmed', async () => {
  const { workspace } = await signedIn();
  const { heard, stop } = sessionHeard(workspace);
  await workspace.check();
  assert.deepEqual(heard, ['ada']);
  workspace.signedOut();
  workspace.signedIn(BEN);
  assert.deepEqual(heard, ['ada', '-', 'ben']);
  assert.equal(workspace.isSomeoneElse('ada'), true);
  assert.equal(workspace.isSomeoneElse('ben'), false);
  workspace.signedOut();
  assert.equal(workspace.isSomeoneElse('ada'), false, 'nobody is not someone else');
  stop();
  workspace.signedIn(ADA);
  assert.deepEqual(heard, ['ada', '-', 'ben', '-']);
});

test('one listener failing does not keep the others from hearing', async (t) => {
  t.mock.method(console, 'error', () => {});
  const { workspace } = await signedIn();
  workspace.onSession(() => {
    throw new Error('closing failed');
  });
  const { heard } = sessionHeard(workspace);
  workspace.signedOut();
  assert.deepEqual(heard, ['-']);
});

test('requests name who they are for; reading an invitation and asking who is signed in do not', async () => {
  const { server, workspace } = await signedIn();
  await workspace.listDocuments('p1');
  await workspace.client.createProject({ name: 'Harbor Footbridge' }).catch(() => {});
  await workspace.client.previewInvite('invite-token-1').catch(() => {});
  assert.deepEqual(server.named, [
    'GET /auth/me -',
    'GET /api/sessions ada',
    'GET /api/projects/p1/documents ada',
    'POST /api/projects ada',
    'GET /api/invites/invite-token-1 -',
  ]);
  server.named.length = 0;
  await workspace.signOut();
  assert.deepEqual(server.named, ['POST /auth/logout ada']);

  // A change asked for with nobody signed in must not land on whoever the cookie turns out to name.
  server.user = BEN;
  server.named.length = 0;
  await assert.rejects(workspace.client.acceptInvite('invite-token-1'), (err: unknown) => err instanceof ServerClientError && err.status === 401);
  assert.equal(server.named[0], 'POST /api/invites/invite-token-1/accept anonymous');
});

test("a request the server refuses as another person's drops this one and finds who it is", async () => {
  const { server, workspace } = await signedIn();
  workspace.showView(projectView('p1'));
  await workspace.listDocuments('p1');
  const { heard } = sessionHeard(workspace);
  // Another window signs someone else in, and this one has not heard.
  server.user = BEN;
  await assert.rejects(workspace.listDocuments('p1'), (err: unknown) => err instanceof ServerClientError && err.status === 401);
  await settled();
  assert.deepEqual(heard, ['-', 'ben']);
  assert.equal(workspace.getSnapshot().user?.id, 'ben');
  assert.deepEqual(workspace.getSnapshot().views, NO_SERVER_VIEWS);
  assert.equal(workspace.cachedDocuments('p1'), null);
});

test('Refresh and a view appearing ask who is signed in before reading anything as them', async () => {
  for (const ask of [(w: ServerWorkspace) => w.refreshAll(), (w: ServerWorkspace) => w.activate()]) {
    const { server, workspace } = await signedIn();
    workspace.showView(projectView('p1'));
    await workspace.listDocuments('p1');
    const { heard } = sessionHeard(workspace);
    server.user = BEN;
    server.projects = [project('p9', 'Ferry Slipway')];
    server.named.length = 0;
    await ask(workspace);
    await settled();
    const state = workspace.getSnapshot();
    assert.equal(state.user?.id, 'ben');
    assert.deepEqual(names(workspace), ['Ferry Slipway']);
    assert.deepEqual(state.views, NO_SERVER_VIEWS);
    assert.equal(state.refreshes, 0);
    assert.equal(workspace.cachedDocuments('p1'), null);
    assert.deepEqual(heard, ['ben']);
    assert.deepEqual(server.named, ['GET /auth/me -', 'GET /api/sessions ben']);
  }
});

test("signing out leaves alone a session that has become someone else's", async () => {
  const { server, workspace } = await signedIn();
  server.user = BEN;
  await assert.rejects(workspace.signOut());
  await settled();
  assert.equal(server.user, BEN, 'still signed in on the server');
  assert.equal(workspace.getSnapshot().user?.id, 'ben');
});

test('a project no longer theirs to read is not shown from what was read before', async () => {
  const { server, workspace } = await signedIn();
  await workspace.listDocuments('p1');
  server.removed.add('p1');
  server.projects = [];
  await assert.rejects(workspace.listDocuments('p1'), (err: unknown) => err instanceof ServerClientError && err.status === 404);
  await settled();
  assert.equal(workspace.cachedDocuments('p1'), null);
  assert.deepEqual(names(workspace), []);
});

/** Two ends of a `BroadcastChannel`: what one posts, the other hears a moment later. */
function channels(): [SessionChannel, SessionChannel] {
  const ends: SessionChannel[] = [0, 1].map((i) => ({
    onmessage: null,
    postMessage: (message: unknown) => queueMicrotask(() => ends[1 - i]!.onmessage?.({ data: message })),
  }));
  return [ends[0]!, ends[1]!];
}

test('a window hears from another that someone else has signed in, and stops before asking who', async () => {
  const server = fakeServer();
  server.user = ADA;
  const [a, b] = channels();
  const here = new ServerWorkspace(server.fetch, undefined, a);
  const there = new ServerWorkspace(server.fetch, undefined, b);
  await here.activate();
  await there.activate();
  await settled();
  const { heard } = sessionHeard(here);

  await there.signOut();
  await settled();
  assert.equal(here.getSnapshot().phase, 'signed-out');
  server.user = BEN;
  server.hold.add('/auth/me');
  there.signedIn(BEN);
  await settled();
  assert.equal(here.userId, null, 'nobody until the server says');
  server.release('/auth/me');
  await settled();
  assert.equal(here.userId, 'ben');
  assert.ok(!heard.includes('ada'));
  assert.equal(heard.at(-1), 'ben');

  // A signed-in window stops at once on hearing of another, then confirms.
  server.user = ADA;
  server.hold.add('/auth/me');
  there.signedIn(ADA);
  await settled();
  assert.equal(here.userId, null);
  server.release('/auth/me');
  await settled();
  assert.equal(here.userId, 'ada');
  assert.equal(there.userId, 'ada');
});

test('an out-of-date message from another window changes nothing once the server has answered', async () => {
  const server = fakeServer();
  server.user = ADA;
  const [a, b] = channels();
  const workspace = new ServerWorkspace(server.fetch, undefined, a);
  let said = 0;
  b.onmessage = () => (said += 1);
  await workspace.activate();
  await settled();
  const before = said;
  b.postMessage({ userId: null });
  await settled();
  await settled();
  assert.equal(workspace.userId, 'ada');
  assert.ok(said - before <= 1, 'it does not answer back and forth');
  b.postMessage({ nonsense: true });
  b.postMessage(null);
  await settled();
  assert.equal(workspace.userId, 'ada');
});

const OFFICE = 'https://office.example';
const SITE = 'https://site.example';
const wait = () => new Promise((resolve) => setTimeout(resolve, 50));

/** A desktop window on the server at `origin`, where Ada's id is `id`. Messages arrive as tasks, as a BroadcastChannel's do. */
async function desktopWindow(origin: string, id: string, channel: SessionChannel) {
  const server = fakeServer();
  server.user = user(id, 'Ada Admin');
  const workspace = new ServerWorkspace(undefined, undefined, channel);
  workspace.configureDesktopServer({ server: { storageKey: origin, origin }, fetchImpl: server.fetch });
  await workspace.activate();
  return { server, workspace };
}

function slowChannels(): [SessionChannel, SessionChannel, unknown[]] {
  const posted: unknown[] = [];
  const ends: SessionChannel[] = [0, 1].map((i) => ({
    onmessage: null,
    postMessage: (message: unknown) => {
      posted.push(message);
      setTimeout(() => ends[1 - i]!.onmessage?.({ data: message }), 0);
    },
  }));
  return [ends[0]!, ends[1]!, posted];
}

test('windows on two servers take no notice of who is signed in on the other', async () => {
  const [a, b] = slowChannels();
  const office = await desktopWindow(OFFICE, 'ada', a);
  const site = await desktopWindow(SITE, 'ada-at-site', b);
  await wait();
  assert.equal(office.workspace.userId, 'ada');
  assert.equal(site.workspace.userId, 'ada-at-site');
  assert.ok(office.server.asked.filter((path) => path === '/auth/me').length <= 1);
  assert.ok(site.server.asked.filter((path) => path === '/auth/me').length <= 1);
});

test('a message naming no server, from an older window, is ignored by a desktop window on one', async () => {
  const [a, b] = slowChannels();
  const office = await desktopWindow(OFFICE, 'ada', a);
  const asked = office.server.asked.length;
  b.postMessage({ userId: null });
  b.postMessage({ userId: 'ada-at-site' });
  await wait();
  assert.equal(office.workspace.userId, 'ada');
  assert.equal(office.server.asked.length, asked);
});

test('a message naming no server is still heard in a browser, where every window has the one server', async () => {
  const server = fakeServer();
  server.user = ADA;
  const [a, b] = slowChannels();
  const workspace = new ServerWorkspace(server.fetch, undefined, a);
  await workspace.activate();
  server.user = BEN;
  b.postMessage({ userId: 'ben' });
  await wait();
  assert.equal(workspace.userId, 'ben');
});

test('a window told its session on this server has ended drops its copy without waiting for the server', async () => {
  const { MemoryCacheBackend, OfflineCache } = await import('./offlineCache.ts');
  const cache = new OfflineCache(OFFICE, new MemoryCacheBackend());
  const [a, b] = slowChannels();
  const server = fakeServer();
  server.user = ADA;
  const workspace = new ServerWorkspace(server.fetch, undefined, a, null, cache);
  workspace.configureDesktopServer({ server: { storageKey: OFFICE, origin: OFFICE }, fetchImpl: server.fetch });
  await workspace.activate();
  await wait();
  assert.notEqual(await cache.loadList('ada'), null);
  server.reachable = false;
  b.postMessage({ userId: null, server: OFFICE });
  await wait();
  assert.equal(workspace.getSnapshot().phase, 'signed-out');
  assert.equal(await cache.loadList('ada'), null);
});

test('a sign-out heard of after someone signed in again does not leave the window signed out', async () => {
  const [a, b] = slowChannels();
  const { server, workspace } = await desktopWindow(OFFICE, 'ada', a);
  await wait();
  server.hold.add('/auth/me');
  b.postMessage({ userId: null, server: OFFICE });
  await wait();
  assert.equal(workspace.getSnapshot().phase, 'signed-out', 'until the server says');
  server.release('/auth/me');
  await wait();
  assert.equal(workspace.userId, 'ada');
});

test('what was last said of one server is said again of the next', async () => {
  const [a, , posted] = slowChannels();
  const { server, workspace } = await desktopWindow(OFFICE, 'ada', a);
  workspace.configureDesktopServer({ server: { storageKey: SITE, origin: SITE }, fetchImpl: server.fetch });
  await workspace.activate();
  assert.deepEqual(posted, [
    { userId: 'ada', server: OFFICE },
    { userId: 'ada', server: SITE },
  ]);
});

test('work begun for one person sends nothing unless they are the one signed in', async () => {
  const { server, workspace } = await signedIn();
  const asAda = workspace.fetchAs('ada');
  const refused = (err: unknown) => err instanceof ServerClientError && err.status === 401;
  workspace.signedOut();
  server.asked.length = 0;
  await assert.rejects(asAda('/api/projects/p1/documents'), refused);
  assert.deepEqual(server.asked, []);
  server.user = BEN;
  workspace.signedIn(BEN);
  await settled();
  server.asked.length = 0;
  await assert.rejects(asAda('/api/projects/p1/documents'), refused);
  assert.deepEqual(server.asked, []);
  await assert.rejects(workspace.fetchAs('ben', () => false)('/api/projects/p1/documents'), refused);
  assert.deepEqual(server.asked, []);
});

/** An upload the test finishes or fails by hand. */
function handUpload() {
  const calls: { options: UploadOptions; done: () => void; fail: (err: unknown) => void }[] = [];
  const upload: typeof uploadPdf = (_projectId, _file, options) =>
    new Promise((resolve, reject) => {
      calls.push({ options, done: () => resolve({ documentId: 'd2', revisionId: 'r1' }), fail: reject });
    });
  return { calls, upload };
}
const drawing = () => new File(['%PDF-1.7'], 'S-102 sections.pdf', { type: 'application/pdf' });

test('an upload outlasts its view: progress, then its project is read again', async () => {
  const { calls, upload } = handUpload();
  const { workspace } = await signedIn(ADA, upload);
  const sending = workspace.addPdf('p1', drawing());
  calls[0]!.options.onProgress!(4, 8);
  assert.equal(workspace.getSnapshot().uploads.p1?.sent, 4);
  assert.equal(workspace.getSnapshot().uploads.p1?.busy, true);
  // Resuming one that is still going does nothing.
  await workspace.resumeUpload('p1');
  assert.equal(calls.length, 1);
  calls[0]!.done();
  await sending;
  assert.equal(workspace.getSnapshot().uploads.p1, undefined);
  assert.equal(workspace.getSnapshot().uploaded.p1, 1);
});

test('an upload that gave up is resumed with the same attempt, or cancelled', async () => {
  const { calls, upload } = handUpload();
  const { workspace } = await signedIn(ADA, upload);
  const first = workspace.addPdf('p1', drawing());
  calls[0]!.fail(new ServerClientError(503, 'unavailable'));
  await first;
  const failed = workspace.getSnapshot().uploads.p1!;
  assert.equal(failed.busy, false);
  assert.equal((failed.error as ServerClientError).code, 'unavailable');

  const second = workspace.resumeUpload('p1');
  assert.equal(calls[1]!.options.attempt, calls[0]!.options.attempt);
  workspace.cancelUpload('p1');
  calls[1]!.done();
  await second;
  assert.equal(workspace.getSnapshot().uploads.p1, undefined);
  assert.equal(workspace.getSnapshot().uploaded.p1, undefined);
});

test('a new revision that gave up is resumed as the same revision', async () => {
  const { calls, upload } = handUpload();
  const { workspace } = await signedIn(ADA, upload);
  const revision = { documentId: 'd1', revisionLabel: '2', sheetSuggestions: [{ pageIndex: 0, sheetNumber: 'S-101', title: null }] };
  const first = workspace.addRevision('p1', drawing(), revision);
  assert.deepEqual(calls[0]!.options.revision, { documentId: 'd1', revisionLabel: '2' });
  assert.deepEqual(calls[0]!.options.sheetSuggestions, revision.sheetSuggestions);
  calls[0]!.fail(new ServerClientError(503, 'unavailable'));
  await first;

  const second = workspace.resumeUpload('p1');
  assert.equal(calls[1]!.options.attempt, calls[0]!.options.attempt);
  assert.deepEqual(calls[1]!.options.revision, { documentId: 'd1', revisionLabel: '2' });
  assert.deepEqual(calls[1]!.options.sheetSuggestions, revision.sheetSuggestions);
  calls[1]!.done();
  await second;
  assert.equal(workspace.getSnapshot().uploaded.p1, 1);
});

test('a document asked for twice while it opens is opened once', async () => {
  const workspace = new ServerWorkspace(fakeServer().fetch);
  let runs = 0;
  let finish!: () => void;
  const open = () => {
    runs += 1;
    return new Promise<void>((resolve) => (finish = resolve));
  };
  const first = workspace.openOnce('server:d1:r1', open);
  const second = workspace.openOnce('server:d1:r1', open);
  assert.equal(first, second);
  assert.deepEqual(workspace.getSnapshot().opening, ['server:d1:r1']);
  await settled();
  finish();
  await first;
  assert.equal(runs, 1);
  assert.deepEqual(workspace.getSnapshot().opening, []);
  // A failure is cleared away too, so it can be tried again.
  await assert.rejects(workspace.openOnce('server:d1:r1', () => Promise.reject(new Error('offline'))));
  assert.deepEqual(workspace.getSnapshot().opening, []);
});

/** The fake server with its upload routes, which can hold back any request. */
function uploadingServer(chunkSize = 3) {
  const server = fakeServer();
  const received: number[] = [];
  const sent: string[] = [];
  /** Held requests, by `METHOD step`, until let go. */
  const gates = new Map<string, () => void>();
  const wanted = new Set<string>();
  let created = 0;
  const rest = server.fetch;
  server.fetch = async (path, init) => {
    if (!path.includes('/uploads')) return rest(path, init);
    const step = `${init?.method ?? 'GET'} ${path.split('/uploads')[1]!.replace(/^\/u\d+/, '')}`.trim();
    const named = new Headers(init?.headers).get('x-redcolumn-user');
    sent.push(`${step} ${named}`);
    if (wanted.delete(step)) await new Promise<void>((resolve) => gates.set(step, resolve));
    if (server.user && named !== server.user.id) return json({ error: 'user_changed' }, 409);
    if (!server.user) return json({ error: 'unauthenticated' }, 401);
    if (step === 'POST') {
      created += 1;
      received.length = 0;
      return json({ uploadId: `u${created}`, chunkSize }, 201);
    }
    if (step === 'PUT /chunks') {
      received.push(...new Uint8Array(await (init!.body as Blob).arrayBuffer()));
      return json({ receivedBytes: received.length });
    }
    if (step === 'POST /complete') return json({ documentId: 'd2', revisionId: 'r1' }, 201);
    return json({ state: 'uploading', receivedBytes: received.length, chunkSize });
  };
  return {
    server,
    sent,
    received,
    created: () => created,
    hold: (step: string) => void wanted.add(step),
    held: (step: string) => until(() => gates.has(step)),
    letGo: (step: string) => {
      gates.get(step)!();
      gates.delete(step);
    },
  };
}

async function until(done: () => boolean) {
  for (let i = 0; i < 200 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 2));
  assert.ok(done());
}

async function uploadingAs(who: ServerUser) {
  const api = uploadingServer();
  api.server.user = who;
  const workspace = new ServerWorkspace((path, init) => api.server.fetch(path, init));
  await workspace.activate();
  await settled();
  return { ...api, workspace };
}

/** A workspace that reads sheet numbers with `read`, and the bodies that created its uploads. */
async function uploadingSheets(read: () => Promise<{ pageIndex: number; sheetNumber: string; title: null }[]>) {
  const api = uploadingServer();
  api.server.user = ADA;
  const bodies: Record<string, unknown>[] = [];
  const workspace = new ServerWorkspace(
    (path, init) => {
      if (path.endsWith('/uploads') && init?.method === 'POST') bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return api.server.fetch(path, init);
    },
    undefined,
    null,
    null,
    null,
    read,
  );
  await workspace.activate();
  await settled();
  return { ...api, workspace, bodies };
}

test('a new document is sent with the sheet numbers read from it', async () => {
  const sheets = [{ pageIndex: 0, sheetNumber: 'S-102', title: null }];
  const { workspace, bodies } = await uploadingSheets(async () => sheets);
  await workspace.addPdf('p1', drawing());
  assert.equal(bodies.length, 1);
  assert.deepEqual(bodies[0]!.sheetSuggestions, sheets);
  assert.equal(workspace.getSnapshot().uploaded.p1, 1);
});

test('a new document resumed after its session ended keeps the sheet numbers, without reading again', async () => {
  let reads = 0;
  const { server, workspace, bodies } = await uploadingSheets(async () => {
    reads += 1;
    return [{ pageIndex: 0, sheetNumber: 'S-102', title: null }];
  });
  // The session ends before the upload is created.
  server.user = null;
  await workspace.addPdf('p1', drawing());
  server.user = ADA;
  workspace.signedIn(ADA);
  await workspace.resumeUpload('p1');
  assert.equal(reads, 1);
  assert.deepEqual(bodies.at(-1)!.sheetSuggestions, [{ pageIndex: 0, sheetNumber: 'S-102', title: null }]);
  assert.equal(workspace.getSnapshot().uploaded.p1, 1);
});

test('cancelling while the sheet numbers are read stops the read and sends nothing', async () => {
  let signal: AbortSignal | undefined;
  let finish!: () => void;
  const api = uploadingServer();
  api.server.user = ADA;
  const workspace = new ServerWorkspace(
    (path, init) => api.server.fetch(path, init),
    undefined,
    null,
    null,
    null,
    (_file, given) => {
      signal = given;
      return new Promise((resolve) => (finish = () => resolve([])));
    },
  );
  await workspace.activate();
  await settled();
  const sending = workspace.addPdf('p1', drawing());
  await until(() => !!signal);
  // Said while it lasts, so it can be shown and cancelled.
  assert.equal(workspace.getSnapshot().uploads.p1?.readingSheets, true);
  workspace.cancelUpload('p1');
  assert.equal(signal!.aborted, true);
  assert.equal(workspace.getSnapshot().uploads.p1, undefined);
  finish();
  await sending;
  assert.deepEqual(api.sent, []);
});

test('an upload still being prepared when someone else signs in is never sent', async () => {
  const { server, workspace, sent } = await uploadingAs(ADA);
  const sending = workspace.addPdf('p1', drawing());
  // The file is still being read and hashed.
  server.user = BEN;
  workspace.signedIn(BEN);
  await sending;
  assert.deepEqual(sent, []);
  assert.deepEqual(workspace.getSnapshot().uploads, {});
});

test('an upload under way sends nothing more once someone else signs in', async () => {
  for (const step of ['POST', 'PUT /chunks']) {
    const { server, workspace, sent, hold, held, letGo } = await uploadingAs(ADA);
    hold(step);
    const sending = workspace.addPdf('p1', drawing());
    await held(step);
    server.user = BEN;
    workspace.signedOut();
    workspace.signedIn(BEN);
    const before = sent.length;
    // The held request arrives with the cookie that is current now, and is refused for its name.
    letGo(step);
    await sending;
    assert.equal(sent.length, before, step);
    assert.ok(sent.every((request) => request.endsWith(' ada')), sent.join());
    assert.equal(workspace.userId, 'ben', "the old request's refusal says nothing about them");
    assert.deepEqual(workspace.getSnapshot().uploads, {});
    assert.deepEqual(workspace.getSnapshot().uploaded, {});
  }
});

test('an upload in a window that has not heard of the change is refused, and stops', async () => {
  const { server, workspace, sent, hold, held, letGo } = await uploadingAs(ADA);
  hold('PUT /chunks');
  const sending = workspace.addPdf('p1', drawing());
  await held('PUT /chunks');
  server.user = BEN;
  letGo('PUT /chunks');
  await sending;
  await settled();
  assert.deepEqual(sent, ['POST ada', 'PUT /chunks ada']);
  assert.equal(workspace.userId, 'ben');
  assert.deepEqual(workspace.getSnapshot().uploads, {});
});

test('a cancelled upload sends nothing more', async () => {
  const { workspace, sent, hold, held, letGo } = await uploadingAs(ADA);
  hold('PUT /chunks');
  const sending = workspace.addPdf('p1', drawing());
  await held('PUT /chunks');
  workspace.cancelUpload('p1');
  letGo('PUT /chunks');
  await sending;
  assert.deepEqual(sent, ['POST ada', 'PUT /chunks ada']);
});

test('an upload stopped by an ended session carries on where it was for the same person', async () => {
  const { server, workspace, sent, received, created, hold, held, letGo } = await uploadingAs(ADA);
  hold('PUT /chunks');
  const sending = workspace.addPdf('p1', drawing());
  await held('PUT /chunks');
  server.user = null;
  letGo('PUT /chunks');
  await sending;
  assert.equal(workspace.getSnapshot().phase, 'signed-out');
  assert.equal(workspace.getSnapshot().uploads.p1?.busy, false);
  // Nobody is signed in, so Resume does nothing.
  const before = sent.length;
  await workspace.resumeUpload('p1');
  assert.equal(sent.length, before);

  server.user = ADA;
  workspace.signedIn(ADA);
  await workspace.resumeUpload('p1');
  assert.equal(created(), 1, 'the same upload on the server');
  assert.equal(sent[before], 'GET ada');
  assert.equal(String.fromCharCode(...received), '%PDF-1.7');
  assert.equal(workspace.getSnapshot().uploaded.p1, 1);
});

test('an unfinished upload waits, out of view, while someone else is signed in, and its owner can resume it', async () => {
  const { server, workspace, sent, received, created, hold, held, letGo } = await uploadingAs(ADA);
  hold('PUT /chunks');
  const sending = workspace.addPdf('p1', drawing());
  await held('PUT /chunks');
  server.user = BEN;
  workspace.signedIn(BEN);
  await settled();
  assert.deepEqual(workspace.getSnapshot().uploads, {}, 'Ben is not shown it');
  const before = sent.length;
  await workspace.resumeUpload('p1');
  assert.equal(sent.length, before, 'nor can Ben carry it on');

  // Ada is back before the held request is answered: that try is over all the same.
  server.user = ADA;
  workspace.signedIn(ADA);
  const waiting = workspace.getSnapshot().uploads.p1!;
  assert.equal(waiting.busy, false);
  assert.ok(waiting.error, 'it asks to be resumed');
  letGo('PUT /chunks');
  await sending;
  await settled();
  assert.equal(sent.length, before, 'the old try sends nothing more');

  await workspace.resumeUpload('p1');
  assert.equal(created(), 1, 'the same upload on the server');
  assert.equal(sent[before], 'GET ada');
  assert.ok(sent.every((request) => request.endsWith(' ada')), sent.join());
  assert.equal(String.fromCharCode(...received), '%PDF-1.7');
  assert.equal(workspace.getSnapshot().uploaded.p1, 1);
});

test('signing out keeps an unfinished upload for the same person, and for nobody else', async () => {
  const { server, workspace, hold, held, letGo } = await uploadingAs(ADA);
  hold('PUT /chunks');
  const sending = workspace.addPdf('p1', drawing());
  await held('PUT /chunks');
  await workspace.signOut();
  assert.deepEqual(workspace.getSnapshot().uploads, {});
  letGo('PUT /chunks');
  await sending;
  server.user = BEN;
  workspace.signedIn(BEN);
  assert.deepEqual(workspace.getSnapshot().uploads, {});
  server.user = ADA;
  workspace.signedIn(ADA);
  assert.equal(workspace.getSnapshot().uploads.p1?.file.name, 'S-102 sections.pdf');
});

test('an open still pending when someone else signs in does not stand in for theirs', async () => {
  const { server, workspace } = await signedIn();
  let finishFirst!: () => void;
  const first = workspace.openOnce('server:d1:r1', () => new Promise<void>((resolve) => (finishFirst = resolve)));
  await settled();
  server.user = BEN;
  workspace.signedIn(BEN);
  assert.deepEqual(workspace.getSnapshot().opening, []);
  let finishSecond!: () => void;
  let runs = 0;
  const open = () => {
    runs += 1;
    return new Promise<void>((resolve) => (finishSecond = resolve));
  };
  const second = workspace.openOnce('server:d1:r1', open);
  assert.notEqual(second, first);
  await settled();
  finishFirst();
  await first;
  assert.deepEqual(workspace.getSnapshot().opening, ['server:d1:r1'], 'theirs is still opening');
  assert.equal(workspace.openOnce('server:d1:r1', open), second);
  finishSecond();
  await second;
  assert.equal(runs, 1);
  assert.deepEqual(workspace.getSnapshot().opening, []);
});

test('a finished invitation is not offered again', () => {
  const workspace = new ServerWorkspace(fakeServer().fetch);
  assert.equal(workspace.inviteFinished('invite-token-1'), false);
  workspace.finishInvite('invite-token-1');
  assert.equal(workspace.inviteFinished('invite-token-1'), true);
});

// ---- View tabs outlasting a reload ---------------------------------------------------------

function memoryViews(initial: Record<string, string> = {}) {
  const kept = new Map(Object.entries(initial));
  const store: ViewStore = {
    load: (id) => kept.get(id) ?? null,
    save: (id, text) => void (text === null ? kept.delete(id) : kept.set(id, text)),
  };
  return { kept, store };
}

const savedViews = (...views: Parameters<typeof showView>[1][]) => serializeViews(views.reduce(showView, NO_SERVER_VIEWS));

async function reloaded(who: ServerUser, store: ViewStore | null, projects: ReturnType<typeof project>[] = [project('p1', 'Wharf Pavilion'), project('p2', 'Harbor Footbridge')]) {
  const server = fakeServer();
  server.user = who;
  server.projects = projects;
  const workspace = new ServerWorkspace(server.fetch, undefined, null, store);
  await workspace.activate();
  await settled();
  return { server, workspace };
}

test('after a reload the same person finds their view tabs, in order, with the one that was in front', async () => {
  const { store } = memoryViews({ ada: savedViews(OVERVIEW, projectView('p2'), projectView('p1')) });
  const { workspace } = await reloaded(ADA, store);
  assert.deepEqual(viewTabs(workspace), ['view:projects', 'view:project:p2', 'view:project:p1']);
  assert.equal(workspace.getSnapshot().views.front, 'view:project:p1');
});

test('a view tab that was behind a document comes back behind it', async () => {
  const { store } = memoryViews({ ada: serializeViews(leaveView(showView(showView(NO_SERVER_VIEWS, OVERVIEW), projectView('p1')))) });
  const { workspace } = await reloaded(ADA, store);
  assert.deepEqual(viewTabs(workspace), ['view:projects', 'view:project:p1']);
  assert.equal(workspace.getSnapshot().views.front, null);
});

test("another person signing in does not find the first person's view tabs", async () => {
  const { store, kept } = memoryViews({ ada: savedViews(OVERVIEW, projectView('p1')) });
  const { workspace } = await reloaded(BEN, store);
  assert.deepEqual(workspace.getSnapshot().views, NO_SERVER_VIEWS);
  workspace.showView(projectView('p2'));
  assert.deepEqual(parseViews(kept.get('ben') ?? null)?.tabs, [projectView('p2')], 'theirs are kept as theirs');
  assert.deepEqual(parseViews(kept.get('ada') ?? null)?.tabs, [OVERVIEW, projectView('p1')], 'and hers are left alone');
});

test('projects no longer in the list, or not theirs to open, are dropped quietly', async () => {
  const { store, kept } = memoryViews({ ada: savedViews(OVERVIEW, projectView('gone'), projectView('p1'), projectView('p2')) });
  const projects = [project('p1', 'Wharf Pavilion'), { ...project('p2', 'Harbor Footbridge'), role: null as never }];
  const { workspace } = await reloaded(ADA, store, projects);
  assert.deepEqual(viewTabs(workspace), ['view:projects', 'view:project:p1']);
  assert.equal(workspace.getSnapshot().views.front, null);
  assert.equal(workspace.getSnapshot().listError, null);
  assert.deepEqual(parseViews(kept.get('ada') ?? null)?.tabs, [OVERVIEW, projectView('p1')], 'and are not kept either');
});

test('changes to the view tabs are kept for the person, and a reload brings them back', async () => {
  const { store, kept } = memoryViews();
  const first = await reloaded(ADA, store);
  first.workspace.showView(OVERVIEW);
  first.workspace.showView(projectView('p1'));
  first.workspace.showView(projectView('p2'));
  first.workspace.closeView('view:project:p1');
  first.workspace.leaveView();
  assert.equal(parseViews(kept.get('ada') ?? null)?.front, null);
  first.workspace.showView(OVERVIEW);
  first.workspace.closeView('view:projects');
  first.workspace.closeView('view:project:p2');
  assert.equal(kept.has('ada'), false, 'with no tab left, nothing is kept');

  first.workspace.showView(projectView('p2'));
  first.workspace.showView(OVERVIEW);
  const second = await reloaded(ADA, store);
  assert.deepEqual(viewTabs(second.workspace), ['view:project:p2', 'view:projects']);
  assert.equal(second.workspace.getSnapshot().views.front, 'view:projects');
});

test('what was kept is not overwritten before the project list arrives, and what was opened meanwhile is added', async () => {
  const { store, kept } = memoryViews({ ada: savedViews(OVERVIEW, projectView('p1')) });
  const server = fakeServer();
  server.user = ADA;
  server.projects = [project('p1', 'Wharf Pavilion'), project('p2', 'Harbor Footbridge')];
  server.hold.add('/api/sessions');
  const workspace = new ServerWorkspace(server.fetch, undefined, null, store);
  await workspace.activate();
  await settled();
  workspace.showView(projectView('p2'));
  assert.deepEqual(parseViews(kept.get('ada') ?? null)?.tabs, [OVERVIEW, projectView('p1')]);
  server.release('/api/sessions');
  await settled();
  assert.deepEqual(viewTabs(workspace), ['view:projects', 'view:project:p1', 'view:project:p2']);
  assert.equal(workspace.getSnapshot().views.front, 'view:project:p2');
  assert.equal(parseViews(kept.get('ada') ?? null)?.tabs.length, 3);
});

test('a view that comes back in front is announced, so the app clears the way for it', async () => {
  const { store } = memoryViews({ ada: savedViews(OVERVIEW, projectView('p1')) });
  const server = fakeServer();
  server.user = ADA;
  const workspace = new ServerWorkspace(server.fetch, undefined, null, store);
  let shown = 0;
  workspace.onViewShown(() => (shown += 1));
  await workspace.activate();
  await settled();
  assert.equal(shown, 1);
});

test('only the first sign-in after the app opens has its view tabs brought back', async () => {
  const { store } = memoryViews({ ada: savedViews(OVERVIEW), ben: savedViews(projectView('p1')) });
  const { workspace } = await reloaded(ADA, store);
  assert.deepEqual(viewTabs(workspace), ['view:projects']);
  await workspace.signOut();
  workspace.signedIn(BEN);
  await settled();
  assert.deepEqual(workspace.getSnapshot().views, NO_SERVER_VIEWS);
});

test('a view tab that comes back after a reload stays behind a document opened since the page loaded', async () => {
  const { store } = memoryViews({ ada: savedViews(OVERVIEW, projectView('p1')) });
  const server = fakeServer();
  server.user = ADA;
  server.projects = [project('p1', 'Wharf Pavilion')];
  server.hold.add('/api/sessions');
  const workspace = new ServerWorkspace(server.fetch, undefined, null, store);
  let shown = 0;
  workspace.onViewShown(() => (shown += 1));
  workspace.setDocumentInFront(() => true);
  await workspace.activate();
  await settled();
  server.release('/api/sessions');
  await settled();
  assert.deepEqual(viewTabs(workspace), ['view:projects', 'view:project:p1']);
  assert.equal(workspace.getSnapshot().views.front, null, 'the document is not covered');
  assert.equal(shown, 0, 'and the app is not asked to clear the way');
  workspace.showRecentView();
  assert.equal(workspace.getSnapshot().views.front, 'view:project:p1', 'closing the document goes back to the view that was in front');
});

test('a view brought back, or back for a closed document, leaves the side panel as it is', async () => {
  const { store } = memoryViews({ ada: savedViews(OVERVIEW) });
  const server = fakeServer();
  server.user = ADA;
  const workspace = new ServerWorkspace(server.fetch, undefined, null, store);
  const kept: boolean[] = [];
  workspace.onViewShown(({ keepPanel }) => kept.push(keepPanel));
  await workspace.activate();
  await settled();
  workspace.leaveView();
  workspace.showRecentView();
  workspace.showView(OVERVIEW);
  assert.deepEqual(kept, [true, true, false], 'restored, closing a document, then asked for from the panel');
});

test('signing out and in again as the same person on the same page brings their view tabs back', async () => {
  const { store, kept } = memoryViews({ ada: savedViews(OVERVIEW, projectView('p1')) });
  const { server, workspace } = await reloaded(ADA, store);
  await workspace.signOut();
  assert.deepEqual(workspace.getSnapshot().views, NO_SERVER_VIEWS);
  assert.deepEqual(parseViews(kept.get('ada') ?? null)?.tabs, [OVERVIEW, projectView('p1')], 'what was kept stays kept');
  server.user = ADA;
  workspace.signedIn(ADA);
  workspace.showView(projectView('p2'));
  assert.deepEqual(parseViews(kept.get('ada') ?? null)?.tabs, [OVERVIEW, projectView('p1')], 'not overwritten before they are back');
  await settled();
  assert.deepEqual(viewTabs(workspace), ['view:projects', 'view:project:p1', 'view:project:p2']);
});

test('the first person signing back in after someone else was here finds their view tabs too', async () => {
  const { store } = memoryViews({ ada: savedViews(OVERVIEW), ben: savedViews(projectView('p1')) });
  const { server, workspace } = await reloaded(ADA, store);
  await workspace.signOut();
  server.user = BEN;
  workspace.signedIn(BEN);
  await settled();
  assert.deepEqual(workspace.getSnapshot().views, NO_SERVER_VIEWS, 'a person who has not been here does not get theirs');
  await workspace.signOut();
  server.user = ADA;
  workspace.signedIn(ADA);
  await settled();
  assert.deepEqual(viewTabs(workspace), ['view:projects']);
});

test('after signing out, another person does not get them, and what is kept stays with its person', async () => {
  const { store, kept } = memoryViews({ ada: savedViews(OVERVIEW) });
  const { server, workspace } = await reloaded(ADA, store);
  await workspace.signOut();
  server.user = BEN;
  workspace.signedIn(BEN);
  await settled();
  assert.deepEqual(workspace.getSnapshot().views, NO_SERVER_VIEWS);
  workspace.showView(projectView('p2'));
  assert.deepEqual(parseViews(kept.get('ada') ?? null)?.tabs, [OVERVIEW], 'hers are left alone');
  assert.deepEqual(parseViews(kept.get('ben') ?? null)?.tabs, [projectView('p2')]);
});

test('view tabs closed while the session has ended are kept for the person who had them', async () => {
  const { store, kept } = memoryViews({ ada: savedViews(OVERVIEW, projectView('p1')) });
  const { workspace } = await reloaded(ADA, store);
  workspace.signedOut();
  workspace.closeView('view:project:p1');
  assert.deepEqual(parseViews(kept.get('ada') ?? null)?.tabs, [OVERVIEW]);
  workspace.closeAllViews();
  assert.equal(kept.has('ada'), false);
  assert.equal(kept.has('ben'), false);
});

test('storage that fails does not stop the workspace', async () => {
  const fail = () => {
    throw new Error('blocked');
  };
  const { workspace } = await reloaded(ADA, { load: fail, save: fail });
  assert.equal(workspace.getSnapshot().phase, 'signed-in');
  assert.deepEqual(names(workspace), ['Wharf Pavilion', 'Harbor Footbridge']);
  workspace.showView(OVERVIEW);
  assert.deepEqual(viewTabs(workspace), ['view:projects']);
});

test('without storage, as in local mode, nothing is kept or brought back', async () => {
  const { workspace } = await reloaded(ADA, null);
  workspace.showView(OVERVIEW);
  assert.deepEqual(viewTabs(workspace), ['view:projects']);
});

// ---- Offline ----------------------------------------------------------------------------------

async function offlineWorkspace() {
  const { MemoryCacheBackend, OfflineCache } = await import('./offlineCache.ts');
  const server = fakeServer();
  server.user = ADA;
  const cache = new OfflineCache('https://rc.example', new MemoryCacheBackend());
  const make = () => new ServerWorkspace(server.fetch, undefined, null, null, cache);
  return { server, cache, make };
}

test('after a restart with no server, the person last signed in sees their projects as saved, marked offline', async () => {
  const { server, make } = await offlineWorkspace();
  const first = make();
  await first.activate();
  await settled();
  await first.listDocuments('p1');
  await settled();
  assert.equal(first.getSnapshot().offline, null);

  server.reachable = false;
  const restarted = make();
  await restarted.activate();
  await settled();
  const state = restarted.getSnapshot();
  assert.equal(state.phase, 'signed-in');
  assert.equal(state.user?.id, 'ada');
  assert.deepEqual(names(restarted), ['Wharf Pavilion']);
  assert.ok(state.offline);
  assert.equal((await restarted.listDocuments('p1'))[0]!.number, 'S-101');

  // The server is back: it is asked again, and what is shown is read afresh.
  server.reachable = true;
  server.projects = [project('p2', 'Quay Offices')];
  await restarted.reconnect();
  await settled();
  assert.equal(restarted.getSnapshot().offline, null);
  assert.deepEqual(names(restarted), ['Quay Offices']);
});

test('a person who signed out is not shown their projects offline', async () => {
  const { server, make } = await offlineWorkspace();
  const first = make();
  await first.activate();
  await settled();
  await first.signOut();
  await settled();
  server.reachable = false;
  const restarted = make();
  await restarted.activate();
  await settled();
  assert.equal(restarted.getSnapshot().phase, 'unreachable');
  assert.equal(restarted.getSnapshot().list, null);
});

test('someone else signing in drops what was kept for the last person', async () => {
  const { server, cache, make } = await offlineWorkspace();
  const first = make();
  await first.activate();
  await settled();
  server.user = BEN;
  const second = make();
  await second.activate();
  await settled();
  assert.equal(await cache.loadList('ada'), null);
  assert.notEqual(await cache.loadList('ben'), null);
});

test('a server that stops answering while the app is open marks what is shown as offline', async () => {
  const { server, make } = await offlineWorkspace();
  const workspace = make();
  await workspace.activate();
  await settled();
  server.reachable = false;
  await workspace.refresh();
  assert.ok(workspace.getSnapshot().offline);
  assert.equal(workspace.getSnapshot().listError, null);
  assert.deepEqual(names(workspace), ['Wharf Pavilion']);
});

// ---- Offline: how long, whose, and what counts as no server ------------------------------------

const DAY = 24 * 60 * 60 * 1000;

/** A workspace over a cache whose clock is the test's, so time can move between starting and restarting. */
test('a sign-out that ends after the window has changed server drops the old server’s copy', async () => {
  const { MemoryCacheBackend, OfflineCache } = await import('./offlineCache.ts');
  const server = fakeServer();
  server.user = ADA;
  const cache = new OfflineCache('https://office.example', new MemoryCacheBackend());
  const workspace = new ServerWorkspace(server.fetch, undefined, null, null, cache);
  const connect = (origin: string, signOut?: () => Promise<void>) =>
    workspace.configureDesktopServer({ server: { storageKey: origin, origin }, fetchImpl: server.fetch, signOut });
  connect('https://office.example', async () => connect('https://site.example'));
  await workspace.activate();
  await settled();
  assert.notEqual(await cache.loadList('ada'), null);

  await workspace.signOut('https://office.example');
  await settled();
  assert.equal(await cache.loadList('ada'), null);
  assert.equal(await cache.whoWasSignedIn(), null);
});

async function agingWorkspace(backend?: import('./offlineCache.ts').CacheBackend) {
  const { MemoryCacheBackend, OfflineCache } = await import('./offlineCache.ts');
  const server = fakeServer();
  server.user = ADA;
  let clock = Date.parse('2026-03-01T09:00:00Z');
  const realNow = Date.now;
  Date.now = () => clock;
  const cache = new OfflineCache('https://rc.example', backend ?? new MemoryCacheBackend(), null, () => clock);
  const make = () => new ServerWorkspace(server.fetch, undefined, null, null, cache);
  return { server, cache, make, advance: (ms: number) => void (clock += ms), restore: () => void (Date.now = realNow) };
}

test('a copy kept a day ago still opens offline, and one kept eight days ago asks for sign-in instead', async () => {
  const { server, cache, make, advance, restore } = await agingWorkspace();
  try {
    const first = make();
    await first.activate();
    await settled();

    server.reachable = false;
    advance(DAY);
    const day = make();
    await day.activate();
    await settled();
    assert.equal(day.getSnapshot().phase, 'signed-in');
    assert.deepEqual(names(day), ['Wharf Pavilion']);

    advance(7 * DAY);
    const week = make();
    await week.activate();
    await settled();
    const state = week.getSnapshot();
    assert.equal(state.phase, 'signed-out');
    assert.equal(state.needsServer, true);
    assert.equal(state.list, null);
    assert.equal(state.user, null);
    // Held, not deleted: it is theirs when they sign in again.
    assert.notEqual(await cache.loadList('ada'), null);

    // The server is back and the session stands: the same person is signed in again, with the copy refreshed.
    server.reachable = true;
    await week.reconnect();
    await settled();
    assert.equal(week.getSnapshot().needsServer, false);
    assert.equal(week.getSnapshot().phase, 'signed-in');
    assert.deepEqual(names(week), ['Wharf Pavilion']);
  } finally {
    restore();
  }
});

test('a copy too old to open is dropped once the server says the session is over', async () => {
  const { server, cache, make, advance, restore } = await agingWorkspace();
  try {
    await make().activate();
    await settled();
    server.reachable = false;
    advance(8 * DAY);
    const stale = make();
    await stale.activate();
    await settled();
    assert.equal(stale.getSnapshot().needsServer, true);
    server.reachable = true;
    server.user = null;
    await stale.reconnect();
    await settled();
    assert.equal(stale.getSnapshot().needsServer, false);
    assert.equal(stale.getSnapshot().phase, 'signed-out');
    assert.equal(await cache.loadList('ada'), null);
  } finally {
    restore();
  }
});

test('a copy dated ahead of now, from a clock set back, is treated as expired', async () => {
  const { server, make, advance, restore } = await agingWorkspace();
  try {
    await make().activate();
    await settled();
    server.reachable = false;
    advance(-2 * DAY);
    const back = make();
    await back.activate();
    await settled();
    assert.equal(back.getSnapshot().phase, 'signed-out');
    assert.equal(back.getSnapshot().needsServer, true);
  } finally {
    restore();
  }
});

test('what the server confirms again restarts the count of days', async () => {
  const { server, make, advance, restore } = await agingWorkspace();
  try {
    const first = make();
    await first.activate();
    await settled();
    advance(6 * DAY);
    await first.refresh();
    await settled();
    advance(6 * DAY);
    server.reachable = false;
    const restarted = make();
    await restarted.activate();
    await settled();
    assert.equal(restarted.getSnapshot().phase, 'signed-in');
  } finally {
    restore();
  }
});

test('when dropping the last person’s copy fails, the next person is still marked, and never shown theirs', async () => {
  const { MemoryCacheBackend } = await import('./offlineCache.ts');
  class Stubborn extends MemoryCacheBackend {
    refuse = false;
    override async delete(key: string) {
      if (this.refuse && key.includes('|ada|')) throw new Error('blocked');
      return super.delete(key);
    }
  }
  const backend = new Stubborn();
  const { OfflineCache } = await import('./offlineCache.ts');
  const server = fakeServer();
  server.user = ADA;
  const own = new OfflineCache('https://rc.example', backend);
  const makeOwn = () => new ServerWorkspace(server.fetch, undefined, null, null, own);
  await makeOwn().activate();
  await settled();
  backend.refuse = true;
  server.projects = [project('p2', 'Quay Offices')];
  server.user = BEN;
  const second = makeOwn();
  const warn = console.warn;
  console.warn = () => undefined;
  try {
    await second.activate();
    await settled();
  } finally {
    console.warn = warn;
  }
  // Ada's copy could not be deleted, but is not Ben's to see.
  assert.equal(second.getSnapshot().user?.id, 'ben');
  server.reachable = false;
  const restarted = makeOwn();
  await restarted.activate();
  await settled();
  assert.equal(restarted.getSnapshot().user?.id, 'ben');
  assert.deepEqual(names(restarted), ['Quay Offices']);
});

test('only a network failure counts as no server, not a mistake while handling an answer', async () => {
  const { isUnreachable } = await import('./serverWorkspace.ts');
  const server = fakeServer();
  server.user = ADA;
  const workspace = new ServerWorkspace(server.fetch);
  server.reachable = false;
  const down = await workspace.fetch('/api/sessions').catch((err: unknown) => err);
  assert.equal(isUnreachable(down), true);
  // Gateways with nothing behind them are no server either.
  assert.equal(isUnreachable(new ServerClientError(503, 'unavailable')), true);
  assert.equal(isUnreachable(new ServerClientError(500, 'boom')), false);
  // A TypeError that is not fetch's (a missing property in a handler) is a bug to show, and a timeout is not an outage.
  assert.equal(isUnreachable(new TypeError("Cannot read properties of undefined (reading 'projects')")), false);
  assert.equal(isUnreachable(new DOMException('timed out', 'TimeoutError')), false);
  assert.equal(isUnreachable(new DOMException('aborted', 'AbortError')), false);
});

test('a handler that throws a TypeError on an answer shows the error, not an offline copy', async () => {
  const { server, make } = await offlineWorkspace();
  const first = make();
  await first.activate();
  await settled();
  const broken = new ServerWorkspace(
    async (path, init) => {
      const res = await server.fetch(path, init);
      if (path === '/api/sessions') return { ...res, json: () => Promise.reject(new TypeError('handler bug')), ok: true, status: 200, headers: res.headers, clone: () => res } as unknown as Response;
      return res;
    },
    undefined,
    null,
    null,
    first.offlineCache,
  );
  await broken.activate();
  await settled();
  const state = broken.getSnapshot();
  assert.equal(state.offline, null);
  assert.ok(state.listError instanceof TypeError);
});

test('a request nobody answers ends as unreachable, so it can be asked again', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let asked = 0;
  const workspace = new ServerWorkspace(() => {
    asked++;
    return new Promise<Response>(() => {});
  });
  const first = workspace.check();
  t.mock.timers.tick(ANSWER_LIMIT_MS);
  await first;
  assert.equal(workspace.getSnapshot().phase, 'unreachable');
  const again = workspace.check();
  t.mock.timers.tick(ANSWER_LIMIT_MS);
  await again;
  assert.equal(asked, 2);
});

test('a request begun on one server is never sent to another, though the same person is signed in there', async () => {
  const office = fakeServer();
  const copy = fakeServer();
  office.user = ADA;
  copy.user = ADA;
  const workspace = new ServerWorkspace(office.fetch);
  workspace.configureDesktopServer({ server: { storageKey: 'https://office.example', origin: 'https://office.example' }, fetchImpl: office.fetch });
  await workspace.activate();
  await settled();
  const begun = workspace.authenticatedFetch();
  assert.equal((await begun('/api/projects/p1/documents')).status, 200);
  // A restored copy of the first: the same people and projects, under another address.
  workspace.configureDesktopServer({ server: { storageKey: 'https://copy.example', origin: 'https://copy.example' }, fetchImpl: copy.fetch });
  await workspace.activate();
  await settled();
  assert.equal(workspace.userId, ADA.id);
  const before = copy.asked.length;
  await assert.rejects(begun('/api/projects/p1/documents'), ServerClientError);
  assert.equal(copy.asked.length, before);
});

test('a request begun in one sign-in is not sent in the next', async () => {
  const { server, workspace } = await signedIn();
  const begun = workspace.authenticatedFetch();
  await workspace.signOut();
  server.user = ADA;
  await workspace.activate();
  await settled();
  const before = server.asked.length;
  await assert.rejects(begun('/api/projects/p1/documents'), ServerClientError);
  assert.equal(server.asked.length, before);
});

test('work on documents is known about, and stopped by signing out or changing server', async () => {
  const { server, workspace } = await signedIn();
  const stopped: string[] = [];
  const work = (kind: 'upload' | 'export') => {
    const one = { kind, on: true, busy: () => one.on, stop: () => void (stopped.push(kind), (one.on = false)) };
    workspace.addWork(one);
    return one;
  };
  assert.equal(workspace.workUnderWay(), null);
  const exporting = work('export');
  assert.equal(workspace.workUnderWay(), 'export');
  const uploading = work('upload');
  assert.equal(workspace.workUnderWay(), 'upload');
  await workspace.signOut();
  assert.deepEqual(stopped, ['export', 'upload']);
  assert.equal(workspace.workUnderWay(), null);

  server.user = ADA;
  await workspace.activate();
  await settled();
  exporting.on = true;
  uploading.on = true;
  stopped.length = 0;
  workspace.configureDesktopServer({ server: { storageKey: 'https://copy.example', origin: 'https://copy.example' }, fetchImpl: server.fetch });
  assert.deepEqual(stopped, ['export', 'upload']);
});

test('files being added or exported are known about, however they were begun, and each change is heard', async () => {
  const { calls, upload } = handUpload();
  const { workspace } = await signedIn(ADA, upload);
  let heard = 0;
  workspace.subscribeWork(() => heard++);
  assert.equal(workspace.filesUnderWay(), false);

  // One file at a time.
  const sending = workspace.addPdf('p1', drawing());
  assert.equal(workspace.filesUnderWay(), true);
  calls[0]!.done();
  await sending;
  assert.equal(workspace.filesUnderWay(), false);

  // One export of one file.
  const done = workspace.beginWork('export');
  assert.equal(workspace.filesUnderWay(), true);
  assert.equal(workspace.workUnderWay(), 'export');
  assert.equal(heard, 1);
  done();
  done();
  assert.equal(workspace.filesUnderWay(), false);
  assert.equal(heard, 2);

  // Work that keeps its own state says when it changes.
  let changed = () => {};
  workspace.addWork({ kind: 'export', busy: () => false, stop: () => {}, subscribe: (listener) => ((changed = listener), () => {}) });
  changed();
  assert.equal(heard, 3);
});

test('signing out on purpose is counted before the server is told, also when the server cannot be', async () => {
  const { server, workspace } = await signedIn();
  const before = signOutCount(workspace.storageKey);
  let told = 0;
  const off = onSignOut(() => (told += 1));
  server.reachable = false;
  const leaving = workspace.signOut();
  assert.equal(signOutCount(workspace.storageKey), before + 1);
  await leaving.catch(() => {});
  off();
  assert.equal(told, 1);
  assert.equal(workspace.userId, null);
});

test('a sign-in ended elsewhere, and a server that is offline, are not sign-outs on purpose', async () => {
  const ended = await signedIn();
  const offline = await signedIn();
  const before = signOutCount(ended.workspace.storageKey);
  ended.server.user = null;
  await ended.workspace.check();
  assert.equal(ended.workspace.userId, null);
  offline.server.reachable = false;
  await offline.workspace.check();
  await offline.workspace.refresh();
  assert.equal(signOutCount(ended.workspace.storageKey), before);
});
