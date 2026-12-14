import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { startMockGlean } from '../../web/src/chat/mockGlean.ts';
import { GleanBroker, gleanOrigin } from './glean.ts';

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

test('an instance without client registration says to paste a token', async () => {
  const meta = { authorization_endpoint: 'https://x/oauth/authorize', token_endpoint: 'https://x/oauth/token' };
  const { b, dir } = await broker({ fetch: (async () => new Response(JSON.stringify(meta), { status: 200 })) as typeof fetch });
  try {
    await assert.rejects(b.signIn('acme'), /Paste a token instead/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
