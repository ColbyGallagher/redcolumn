import assert from 'node:assert/strict';
import test from 'node:test';
import type { DesktopSignInError, DesktopSignInResult } from '../desktop/host.ts';
import type { ServerModeConfig } from './config.ts';
import { loadDesktopServerConfig } from './desktopServer.ts';
import { directSignInClient, usesDirectSignIn } from './directSignIn.ts';
import type { ServerAddress } from './serverAddress.ts';
import { submitSignIn, type SignInFields } from './signInStep.ts';

const HOSTED: ServerAddress = { storageKey: `host:${'A'.repeat(43)}`, origin: 'https://office-pc:47321', relocate: async () => {}, refresh: async () => {} };
const ORDINARY: ServerAddress = { storageKey: 'https://review.example.com', origin: 'https://review.example.com' };
const user = { id: 'u1', email: 'alex@example.test', name: 'Alex', role: 'user' as const, isAdmin: false };
const password: SignInFields = { email: ' alex@example.test ', password: 'correct horse', challengeToken: null, code: '', codeMode: 'authenticator' };
const code: SignInFields = { ...password, password: '', challengeToken: 'challenge', code: '123 456' };

const served = (auth: object) => async () => new Response(JSON.stringify({ mode: 'server', version: '1.0.0', auth }), { headers: { 'content-type': 'application/json' } });

test('the form is for a hosted server that takes it; an ordinary one that claims to keeps the browser', async () => {
  const claims = served({ local: true, desktopDirect: true });
  const config = await loadDesktopServerConfig(ORDINARY, claims);
  assert.deepEqual(config.auth, { local: true });
  assert.equal(usesDirectSignIn(config, ORDINARY), false);
  // Even given a config that says so, as while the window is changing server.
  assert.equal(usesDirectSignIn({ ...config, auth: { local: true, desktopDirect: true } }, ORDINARY), false);

  const hosted = await loadDesktopServerConfig(HOSTED, claims);
  assert.equal(usesDirectSignIn(hosted, HOSTED), true);
  for (const auth of [{ local: true }, { local: true, desktopDirect: 'yes' }]) {
    assert.equal(usesDirectSignIn(await loadDesktopServerConfig(HOSTED, served(auth)), HOSTED), false);
  }
  // Not answering: the browser could not reach it either.
  const silent = await loadDesktopServerConfig(HOSTED, async () => Promise.reject(new TypeError('no answer')));
  assert.equal(usesDirectSignIn(silent, HOSTED), true);
  assert.equal(usesDirectSignIn({ ...silent, auth: { local: false } } as ServerModeConfig, HOSTED), false);
  assert.equal(usesDirectSignIn(silent, null), false);
});

function bridge(...results: (DesktopSignInResult | Error)[]) {
  const calls: unknown[][] = [];
  const next = async (...args: unknown[]) => {
    calls.push(args);
    const result = results.shift()!;
    if (result instanceof Error) throw result;
    return result;
  };
  return { calls, signInDirect: next, signInCode: next };
}

test('password, then the code step, then signed in', async () => {
  const b = bridge({ mfaRequired: true, challengeToken: 'challenge' }, { user });
  const client = directSignInClient(b, { storageKey: HOSTED.storageKey });
  assert.deepEqual(await submitSignIn(client, password), { kind: 'code', challengeToken: 'challenge' });
  assert.deepEqual(await submitSignIn(client, code), { kind: 'signed-in', user });
  assert.deepEqual(b.calls, [
    [HOSTED.storageKey, 'alex@example.test', 'correct horse'],
    [HOSTED.storageKey, 'challenge', '123456'],
  ]);
});

test('each refusal has a message of its own, and only an expired challenge starts again', async () => {
  const errors: DesktopSignInError[] = [
    'credentials', 'code', 'expired', 'too-many', 'unreachable', 'wrong-computer', 'off', 'two-factor-unavailable', 'interrupted', 'failed',
  ];
  const messages = new Set<string>();
  for (const error of errors) {
    const step = await submitSignIn(directSignInClient(bridge({ error }), { storageKey: HOSTED.storageKey }), code);
    assert.equal(step.kind, 'error');
    if (step.kind !== 'error') continue;
    assert.equal(step.restart, error === 'expired', error);
    assert.ok(!step.message.includes('('), `${error}: ${step.message}`);
    messages.add(step.message);
  }
  assert.equal(messages.size, errors.length);
  // On the password step there is nothing to go back from.
  const step = await submitSignIn(directSignInClient(bridge({ error: 'expired' }), { storageKey: HOSTED.storageKey }), password);
  assert.equal(step.kind === 'error' && step.restart, false);
});

test('a refused request shows nothing of what was typed', async () => {
  const client = directSignInClient(bridge(new Error('refused correct horse')), { storageKey: HOSTED.storageKey });
  const step = await submitSignIn(client, password);
  assert.equal(step.kind === 'error' && step.message, 'Sign-in failed.');
});

test('changing server: nothing is sent to it, and a late answer signs nobody in', async () => {
  const workspace = { storageKey: HOSTED.storageKey };
  const b = bridge({ user });
  const client = directSignInClient(b, workspace);
  workspace.storageKey = ORDINARY.storageKey;
  assert.equal((await submitSignIn(client, password)).kind, 'error');
  assert.deepEqual(b.calls, []);

  workspace.storageKey = HOSTED.storageKey;
  const late = directSignInClient(
    { signInDirect: async () => ((workspace.storageKey = ORDINARY.storageKey), { user }), signInCode: b.signInCode },
    workspace,
  );
  assert.equal((await submitSignIn(late, password)).kind, 'error');
});
