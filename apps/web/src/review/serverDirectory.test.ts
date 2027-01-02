import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ServerClientError, type ServerSessionsResponse } from '../connect/client.ts';
import type { DesktopHostState, DesktopServerInfo, DesktopServersState } from '../desktop/host.ts';
import { ServerDirectory, type DirectoryDeps } from './serverDirectory.ts';

const user = { id: 'u1', email: 'alex@example.test', name: 'Alex Doe', role: 'user' as const, isAdmin: false };
const server = (n: number, more: Partial<DesktopServerInfo> = {}): DesktopServerInfo => ({
  origin: `https://s${n}.example.test`,
  hostId: null,
  name: null,
  preset: false,
  signedIn: true,
  user,
  needsReload: false,
  ...more,
});
const list = (name: string): ServerSessionsResponse => ({
  projects: [{ id: name, name, number: null, description: null, role: 'viewer', createdAt: '2026-01-01T00:00:00Z', admins: [] }],
  sessions: [],
});

function setup(servers: DesktopServerInfo[], more: Partial<DirectoryDeps> = {}) {
  const state: DesktopServersState = { servers, selectedOrigin: servers[0]?.origin ?? null, managed: { allowedServers: null, presetServers: [], canAdd: true } };
  const asked: string[] = [];
  const directory = new ServerDirectory({
    list: async () => state,
    host: null,
    read: async (s) => {
      asked.push(s.origin);
      return list(`on ${s.origin}`);
    },
    kept: async () => null,
    timeoutMs: 1000,
    ...more,
  });
  return { directory, asked, state };
}

test('the other servers signed in to are asked for their projects; the selected one is left to the workspace', async () => {
  const { directory, asked } = setup([server(1), server(2), server(3, { signedIn: false, user: null }), server(4, { needsReload: true })]);
  await directory.refresh();
  assert.deepEqual(asked, ['https://s2.example.test']);
  const { reads, servers, selected, listed } = directory.getSnapshot();
  assert.equal(listed, true);
  assert.equal(selected, 'https://s1.example.test');
  assert.equal(servers.length, 4);
  assert.deepEqual(reads['https://s2.example.test'], { status: 'ok', list: list('on https://s2.example.test') });
});

test('no more than three servers are asked at once', async () => {
  let open = 0;
  let most = 0;
  const { directory } = setup([1, 2, 3, 4, 5, 6, 7].map((n) => server(n)), {
    read: async (s) => {
      most = Math.max(most, ++open);
      await new Promise((r) => setTimeout(r, 5));
      open--;
      return list(s.origin);
    },
  });
  await directory.refresh();
  assert.equal(most, 3);
  assert.equal(Object.keys(directory.getSnapshot().reads).length, 6);
});

test('a server that refuses is signed out; one that does not answer in time is away, with the list kept for it', async () => {
  const { directory } = setup([server(1), server(2), server(3)], {
    read: (s) =>
      s.origin.includes('s2') ? Promise.reject(new ServerClientError(401, 'unauthenticated')) : new Promise<ServerSessionsResponse>(() => {}),
    kept: async (key, userId) => (key.includes('s3') && userId === 'u1' ? list('kept') : null),
    timeoutMs: 20,
  });
  await directory.refresh();
  const { reads } = directory.getSnapshot();
  assert.deepEqual(reads['https://s2.example.test'], { status: 'signed-out', list: null });
  assert.deepEqual(reads['https://s3.example.test'], { status: 'unreachable', list: list('kept') });
});

test('the last list read is kept when its server goes away, but not for another person', async () => {
  let away = false;
  const { directory, state } = setup([server(1), server(2)], {
    read: async () => {
      if (away) throw new TypeError('The server cannot be reached');
      return list('seen');
    },
  });
  await directory.refresh();
  away = true;
  await directory.refresh();
  assert.deepEqual(directory.getSnapshot().reads['https://s2.example.test'], { status: 'unreachable', list: list('seen') });
  state.servers = [server(1), server(2, { user: { ...user, id: 'u2' } })];
  await directory.refresh();
  assert.deepEqual(directory.getSnapshot().reads['https://s2.example.test'], { status: 'unreachable', list: null });
});

test('this computer’s own server is known while hosting, and after hosting is stopped', async () => {
  let view = { phase: 'running', server: 'host:aaaa' } as DesktopHostState;
  const host = { state: async () => view, removalInfo: async () => ({ server: 'host:aaaa' }), onChange: () => () => {} };
  const { directory } = setup([server(1)], { host: host as unknown as DirectoryDeps['host'] });
  await directory.refresh();
  assert.deepEqual([directory.getSnapshot().own, directory.getSnapshot().hosting], ['host:aaaa', true]);
  view = { phase: 'stopped' } as DesktopHostState;
  await directory.refresh();
  assert.deepEqual([directory.getSnapshot().own, directory.getSnapshot().hosting], ['host:aaaa', false]);
});

test('after hosting says something, a window already on that server is told when the app is signed in there as somebody else', async () => {
  const second = { ...user, id: 'u2', email: 'sam@example.test' };
  let window: string | null = null;
  let told = 0;
  const { directory, state } = setup([server(1)], {
    shown: () => 'https://s1.example.test',
    windowUser: () => window,
    announce: () => void told++,
  });
  const after = async (signedInAs: typeof user | null, inWindow: string | null, more: Partial<DesktopServerInfo> = {}) => {
    state.servers[0] = server(1, { signedIn: !!signedInAs, user: signedInAs, ...more });
    window = inWindow;
    told = 0;
    await directory.refresh(true);
    return told;
  };
  assert.equal(await after(user, null), 1, 'signed in by the app while the window asked for a sign-in');
  assert.equal(await after(user, 'u1'), 0);
  assert.equal(await after(second, 'u1'), 1, 'as another account');
  assert.equal(await after(null, 'u1'), 1, 'no longer');
  assert.equal(await after(null, null), 0);
  assert.equal(await after(user, null, { needsReload: true }), 0, 'not to be connected to yet');
});
