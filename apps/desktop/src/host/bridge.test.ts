import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HostBridge, hostView, parseSetUpInput, REQUIRED_FREE_BYTES, type HostBridgeOptions } from './bridge';
import { HostControlError, type HostState } from './controller';
import type { FolderCheck } from './windows';

const input = { displayName: ' Studio PC ', name: 'Sam Example', email: 'sam@example.test', password: 'correct horse' };
const config = { hostId: 'h'.repeat(43), port: 47321 };

/** A controller that records what it is asked and goes where it is told. */
function fake(initial: HostState['phase'] = 'not-set-up') {
  const calls: string[] = [];
  let state: HostState = { phase: initial };
  let listener: ((s: HostState) => void) | undefined;
  const to = async (name: string, next: HostState) => {
    calls.push(name);
    state = next;
    listener?.(state);
    return state;
  };
  const controller = {
    calls,
    saved: null as null | typeof config,
    setUpResult: { phase: 'stopped' } as HostState,
    set: (next: HostState) => void (state = next),
    state: () => state,
    onChange(l: (s: HostState) => void) {
      listener = l;
      return () => {};
    },
    initialize: () => to('initialize', state),
    async setUp() {
      controller.saved = config;
      return to('setUp', controller.setUpResult);
    },
    start: () => to('start', { phase: 'running', port: config.port, people: 0, connections: 0 }),
    stop: () => to('stop', { phase: 'stopped' }),
    retry: () => to('retry', { phase: 'running' }),
    shutdown: async () => ({ ...(await to('shutdown', { phase: 'stopped' })), mayStillRun: false }),
    config: async () => controller.saved as never,
  };
  return controller;
}

const open: FolderCheck = { freeBytes: REQUIRED_FREE_BYTES, blocked: null };

function bridge(controller = fake(), more: Partial<HostBridgeOptions> = {}) {
  return new HostBridge({ controller, checkFolder: async () => open, openLogs: async () => {}, computerName: 'PC', downloadBytes: 27, ...more });
}

test('setup input is checked, and trimmed, in the main process', () => {
  assert.deepEqual(parseSetUpInput(input), { ...input, displayName: 'Studio PC' });
  for (const bad of [
    null,
    'text',
    {},
    { ...input, displayName: '  ' },
    { ...input, name: 'a\nb' },
    { ...input, email: 'sam' },
    { ...input, email: 7 },
    { ...input, password: 'seven77' },
    { ...input, password: 'x'.repeat(1001) },
    { ...input, displayName: 'x'.repeat(101) },
  ]) {
    assert.equal(parseSetUpInput(bad), null, JSON.stringify(bad));
  }
});

test('the page gets only the fields it is meant to have', () => {
  const state = { phase: 'running', port: 47321, people: 2, connections: 3, secret: 'x', failure: undefined } as HostState;
  assert.deepEqual(hostView(state), { phase: 'running', people: 2, connections: 3 });
  assert.deepEqual(hostView({ phase: 'failed', failure: { code: 'disk_full', canRetry: true } }, 'busy'), {
    phase: 'failed',
    failure: { code: 'disk_full', canRetry: true },
    refused: 'busy',
  });
});

test('setup is followed by the first start and then by signing in to our own server, once', async () => {
  const controller = fake();
  const signedIn: unknown[] = [];
  const view = await bridge(controller, { connectOwnHost: async (host, account) => void signedIn.push([host, account]) }).setUp(input);
  assert.equal(view.phase, 'running');
  assert.deepEqual(controller.calls, ['initialize', 'setUp', 'start']);
  assert.deepEqual(signedIn, [[{ hostId: config.hostId, address: '127.0.0.1:47321' }, { email: input.email, password: input.password }]]);
});

test('a failed sign-in of our own app leaves the server running', async () => {
  const view = await bridge(fake(), {
    connectOwnHost: async () => {
      throw new Error('no');
    },
  }).setUp(input);
  assert.equal(view.phase, 'running');
  assert.equal(view.refused, undefined);
});

test('a setup that failed does not start anything', async () => {
  const controller = fake();
  controller.setUpResult = { phase: 'failed', failure: { code: 'download_failed', canRetry: true } };
  const view = await bridge(controller).setUp(input);
  assert.deepEqual(view, { phase: 'failed', failure: { code: 'download_failed', canRetry: true } });
  assert.ok(!controller.calls.includes('start'));
});

test('a synced folder, a network drive or too little space refuses setup before anything is made', async () => {
  for (const [check, refused] of [
    [{ freeBytes: 10 ** 12, blocked: 'synced_folder' }, 'synced_folder'],
    [{ freeBytes: 10 ** 12, blocked: 'network_drive' }, 'network_drive'],
    [{ freeBytes: 10 ** 12, blocked: 'linked_folder' }, 'linked_folder'],
    [{ freeBytes: REQUIRED_FREE_BYTES - 1, blocked: null }, 'not_enough_space'],
  ] as const) {
    const controller = fake();
    const view = await bridge(controller, { checkFolder: async () => check }).setUp(input);
    assert.equal(view.refused, refused);
    assert.ok(!controller.calls.includes('setUp'), refused);
  }
});

test('unknown free space does not stop setup, and a check that fails does', async () => {
  assert.equal((await bridge(fake(), { checkFolder: async () => ({ freeBytes: null, blocked: null }) }).setUp(input)).phase, 'running');
  const view = await bridge(fake(), {
    checkFolder: async () => {
      throw new Error('C:\\somewhere');
    },
  }).setUp(input);
  assert.deepEqual(view, { phase: 'not-set-up', refused: 'unexpected' });
});

test('stopping while setup is under way keeps it from going on to start', async () => {
  const controller = fake();
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  controller.setUp = async () => {
    controller.calls.push('setUp');
    await held;
    return { phase: 'stopped' };
  };
  const made = bridge(controller);
  const setup = made.setUp(input);
  await new Promise((resolve) => setImmediate(resolve));
  const stopping = made.stop();
  release();
  await Promise.all([setup, stopping]);
  assert.ok(!controller.calls.includes('start'));
});

test('stopping while the folder is being checked means setup never begins', async () => {
  const controller = fake();
  let release!: (check: FolderCheck) => void;
  const made = bridge(controller, { checkFolder: () => new Promise((resolve) => (release = resolve)) });
  const setup = made.setUp(input);
  await new Promise((resolve) => setImmediate(resolve));
  await made.stop();
  release(open);
  await setup;
  assert.ok(!controller.calls.includes('setUp'));
});

test('a refusal comes back as a code, and no error text with it', async () => {
  const controller = fake();
  controller.start = async () => {
    throw new HostControlError('busy');
  };
  controller.stop = async () => {
    throw new Error('C:\\Users\\someone went wrong');
  };
  const made = bridge(controller);
  assert.deepEqual(await made.start(), { phase: 'not-set-up', refused: 'busy' });
  assert.deepEqual(await made.stop(), { phase: 'not-set-up', refused: 'unexpected' });
});

test('try again starts a finished setup and only looks again at an unfinished one', async () => {
  const unfinished = fake('failed');
  await bridge(unfinished).retry();
  assert.deepEqual(unfinished.calls, ['initialize', 'initialize']);
  const finished = fake('failed');
  finished.saved = config;
  await bridge(finished).retry();
  assert.deepEqual(finished.calls, ['initialize', 'retry']);
});

test('check() reports what setup needs', async () => {
  assert.deepEqual(await bridge().check(), { freeBytes: REQUIRED_FREE_BYTES, blocked: null, requiredBytes: 5 * 1024 ** 3, downloadBytes: 27, computerName: 'PC' });
});

test('quitting waits for the controller, but only so long', async () => {
  assert.equal(await bridge().shutdown(), 'stopped');
  const left = fake();
  left.shutdown = async () => ({ phase: 'failed', mayStillRun: true });
  assert.equal(await bridge(left).shutdown(), 'may_still_run');
  const stuck = fake();
  stuck.shutdown = () => new Promise(() => {});
  assert.equal(await bridge(stuck).shutdown(20), 'timed_out');
});
