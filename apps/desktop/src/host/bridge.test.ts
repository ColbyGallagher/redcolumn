import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HostBridge, hostView, parseSetUpInput, REQUIRED_FREE_BYTES, type ConnectResult, type HostBridgeOptions } from './bridge';
import { HostControlError, type HostState } from './controller';
import type { FolderCheck } from './windows';

const details = { displayName: ' Studio PC ', name: 'Sam Example', email: 'sam@example.test', password: 'correct horse' };
const input = { ...details, termsAccepted: true };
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
    reach: false,
    reachable: () => controller.reach,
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
    mayStillRun: async () => false,
    config: async () => controller.saved as never,
    updateConfig: async (change: (config: never) => unknown) => (controller.saved = change(controller.saved as never) as never) as never,
  };
  return controller;
}

const settle = () => new Promise((resolve) => setImmediate(resolve));
const open: FolderCheck = { freeBytes: REQUIRED_FREE_BYTES, blocked: null };

function bridge(controller = fake(), more: Partial<HostBridgeOptions> = {}) {
  return new HostBridge({ controller, checkFolder: async () => open, openLogs: async () => {}, computerName: 'PC', downloadBytes: 27, ...more });
}

test('setup input is checked, and trimmed, in the main process', () => {
  assert.deepEqual(parseSetUpInput(input), { ...details, displayName: 'Studio PC' });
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
    { ...input, displayName: 'x'.repeat(65) },
    { ...input, displayName: 'Studio\u200bPC' },
    { ...input, displayName: 'Studio\u202ePC' },
    { ...input, displayName: 'Studio\u3164' },
    { ...input, name: 'Sam\tExample' },
    details,
    { ...input, termsAccepted: 'yes' },
  ]) {
    assert.equal(parseSetUpInput(bad), null, JSON.stringify(bad));
  }
  assert.equal(parseSetUpInput({ ...input, displayName: `${'x'.repeat(64)}\t` })?.displayName, 'x'.repeat(64));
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

test('who may create projects is told to the page, and a change is checked before it is made', async () => {
  const controller = fake('running');
  const asked: string[] = [];
  let choice: 'admins' | 'everyone' = 'admins';
  let refusal: HostControlError | null = null;
  Object.assign(controller, {
    projectCreation: () => choice,
    setProjectCreation: async (value: 'admins' | 'everyone') => {
      asked.push(value);
      if (refusal) throw refusal;
      choice = value;
      return controller.state();
    },
  });
  const made = bridge(controller);
  assert.equal((await made.state()).projectCreation, 'admins');
  for (const value of [undefined, 'Everyone', true, { value: 'everyone' }]) {
    assert.equal((await made.setProjectCreation(value)).refused, 'invalid_input', JSON.stringify(value));
  }
  assert.deepEqual(asked, []);
  assert.equal((await made.setProjectCreation('everyone')).projectCreation, 'everyone');
  refusal = new HostControlError('not_applied');
  assert.equal((await made.setProjectCreation('admins')).refused, 'not_applied');
  assert.deepEqual(asked, ['everyone', 'admins']);
});

test('the page is told what the server still does when that is not the saved choice', async () => {
  const controller = fake('running');
  let active: 'admins' | 'everyone' | undefined = 'everyone';
  Object.assign(controller, { projectCreation: () => 'admins' as const, activeProjectCreation: () => active });
  const made = bridge(controller);
  assert.equal((await made.state()).activeProjectCreation, 'everyone');
  active = undefined;
  assert.equal('activeProjectCreation' in (await made.state()), false);
});

test('setup is followed by the first start and then by signing in to our own server, once', async () => {
  const controller = fake();
  const signedIn: unknown[] = [];
  const made = bridge(controller, {
    connectOwnHost: async (host, account) => {
      signedIn.push([host, account]);
      return 'connected';
    },
  });
  const view = await made.setUp(input);
  await settle();
  assert.equal((await made.state()).ownHost, 'connected');
  assert.equal(view.phase, 'running');
  assert.deepEqual(controller.calls, ['initialize', 'setUp', 'start']);
  assert.deepEqual(signedIn, [[{ hostId: config.hostId, addresses: ['127.0.0.1:47321'] }, { email: input.email, password: input.password }]]);
});

test('a failed sign-in of our own app leaves the server running', async () => {
  const made = bridge(fake(), {
    connectOwnHost: async () => {
      throw new Error('no');
    },
  });
  const view = await made.setUp(input);
  assert.equal(view.phase, 'running');
  assert.equal(view.refused, undefined);
  await settle();
  assert.equal((await made.state()).ownHost, 'failed');
});

test('signing in never holds up setup, has a time limit, and can be asked for again without the password', async () => {
  const accounts: unknown[] = [];
  const seen: unknown[] = [];
  const made = bridge(fake(), {
    connectLimitMs: 20,
    connectOwnHost: (_host, account) => {
      accounts.push(account);
      return account ? new Promise(() => {}) : Promise.resolve('needs_sign_in' as const);
    },
  });
  made.onChange((view) => seen.push(view.ownHost));
  const view = await made.setUp(input);
  assert.equal(view.phase, 'running');
  assert.equal(view.ownHost, 'connecting');
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal((await made.state()).ownHost, 'failed');
  assert.equal((await made.connect()).ownHost, 'connecting');
  await settle();
  assert.equal((await made.state()).ownHost, 'needs_sign_in');
  assert.equal(accounts[1], null);
  assert.equal(seen.at(-1), 'needs_sign_in');
});

test('between setup and the first start the state says starting, not stopped', async () => {
  const controller = fake();
  let release!: () => void;
  const start = controller.start;
  controller.start = () => new Promise<void>((resolve) => (release = resolve)).then(start);
  const made = bridge(controller);
  const seen: string[] = [];
  made.onChange((view) => seen.push(view.phase));
  const setup = made.setUp(input);
  await settle();
  assert.equal((await made.state()).phase, 'starting');
  assert.deepEqual(seen, ['starting']);
  release();
  assert.equal((await setup).phase, 'running');
});

test('a folder or path that cannot be checked or used is said by check(), before anything is typed', async () => {
  const failing = (code?: string) => async () => {
    throw Object.assign(new Error('C:\\somewhere'), { code });
  };
  assert.equal((await bridge(fake(), { checkFolder: failing() }).check()).blocked, 'check_failed');
  assert.equal((await bridge(fake(), { checkPaths: failing('unsupported_path') }).check()).blocked, 'unsupported_path');
  assert.equal((await bridge(fake(), { checkPaths: failing('path_check_failed') }).check()).blocked, 'check_failed');
  assert.equal((await bridge(fake(), { checkPaths: async () => {} }).check()).blocked, null);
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

test('a later start signs this app in again, with no password', async () => {
  const controller = fake('stopped');
  controller.saved = config;
  const accounts: unknown[] = [];
  const made = bridge(controller, {
    connectOwnHost: async (_host, account) => {
      accounts.push(account);
      return 'connected';
    },
  });
  await made.start();
  await settle();
  const view = await made.state();
  assert.deepEqual(accounts, [null]);
  assert.equal(view.ownHost, 'connected');
  assert.equal(view.server, `host:${config.hostId}`);
});

test('what it says of this app’s own sign-in is what is so now, and nothing once stopped', async () => {
  const controller = fake('stopped');
  controller.saved = config;
  let signedIn = false;
  const made = bridge(controller, { connectOwnHost: async () => 'needs_sign_in', signedIn: () => signedIn });
  await made.start();
  await settle();
  assert.equal((await made.state()).ownHost, 'needs_sign_in');
  signedIn = true;
  assert.equal((await made.state()).ownHost, 'connected');
  signedIn = false;
  assert.equal((await made.state()).ownHost, 'needs_sign_in');
  await made.stop();
  const stopped = await made.state();
  assert.equal(stopped.ownHost, undefined);
  assert.equal(stopped.server, undefined);
});

test('a start that does not end running signs nothing in', async () => {
  const controller = fake('stopped');
  controller.saved = config;
  controller.start = async () => ({ phase: 'failed', failure: { code: 'disk_full', canRetry: true } });
  let asked = 0;
  const made = bridge(controller, { connectOwnHost: async () => (asked++, 'connected') });
  await made.start();
  await settle();
  assert.equal(asked, 0);
});

/** A running host whose sign-ins are answered by hand. */
async function signingIn(more: Partial<HostBridgeOptions> = {}) {
  const controller = fake('stopped');
  controller.saved = config;
  const attempts: { account: unknown; signal: AbortSignal; answer: (result: ConnectResult) => void }[] = [];
  const made = bridge(controller, {
    connectOwnHost: (_host, account, signal) => new Promise((answer) => attempts.push({ account, signal, answer })),
    ...more,
  });
  await made.start();
  await settle();
  return { controller, made, attempts };
}

test('stopping gives up a sign-in, and what it says later is not about the next start', async () => {
  const { made, attempts } = await signingIn();
  await made.stop();
  assert.equal(attempts[0]!.signal.aborted, true);
  await made.start();
  await settle();
  assert.equal(attempts.length, 2);
  attempts[0]!.answer('failed');
  await settle();
  assert.equal((await made.state()).ownHost, 'connecting');
  attempts[1]!.answer('connected');
  await settle();
  assert.equal((await made.state()).ownHost, 'connected');
});

test('only one sign-in is under way at a time', async () => {
  const { made, attempts } = await signingIn();
  await made.connect();
  await settle();
  assert.equal(attempts.length, 1);
});

test('a sign-in that could not be checked is not called connected, nor is a taken address', async () => {
  for (const result of ['failed', 'address_in_use'] as const) {
    const { made, attempts } = await signingIn({ signedIn: () => true });
    attempts[0]!.answer(result);
    await settle();
    assert.equal((await made.state()).ownHost, result);
  }
});

test('trying again signs this app in again, with no password', async () => {
  const controller = fake('failed');
  controller.saved = config;
  const accounts: unknown[] = [];
  const made = bridge(controller, { connectOwnHost: async (_host, account) => (accounts.push(account), 'connected') });
  await made.retry();
  await settle();
  assert.deepEqual(accounts, [null]);
});

test('this app’s own sign-in is still told while a backup runs', async () => {
  const { controller, made, attempts } = await signingIn();
  attempts[0]!.answer('connected');
  await settle();
  controller.set({ phase: 'backing-up' });
  assert.equal((await made.state()).ownHost, 'connected');
});

test('says whether other computers can reach it, only while it runs', async () => {
  const controller = fake('stopped');
  controller.saved = config;
  const made = bridge(controller);
  assert.equal((await made.state()).reachable, undefined);
  assert.equal((await made.start()).reachable, false);
  controller.reach = true;
  assert.equal((await made.state()).reachable, true);
});

test('keeping the computer awake is on until it is turned off, and only a yes or no is taken', async () => {
  const controller = fake('stopped');
  controller.saved = { ...config, keepAwake: true } as never;
  const made = bridge(controller);
  const seen: string[] = [];
  made.onChange((view) => seen.push(view.phase));
  assert.deepEqual(await made.settings(), { keepAwake: true, startAtSignIn: null });
  assert.deepEqual(await made.setKeepAwake('no'), { keepAwake: true, startAtSignIn: null });
  assert.deepEqual(seen, []);
  assert.deepEqual(await made.setKeepAwake(false), { keepAwake: false, startAtSignIn: null });
  // Told, so that the hold on the computer's sleep is let go at once.
  assert.deepEqual(seen, ['stopped']);
});

test('starting at sign-in is set in Windows, only for a host that is set up', async () => {
  const controller = fake('stopped');
  let entry = false;
  const made = bridge(controller, { loginItem: { read: () => entry, write: (on) => (entry = on) } });
  assert.equal((await made.setStartAtSignIn(true)).startAtSignIn, false);
  controller.saved = { ...config, startWithWindows: false } as never;
  assert.equal((await made.setStartAtSignIn('yes')).startAtSignIn, false);
  assert.equal((await made.setStartAtSignIn(true)).startAtSignIn, true);
  assert.equal((controller.saved as never as { startWithWindows: boolean }).startWithWindows, true);
});

test('what the notification area asks of the page is taken once', () => {
  const made = bridge();
  let told = 0;
  made.onRequest(() => told++);
  made.request('invite');
  assert.equal(told, 1);
  assert.equal(made.takeRequest(), 'invite');
  assert.equal(made.takeRequest(), null);
});

test('that hosting carries on is said once for a host', async () => {
  const controller = fake('stopped');
  const made = bridge(controller);
  assert.equal(await made.firstStillHosting(), false);
  controller.saved = { ...config } as never;
  assert.equal(await made.firstStillHosting(), true);
  assert.equal(await made.firstStillHosting(), false);
});

test('counts what is asked of hosting, but not quitting', async () => {
  const b = bridge();
  assert.equal(b.askCount(), 0);
  await b.start();
  await b.stop();
  await b.retry();
  await b.setUp({});
  assert.equal(b.askCount(), 4);
  await b.shutdown();
  assert.equal(b.askCount(), 4);
});

test('a sign-in start that finds the app running starts hosting only where it is set up and stopped', async () => {
  for (const [phase, starts] of [['stopped', true], ['not-set-up', false], ['running', false], ['failed', false]] as const) {
    const controller = fake(phase);
    const b = bridge(controller);
    await b.startIfStopped();
    assert.equal(controller.calls.includes('start'), starts, phase);
  }
});
