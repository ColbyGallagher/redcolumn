import assert from 'node:assert/strict';
import test from 'node:test';
import type { DesktopSignInError, DesktopSignInResult } from '../desktop/host.ts';
import { browserSignIn, loadDesktopServerConfig, unlessServerChanged } from './desktopServer.ts';
import { directSignInClient, signInMethod } from './directSignIn.ts';
import type { ServerAddress } from './serverAddress.ts';
import { submitSignIn, type SignInFields } from './signInStep.ts';

const HOSTED: ServerAddress = { storageKey: `host:${'A'.repeat(43)}`, origin: 'https://office-pc:47321', relocate: async () => {}, refresh: async () => {} };
const ORDINARY: ServerAddress = { storageKey: 'https://review.example.com', origin: 'https://review.example.com' };
const user = { id: 'u1', email: 'alex@example.test', name: 'Alex', role: 'user' as const, isAdmin: false };
const password: SignInFields = { email: ' alex@example.test ', password: 'correct horse', challengeToken: null, code: '', codeMode: 'authenticator' };
const code: SignInFields = { ...password, password: '', challengeToken: 'challenge', code: '123 456' };

const served = (auth: object) => async () => new Response(JSON.stringify({ mode: 'server', version: '1.0.0', auth }), { headers: { 'content-type': 'application/json' } });

test('the form is for a hosted server that takes it, which is never offered the browser', async () => {
  const claims = served({ local: true, desktopDirect: true });
  const config = await loadDesktopServerConfig(ORDINARY, claims);
  assert.deepEqual(config.auth, { local: true });
  assert.equal(signInMethod(config, ORDINARY), 'browser');
  // Even given a config that says so, as while the window is changing server.
  assert.equal(signInMethod({ ...config, auth: { local: true, desktopDirect: true } }, ORDINARY), 'browser');

  const hosted = await loadDesktopServerConfig(HOSTED, claims);
  assert.equal(signInMethod(hosted, HOSTED), 'form');
  // Its certificate is not one the browser takes, so there is no browser to fall back on.
  for (const auth of [{ local: true }, { local: true, desktopDirect: 'yes' }, { local: false }]) {
    assert.equal(signInMethod(await loadDesktopServerConfig(HOSTED, served(auth)), HOSTED), 'unsupported');
  }
  // The config of the server the window was on a moment ago says nothing about this one.
  assert.equal(signInMethod(config, HOSTED), 'form');
  // Not answering: the main process asks again when the form is sent.
  const silent = await loadDesktopServerConfig(HOSTED, async () => Promise.reject(new TypeError('no answer')));
  assert.equal(signInMethod(silent, HOSTED), 'form');
  assert.equal(signInMethod(silent, null), 'browser');
});

test('what is loaded for one server is dropped once the window is on another', async () => {
  const workspace = { storageKey: HOSTED.storageKey };
  assert.equal(await unlessServerChanged(workspace, async () => 'config'), 'config');
  const move = () => {
    workspace.storageKey = ORDINARY.storageKey;
  };
  assert.equal(await unlessServerChanged(workspace, async () => (move(), 'config')), null);
  workspace.storageKey = HOSTED.storageKey;
  assert.equal(await unlessServerChanged(workspace, async () => (move(), Promise.reject(new Error('late')))), null);
  // Still on it: the failure is the caller's to show.
  await assert.rejects(unlessServerChanged(workspace, async () => Promise.reject(new Error('refused'))), /refused/);
});

test('a browser sign-in that could not be saved is said in words, without the app’s own', async () => {
  const fails = (text: string) => ({ signIn: async () => Promise.reject(new Error(`Error invoking remote method 'servers:sign-in': Error: ${text}`)) });
  await assert.rejects(browserSignIn({ storageKey: ORDINARY.storageKey }, fails('sign-in-not-saved')), {
    message: 'Sign-in could not be saved on this computer, so you are not signed in. Check that the disk is not full, then try again.',
  });
  await assert.rejects(browserSignIn({ storageKey: ORDINARY.storageKey }, fails('other')), /other/);
});

test('a browser sign-in signs nobody in once the window is on another server', async () => {
  const workspace = { storageKey: ORDINARY.storageKey };
  const asked: string[] = [];
  const answer = (move: boolean) => ({
    signIn: async (server: string) => {
      asked.push(server);
      if (move) workspace.storageKey = HOSTED.storageKey;
      return { origin: server, user };
    },
  });
  assert.deepEqual(await browserSignIn(workspace, answer(false)), user);
  assert.equal(await browserSignIn(workspace, answer(true)), null);
  assert.deepEqual(asked, [ORDINARY.storageKey, ORDINARY.storageKey]);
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

test('a host that takes no password from the app is named as the other computer', async () => {
  const step = await submitSignIn(directSignInClient(bridge({ error: 'off' }), { storageKey: HOSTED.storageKey }), password);
  assert.equal(
    step.kind === 'error' && step.message,
    'The computer hosting this workspace does not allow sign-in from the app. Ask the person hosting it to update redcolumn, then restart redcolumn here.',
  );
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
