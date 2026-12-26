import assert from 'node:assert/strict';
import test from 'node:test';
import { WS_SESSION_ENDED, type WebSocketLike } from '@nb/sync';
import {
  createDesktopServerFetch,
  createDesktopSocket,
  desktopSocketUrl,
  loadDesktopServerConfig,
  WS_DESKTOP_SUBPROTOCOL,
} from './desktopServer.ts';

test('desktopSocketUrl maps http/https origins to ws/wss /ws', () => {
  assert.equal(desktopSocketUrl('https://review.example.com'), 'wss://review.example.com/ws');
  assert.equal(desktopSocketUrl('http://127.0.0.1:3000'), 'ws://127.0.0.1:3000/ws');
});

test('createDesktopServerFetch rewrites relative paths, omits cookies, attaches Bearer token, and refreshes once on 401', async () => {
  const calls: { url: string; auth: string | null; credentials: RequestCredentials | undefined }[] = [];
  let tokenVersion = 0;

  const mockFetch = async (input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    calls.push({
      url: String(input),
      auth: headers.get('authorization'),
      credentials: init?.credentials,
    });
    if (headers.get('authorization') === 'Bearer tok-1') {
      return new Response(JSON.stringify({ error: 'unauthenticated' }), { status: 401 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  const getAccessToken = async (forceRefresh?: boolean) => {
    if (forceRefresh) tokenVersion += 1;
    return {
      accessToken: tokenVersion === 0 ? 'tok-1' : 'tok-2',
      expiresAt: Date.now() + 900_000,
      user: { id: 'u1', email: 'alex@example.test', name: 'Alex', role: 'user' as const, isAdmin: false },
    };
  };

  const desktopFetch = createDesktopServerFetch('https://review.example.com', getAccessToken, mockFetch);
  const res = await desktopFetch('/api/sessions', { method: 'GET' });
  assert.equal(res.status, 200);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], {
    url: 'https://review.example.com/api/sessions',
    auth: 'Bearer tok-1',
    credentials: 'omit',
  });
  assert.deepEqual(calls[1], {
    url: 'https://review.example.com/api/sessions',
    auth: 'Bearer tok-2',
    credentials: 'omit',
  });
});

test('createDesktopSocket authenticates via Sec-WebSocket-Protocol and closes with 4401 when signed out', async () => {
  const opened: { url: string; protocols: string | string[] | undefined }[] = [];
  class FakeSocket implements WebSocketLike {
    onopen: ((event: unknown) => void) | null = null;
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onclose: ((event: { code: number }) => void) | null = null;
    onerror: ((event: unknown) => void) | null = null;
    constructor(url: string, protocols?: string | string[]) {
      opened.push({ url, protocols });
    }
    send() {}
    close() {}
  }

  createDesktopSocket(
    'wss://review.example.com/ws',
    async () => ({
      accessToken: 'tok-ws',
      expiresAt: Date.now() + 900_000,
      user: { id: 'u1', email: 'alex@example.test', name: 'Alex', role: 'user', isAdmin: false },
    }),
    FakeSocket,
  );
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(opened, [
    { url: 'wss://review.example.com/ws', protocols: [WS_DESKTOP_SUBPROTOCOL, 'redcolumn-bearer.tok-ws'] },
  ]);

  let closedCode: number | null = null;
  const signedOutSock = createDesktopSocket('wss://review.example.com/ws', async () => null, FakeSocket);
  signedOutSock.onclose = (ev) => {
    closedCode = ev.code;
  };
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(closedCode, WS_SESSION_ENDED);
});

test('loadDesktopServerConfig reads remote /config.json and falls back gracefully when offline', async () => {
  const online = await loadDesktopServerConfig('https://review.example.com', async () =>
    new Response(
      JSON.stringify({ mode: 'server', origin: 'https://review.example.com', version: '1.2.3', auth: { local: true } }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ),
  );
  assert.deepEqual(online, {
    mode: 'server',
    origin: 'https://review.example.com',
    version: '1.2.3',
    auth: { local: true },
  });

  const offline = await loadDesktopServerConfig('https://review.example.com', async () => {
    throw new TypeError('offline');
  });
  assert.deepEqual(offline, {
    mode: 'server',
    origin: 'https://review.example.com',
    version: '',
    auth: { local: true },
  });
});

test('a hosted server\'s name and addresses are taken only when they are about the key held', async () => {
  const id = 'A'.repeat(43);
  const answering = (claimed: string) => async () =>
    new Response(
      JSON.stringify({ mode: 'server', version: '1', auth: { local: true }, host: { id: claimed, name: 'Studio PC', addresses: ['studio-pc:47321'] } }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  const hosted = (storageKey: string) => ({ storageKey, origin: 'https://studio-pc:47321', relocate: async () => undefined });
  const mine = await loadDesktopServerConfig(hosted(`host:${id}`), answering(id));
  assert.equal(mine.name, 'Studio PC');
  assert.deepEqual(mine.host?.addresses, ['studio-pc:47321']);
  const other = await loadDesktopServerConfig(hosted(`host:${id}`), answering('B'.repeat(43)));
  assert.equal(other.name, undefined);
  assert.equal(other.host, undefined);
  // An ordinary server cannot give itself another name.
  assert.equal((await loadDesktopServerConfig('https://review.example.com', answering(id))).name, undefined);
});

test('a token that could not be got is no answer from the server, never a 401', async () => {
  const signedIn = { accessToken: 'tok-1', expiresAt: 0, user: { id: 'u1', email: 'alex@example.test', name: 'Alex', role: 'user' as const, isAdmin: false } };
  const noAnswer = async (): Promise<never> => {
    throw new Error("Error invoking remote method 'servers:access-token'");
  };
  const refused = async () => new Response(JSON.stringify({ error: 'unauthenticated' }), { status: 401 });

  // For a request, and for the one more try after a 401.
  await assert.rejects(createDesktopServerFetch('https://review.example.com', noAnswer, refused)('/auth/me'), TypeError);
  const later = async (forceRefresh?: boolean) => (forceRefresh ? noAnswer() : signedIn);
  await assert.rejects(createDesktopServerFetch('https://review.example.com', later, refused)('/auth/me'), TypeError);
});

test('createDesktopServerFetch sends the token nowhere but to a path on its server', async () => {
  const asked: string[] = [];
  const desktopFetch = createDesktopServerFetch(
    'https://review.example.com',
    async () => ({ accessToken: 'tok' }) as never,
    async (input) => {
      asked.push(String(input));
      return new Response('{}');
    },
  );
  for (const input of ['https://elsewhere.example.test/api/sessions', '//elsewhere.example.test/x', '/\\elsewhere.example.test/x', 'api/sessions', '']) {
    await assert.rejects(desktopFetch(input), /path/, JSON.stringify(input));
  }
  assert.deepEqual(asked, []);
  await desktopFetch('/api/sessions');
  assert.deepEqual(asked, ['https://review.example.com/api/sessions']);
});
