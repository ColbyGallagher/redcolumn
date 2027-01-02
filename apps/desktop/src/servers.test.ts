import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {
  DesktopServers,
  isServerAllowedByPolicy,
  normalizeServerOrigin,
  type TokenCipher,
} from './servers.ts';
import { makeTempDir, removeTempDir } from './safe.ts';

function fakeCipher(available = true): TokenCipher {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (plain: string) => Buffer.from(Buffer.from(plain, 'utf8').toString('base64'), 'utf8'),
    decryptString: (enc: Buffer) => Buffer.from(enc.toString('utf8'), 'base64').toString('utf8'),
  };
}

test('normalizeServerOrigin accepts https and loopback http, rejects others', () => {
  assert.equal(normalizeServerOrigin('https://review.example.com/'), 'https://review.example.com');
  assert.equal(normalizeServerOrigin('https://review.example.com:8443'), 'https://review.example.com:8443');
  assert.equal(normalizeServerOrigin('http://localhost:3000'), 'http://localhost:3000');
  assert.equal(normalizeServerOrigin('http://127.0.0.1:3000/'), 'http://127.0.0.1:3000');

  assert.throws(() => normalizeServerOrigin('http://review.example.com'));
  assert.throws(() => normalizeServerOrigin('https://review.example.com/subpath'));
  assert.throws(() => normalizeServerOrigin('https://user:pass@review.example.com'));
  assert.throws(() => normalizeServerOrigin('not-a-url'));
});

test('isServerAllowedByPolicy enforces allowedServers list', () => {
  assert.equal(isServerAllowedByPolicy('https://a.example', { allowedServers: null }), true);
  assert.equal(isServerAllowedByPolicy('https://a.example', { allowedServers: ['https://a.example'] }), true);
  assert.equal(isServerAllowedByPolicy('https://b.example', { allowedServers: ['https://a.example'] }), false);
  assert.equal(isServerAllowedByPolicy('https://a.example', { allowedServers: [] }), false);
});

test('DesktopServers persists servers, enforces managed policy, and encrypts refresh tokens via safeStorage', async () => {
  const dir = makeTempDir('rc-servers-');
  try {
    let nowMs = 1_700_000_000_000;
    const openedUrls: string[] = [];
    let refreshCalls = 0;
    const logoutCalls: unknown[] = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (url.endsWith('/api/auth/desktop/token')) {
        assert.equal(body.code, 'code-123');
        assert.ok(typeof body.code_verifier === 'string' && body.code_verifier.length >= 43);
        return new Response(
          JSON.stringify({
            access_token: 'access-1',
            token_type: 'Bearer',
            expires_in: 900,
            refresh_token: 'refresh-secret-1',
            user: { id: 'u1', email: 'alex@example.test', name: 'Alex', role: 'user', isAdmin: false },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/auth/desktop/refresh')) {
        refreshCalls += 1;
        assert.equal(body.refresh_token, 'refresh-secret-1');
        return new Response(
          JSON.stringify({
            access_token: 'access-2',
            token_type: 'Bearer',
            expires_in: 900,
            refresh_token: 'refresh-secret-2',
            user: { id: 'u1', email: 'alex@example.test', name: 'Alex', role: 'user', isAdmin: false },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/auth/desktop/logout')) {
        logoutCalls.push(body);
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('Not found', { status: 404 });
    };

    const servers = new DesktopServers({
      dir,
      policy: {
        presetServers: ['https://preset.example.com'],
        allowedServers: ['https://preset.example.com', 'https://allowed.example.com'],
      },
      cipher: fakeCipher(true),
      openExternal: async (url) => {
        openedUrls.push(url);
      },
      fetchImpl: mockFetch,
      listen: async (_state) => ({
        redirectUri: 'http://127.0.0.1:54321',
        code: Promise.resolve('code-123'),
        close: () => undefined,
      }),
      now: () => nowMs,
      deviceName: 'workstation-1',
    });

    await servers.load();
    assert.deepEqual(servers.allowedOrigins(), ['https://preset.example.com']);

    // Cannot remove preset server; cannot add disallowed server.
    await assert.rejects(() => servers.remove('https://preset.example.com'), /organisation/);
    await assert.rejects(() => servers.add('https://blocked.example.com'), /organisation/);

    // Add and select an allowed server.
    await servers.add('https://allowed.example.com/');
    await servers.select('https://allowed.example.com');
    assert.deepEqual(servers.allowedOrigins(), ['https://preset.example.com', 'https://allowed.example.com']);

    // Sign in via system browser PKCE.
    const signed = await servers.signIn('https://allowed.example.com');
    assert.equal(signed.user.email, 'alex@example.test');
    assert.equal(openedUrls.length, 1);
    const authUrl = new URL(openedUrls[0]!);
    assert.equal(authUrl.origin, 'https://allowed.example.com');
    assert.equal(authUrl.pathname, '/auth/desktop/authorize');
    assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(authUrl.searchParams.get('redirect_uri'), 'http://127.0.0.1:54321');

    // Refresh token is stored encrypted on disk (never plaintext).
    const rawTokens = await fs.readFile(path.join(dir, 'server-tokens.bin'), 'utf8');
    assert.ok(rawTokens.startsWith('enc:'));
    assert.ok(!rawTokens.includes('refresh-secret-1'));

    // Cached access token is returned without refreshing while fresh.
    const tok1 = await servers.getAccessToken('https://allowed.example.com');
    assert.equal(tok1?.accessToken, 'access-1');
    assert.equal(refreshCalls, 0);

    // Advancing clock near expiry triggers refresh; concurrent callers share a single refresh call.
    nowMs += 14.5 * 60 * 1000;
    const [tok2a, tok2b] = await Promise.all([
      servers.getAccessToken('https://allowed.example.com'),
      servers.getAccessToken('https://allowed.example.com'),
    ]);
    assert.equal(refreshCalls, 1);
    assert.equal(tok2a?.accessToken, 'access-2');
    assert.equal(tok2b?.accessToken, 'access-2');

    // Sign out revokes on server and clears local state.
    await servers.signOut('https://allowed.example.com');
    assert.equal(logoutCalls.length, 1);
    assert.deepEqual(logoutCalls[0], { refresh_token: 'refresh-secret-2' });
    assert.equal(await servers.getAccessToken('https://allowed.example.com'), null);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('signOut during an in-flight refresh does not restore rotated tokens', async () => {
  const dir = makeTempDir('rc-servers-race-');
  try {
    let releaseRefresh!: () => void;
    let resolveRefreshStarted!: () => void;
    const refreshStarted = new Promise<void>((resolve) => {
      resolveRefreshStarted = resolve;
    });
    const refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/api/auth/desktop/token')) {
        return new Response(
          JSON.stringify({
            access_token: 'access-1',
            token_type: 'Bearer',
            expires_in: 900,
            refresh_token: 'refresh-1',
            user: { id: 'u1', email: 'alex@example.test', name: 'Alex', role: 'user', isAdmin: false },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/auth/desktop/refresh')) {
        resolveRefreshStarted();
        await refreshGate;
        return new Response(
          JSON.stringify({
            access_token: 'access-stale',
            token_type: 'Bearer',
            expires_in: 900,
            refresh_token: 'refresh-stale',
            user: { id: 'u1', email: 'alex@example.test', name: 'Alex', role: 'user', isAdmin: false },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/auth/desktop/logout')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('Not found', { status: 404 });
    };

    const servers = new DesktopServers({
      dir,
      policy: { presetServers: [], allowedServers: null },
      cipher: fakeCipher(true),
      openExternal: async () => undefined,
      fetchImpl: mockFetch,
      listen: async () => ({
        redirectUri: 'http://127.0.0.1:54321',
        code: Promise.resolve('code-1'),
        close: () => undefined,
      }),
    });

    await servers.load();
    await servers.add('https://review.example.com');
    await servers.signIn('https://review.example.com');

    // Start a forced refresh, wait until it is in flight, then sign out before it resolves.
    const refreshPromise = servers.getAccessToken('https://review.example.com', { forceRefresh: true });
    await refreshStarted;
    await servers.signOut('https://review.example.com');
    releaseRefresh();

    const refreshed = await refreshPromise;
    assert.equal(refreshed, null);
    assert.equal(await servers.getAccessToken('https://review.example.com'), null);
    assert.equal(servers.list().servers[0]?.signedIn, false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('a managed list does not keep the app off the server it hosts itself, and nothing else gets past it', async () => {
  const dir = makeTempDir('redcolumn-own-host-');
  try {
    const own = { hostId: 'h'.repeat(43), addresses: ['127.0.0.1:47321'] };
    const other = 'o'.repeat(43);
    const servers = new DesktopServers({
      dir,
      policy: { presetServers: [], allowedServers: ['https://reviews.example.test'] },
      cipher: fakeCipher(true),
      openExternal: async () => undefined,
      probe: async (addresses) => ({ result: 'match', addresses: [...addresses] }),
    });
    await servers.load();
    assert.deepEqual(await servers.addHostedServer(own), { result: 'not-allowed' });
    servers.setOwnHost(own);
    // Not another key at its address, and not its key at another address or port.
    for (const claim of [
      { hostId: other, addresses: own.addresses },
      { hostId: own.hostId, addresses: ['studio-pc:47321'] },
      { hostId: own.hostId, addresses: ['127.0.0.1:47322'] },
      { hostId: own.hostId, addresses: ['192.168.1.20:47321'] },
    ]) {
      assert.deepEqual(await servers.addHostedServer(claim), { result: 'not-allowed' }, JSON.stringify(claim));
      const tried = await servers.tryHosted(claim);
      assert.deepEqual(tried, { result: 'not-allowed' }, JSON.stringify(claim));
    }
    const added = await servers.addHostedServer({ ...own, name: 'Studio PC', addresses: ['studio-pc:47321', ...own.addresses] });
    assert.equal(added.result, 'added');
    // Called by the computer's name from the start, not by its address until something connects to it.
    assert.deepEqual(servers.list().servers.map((s) => s.name), ['Studio PC']);
    assert.deepEqual(servers.list().servers.map((s) => s.origin), ['https://127.0.0.1:47321']);
    assert.deepEqual(servers.allowedOrigins(), ['https://127.0.0.1:47321']);
    await servers.select(`host:${own.hostId}`);
    assert.equal(servers.list().selectedOrigin, 'https://127.0.0.1:47321');
    // The exception is for this computer's own server only: an ordinary one stays refused.
    await assert.rejects(servers.add('https://127.0.0.1:47321/'), /not allowed/);
  } finally {
    removeTempDir(dir);
  }
});
