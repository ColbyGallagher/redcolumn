import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { changeServer, showOnceSignedIn, type SwitchDeps } from './switchServer.ts';
import { OVERVIEW, type ServerView } from './serverViews.ts';

function setup(busy: boolean, answer: boolean) {
  const calls: string[] = [];
  const deps: SwitchDeps = {
    current: () => 'host:aaaa',
    busy: () => busy,
    ask: (question) => (calls.push(`asked ${question}`), answer),
    select: async (key) => void calls.push(`select ${key}`),
  };
  return { deps, calls };
}

test('changing server selects it, and the one already shown is left alone', async () => {
  const { deps, calls } = setup(false, false);
  assert.equal(await changeServer('host:bbbb', 'Site laptop', deps), true);
  assert.equal(await changeServer('host:aaaa', 'Studio PC', deps), true);
  assert.deepEqual(calls, ['select host:bbbb']);
});

test('an upload under way is asked about first, and nothing changes on no', async () => {
  const { deps, calls } = setup(true, false);
  assert.equal(await changeServer('host:bbbb', 'Site laptop', deps), false);
  assert.equal(calls.length, 1);
  assert.match(calls[0]!, /^asked .*upload.*Site laptop/);
});

function fakeWorkspace() {
  const listeners = new Set<() => void>();
  const shown: ServerView[] = [];
  const at = { storageKey: 'host:aaaa', userId: null as string | null, list: null as object | null };
  return {
    at,
    shown,
    listeners,
    workspace: {
      get storageKey() {
        return at.storageKey;
      },
      get userId() {
        return at.userId;
      },
      getSnapshot: () => ({ list: at.list }),
      subscribe: (listener: () => void) => (listeners.add(listener), () => void listeners.delete(listener)),
      showView: (view: ServerView) => void shown.push(view),
    },
    tell: () => [...listeners].forEach((l) => l()),
  };
}

test('a view asked for on another server is shown once signed in there and its list is in', () => {
  const { at, shown, listeners, workspace, tell } = fakeWorkspace();
  at.storageKey = 'host:bbbb';
  showOnceSignedIn(workspace, 'host:bbbb', OVERVIEW);
  at.userId = 'u1';
  tell();
  assert.deepEqual(shown, []);
  at.list = {};
  tell();
  tell();
  assert.deepEqual(shown, [OVERVIEW]);
  assert.equal(listeners.size, 0);
});

test('it is given up when the server changes again', () => {
  const { at, shown, listeners, workspace, tell } = fakeWorkspace();
  at.storageKey = 'host:bbbb';
  showOnceSignedIn(workspace, 'host:bbbb', OVERVIEW);
  at.storageKey = 'host:cccc';
  at.userId = 'u1';
  at.list = {};
  tell();
  assert.deepEqual(shown, []);
  assert.equal(listeners.size, 0);
});

test('disconnecting while an upload is under way is asked about first', async () => {
  const no = setup(true, false);
  assert.equal(await changeServer(null, '', no.deps), false);
  assert.equal(no.calls.length, 1);
  assert.match(no.calls[0]!, /^asked .*upload.*disconnect/i);
  const yes = setup(true, true);
  assert.equal(await changeServer(null, '', yes.deps), true);
  assert.equal(yes.calls.at(-1), 'select null');
});

test('what comes before signing in is not begun where the person says no to leaving', async () => {
  const first = (calls: string[]) => async () => void calls.push('sign in');
  const no = setup(true, false);
  assert.equal(await changeServer('host:bbbb', 'Site laptop', no.deps, first(no.calls)), false);
  assert.equal(no.calls.length, 1);
  // The server already shown is selected again after signing in, with nothing to ask.
  const here = setup(true, false);
  assert.equal(await changeServer('host:aaaa', 'Studio PC', here.deps, first(here.calls)), true);
  assert.deepEqual(here.calls, ['sign in', 'select host:aaaa']);
});

test('no screen selects a server past that question', () => {
  const src = new URL('..', import.meta.url);
  const selecting = readdirSync(src, { recursive: true, encoding: 'utf8' })
    .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
    .filter((file) => /\b(bridge|servers)[!?]?\.select\(/.test(readFileSync(new URL(file.replaceAll('\\', '/'), src), 'utf8')))
    .map((file) => file.replaceAll('\\', '/'))
    .sort();
  // ownServer.ts asks the same question before it selects.
  assert.deepEqual(selecting, ['hosting/ownServer.ts', 'review/switchServer.ts']);
});

test('an export under way is asked about in its own words', async () => {
  const asked: string[] = [];
  const deps: SwitchDeps = { current: () => 'host:aaaa', busy: () => 'export', ask: (q) => (asked.push(q), false), select: async () => {} };
  assert.equal(await changeServer('host:bbbb', 'Site laptop', deps), false);
  assert.equal(await changeServer(null, '', deps), false);
  assert.match(asked[0]!, /^An export .*Site laptop/);
  assert.match(asked[1]!, /^An export .*disconnecting/);
});
