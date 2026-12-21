import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, test } from 'node:test';
import { DriveAuthError } from './DriveApi';
import { DROPBOX_SIGN_IN_CHANNEL } from './dropboxChannel';
import {
  authorizeUrl,
  base64url,
  codeChallenge,
  completeDropboxSignIn,
  DROPBOX_SCOPES,
  DropboxAuth,
  dropboxFolderLinks,
  dropboxFolderUrl,
  isDropboxId,
  isValidRedirectUri,
  isValidVerifier,
  newVerifier,
  parseDropboxLink,
  redirectAnswer,
} from './dropbox';

const REDIRECT = 'https://app.example/dropbox-redirect.html';
const KEY = 'app-key-1';

/** A stand-in for Dropbox's token, account and revoke endpoints, following their answer shapes. */
class FakeDropbox {
  /** One-time codes: the challenge each was asked for, and the redirect address. */
  codes = new Map<string, { challenge: string; redirect: string }>();
  refreshTokens = new Set<string>();
  accessTokens = new Set<string>();
  revoked: string[] = [];
  calls: { url: string; method: string; headers: Record<string, string>; body: string; hadSignal: boolean }[] = [];
  /** Held until released, to test one refresh at a time. */
  gate: Promise<void> | null = null;
  refreshCount = 0;
  private n = 0;
  expiresIn: unknown = 14400;
  tokenStatus = 200;
  accountBody: unknown = { account_id: 'dbid:hana', email: 'Hana@Example.com', name: { display_name: 'Hana' } };
  tokenBody: (() => Response) | null = null;

  issueCode(challenge: string, redirect = REDIRECT): string {
    const code = `code-${++this.n}`;
    this.codes.set(code, { challenge, redirect });
    return code;
  }

  fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const body = typeof init?.body === 'string' ? init.body : '';
    this.calls.push({ url, method: init?.method ?? 'GET', headers, body, hadSignal: !!init?.signal });
    const u = new URL(url);
    assert.equal(u.search, '', 'no token or code in the query string');
    assert.equal(u.origin, 'https://api.example');
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
    if (u.pathname === '/oauth2/token') {
      if (this.tokenBody) return this.tokenBody();
      const form = new URLSearchParams(body);
      assert.equal(form.get('client_id'), KEY);
      if (form.get('grant_type') === 'authorization_code') {
        const code = this.codes.get(form.get('code') ?? '');
        this.codes.delete(form.get('code') ?? ''); // one use
        const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
        if (!code || code.challenge !== challenge || code.redirect !== form.get('redirect_uri')) return json({ error: 'invalid_grant' }, 400);
        const refresh = `refresh-${++this.n}`;
        const access = `access-${++this.n}`;
        this.refreshTokens.add(refresh);
        this.accessTokens.add(access);
        return json({ access_token: access, token_type: 'bearer', expires_in: this.expiresIn, refresh_token: refresh, account_id: 'dbid:hana', scope: DROPBOX_SCOPES.join(' ') });
      }
      if (form.get('grant_type') === 'refresh_token') {
        this.refreshCount++;
        if (this.gate) await this.gate;
        if (this.tokenStatus !== 200) return json({ error: 'x' }, this.tokenStatus);
        if (!this.refreshTokens.has(form.get('refresh_token') ?? '')) return json({ error: 'invalid_grant' }, 400);
        const access = `access-${++this.n}`;
        this.accessTokens.add(access);
        return json({ access_token: access, token_type: 'bearer', expires_in: this.expiresIn });
      }
    }
    const bearer = headers.authorization?.replace(/^Bearer /, '') ?? '';
    if (u.pathname === '/2/users/get_current_account') return this.accessTokens.has(bearer) ? json(this.accountBody) : json({}, 401);
    if (u.pathname === '/2/auth/token/revoke') {
      this.revoked.push(bearer);
      return json(null);
    }
    return json({}, 404);
  };
}

class MemoryStorage {
  map = new Map<string, string>();
  getItem(k: string) {
    return this.map.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.map.set(k, v);
  }
  removeItem(k: string) {
    this.map.delete(k);
  }
}

const realFetch = globalThis.fetch;
let dbx: FakeDropbox;
let store: MemoryStorage;
let clock: number;
let auth: DropboxAuth;
const logged: unknown[][] = [];
const realConsole = { log: console.log, warn: console.warn, error: console.error, info: console.info, debug: console.debug };

beforeEach(() => {
  dbx = new FakeDropbox();
  store = new MemoryStorage();
  clock = 1_000_000;
  globalThis.fetch = dbx.fetch as typeof fetch;
  auth = new DropboxAuth({ appKey: () => KEY, api: 'https://api.example', storage: () => store as unknown as Storage, now: () => clock });
  logged.length = 0;
  for (const k of Object.keys(realConsole) as (keyof typeof realConsole)[]) console[k] = (...a: unknown[]) => void logged.push(a);
});

afterEach(() => {
  globalThis.fetch = realFetch;
  Object.assign(console, realConsole);
});

/** Signs in through the fake: a verifier, its challenge, a code. */
async function signIn(): Promise<string> {
  const verifier = newVerifier();
  const code = dbx.issueCode(createHash('sha256').update(verifier).digest('base64url'));
  await auth.exchange(code, verifier, REDIRECT);
  return verifier;
}

// ---- PKCE ----

test('a code verifier is 43 characters from the allowed set, and new every time', () => {
  const seen = new Set<string>();
  for (let i = 0; i < 50; i++) {
    const v = newVerifier();
    assert.equal(v.length, 43);
    assert.match(v, /^[A-Za-z0-9_-]+$/);
    assert.equal(isValidVerifier(v), true);
    seen.add(v);
  }
  assert.equal(seen.size, 50);
});

test('the verifier comes from crypto.getRandomValues, 32 bytes', () => {
  const real = crypto.getRandomValues.bind(crypto);
  const sizes: number[] = [];
  (crypto as { getRandomValues: unknown }).getRandomValues = (a: Uint8Array) => {
    sizes.push(a.length);
    return real(a as Uint8Array<ArrayBuffer>);
  };
  try {
    newVerifier();
  } finally {
    crypto.getRandomValues = real;
  }
  assert.deepEqual(sizes, [32]);
});

test('verifier validation follows RFC 7636: 43 to 128 unreserved characters', () => {
  assert.equal(isValidVerifier('a'.repeat(43)), true);
  assert.equal(isValidVerifier('a'.repeat(128)), true);
  assert.equal(isValidVerifier('a'.repeat(42)), false);
  assert.equal(isValidVerifier('a'.repeat(129)), false);
  assert.equal(isValidVerifier('a'.repeat(42) + '+'), false);
  assert.equal(isValidVerifier('a'.repeat(42) + ' '), false);
});

test('the challenge is the S256 of the RFC 7636 example verifier', async () => {
  // RFC 7636 appendix B.
  assert.equal(await codeChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'), 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
});

test('base64url is unpadded and URL-safe', () => {
  assert.equal(base64url(new Uint8Array([0xfb, 0xff, 0xfe])), '-__-');
  assert.equal(base64url(new Uint8Array([1])), 'AQ');
  assert.equal(base64url(new Uint8Array([])), '');
});

test('the sign-in address asks for S256, a refresh token, the state and the exact redirect address', () => {
  const href = authorizeUrl({ appKey: KEY, redirectUri: REDIRECT, challenge: 'chal', state: 'st' });
  const url = new URL(href);
  assert.equal(url.origin + url.pathname, 'https://www.dropbox.com/oauth2/authorize');
  assert.equal(url.searchParams.get('client_id'), KEY);
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('code_challenge'), 'chal');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('token_access_type'), 'offline');
  assert.equal(url.searchParams.get('redirect_uri'), REDIRECT);
  assert.equal(url.searchParams.get('state'), 'st');
  assert.equal(url.searchParams.get('scope'), DROPBOX_SCOPES.join(' '));
  assert.equal(url.searchParams.has('client_secret'), false);
});

test('redirect addresses: https or local http, the redirect page, nothing else in them', () => {
  for (const ok of [REDIRECT, 'https://app.example/base/dropbox-redirect.html', 'http://localhost:5179/dropbox-redirect.html', 'http://127.0.0.1:5179/dropbox-redirect.html']) assert.equal(isValidRedirectUri(ok), true, ok);
  for (const bad of [
    'http://app.example/dropbox-redirect.html',
    'https://app.example/other.html',
    'https://app.example/dropbox-redirect.html?next=https://evil.example',
    'https://app.example/dropbox-redirect.html#x',
    'https://user:pw@app.example/dropbox-redirect.html',
    'https://app.example/dropbox-redirect.html/../x',
    'javascript:alert(1)',
    'https://app.example/DROPBOX-REDIRECT.html',
    '',
    'not a url',
  ])
    assert.equal(isValidRedirectUri(bad), false, bad);
  assert.throws(() => authorizeUrl({ appKey: KEY, redirectUri: 'https://app.example/x?y=1', challenge: 'c', state: 's' }), /cannot return/);
});

// ---- The exchange ----

test('exchange trades the code (with the verifier and the same redirect address) for tokens, in a POST body', async () => {
  const verifier = await signIn();
  const call = dbx.calls[0]!;
  assert.equal(call.method, 'POST');
  assert.equal(call.url, 'https://api.example/oauth2/token');
  const form = new URLSearchParams(call.body);
  assert.equal(form.get('code_verifier'), verifier);
  assert.equal(form.get('redirect_uri'), REDIRECT);
  assert.equal(form.get('client_id'), KEY);
  assert.equal(form.has('client_secret'), false);
  assert.ok(dbx.calls.every((c) => c.hadSignal), 'every call has a time limit');
  assert.deepEqual(auth.user(), { accountId: 'dbid:hana', email: 'hana@example.com', name: 'Hana' });
});

test('the one-time code cannot be used twice, nor with another verifier or redirect address', async () => {
  const verifier = newVerifier();
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const code = dbx.issueCode(challenge);
  await assert.rejects(auth.exchange(code, newVerifier(), REDIRECT), DriveAuthError);
  assert.equal(auth.user(), null);
  const again = dbx.issueCode(challenge);
  await assert.rejects(auth.exchange(again, verifier, 'https://other.example/dropbox-redirect.html'), DriveAuthError);
  const third = dbx.issueCode(challenge);
  await auth.exchange(third, verifier, REDIRECT);
  await assert.rejects(auth.exchange(third, verifier, REDIRECT), DriveAuthError);
});

test('exchange refuses a malformed code, verifier or redirect address before calling Dropbox', async () => {
  await assert.rejects(auth.exchange('', newVerifier(), REDIRECT), DriveAuthError);
  await assert.rejects(auth.exchange('has space', newVerifier(), REDIRECT), DriveAuthError);
  await assert.rejects(auth.exchange('c'.repeat(3000), newVerifier(), REDIRECT), DriveAuthError);
  await assert.rejects(auth.exchange('code', 'short', REDIRECT), DriveAuthError);
  await assert.rejects(auth.exchange('code', newVerifier(), 'https://app.example/dropbox-redirect.html?x=1'), DriveAuthError);
  assert.equal(dbx.calls.length, 0);
});

test('exchange is a failed sign-in when Dropbox sends no refresh token or a malformed answer', async () => {
  dbx.tokenBody = () => new Response(JSON.stringify({ access_token: 'a', expires_in: 100 }));
  await assert.rejects(auth.exchange('code', newVerifier(), REDIRECT), /sign-in failed/);
  dbx.tokenBody = () => new Response(JSON.stringify({ access_token: 5, expires_in: 100, refresh_token: 'r' }));
  await assert.rejects(auth.exchange('code', newVerifier(), REDIRECT), /sign-in failed/);
  dbx.tokenBody = () => new Response('null');
  await assert.rejects(auth.exchange('code', newVerifier(), REDIRECT), /sign-in failed/);
  assert.equal(auth.user(), null);
});

test('a missing, negative or huge token lifetime is not believed', async () => {
  for (const expiresIn of [undefined, -5, 0, 'soon', Number.MAX_SAFE_INTEGER]) {
    dbx.expiresIn = expiresIn;
    await signIn();
    const stored = JSON.parse(store.getItem('nb.dropbox.tokens')!) as { expiresAt: number };
    const seconds = (stored.expiresAt - clock) / 1000;
    assert.ok(seconds > 0 && seconds <= 4 * 60 * 60, `lifetime ${String(expiresIn)} became ${seconds}s`);
    await auth.revoke();
  }
});

test('an account answer with no id or email is a failed sign-in and stores nothing', async () => {
  dbx.accountBody = { account_id: 'dbid:hana' };
  await assert.rejects(auth.exchange(dbx.issueCode(createHash('sha256').update('v'.repeat(43)).digest('base64url')), 'v'.repeat(43), REDIRECT), /sign-in failed/);
  assert.equal(store.map.size, 0);
});

test('an answer larger than a token answer can be is refused', async () => {
  dbx.tokenBody = () => new Response(JSON.stringify({ access_token: 'a'.repeat(200_000), refresh_token: 'r', expires_in: 1 }));
  await assert.rejects(auth.exchange('code', newVerifier(), REDIRECT), /too large/);
});

test('signing out while the code is being traded does not leave a sign-in behind', async () => {
  const verifier = newVerifier();
  const code = dbx.issueCode(createHash('sha256').update(verifier).digest('base64url'));
  const pending = auth.exchange(code, verifier, REDIRECT);
  await auth.revoke();
  await assert.rejects(pending, DriveAuthError);
  assert.equal(auth.user(), null);
  assert.equal(store.map.size, 0);
});

// ---- Tokens kept, refreshed, revoked ----

test('tokens are kept in the chosen storage only, as one entry', async () => {
  await signIn();
  assert.deepEqual([...store.map.keys()], ['nb.dropbox.tokens']);
});

test('an access token with time left is used as is; one about to lapse is refreshed', async () => {
  await signIn();
  const first = await auth.accessToken();
  assert.equal(await auth.accessToken(), first);
  assert.equal(dbx.refreshCount, 0);
  clock += 14400_000 - 30_000; // inside the last minute
  const second = await auth.accessToken();
  assert.notEqual(second, first);
  assert.equal(dbx.refreshCount, 1);
  assert.equal(await auth.accessToken(), second);
});

test('refreshes run one at a time: concurrent callers share one request', async () => {
  await signIn();
  let release!: () => void;
  dbx.gate = new Promise<void>((r) => (release = r));
  clock += 14400_000;
  const calls = [auth.accessToken(), auth.accessToken(), auth.refresh(), auth.accessToken()];
  await new Promise((r) => setTimeout(r, 10));
  release();
  const tokens = await Promise.all(calls);
  assert.equal(dbx.refreshCount, 1);
  assert.equal(new Set(tokens).size, 1);
  // And a later lapse refreshes again, not stuck on the finished one.
  dbx.gate = null;
  clock += 14400_000;
  await auth.accessToken();
  assert.equal(dbx.refreshCount, 2);
});

test('a failed refresh does not wedge later ones', async () => {
  await signIn();
  clock += 14400_000;
  dbx.tokenStatus = 500;
  await assert.rejects(auth.accessToken(), /sign-in failed \(500\)/);
  assert.notEqual(auth.user(), null, 'a server error is not a revoked sign-in');
  dbx.tokenStatus = 200;
  assert.match(await auth.accessToken(), /^access-/);
});

test('a refresh token Dropbox no longer accepts ends the sign-in', async () => {
  await signIn();
  dbx.refreshTokens.clear();
  clock += 14400_000;
  await assert.rejects(auth.accessToken(), (e: Error) => e instanceof DriveAuthError && /expired/.test(e.message));
  assert.equal(auth.user(), null);
  assert.equal(store.map.size, 0);
  await assert.rejects(auth.accessToken(), DriveAuthError);
});

test('a refresh that finishes after sign-out does not bring the tokens back', async () => {
  await signIn();
  let release!: () => void;
  dbx.gate = new Promise<void>((r) => (release = r));
  clock += 14400_000;
  const pending = auth.accessToken();
  pending.catch(() => {});
  await new Promise((r) => setTimeout(r, 10));
  await auth.revoke();
  release();
  await assert.rejects(pending, DriveAuthError);
  assert.equal(store.map.size, 0);
  assert.equal(auth.user(), null);
});

test('sign-out revokes the access token at Dropbox and forgets everything here, even if revoking fails', async () => {
  await signIn();
  const access = await auth.accessToken();
  await auth.revoke();
  assert.deepEqual(dbx.revoked, [access]);
  assert.equal(store.map.size, 0);
  await signIn();
  globalThis.fetch = (async () => {
    throw new Error('network down');
  }) as typeof fetch;
  await auth.revoke();
  assert.equal(store.map.size, 0);
});

test('tokens go only to the API host, only in the authorization header or the POST body', async () => {
  await signIn();
  clock += 14400_000;
  await auth.accessToken();
  await auth.revoke();
  const secrets = [...dbx.accessTokens, ...dbx.refreshTokens];
  for (const c of dbx.calls) {
    assert.equal(new URL(c.url).origin, 'https://api.example');
    assert.equal(new URL(c.url).search, '');
    for (const s of secrets) assert.equal(c.url.includes(s), false);
  }
});

test('stored tokens of the wrong shape are not trusted', async () => {
  for (const bad of ['{}', 'null', 'not json', JSON.stringify({ access: 'a', refresh: 'r', expiresAt: 'soon', user: { accountId: 'x', email: 'e', name: 'n' } }), JSON.stringify({ access: '', refresh: 'r', expiresAt: 1, user: { accountId: 'x', email: 'e', name: 'n' } }), JSON.stringify({ access: 'a', refresh: 'r', expiresAt: 1, user: { accountId: 5 } })]) {
    store.setItem('nb.dropbox.tokens', bad);
    assert.equal(auth.user(), null, bad);
    await assert.rejects(auth.accessToken(), DriveAuthError);
  }
});

test('a token endpoint that cannot be reached is an offline error, with no secrets in it', async () => {
  await signIn();
  clock += 14400_000;
  globalThis.fetch = (async () => {
    throw new Error('ECONNRESET refresh-1');
  }) as typeof fetch;
  await assert.rejects(auth.accessToken(), (e: Error) => e instanceof TypeError && /^Offline/.test(e.message) && !/refresh-/.test(e.message));
  assert.notEqual(auth.user(), null, 'being offline does not sign anyone out');
});

test('nothing is written to the console during sign-in, refresh or sign-out', async () => {
  await signIn();
  clock += 14400_000;
  await auth.accessToken();
  await auth.revoke();
  assert.deepEqual(logged, []);
});

test('no Dropbox error message holds a token, code or verifier', async () => {
  const messages: string[] = [];
  const verifier = newVerifier();
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const code = dbx.issueCode(challenge);
  dbx.tokenStatus = 503;
  dbx.tokenBody = () => new Response('{"error":"' + verifier + code + '"}', { status: 503 });
  await auth.exchange(code, verifier, REDIRECT).catch((e: Error) => messages.push(e.message));
  dbx.tokenBody = () => new Response('<html>' + verifier + '</html>');
  await auth.exchange(code, verifier, REDIRECT).catch((e: Error) => messages.push(e.message));
  assert.equal(messages.length, 2);
  for (const m of messages) assert.equal(m.includes(verifier) || m.includes(code), false, m);
});

// ---- The answer from the sign-in window ----

const post = (data: unknown) => {
  const c = new BroadcastChannel(DROPBOX_SIGN_IN_CHANNEL);
  c.postMessage(data);
  c.close();
};

test('redirectAnswer resolves with the code of the answer that has this state, ignoring others', async () => {
  const answer = redirectAnswer('state-1', 2000);
  post({ state: 'other', code: 'WRONG' });
  post({ state: 5, code: 'WRONG' });
  post(null);
  post({ code: 'WRONG' });
  post({ state: 'state-1', code: 'RIGHT' });
  assert.equal(await answer.done, 'RIGHT');
  answer.stop();
});

test('redirectAnswer needs the exact state, not a prefix or another case', async () => {
  const answer = redirectAnswer('AbCd', 100);
  post({ state: 'abcd', code: 'X' });
  post({ state: 'AbC', code: 'X' });
  post({ state: 'AbCd ', code: 'X' });
  await assert.rejects(answer.done, /closed/);
});

test('redirectAnswer takes only one answer (the first)', async () => {
  const answer = redirectAnswer('s', 2000);
  post({ state: 's', code: 'FIRST' });
  post({ state: 's', code: 'SECOND' });
  assert.equal(await answer.done, 'FIRST');
});

test('redirectAnswer rejects a malformed code, a refusal and a cancel, with safe text', async () => {
  let a = redirectAnswer('s', 2000);
  post({ state: 's', code: 'has a space' });
  await assert.rejects(a.done, (e: Error) => e instanceof DriveAuthError && e.message === 'Dropbox sign-in failed.');
  a = redirectAnswer('s', 2000);
  post({ state: 's', error: 'access_denied' });
  await assert.rejects(a.done, /closed/);
  a = redirectAnswer('s', 2000);
  post({ state: 's', error: 'The app\u0000 is\nnot‮ allowed ' + 'x'.repeat(500) });
  await assert.rejects(a.done, (e: Error) => /^Dropbox sign-in failed: The app isnot allowed x/.test(e.message) && e.message.length < 160 && !/[^\x20-\x7e]/.test(e.message));
});

test('redirectAnswer gives up after the time limit and closes its channel', async () => {
  const answer = redirectAnswer('s', 30);
  await assert.rejects(answer.done, /closed/);
});

// ---- The whole sign-in ----

test('completeDropboxSignIn: sends the window to Dropbox with a fresh state and challenge, then trades the answer', async () => {
  const href: string[] = [];
  const popup = {
    location: {
      set href(url: string) {
        href.push(url);
        const q = new URL(url).searchParams;
        // Dropbox signs the person in and sends the window back to the redirect page, which posts the answer.
        dbx.codes.set('CODE1', { challenge: q.get('code_challenge')!, redirect: q.get('redirect_uri')! });
        post({ state: 'forged', code: 'FORGED' });
        post({ state: q.get('state'), code: 'CODE1' });
      },
    },
  };
  const user = await completeDropboxSignIn({ appKey: KEY, redirectUri: REDIRECT, popup: popup as never, auth, waitMs: 2000 });
  assert.equal(user.email, 'hana@example.com');
  assert.equal(href.length, 1);
  const q = new URL(href[0]!).searchParams;
  assert.equal(q.get('state')!.length, 43);
  assert.notEqual(q.get('state'), q.get('code_challenge'));
  assert.equal(dbx.calls.filter((c) => c.url.endsWith('/oauth2/token')).length, 1, 'the forged answer never reached Dropbox');
});

test('completeDropboxSignIn: an answer with the wrong state is never used, so the sign-in times out', async () => {
  const popup = {
    location: {
      set href(_url: string) {
        post({ state: 'someone-elses', code: 'STOLEN' });
      },
    },
  };
  await assert.rejects(completeDropboxSignIn({ appKey: KEY, redirectUri: REDIRECT, popup: popup as never, auth, waitMs: 50 }), /closed/);
  assert.equal(dbx.calls.length, 0);
});

test('completeDropboxSignIn refuses a redirect address with extras before opening Dropbox', async () => {
  let opened = false;
  const popup = {
    location: {
      set href(_url: string) {
        opened = true;
      },
    },
  };
  await assert.rejects(completeDropboxSignIn({ appKey: KEY, redirectUri: REDIRECT + '?next=1', popup: popup as never, auth, waitMs: 50 }), /cannot return/);
  assert.equal(opened, false);
});

// ---- Links and ids ----

test('Dropbox folder links: https on dropbox.com, /scl/fo/ or /sh/ only', () => {
  assert.equal(parseDropboxLink(' https://www.dropbox.com/scl/fo/abc/def?rlkey=x '), 'https://www.dropbox.com/scl/fo/abc/def?rlkey=x');
  assert.equal(parseDropboxLink('https://dropbox.com/sh/abc/def'), 'https://dropbox.com/sh/abc/def');
  for (const bad of ['http://www.dropbox.com/sh/a', 'https://www.dropbox.com.evil.example/sh/a', 'https://evil.example/www.dropbox.com/sh/a', 'https://www.dropbox.com/home', 'https://www.dropbox.com/scl/fi/a', 'javascript:alert(1)', 'dropbox.com/sh/a', ''])
    assert.equal(parseDropboxLink(bad), null, bad);
});

test('a folder link that is not a Dropbox folder link is never offered', () => {
  dropboxFolderLinks.set('dbx:1', 'https://www.dropbox.com/scl/fo/abc/def');
  dropboxFolderLinks.set('dbx:2', 'https://evil.example/phish');
  dropboxFolderLinks.set('dbx:3', 'javascript:alert(1)');
  assert.equal(dropboxFolderUrl('dbx:1'), 'https://www.dropbox.com/scl/fo/abc/def');
  assert.equal(dropboxFolderUrl('dbx:2'), 'https://www.dropbox.com/home');
  assert.equal(dropboxFolderUrl('dbx:3'), 'https://www.dropbox.com/home');
  assert.equal(dropboxFolderUrl('dbx:none'), 'https://www.dropbox.com/home');
  dropboxFolderLinks.clear();
});

test('Dropbox Project ids are dbx: and digits', () => {
  assert.equal(isDropboxId('dbx:84528192421'), true);
  for (const bad of ['dbx:', 'dbx:1a', 'dbx:1/2', 'id:abc', 'dbx:../1', ' dbx:1']) assert.equal(isDropboxId(bad), false, bad);
});
