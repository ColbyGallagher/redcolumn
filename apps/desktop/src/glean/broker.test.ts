import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { startMockGlean } from '../../../web/src/glean/mockGlean.ts';
import { createServer } from 'node:http';
import { GleanBroker, gleanOrigin } from './broker.ts';

test('gleanOrigin takes an instance name, a host or an https URL, and plain http only on this computer', () => {
  assert.equal(gleanOrigin('acme'), 'https://acme-be.glean.com');
  assert.equal(gleanOrigin('Acme-be'), 'https://acme-be.glean.com');
  assert.equal(gleanOrigin('acme-be.glean.com'), 'https://acme-be.glean.com');
  assert.equal(gleanOrigin('https://glean.example.com/'), 'https://glean.example.com');
  assert.equal(gleanOrigin('http://127.0.0.1:5000'), 'http://127.0.0.1:5000');
  assert.equal(gleanOrigin('http://acme-be.glean.com'), null);
  assert.equal(gleanOrigin('https://user:pw@acme-be.glean.com'), null);
  assert.equal(gleanOrigin('https://acme-be.glean.com/rest/api/v1/chat'), null);
  assert.equal(gleanOrigin('file:///etc/passwd'), null);
  assert.equal(gleanOrigin(''), null);
  assert.equal(gleanOrigin(42), null);
});

/** A broker whose "key store" marks what it encrypts, so the test can see the file is not plain. */
async function broker(extra: Partial<ConstructorParameters<typeof GleanBroker>[0]> = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'glean-'));
  const file = path.join(dir, 'glean-auth.json');
  const opened: string[] = [];
  const b = new GleanBroker({
    file,
    encrypt: (text) => Buffer.from(Buffer.from(text).toString('base64')),
    decrypt: (data) => Buffer.from(data.toString(), 'base64').toString(),
    // The system browser: follows Glean's redirect back to the app's loopback port.
    openExternal: async (url) => {
      opened.push(url);
      const res = await fetch(url, { redirect: 'manual' });
      await fetch(res.headers.get('location')!);
    },
    signInTimeoutMs: 10_000,
    ...extra,
  });
  return { b, file, dir, opened };
}

test('a pasted token is checked, saved encrypted, and never handed back', async () => {
  const glean = await startMockGlean({ tokens: ['user-token-123'] });
  const { b, file, dir } = await broker();
  try {
    await assert.rejects(b.useToken(glean.origin, 'wrong-token-1'), /did not accept/);
    assert.equal(await b.account(), null);
    assert.deepEqual(await b.useToken(glean.origin, ' user-token-123 '), { origin: glean.origin, method: 'token' });
    const raw = await fs.readFile(file, 'utf8');
    assert.ok(raw.startsWith('enc:'));
    assert.ok(!raw.includes('user-token-123'));
    // A new broker (the app restarted) reads it back.
    const again = new GleanBroker({ file, encrypt: () => null, decrypt: (d) => Buffer.from(d.toString(), 'base64').toString(), openExternal: async () => undefined });
    assert.deepEqual(await again.account(), { origin: glean.origin, method: 'token' });
    await b.signOut();
    assert.equal(await b.account(), null);
    await assert.rejects(fs.stat(file));
  } finally {
    await glean.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('the broker sends only chat and agents/search, with the token, and streams the reply', async () => {
  const glean = await startMockGlean({ tokens: ['user-token-123'], answers: ['Hello from Glean'] });
  const { b, dir } = await broker();
  try {
    assert.deepEqual(await b.request('r0', 'chat', { messages: [] }, () => undefined), { status: 401, retryAfter: null });
    await b.useToken(glean.origin, 'user-token-123');
    await assert.rejects(b.request('r1', 'listchats', {}, () => undefined), /not allowed/);
    await assert.rejects(b.request('r1', 'agents/search', {}, () => undefined), /not allowed/);
    await assert.rejects(b.request('r1', '../admin', {}, () => undefined), /not allowed/);
    await assert.rejects(b.request('r1', 'chat', 'text', () => undefined), /not allowed/);
    let body = '';
    const reply = await b.request('r2', 'chat', { messages: [{ author: 'USER', fragments: [{ text: 'hi' }] }], stream: true }, (chunk) => (body += chunk));
    assert.equal(reply.status, 200);
    const text = body
      .split('\n')
      .filter(Boolean)
      .flatMap((line) => (JSON.parse(line) as { messages: { messageType: string; fragments: { text?: string }[] | null }[] }).messages)
      .filter((m) => m.messageType === 'CONTENT')
      .flatMap((m) => m.fragments ?? [])
      .map((f) => f.text ?? '')
      .join('');
    assert.equal(text, 'Hello from Glean');
  } finally {
    await glean.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('OAuth sign-in registers the app, uses PKCE through the loopback port, and refreshes on 401', async () => {
  const glean = await startMockGlean({ tokens: [] });
  const { b, file, dir, opened } = await broker();
  try {
    assert.deepEqual(await b.signIn(glean.origin), { origin: glean.origin, method: 'oauth' });
    assert.equal(glean.registered.length, 1);
    const client = glean.registered[0]!;
    assert.equal(client.token_endpoint_auth_method, 'none');
    assert.match((client.redirect_uris as string[])[0]!, /^http:\/\/127\.0\.0\.1:\d+$/);
    const auth = new URL(opened[0]!);
    assert.equal(auth.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(auth.searchParams.get('scope'), 'chat agents offline_access');
    // The mock checks the verifier against the challenge before it gives a token.
    assert.equal(glean.tokenRequests[0]!.get('grant_type'), 'authorization_code');
    assert.ok(!(await fs.readFile(file, 'utf8')).includes('oauth-access-1'));
    // Glean stops accepting the first token: the broker refreshes once and retries.
    glean.tokens.delete('oauth-access-1');
    glean.answers.push('after refresh');
    let body = '';
    const reply = await b.request('r', 'chat', { messages: [], stream: false }, (c) => (body += c));
    assert.equal(reply.status, 200);
    assert.match(body, /after refresh/);
    assert.equal(glean.tokenRequests.at(-1)!.get('grant_type'), 'refresh_token');
  } finally {
    await glean.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('OAuth asks for the scopes in the spelling the instance lists them', async () => {
  // Glean's docs write scopes in capitals (CHAT, AGENTS); an instance that lists them so is asked so.
  const glean = await startMockGlean({ tokens: [], scopesSupported: ['SEARCH', 'CHAT', 'AGENTS'] });
  const { b, dir, opened } = await broker();
  try {
    await b.signIn(glean.origin);
    // offline_access is not offered there, so it is not asked for.
    assert.equal(new URL(opened[0]!).searchParams.get('scope'), 'CHAT AGENTS');
    assert.equal(glean.registered[0]!.scope, 'CHAT AGENTS');
  } finally {
    await glean.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('an instance without client registration says to paste a token', async () => {
  const meta = { authorization_endpoint: 'https://x/oauth/authorize', token_endpoint: 'https://x/oauth/token' };
  const { b, dir } = await broker({ fetch: (async () => new Response(JSON.stringify(meta), { status: 200 })) as typeof fetch });
  try {
    await assert.rejects(b.signIn('acme'), /Paste a token instead/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

const sameDeps = (dir: string, opened: string[]) => ({
  file: path.join(dir, 'glean-auth.json'),
  encrypt: (text: string) => Buffer.from(Buffer.from(text).toString('base64')),
  decrypt: (data: Buffer) => Buffer.from(data.toString(), 'base64').toString(),
  openExternal: async (url: string) => {
    opened.push(url);
    const res = await fetch(url, { redirect: 'manual' });
    await fetch(res.headers.get('location')!);
  },
  signInTimeoutMs: 10_000,
});

test('the app registers once per instance and reuses the client, across sign-outs and restarts', async () => {
  const glean = await startMockGlean({ tokens: [] });
  const { b, dir, opened } = await broker();
  try {
    await b.signIn(glean.origin);
    await b.signOut();
    await b.signIn(glean.origin);
    // The app restarted: a new broker reads the saved registration.
    const again = new GleanBroker(sameDeps(dir, opened));
    await again.signIn(glean.origin);
    assert.equal(glean.registered.length, 1);
    const ids = opened.map((u) => new URL(u).searchParams.get('client_id'));
    assert.deepEqual(ids, ['client-1', 'client-1', 'client-1']);
    // Each sign-in came back on the port the client was registered with (the mock checks it exactly).
    const registered = (glean.registered[0]!.redirect_uris as string[])[0];
    for (const u of opened) assert.equal(new URL(u).searchParams.get('redirect_uri'), registered);
    // The registration is kept encrypted, like the sign-in.
    const raw = await fs.readFile(path.join(dir, 'glean-clients.json'), 'utf8');
    assert.ok(raw.startsWith('enc:') && !raw.includes('client-1'));
  } finally {
    await glean.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('a client the instance has dropped is registered again (RFC 7592 says it is gone)', async () => {
  const glean = await startMockGlean({ tokens: [] });
  const { b, dir, opened } = await broker();
  try {
    await b.signIn(glean.origin);
    glean.revokeClient('client-1');
    assert.deepEqual(await b.signIn(glean.origin), { origin: glean.origin, method: 'oauth' });
    assert.equal(glean.registered.length, 2);
    // The dropped client never reached the browser: the check came first.
    assert.deepEqual(
      opened.map((u) => new URL(u).searchParams.get('client_id')),
      ['client-1', 'client-2'],
    );
  } finally {
    await glean.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('without RFC 7592, a client refused at sign-in (unauthorized_client) is registered again once', async () => {
  const glean = await startMockGlean({ tokens: [], clientManagement: false });
  const { b, dir, opened } = await broker();
  try {
    await b.signIn(glean.origin);
    glean.revokeClient('client-1');
    assert.deepEqual(await b.signIn(glean.origin), { origin: glean.origin, method: 'oauth' });
    assert.equal(glean.registered.length, 2);
    assert.deepEqual(
      opened.map((u) => new URL(u).searchParams.get('client_id')),
      ['client-1', 'client-1', 'client-2'],
    );
    // The new client is the one kept.
    await b.signIn(glean.origin);
    assert.equal(glean.registered.length, 2);
    assert.equal(new URL(opened.at(-1)!).searchParams.get('client_id'), 'client-2');
  } finally {
    await glean.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('when the registered port is taken, the app registers again on a free one', async () => {
  const glean = await startMockGlean({ tokens: [] });
  const { b, dir, opened } = await broker();
  const blocker = createServer();
  try {
    await b.signIn(glean.origin);
    const port = Number(new URL((glean.registered[0]!.redirect_uris as string[])[0]!).port);
    await new Promise<void>((resolve) => blocker.listen(port, '127.0.0.1', resolve));
    assert.deepEqual(await b.signIn(glean.origin), { origin: glean.origin, method: 'oauth' });
    assert.equal(glean.registered.length, 2);
    assert.notEqual(new URL(opened.at(-1)!).searchParams.get('redirect_uri'), `http://127.0.0.1:${port}`);
  } finally {
    blocker.close();
    await glean.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('a pasted token is checked on the Platform agent list, or the older one when it is missing', async () => {
  for (const platformAgents of [true, false]) {
    const glean = await startMockGlean({ tokens: ['user-token-123'], platformAgents });
    const { b, dir } = await broker();
    try {
      await assert.rejects(b.useToken(glean.origin, 'wrong-token-1'), /did not accept/);
      await b.useToken(glean.origin, 'user-token-123');
      const paths = glean.agentRequests.map((r) => r.path);
      assert.deepEqual(paths, platformAgents ? ['/api/agents/search'] : ['/rest/api/v1/agents/search']);
      // The page may ask for both lists by name.
      await assert.rejects(b.request('r', '/api/agents/search', {}, () => undefined), /not allowed/);
      assert.equal((await b.request('r', 'agents/legacy', {}, () => undefined)).status, 200);
    } finally {
      await glean.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

/**
 * A Glean whose refresh tokens work once (rotation): each renewal gives a new access token and a new
 * refresh token, and only the newest access token is accepted.
 */
function rotatingGlean() {
  let generation = 0;
  let renewals = 0;
  const fetchFake = (async (input: string | URL, init?: RequestInit) => {
    if (String(input).endsWith('/token')) {
      const form = new URLSearchParams(String(init?.body));
      if (form.get('refresh_token') !== `refresh-${generation}`) return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
      generation++;
      renewals++;
      return new Response(JSON.stringify({ access_token: `access-${generation}`, refresh_token: `refresh-${generation}`, expires_in: 3600 }));
    }
    const ok = new Headers(init?.headers).get('authorization') === `Bearer access-${generation}`;
    return new Response(ok ? 'ok' : 'expired', { status: ok ? 200 : 401 });
  }) as typeof fetch;
  return { fetchFake, renewals: () => renewals };
}

const expiredSignIn = (origin: string) =>
  JSON.stringify({ origin, method: 'oauth', accessToken: 'access-0', refreshToken: 'refresh-0', expiresAt: 1, clientId: 'c', tokenEndpoint: `${origin}/token` });

test('requests that find the token expired together renew it once, and all go through', async () => {
  const glean = rotatingGlean();
  const { b, file, dir } = await broker({ fetch: glean.fetchFake });
  try {
    await fs.writeFile(file, expiredSignIn('https://acme-be.glean.com'));
    const answers = await Promise.all(['a', 'b', 'c'].map((id) => b.request(id, 'chat', { messages: [] }, () => undefined)));
    assert.deepEqual(answers.map((a) => a.status), [200, 200, 200]);
    assert.equal(glean.renewals(), 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('a renewal that finishes after Sign Out does not sign the person back in', async () => {
  const glean = rotatingGlean();
  let reached!: () => void;
  const atTokenEndpoint = new Promise<void>((r) => (reached = r));
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const slow = (async (input: string | URL, init?: RequestInit) => {
    if (String(input).endsWith('/token')) {
      reached();
      await held;
    }
    return glean.fetchFake(input, init);
  }) as typeof fetch;
  const { b, file, dir } = await broker({ fetch: slow });
  try {
    await fs.writeFile(file, expiredSignIn('https://acme-be.glean.com'));
    const pending = b.request('a', 'chat', { messages: [] }, () => undefined).catch(() => null);
    await atTokenEndpoint;
    await b.signOut();
    release();
    await pending;
    assert.equal(await b.account(), null);
    await assert.rejects(fs.stat(file));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
