import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openOwnServer, takeHostNext, type OwnServerApp } from './ownServer.ts';

const SERVER = `host:${'h'.repeat(43)}`;

function world(needsReload: boolean, reloads = true) {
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
      select: async (name: string) => (calls.push(`select ${name}`), state),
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

test('a server that is no longer listed, and a kept value that is not one, go nowhere', async () => {
  const w = world(false);
  assert.equal(await openOwnServer(w.app, `host:${'x'.repeat(43)}`, 'invite', w.storage), 'gone');
  for (const bad of ['', 'x', '{"server":1,"next":"invite"}', '{"server":"host:a","next":"delete"}']) {
    w.storage.setItem('rc.hostNext', bad);
    assert.equal(takeHostNext(w.storage), null, bad);
  }
});
