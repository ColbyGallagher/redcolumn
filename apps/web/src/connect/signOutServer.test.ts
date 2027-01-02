import assert from 'node:assert/strict';
import { signOutCount } from '../review/signOutMarks.ts';
import test from 'node:test';
import type { DesktopServersState } from '../desktop/host.ts';
import { MemoryCacheBackend, OfflineCache } from '../review/offlineCache.ts';
import { keepRevision } from '../review/openRevision.ts';
import { ServerWorkspace, type SessionChannel } from '../review/serverWorkspace.ts';
import { removeServer, signOutServer } from './signOutServer.ts';

const OFFICE = 'https://office.example';
const SITE = 'https://site.example';
const user = { id: 'ada', email: 'ada@northbridge.example', name: 'Ada Admin', role: 'user', isAdmin: false };

const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });

/**
 * A window signed in to `OFFICE`, while the app's selected server is `selected`: another window may
 * have switched it since.
 */
async function windowOn(selected: string, during: () => Promise<void> = async () => undefined) {
  const signedOut: string[] = [];
  const removed: string[] = [];
  const bridge = {
    remove: async (name: string) => {
      removed.push(name);
      return { selectedOrigin: selected === name ? null : selected } as DesktopServersState;
    },
    list: async () => ({ selectedOrigin: selected }) as DesktopServersState,
    signOut: async (name: string) => {
      await during();
      signedOut.push(name);
    },
  };
  const workspace = new ServerWorkspace();
  const connect = (origin: string) =>
    workspace.configureDesktopServer({
      server: { storageKey: origin, origin },
      fetchImpl: async (path) => json(path === '/auth/me' ? { user } : { projects: [], sessions: [] }),
      signOut: () => bridge.signOut(origin),
    });
  connect(OFFICE);
  await workspace.activate();
  return { workspace, bridge, signedOut, removed, connect };
}

const settle = async () => true;
const idle = () => new Promise((resolve) => setTimeout(resolve, 20));
const office = { key: OFFICE, userId: 'ada' };
const site = { key: SITE, userId: 'ada' };

/** What this device keeps: a project list for Ada on each server, and one for Ben on a third. */
async function kept() {
  const backend = new MemoryCacheBackend();
  const cacheFor = (key: string) => new OfflineCache(key, backend);
  const list = { projects: [], sessions: [] };
  const ben = { ...user, id: 'ben', name: 'Ben Reviewer', role: 'user' as const };
  for (const key of [OFFICE, SITE]) {
    await cacheFor(key).remember({ ...user, role: 'user' });
    await cacheFor(key).saveList('ada', list);
  }
  await cacheFor(SITE).saveList('ben', list);
  const has = async (key: string, userId: string) => (await cacheFor(key).loadList(userId)) !== null;
  const what = async () => [await has(OFFICE, 'ada'), await has(SITE, 'ada'), await has(SITE, ben.id)];
  return { cacheFor, what };
}

test('signing out of a server this window is not on drops that person’s copy of it, and nothing else', async () => {
  const { workspace, bridge } = await windowOn(OFFICE);
  const { cacheFor, what } = await kept();
  await signOutServer(site, workspace, bridge, settle, cacheFor);
  assert.deepEqual(await what(), [true, false, true]);
  assert.equal(await cacheFor(SITE).whoWasSignedIn(), null);
});

test('with nobody listed for the server, the copy dropped is of whoever it would open offline as', async () => {
  const { workspace, bridge } = await windowOn(OFFICE);
  const { cacheFor, what } = await kept();
  await signOutServer({ key: SITE, userId: null }, workspace, bridge, settle, cacheFor);
  assert.deepEqual(await what(), [true, false, true]);
});

test('the copy is dropped when the sign-out fails', async () => {
  const { workspace, bridge } = await windowOn(OFFICE);
  const { cacheFor, what } = await kept();
  const failing = { signOut: async () => Promise.reject(new Error('no')) };
  await assert.rejects(signOutServer(site, workspace, { ...bridge, ...failing }, settle, cacheFor));
  assert.deepEqual(await what(), [true, false, true]);
});

test('removing a server this window is not on drops the copy of it and leaves the window where it is', async () => {
  const { workspace, bridge, removed } = await windowOn(SITE);
  const { cacheFor, what } = await kept();
  const unasked = async () => assert.fail('no drafts to ask about');
  const result = await removeServer(site, workspace, bridge, unasked, cacheFor);
  assert.equal(result?.wasHere, false);
  assert.deepEqual(removed, [SITE]);
  assert.deepEqual(await what(), [true, false, true]);
  assert.equal(workspace.userId, 'ada');
});

test('removing the server this window is on asks about drafts, signs out and drops the copy, whichever is selected', async () => {
  const { workspace, bridge, removed } = await windowOn(SITE);
  const { cacheFor, what } = await kept();
  let asked = 0;
  const result = await removeServer(office, workspace, bridge, async () => ++asked > 0, cacheFor);
  assert.equal(asked, 1);
  assert.equal(result?.wasHere, true);
  assert.deepEqual(removed, [OFFICE]);
  assert.equal(workspace.getSnapshot().phase, 'signed-out');
  assert.deepEqual(await what(), [false, true, true]);
});

test('choosing to stay signed in keeps the server and the copy', async () => {
  const { workspace, bridge, removed } = await windowOn(OFFICE);
  const { cacheFor, what } = await kept();
  assert.equal(await removeServer(office, workspace, bridge, async () => false, cacheFor), null);
  assert.deepEqual(removed, []);
  assert.deepEqual(await what(), [true, true, true]);
  assert.equal(workspace.userId, 'ada');
});

test('a server is still removed when the window changed server while drafts were asked about', async () => {
  const { workspace, bridge, removed, connect } = await windowOn(OFFICE);
  const { cacheFor } = await kept();
  const change = async () => {
    connect(SITE);
    await workspace.activate();
    return true;
  };
  const result = await removeServer(office, workspace, bridge, change, cacheFor);
  assert.equal(result?.wasHere, false);
  assert.deepEqual(removed, [OFFICE]);
  assert.equal(workspace.userId, 'ada');
});

test('signing out the server picked leaves the one this window is on alone', async () => {
  const { workspace, bridge, signedOut } = await windowOn(SITE);
  await signOutServer(site, workspace, bridge, settle, () => null);
  assert.deepEqual(signedOut, [SITE]);
  assert.equal(workspace.userId, 'ada');
});

test('signing out the server this window is on ends its session here, whichever is selected', async () => {
  const { workspace, bridge, signedOut } = await windowOn(SITE);
  await signOutServer(office, workspace, bridge, settle, () => null);
  assert.deepEqual(signedOut, [OFFICE]);
  assert.equal(workspace.getSnapshot().phase, 'signed-out');
});

test('the server picked is signed out when the window changed server while drafts were asked about', async () => {
  const { workspace, bridge, signedOut, connect } = await windowOn(OFFICE);
  const { cacheFor, what } = await kept();
  const change = async () => {
    connect(SITE);
    await workspace.activate();
    return true;
  };
  await signOutServer(office, workspace, bridge, change, cacheFor);
  assert.deepEqual(signedOut, [OFFICE]);
  assert.equal(workspace.userId, 'ada');
  assert.equal(workspace.remoteServer?.storageKey, SITE);
  assert.deepEqual(await what(), [false, true, true]);
});

test('a sign-out that ends after the window has changed server does not touch the new one', async () => {
  let change = async () => undefined as void;
  const { workspace, bridge, signedOut, connect } = await windowOn(OFFICE, () => change());
  change = async () => {
    connect(SITE);
    await workspace.activate();
  };
  await signOutServer(office, workspace, bridge, settle, () => null);
  assert.deepEqual(signedOut, [OFFICE]);
  assert.equal(workspace.userId, 'ada');
  assert.equal(workspace.remoteServer?.storageKey, SITE);
});

test('a list that is out of date does not leave behind the person the copy would open as', async () => {
  const { workspace, bridge } = await windowOn(OFFICE);
  const { cacheFor, what } = await kept();
  await signOutServer({ key: SITE, userId: 'ben' }, workspace, bridge, settle, cacheFor);
  assert.deepEqual(await what(), [true, false, false]);
});

/** Each way of signing out of a server, with what its copy at `SITE` must look like while the server is being told. */
const WAYS = {
  'signing out': (workspace: ServerWorkspace, bridge: Awaited<ReturnType<typeof windowOn>>['bridge'], server: typeof site | { key: string; userId: null }, cacheFor: (key: string) => OfflineCache) =>
    signOutServer(server, workspace, bridge, settle, cacheFor),
  removing: (workspace: ServerWorkspace, bridge: Awaited<ReturnType<typeof windowOn>>['bridge'], server: typeof site | { key: string; userId: null }, cacheFor: (key: string) => OfflineCache) =>
    removeServer(server, workspace, bridge, settle, cacheFor),
};

for (const [way, run] of Object.entries(WAYS)) {
  test(`${way} drops the copy before the server is told, and again after`, async () => {
    const { workspace, bridge } = await windowOn(OFFICE);
    const { cacheFor, what } = await kept();
    let meanwhile: boolean[] = [];
    // Telling the server takes a while, in which another window may save the copy again.
    const slow = async <T>(answer: T) => {
      meanwhile = await what();
      await cacheFor(SITE).remember({ ...user, role: 'user' });
      await cacheFor(SITE).saveList('ada', { projects: [], sessions: [] });
      return answer;
    };
    const told = {
      ...bridge,
      signOut: (name: string) => slow(undefined).then(() => bridge.signOut(name)),
      remove: (name: string) => slow(undefined).then(() => bridge.remove(name)),
    };
    await run(workspace, told, { key: SITE, userId: null }, cacheFor);
    assert.deepEqual(meanwhile, [true, false, true]);
    assert.deepEqual(await what(), [true, false, true]);
  });

  test(`${way} leaves nothing for another window on that server to save again`, async () => {
    const ends: SessionChannel[] = [0, 1].map((i) => ({
      onmessage: null,
      postMessage: (message: unknown) => queueMicrotask(() => ends[1 - i]!.onmessage?.({ data: message })),
    }));
    const { cacheFor, what } = await kept();
    let release = () => undefined as void;
    let hold = false;
    let ended = false;
    const other = new ServerWorkspace(undefined, undefined, ends[1]!, null, cacheFor(OFFICE));
    other.configureDesktopServer({
      server: { storageKey: OFFICE, origin: OFFICE },
      fetchImpl: async (path) => {
        if (path === '/api/sessions' && hold) await new Promise<void>((resolve) => (release = resolve));
        return json(path === '/auth/me' ? { user: ended ? null : user } : { projects: [], sessions: [] });
      },
    });
    await other.activate();
    await idle();
    const heard: (string | null)[] = [];
    other.onSession((userId) => heard.push(userId));

    // A project list and a PDF still arriving.
    hold = true;
    const listing = other.refresh();
    const scope = other.offlineScope('ada')!;
    const picker = new ServerWorkspace(undefined, undefined, ends[0]!);
    picker.configureDesktopServer({
      server: { storageKey: SITE, origin: SITE },
      fetchImpl: async (path) => json(path === '/auth/me' ? { user } : { projects: [], sessions: [] }),
    });
    const { bridge } = await windowOn(SITE);
    ended = true;
    await run(picker, bridge, office, cacheFor);
    await idle();
    release();
    await listing;
    const info = { revision: { id: 'r1', fileSha256: 'sha1' }, user } as never;
    const target = { projectId: 'p1', documentId: 'd1', revisionId: 'r1' };
    await keepRevision(scope, target, info, new Uint8Array([1, 2, 3]).buffer);
    await idle();

    assert.equal(other.getSnapshot().phase, 'signed-out');
    // Open documents hear of it, and lock with their unsent changes.
    assert.equal(heard.at(-1), null);
    assert.deepEqual(await what(), [false, true, true]);
    assert.equal(await cacheFor(OFFICE).loadRevision('ada', target), null);
  });
}

for (const [way, run] of Object.entries(WAYS)) {
  test(`${way}, on a server this window is not on, is counted as a sign-out on purpose of that server alone`, async () => {
    const { workspace, bridge } = await windowOn(OFFICE);
    const { cacheFor } = await kept();
    const before = [signOutCount(OFFICE), signOutCount(SITE)];
    await run(workspace, bridge, site, cacheFor);
    assert.deepEqual([signOutCount(OFFICE), signOutCount(SITE)], [before[0], before[1]! + 1]);
  });
}
