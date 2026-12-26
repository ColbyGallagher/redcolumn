import assert from 'node:assert/strict';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer, type AddressInfo, type Server, type Socket } from 'node:net';
import test, { type TestContext } from 'node:test';
import type { OfflineCache } from '../review/offlineCache.ts';
import { ServerWorkspace } from '../review/serverWorkspace.ts';
import { createDesktopServerFetch, createDesktopSocket, desktopServerConnection, loadDesktopServerConfig } from './desktopServer.ts';
import { serverAddress, type ServerAddress } from './serverAddress.ts';
import type { DesktopServersBridge, DesktopServersState } from '../desktop/host.ts';

const OLD = 'https://office-pc:47321';
const NEW = 'https://192.168.20.5:47321';
const user = { id: 'u1', email: 'alex@example.test', name: 'Alex', role: 'user' as const, isAdmin: false };
const token = async () => ({ accessToken: 'access', expiresAt: Date.now() + 60_000, user });
let hosts = 0;

const newHostId = () => `${++hosts}`.padStart(43, 'h');

/** The main process knowing one hosted server, listed wherever `locate` last found it. */
function mainProcess(hostId: string, at: string, locate: () => Promise<{ origin: string } | null>) {
  let origin = at;
  return {
    locate: async () => {
      const found = await locate();
      if (found) origin = found.origin;
      return found;
    },
    list: async () => ({ servers: [{ origin, hostId, preset: false, signedIn: true, user }] }) as unknown as DesktopServersState,
  };
}

/** A hosted server of its own for each test, which `locate` finds at NEW. */
function movable(locate: () => Promise<{ origin: string } | null> = async () => ({ origin: NEW })) {
  const hostId = newHostId();
  return serverAddress(OLD, hostId, mainProcess(hostId, OLD, locate));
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
  const server = serverAddress(OLD, null, { locate: async () => (asked++, null), list: async () => (asked++, {} as DesktopServersState) });
  assert.equal(server.storageKey, OLD);
  assert.equal(server.relocate, undefined);
  const failure = new Error('ipc');
  const send = createDesktopServerFetch(server, async () => Promise.reject(failure), network(NEW));
  // As any request with no answer: a TypeError, which is never taken for a sign-out.
  await assert.rejects(send('/api/sessions'), (err) => err instanceof TypeError && err.cause === failure);
  assert.equal(asked, 0);
});

test('a hosted server keeps its key when it moves, and is one object wherever it is used', async () => {
  const server = movable();
  assert.match(server.storageKey, /^host:/);
  await server.relocate!();
  assert.equal(server.origin, NEW);
  const again = serverAddress(NEW, server.storageKey.slice(5), mainProcess(server.storageKey.slice(5), NEW, async () => null));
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

test('a server found again at another address is kept at the one the app now lists', () => {
  const hostId = newHostId();
  const bridge = mainProcess(hostId, OLD, async () => null);
  const server = serverAddress(OLD, hostId, bridge);
  assert.equal(serverAddress(NEW, hostId, bridge), server);
  assert.equal(server.origin, NEW);
});

test('a request its caller gave up on is not looked for', async () => {
  let asked = 0;
  const server = movable(async () => (asked++, { origin: NEW }));
  const caller = new AbortController();
  caller.abort();
  const failure = new TypeError('aborted');
  const send = createDesktopServerFetch(server, token, async () => Promise.reject(failure));
  await assert.rejects(send('/api/sessions', { signal: caller.signal }), (err) => err === failure);
  assert.equal(asked, 0);
});

/*
 * A window opened while A was at OLD. A has since moved to NEW and B, another computer, has OLD.
 * The fake main process answers a bare address for whoever has it now, so that naming A by its
 * address would get B's answer.
 */
function replaced(options: { listed?: boolean; signedIn?: boolean } = {}) {
  const { listed = true, signedIn = true } = options;
  const [a, b] = [newHostId(), newHostId()];
  const [keyA, keyB] = [`host:${a}`, `host:${b}`];
  const named: string[] = [];
  const bridge = {
    list: async () => ({ servers: [...(listed ? [{ origin: NEW, hostId: a }] : []), { origin: OLD, hostId: b }] }) as unknown as DesktopServersState,
    accessToken: async (name: string, forced?: boolean) => {
      named.push(`token ${name === keyA ? 'A' : name}`);
      const whose = name === keyA ? (listed && signedIn ? 'A' : null) : name === keyB || name === OLD ? 'B' : null;
      return whose ? { accessToken: forced ? `${whose}2` : whose, expiresAt: Date.now() + 60_000, user } : null;
    },
    signOut: async (name: string) => void named.push(`signOut ${name === keyA ? 'A' : name}`),
    locate: async (name: string) => {
      named.push(`locate ${name === keyA ? 'A' : name}`);
      return name === keyA ? { origin: NEW } : null;
    },
  };
  // What the window was given when A was at OLD.
  const server = serverAddress(OLD, a, bridge);
  return { server, bridge, named };
}

/** Records each request with the token it carries. */
function recording(seen: string[], answer: (url: string) => Response = () => new Response('{}')) {
  return async (input: string | URL | Request, init?: RequestInit) => {
    seen.push([String(input), new Headers(init?.headers).get('authorization')].filter(Boolean).join(' '));
    return answer(String(input));
  };
}

function sockets() {
  const made: string[] = [];
  class Fake {
    onopen = null;
    onmessage = null;
    onerror = null;
    onclose = null;
    constructor(url: string, protocols?: string | string[]) {
      made.push(`${url} ${[protocols ?? []].flat()[1]}`);
    }
    send() {}
    close() {}
  }
  return { made, Fake };
}

const settled = () => new Promise((done) => setTimeout(done, 10));

test('requests, sockets and sign-out of a server that moved never reach the one at its old address', async () => {
  const { server, bridge, named } = replaced();
  const seen: string[] = [];
  let first = true;
  const connection = desktopServerConnection(server, bridge, recording(seen, () => new Response('{}', { status: first ? ((first = false), 401) : 200 })));
  // The socket first, while the window still has the old address.
  const { made, Fake } = sockets();
  connection.socket(Fake);
  await settled();
  await connection.fetchImpl('/api/sessions');
  await connection.signOut();
  await server.relocate!();
  assert.deepEqual(seen, [`${NEW}/api/sessions Bearer A`, `${NEW}/api/sessions Bearer A2`]);
  assert.deepEqual(made, [`${NEW.replace('https', 'wss')}/ws redcolumn-bearer.A`]);
  assert.deepEqual(named, ['token A', 'token A', 'token A', 'signOut A', 'locate A']);
});

test('a signed-out window of a server that moved sends nothing to its old address', async () => {
  const { server, bridge } = replaced({ signedIn: false });
  const seen: string[] = [];
  await desktopServerConnection(server, bridge, recording(seen)).fetchImpl('/api/invites/abc/accept', { method: 'POST' });
  assert.deepEqual(seen, [`${NEW}/api/invites/abc/accept`]);
});

test('nothing is sent for a server that is no longer listed', async () => {
  const { server, bridge } = replaced({ listed: false });
  const seen: string[] = [];
  const connection = desktopServerConnection(server, bridge, recording(seen));
  await assert.rejects(connection.fetchImpl('/api/sessions'), TypeError);
  const { made, Fake } = sockets();
  const closed: number[] = [];
  connection.socket(Fake).onclose = (ev) => closed.push(ev.code);
  await settled();
  assert.deepEqual([seen, made, closed], [[], [], [1006]]);
});

test('another computer at the old address cannot drop the offline copy of a server that moved', async () => {
  const { server, bridge } = replaced();
  const dropped: unknown[] = [];
  const cache = new Proxy({}, { get: (_, name) => async (of: unknown) => (name === 'forget' ? void dropped.push(of) : null) }) as OfflineCache;
  const seen: string[] = [];
  // The one at the old address refuses everyone.
  const answer = (url: string) =>
    url.startsWith(OLD)
      ? new Response('{}', { status: 401 })
      : new Response(JSON.stringify(url.endsWith('/auth/me') ? { user } : { sessions: [], projects: [] }));
  const workspace = new ServerWorkspace(undefined, undefined, null, null, cache);
  workspace.configureDesktopServer(desktopServerConnection(server, bridge, recording(seen, answer)));
  workspace.signedIn(user);
  await workspace.check();
  await settled();
  assert.deepEqual([workspace.userId, dropped], [user.id, []]);
  assert.ok(seen.every((request) => request.startsWith(NEW)), seen.join());
});

/** Listens on a port of 127.0.0.1 until the test ends. */
async function listening(t: TestContext, server: Server): Promise<string> {
  const open = new Set<Socket>();
  server.on('connection', (socket: Socket) => open.add(socket));
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => {
    for (const socket of open) socket.destroy();
    server.close();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

test('the config of a server that left an address which never answers is read from its new one', { timeout: 10_000 }, async (t) => {
  // Takes the connection and says nothing, unlike a closed port, which refuses at once.
  const silent = await listening(t, createNetServer(() => {}));
  const config = { mode: 'server', version: '9.9.9', auth: { local: false } };
  const live = await listening(t, createHttpServer((_, res) => void res.end(JSON.stringify(config))));
  const hostId = newHostId();
  const server = serverAddress(silent, hostId, mainProcess(hostId, silent, async () => ({ origin: live })));
  assert.deepEqual(await loadDesktopServerConfig(server, fetch, 200), { ...config, origin: live });
});

test('a server found nowhere keeps server mode at the address last known', { timeout: 10_000 }, async (t) => {
  const silent = await listening(t, createNetServer(() => {}));
  const hostId = newHostId();
  const server = serverAddress(silent, hostId, mainProcess(hostId, silent, async () => null));
  assert.deepEqual(await loadDesktopServerConfig(server, fetch, 200), { mode: 'server', origin: silent, version: '', auth: { local: true } });
});
