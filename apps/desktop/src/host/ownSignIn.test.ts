import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DirectSignInResult } from '../directSignIn';
import { ownHost, type OwnServers } from './ownSignIn';

const HOST_ID = 'h'.repeat(43);
const HOST = { hostId: HOST_ID, addresses: ['127.0.0.1:47321'] };
const ORIGIN = 'https://127.0.0.1:47321';
const ACCOUNT = { email: 'sam@example.test', password: 'correct horse' };
const USER = { id: 'u1', email: ACCOUNT.email, name: 'Sam Example', role: 'admin' as const, isAdmin: true };

interface World {
  added: 'added' | 'not-allowed' | 'address-in-use' | 'unreachable';
  signedIn: boolean;
  selected: string | null;
  token: 'live' | 'ended' | 'unreachable';
  answer: DirectSignInResult;
  codeAnswer: DirectSignInResult;
}

function servers(more: Partial<World> = {}) {
  const world: World = { added: 'added', signedIn: false, selected: null, token: 'live', answer: { user: USER }, codeAnswer: { user: USER }, ...more };
  const calls: unknown[][] = [];
  let listed = false;
  const state = () => ({
    servers: listed ? [{ origin: ORIGIN, hostId: HOST_ID, name: null, preset: false, signedIn: world.signedIn, user: world.signedIn ? USER : null, needsReload: true }] : [],
    selectedOrigin: world.selected,
    managed: { allowedServers: null, presetServers: [], canAdd: true },
  });
  const made: OwnServers = {
    list: state,
    setOwnHost: (own) => void calls.push(['own', own]),
    async addHostedServer(input) {
      calls.push(['add', input]);
      if (world.added !== 'added') return { result: world.added };
      listed = true;
      return { result: 'added', origin: ORIGIN, state: state() };
    },
    async select(name) {
      calls.push(['select', name]);
      world.selected = ORIGIN;
      return state();
    },
    async getAccessToken() {
      if (world.token === 'unreachable') throw new Error('The server cannot be reached.');
      if (world.token === 'live') return { accessToken: 'a', expiresAt: 0, user: USER };
      world.signedIn = false;
      return null;
    },
    async signInDirect(name, email, password) {
      calls.push(['sign-in', name, email, password]);
      if ('user' in world.answer) world.signedIn = true;
      return world.answer;
    },
  };
  made.signInCode = async (name, token, code) => {
    calls.push(['code', name, token, code]);
    return world.codeAnswer;
  };
  return { made, calls, world };
}

const connect = (s: ReturnType<typeof servers>, account: typeof ACCOUNT | null = ACCOUNT, signal = new AbortController().signal) =>
  ownHost(s.made).connect(HOST, account, signal);

test('adds its own server, chooses it when no other is, and signs in with the account just made', async () => {
  const s = servers();
  const own = ownHost(s.made);
  assert.equal(own.userId(), null);
  assert.equal(await own.connect(HOST, ACCOUNT, new AbortController().signal), 'connected');
  assert.deepEqual(s.calls, [['own', HOST], ['add', HOST], ['select', `host:${HOST_ID}`], ['sign-in', `host:${HOST_ID}`, ACCOUNT.email, ACCOUNT.password]]);
  assert.equal(own.userId(), 'u1');
});

test('leaves the chosen server alone, and a live sign-in too', async () => {
  const s = servers({ selected: 'https://reviews.example.test', signedIn: true });
  assert.equal(await connect(s), 'connected');
  assert.deepEqual(s.calls, [['own', HOST], ['add', HOST]]);
});

test('signs in again where the kept sign-in has ended', async () => {
  const s = servers({ signedIn: true, token: 'ended' });
  assert.equal(await connect(s), 'connected');
  assert.equal(s.calls.at(-1)![0], 'sign-in');
});

test('says why it could not, and sends no password where it was not added', async () => {
  for (const [added, result] of [['not-allowed', 'not_allowed'], ['address-in-use', 'address_in_use'], ['unreachable', 'failed']] as const) {
    const s = servers({ added });
    assert.equal(await connect(s), result);
    assert.deepEqual(s.calls, [['own', HOST], ['add', HOST]]);
  }
});

test('two-factor, a refused password and no account all leave the signing in to the person', async () => {
  assert.equal(await connect(servers({ answer: { mfaRequired: true, challengeToken: 'c' } })), 'needs_sign_in');
  assert.equal(await connect(servers({ answer: { error: 'credentials' } })), 'needs_sign_in');
  assert.equal(await connect(servers({ answer: { error: 'unreachable' } })), 'failed');
  const s = servers();
  assert.equal(await connect(s, null), 'needs_sign_in');
  assert.ok(!s.calls.some(([name]) => name === 'sign-in'));
});

test('a kept sign-in that cannot be looked at is not signed in over', async () => {
  const s = servers({ signedIn: true, token: 'unreachable' });
  assert.equal(await connect(s), 'failed');
  assert.deepEqual(s.calls.map(([name]) => name), ['own', 'add', 'select']);
});

test('once given up on, nothing more is sent', async () => {
  const s = servers();
  const limit = new AbortController();
  const add = s.made.addHostedServer;
  s.made.addHostedServer = async (input) => {
    limit.abort();
    return add(input);
  };
  assert.equal(await connect(s, ACCOUNT, limit.signal), 'failed');
  assert.deepEqual(s.calls.map(([name]) => name), ['own', 'add']);
});

test('a later look does not choose the server again: the person may have disconnected', async () => {
  const s = servers({ signedIn: true });
  assert.equal(await connect(s, null), 'connected');
  assert.ok(!s.calls.some(([name]) => name === 'select'));
});

test('given up on while a kept sign-in is looked at, no password is sent', async () => {
  const s = servers({ signedIn: true, token: 'ended' });
  const limit = new AbortController();
  const get = s.made.getAccessToken;
  s.made.getAccessToken = async (name) => {
    limit.abort();
    return get(name);
  };
  assert.equal(await connect(s, ACCOUNT, limit.signal), 'failed');
  assert.ok(!s.calls.some(([name]) => name === 'sign-in'));
});

const typed = (s: ReturnType<typeof servers>, own = ownHost(s.made)) => own.connect(HOST, ACCOUNT, new AbortController().signal, true);

test('a typed password is signed in with even where a sign-in is kept, and a wrong one is said', async () => {
  const s = servers({ signedIn: true, selected: ORIGIN });
  assert.equal(await typed(s), 'connected');
  assert.equal(s.calls.at(-1)![0], 'sign-in');
  assert.equal(await typed(servers({ answer: { error: 'credentials' } })), 'wrong_password');
  assert.equal(await typed(servers({ answer: { error: 'too-many' } })), 'too_many');
});

test('a two-factor code is asked for, and finishes the sign-in', async () => {
  const s = servers({ answer: { mfaRequired: true, challengeToken: 'challenge-1' }, codeAnswer: { error: 'code' } });
  const own = ownHost(s.made);
  const signal = new AbortController().signal;
  assert.equal(await own.code('123456', signal), 'needs_sign_in');
  assert.equal(await typed(s, own), 'code_needed');
  assert.equal(await own.code('000000', signal), 'wrong_code');
  s.world.codeAnswer = { user: USER };
  assert.equal(await own.code('123456', signal), 'connected');
  assert.deepEqual(s.calls.at(-1), ['code', `host:${HOST_ID}`, 'challenge-1', '123456']);
  assert.equal(await own.code('123456', signal), 'needs_sign_in');
});

test('a sign-in kept for a host is told without asking it', async () => {
  const s = servers({ signedIn: true });
  const own = ownHost(s.made);
  assert.equal(own.signedInTo(HOST_ID), false);
  await own.connect(HOST, null, new AbortController().signal);
  assert.equal(own.signedInTo(HOST_ID), true);
  assert.equal(own.signedInTo('another'), false);
});
