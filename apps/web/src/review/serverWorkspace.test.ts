// What the sign-in screen and the Projects panel share about the server: the session, the project
// list, uploads and documents being opened. Fictional data only.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ServerClientError, type ServerUser } from '../connect/client.ts';
import { serverFileId, type FetchLike } from './documentsApi.ts';
import { projectsTabSections } from './projectsTabSections.ts';
import { mayAddDocuments, ServerWorkspace } from './serverWorkspace.ts';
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
    held: new Map(),
    hold: new Set(),
    release(path) {
      server.hold.delete(path);
      for (const go of server.held.get(path)?.splice(0) ?? []) go();
    },
    fetch: async (path) => {
      server.asked.push(path);
      if (!server.reachable) throw new TypeError('Failed to fetch');
      // What the server knew when the request arrived.
      const who = server.user;
      const projects = [...server.projects];
      if (server.hold.has(path)) {
        await new Promise<void>((resolve) => server.held.set(path, [...(server.held.get(path) ?? []), resolve]));
      }
      if (!who) return json({ error: 'unauthenticated' }, 401);
      if (path === '/auth/me') return json({ user: who });
      if (path === '/auth/logout') {
        server.user = null;
        return json({ ok: true });
      }
      if (path === '/api/sessions') return json({ projects, sessions: [] });
      if (path.endsWith('/documents')) return json({ documents });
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

test('the Projects panel shows the server only on the web in server mode', () => {
  assert.deepEqual(projectsTabSections({ serverMode: true, desktop: false }), { server: true, local: null });
  assert.deepEqual(projectsTabSections({ serverMode: false, desktop: false }), { server: false, local: 'desktop-only' });
  assert.deepEqual(projectsTabSections({ serverMode: false, desktop: true }), { server: false, local: 'projects' });
  assert.deepEqual(projectsTabSections({ serverMode: true, desktop: true }), { server: false, local: 'projects' });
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

test('losing the connection while signed in keeps the list and says why it was not read', async () => {
  const { server, workspace } = await signedIn();
  server.reachable = false;
  await workspace.refresh();
  await workspace.check();
  const state = workspace.getSnapshot();
  assert.equal(state.phase, 'signed-in');
  assert.deepEqual(names(workspace), ['Wharf Pavilion']);
  assert.ok(state.listError);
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
  assert.deepEqual(server.asked, ['/api/sessions']);
});

test('open projects outlast an ended session for the same person only', async () => {
  const { workspace } = await signedIn();
  workspace.setExpanded('p1', true);
  workspace.setExpanded('p2', true);
  workspace.setExpanded('p2', false);
  await workspace.listDocuments('p1');
  assert.equal(workspace.cachedDocuments('p1')?.length, 1);

  workspace.signedOut();
  assert.equal(workspace.cachedDocuments('p1'), null);
  workspace.signedIn(ADA);
  assert.deepEqual(workspace.getSnapshot().expanded, ['p1']);

  workspace.signedOut();
  workspace.signedIn(BEN);
  assert.deepEqual(workspace.getSnapshot().expanded, []);
});

test('signing out forgets what was open', async () => {
  const { server, workspace } = await signedIn();
  workspace.setExpanded('p1', true);
  await workspace.signOut();
  assert.equal(server.user, null);
  assert.equal(workspace.getSnapshot().phase, 'signed-out');
  workspace.signedIn(ADA);
  assert.deepEqual(workspace.getSnapshot().expanded, []);
});

test('an open document hears when someone else signs in, not its own user again', async () => {
  const { workspace } = await signedIn();
  let heard = 0;
  const stop = workspace.onOtherUser(ADA.id, () => (heard += 1));
  workspace.signedOut();
  workspace.signedIn(ADA);
  assert.equal(heard, 0);
  workspace.signedOut();
  workspace.signedIn(BEN);
  assert.equal(heard, 1);
  stop();
  workspace.signedOut();
  workspace.signedIn(ADA);
  workspace.signedOut();
  workspace.signedIn(BEN);
  assert.equal(heard, 1);
});

/** An upload the test finishes or fails by hand. */
function handUpload() {
  const calls: { options: UploadOptions; done: () => void; fail: (err: unknown) => void }[] = [];
  const upload: typeof uploadPdf = (_projectId, _file, options = {}) =>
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

test('a finished invitation is not offered again', () => {
  const workspace = new ServerWorkspace(fakeServer().fetch);
  assert.equal(workspace.inviteFinished('invite-token-1'), false);
  workspace.finishInvite('invite-token-1');
  assert.equal(workspace.inviteFinished('invite-token-1'), true);
});
