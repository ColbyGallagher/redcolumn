import assert from 'node:assert/strict';
import test from 'node:test';
import { ServerWorkspace } from '../review/serverWorkspace.ts';
import { createDesktopServerFetch, createDesktopSocket, loadDesktopServerConfig, resolveDesktopAppConfig } from './desktopServer.ts';
import { serverAddress, type ServerAddress } from './serverAddress.ts';
import type { DesktopServersBridge } from '../desktop/host.ts';

const OLD = 'https://office-pc:47321';
const NEW = 'https://192.168.20.5:47321';
const user = { id: 'u1', email: 'alex@example.test', name: 'Alex', role: 'user' as const, isAdmin: false };
const token = async () => ({ accessToken: 'access', expiresAt: Date.now() + 60_000, user });
let hosts = 0;

/** A hosted server of its own for each test, which `locate` finds at NEW. */
function movable(locate: () => Promise<{ origin: string } | null> = async () => ({ origin: NEW })) {
  return serverAddress(OLD, `${++hosts}`.padStart(43, 'h'), { locate });
}

/** Answers at `up` only, as a network does: no answer is a TypeError. */
function network(up: string, seen: string[] = []) {
  return async (input: string | URL | Request, init?: RequestInit) => {
    seen.push(`${init?.method ?? 'GET'} ${String(input)}`);
    if (!String(input).startsWith(up)) throw new TypeError('Failed to fetch');
    return new Response('{}', { status: 200 });
  };
}

test('an ordinary server is kept under its origin and never looked for', async () => {
  let asked = 0;
  const server = serverAddress(OLD, null, { locate: async () => (asked++, null) });
  assert.equal(server.storageKey, OLD);
  assert.equal(server.relocate, undefined);
  const failure = new Error('ipc');
  const send = createDesktopServerFetch(server, async () => Promise.reject(failure), network(NEW));
  await assert.rejects(send('/api/sessions'), (err) => err === failure);
  assert.equal(asked, 0);
});

test('a hosted server keeps its key when it moves, and is one object wherever it is used', async () => {
  const server = movable();
  assert.match(server.storageKey, /^host:/);
  await server.relocate!();
  assert.equal(server.origin, NEW);
  const again = serverAddress(NEW, server.storageKey.slice(5), { locate: async () => null });
  assert.equal(again, server);
  // Nothing found, or the question failing, leaves the address as it was.
  for (const locate of [async () => null, async () => Promise.reject(new Error('gone'))]) {
    const other = movable(locate);
    await other.relocate!();
    assert.equal(other.origin, OLD);
  }
});

test('a read is sent again where the server now is; a change is left for its caller to send', async () => {
  const seen: string[] = [];
  const reading = createDesktopServerFetch(movable(), token, network(NEW, seen));
  assert.equal((await reading('/api/sessions')).status, 200);
  assert.deepEqual(seen, [`GET ${OLD}/api/sessions`, `GET ${NEW}/api/sessions`]);

  seen.length = 0;
  const writing = createDesktopServerFetch(movable(), token, network(NEW, seen));
  await assert.rejects(writing('/api/projects', { method: 'POST' }), TypeError);
  assert.deepEqual(seen, [`POST ${OLD}/api/projects`]);
  assert.equal((await writing('/api/projects', { method: 'POST' })).status, 200);
});

test('a token the main process could not get is no answer, not a signed-out one', async () => {
  const seen: string[] = [];
  const send = createDesktopServerFetch(
    movable(async () => null),
    async () => Promise.reject(new Error('The server cannot be reached.')),
    network(OLD, seen),
  );
  await assert.rejects(send('/auth/me'), TypeError);
  assert.deepEqual(seen, []);
});

test('a socket that gets no answer or loses its connection says so', async () => {
  let told = 0;
  const closed: number[] = [];
  const refused = createDesktopSocket('wss://office-pc:47321/ws', async () => Promise.reject(new Error('unreachable')), undefined, () => told++);
  refused.onclose = (ev) => closed.push(ev.code);
  await new Promise((done) => setImmediate(done));
  assert.deepEqual([told, closed], [1, [1006]]);

  const sockets: { onclose: ((ev: { code: number }) => void) | null }[] = [];
  class Socket {
    onopen = null;
    onmessage = null;
    onerror = null;
    onclose: ((ev: { code: number }) => void) | null = null;
    constructor() {
      sockets.push(this);
    }
    send() {}
    close() {}
  }
  for (const code of [4000, 1006]) {
    createDesktopSocket('wss://office-pc:47321/ws', token, Socket, () => told++);
    await new Promise((done) => setImmediate(done));
    sockets.at(-1)!.onclose!({ code });
  }
  assert.equal(told, 2);
});

test('the server config carries the storage key, reachable or not', async () => {
  const down = async () => Promise.reject(new TypeError('down'));
  const id = 'k'.repeat(43);
  const state = { selectedOrigin: OLD, servers: [{ origin: OLD, hostId: id, preset: false, signedIn: true, user }] };
  const config = await resolveDesktopAppConfig({ list: async () => state } as unknown as DesktopServersBridge, down);
  assert.equal(config.mode === 'server' && config.storageKey, `host:${id}`);
  assert.equal((await loadDesktopServerConfig(OLD, down)).storageKey, undefined);
});

test('the same server at a new address is not a switch; another server is', () => {
  const workspace = new ServerWorkspace(async () => new Promise<Response>(() => {}));
  const at = (origin: string, storageKey: string): { server: ServerAddress } => ({ server: { origin, storageKey } });
  workspace.configureDesktopServer(at(OLD, 'host:a'));
  workspace.signedIn(user);
  workspace.configureDesktopServer(at(NEW, 'host:a'));
  assert.deepEqual([workspace.storageKey, workspace.userId], ['host:a', 'u1']);
  workspace.configureDesktopServer(at(NEW, 'host:b'));
  assert.deepEqual([workspace.storageKey, workspace.userId], ['host:b', null]);
});
