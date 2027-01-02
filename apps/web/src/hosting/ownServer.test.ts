import assert from 'node:assert/strict';
import { test } from 'node:test';
import { onDesktopServerChanged } from '../connect/desktopServer.ts';
import { answerTrayInvite, openOwnServer, reconnectWhenOwnServerIsBack, takeHostNext, type OwnServerApp, type OwnWorkspace, forgetServer } from './ownServer.ts';

const SERVER = `host:${'h'.repeat(43)}`;

function world(needsReload: boolean, reloads = true, before: string | null = null) {
  const calls: string[] = [];
  const held = new Map<string, string>();
  const storage = {
    getItem: (key: string) => held.get(key) ?? null,
    setItem: (key: string, value: string) => void held.set(key, value),
    removeItem: (key: string) => void held.delete(key),
  };
  const state = {
    selectedOrigin: 'https://127.0.0.1:47321',
    servers: [{ origin: 'https://127.0.0.1:47321', hostId: 'h'.repeat(43), needsReload }],
  };
  const app = {
    servers: {
      list: async () => ({ ...state, selectedOrigin: before }),
      select: async (name: string | null) => (calls.push(`select ${name}`), state),
      reload: async () => void calls.push('reload'),
    },
    join: { reload: async () => (calls.push('join.reload'), reloads) },
  } as unknown as OwnServerApp;
  return { calls, storage, app };
}

test('a server this window may already reach is chosen and shown at once', async () => {
  const w = world(false);
  assert.equal(await openOwnServer(w.app, SERVER, 'create-project', w.storage), 'ready');
  assert.deepEqual(w.calls, [`select ${SERVER}`]);
  assert.equal(takeHostNext(w.storage), null);
});

test('a new one needs the page loaded again, and where to go is kept across it, once', async () => {
  const w = world(true);
  assert.equal(await openOwnServer(w.app, SERVER, 'invite', w.storage), 'reloading');
  assert.deepEqual(w.calls, [`select ${SERVER}`, 'join.reload']);
  assert.deepEqual(takeHostNext(w.storage), { server: SERVER, next: 'invite' });
  assert.equal(takeHostNext(w.storage), null);
});

test('unsaved work holds the reload back, and nothing is left to happen later', async () => {
  const w = world(true, false);
  assert.equal(await openOwnServer(w.app, SERVER, 'invite', w.storage), 'unsaved');
  assert.equal(takeHostNext(w.storage), null);
  assert.ok(!w.calls.includes('reload'));
});

test('unsaved work also puts the server chosen before back', async () => {
  for (const [before, name] of [[null, 'null'], ['https://reviews.example.test', 'https://reviews.example.test']] as const) {
    const w = world(true, false, before);
    await openOwnServer(w.app, SERVER, 'invite', w.storage);
    assert.deepEqual(w.calls, [`select ${SERVER}`, 'join.reload', `select ${name}`]);
  }
});

test('the app shell is told of a server it can show at once', async () => {
  const w = world(false);
  const told: unknown[] = [];
  const off = onDesktopServerChanged((state) => void told.push(state.selectedOrigin));
  await openOwnServer(w.app, SERVER, 'invite', w.storage);
  off();
  assert.deepEqual(told, ['https://127.0.0.1:47321']);
});

test('a page on its own server, without it, asks again once this app is signed in', () => {
  const asked: string[] = [];
  const page = (over: Partial<ReturnType<OwnWorkspace['getSnapshot']>> = {}, storageKey = SERVER): OwnWorkspace => ({
    storageKey,
    getSnapshot: () => ({ phase: 'signed-in', offline: { since: 1 }, needsServer: false, ...over }),
    reconnect: async () => void asked.push('reconnect'),
  });
  const connected = { ownHost: 'connected', server: SERVER } as const;
  const watch = (workspace: OwnWorkspace) => reconnectWhenOwnServerIsBack(workspace);
  const offline = watch(page());
  offline({ ownHost: 'connecting', server: SERVER });
  assert.equal(asked.length, 0);
  offline(connected);
  offline(connected);
  assert.equal(asked.length, 1, 'once, as it becomes connected');
  watch(page({ offline: null, phase: 'unreachable' }))(connected);
  assert.equal(asked.length, 2);
  watch(page({ offline: null }))(connected);
  watch(page({}, 'host:another'))(connected);
  assert.equal(asked.length, 2);
});

test('a server removed from the list is not chosen', async () => {
  const w = world(false);
  assert.equal(await openOwnServer(w.app, `host:${'x'.repeat(43)}`, 'invite', w.storage), 'gone');
  assert.deepEqual(w.calls, []);
});

test('a server that is no longer listed, and a kept value that is not one, go nowhere', async () => {
  const w = world(false);
  assert.equal(await openOwnServer(w.app, `host:${'x'.repeat(43)}`, 'invite', w.storage), 'gone');
  for (const bad of ['', 'x', '{"server":1,"next":"invite"}', '{"server":"host:a","next":"delete"}']) {
    w.storage.setItem('rc.hostNext', bad);
    assert.equal(takeHostNext(w.storage), null, bad);
  }
});

test('Invite people from the notification area goes to the server, or says in the hosting window why not', async () => {
  for (const [needsReload, asked, server, expected] of [
    [false, 'invite', SERVER, [`show ${SERVER}`]],
    [true, 'invite', SERVER, []],
    [false, 'invite', undefined, ['explain']],
    [false, null, SERVER, []],
  ] as const) {
    const w = world(needsReload);
    const seen: string[] = [];
    await answerTrayInvite({
      bridge: { takeRequest: async () => asked, state: async () => ({ phase: 'running', server }) },
      app: w.app,
      storage: w.storage,
      show: (s) => seen.push(`show ${s}`),
      explain: () => seen.push('explain'),
    });
    assert.deepEqual(seen, [...expected]);
  }
});

test('removing hosting takes its own server off the list, signing out and dropping what was kept of it', async () => {
  const calls: string[] = [];
  const entry = { hostId: 'h1', origin: 'https://127.0.0.1:47321', user: { id: 'u1' } };
  const servers = {
    list: async () => ({ servers: [entry] }) as never,
    remove: async (server: string) => (calls.push(`remove ${server}`), { servers: [], selectedOrigin: null }) as never,
  };
  const workspace = {
    remoteServer: null,
    signOut: async () => void calls.push('signOut'),
    tellSignedOut: (server: string) => void calls.push(`tell ${server}`),
  };
  const cache = { whoWasSignedIn: async () => null, forget: async (id: string) => void calls.push(`forget ${id}`) };
  await forgetServer('host:h1', servers, workspace, () => cache as never);
  // Dropped before and after, as for any removal.
  assert.deepEqual(calls, ['forget u1', 'remove host:h1', 'tell host:h1', 'forget u1']);
  calls.length = 0;
  await forgetServer('host:other', servers, workspace, () => cache as never);
  assert.deepEqual(calls, []);
});

test('where the person will not leave the server shown, its own is not chosen', async () => {
  const w = world(false);
  const asked: string[] = [];
  const app = { ...w.app, mayLeave: (key: string) => (asked.push(key), false) };
  assert.equal(await openOwnServer(app, SERVER, 'invite', w.storage), 'kept');
  assert.deepEqual(asked, [SERVER]);
  assert.deepEqual(w.calls, []);
});
