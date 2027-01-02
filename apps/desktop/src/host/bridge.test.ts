import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HostBridge, hostView, parseSetUpInput, REQUIRED_FREE_BYTES, type ConnectResult, type HostBridgeOptions } from './bridge';
import { FakeClock } from '../../test/fake-clock';
import { HostControlError, type HostState } from './controller';
import type { FolderCheck } from './windows';

const details = { displayName: ' Studio PC ', name: 'Sam Example', email: 'sam@example.test', password: 'correct horse' };
const input = { ...details, termsAccepted: true };
const config = { hostId: 'h'.repeat(43), port: 47321, displayName: 'Studio PC' };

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
    asked: [] as Record<string, unknown>[],
    /** What each account task answers. */
    answers: {} as Record<string, unknown>,
    async accounts(request: { task: string }) {
      controller.asked.push(request);
      return (controller.answers[request.task] ?? { ok: true }) as never;
    },
    set: (next: HostState) => void (state = next),
    /** As `set`, and told, as the controller tells each change. */
    report: (next: HostState) => {
      state = next;
      listener?.(state);
    },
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
    idle: () => true,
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
  assert.deepEqual(signedIn, [[{ hostId: config.hostId, name: 'Studio PC', addresses: ['127.0.0.1:47321'] }, { email: input.email, password: input.password }]]);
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
  // The list of steps says where it failed. This bridge signs nothing in, so it ends at the server.
  assert.deepEqual(view, {
    phase: 'failed',
    failure: { code: 'download_failed', canRetry: true },
    run: {
      kind: 'setup',
      steps: [
        { id: 'program', mark: 'failed' },
        { id: 'database', mark: 'todo' },
        { id: 'account', mark: 'todo' },
        { id: 'server', mark: 'todo' },
      ],
    },
  });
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
  // Refused, so nothing was asked of hosting.
  await b.setUp({});
  assert.equal(b.askCount(), 3);
  await b.shutdown();
  assert.equal(b.askCount(), 3);
});

test('a sign-in start that finds the app running starts hosting only where it is set up and stopped', async () => {
  for (const [phase, starts] of [['stopped', true], ['not-set-up', false], ['running', false], ['failed', false]] as const) {
    const controller = fake(phase);
    const b = bridge(controller);
    await b.startIfStopped();
    assert.equal(controller.calls.includes('start'), starts, phase);
  }
});

/** The whole of hosting (backup-service.ts), over the same stand-in controller. */
function whole(controller = fake('stopped')) {
  const calls: string[] = [];
  let work: 'restore' | 'workspace' | null = null;
  let activity = () => {};
  const backups: NonNullable<HostBridgeOptions['backups']> = {
    initialize: () => (calls.push('initialize'), controller.initialize()),
    stop: () => (calls.push('stop'), controller.stop()),
    shutdown: () => (calls.push('shutdown'), controller.shutdown()),
    mayStillRun: async () => work !== null,
    working: () => work,
    onActivity: (listener) => ((activity = listener), () => {}),
    onReplaced: () => () => {},
    wake: async () => void calls.push('wake'),
    updateRefused: () => null,
  };
  const working = (kind: typeof work) => ((work = kind), activity());
  return { controller, backups, calls, working };
}

test('where there are backups, the start, the stops, waking and what may still run go through them', async () => {
  const w = whole();
  const made = bridge(w.controller, { backups: w.backups });
  await made.state();
  await made.wake();
  await made.stop();
  assert.equal(await made.mayStillRun(), false);
  w.working('restore');
  assert.equal(await made.mayStillRun(), true);
  await made.shutdown();
  assert.deepEqual(w.calls, ['initialize', 'wake', 'stop', 'shutdown']);
});

test('the page and the app are told when a restore begins and ends, and not for each step of it', async () => {
  const w = whole();
  const made = bridge(w.controller, { backups: w.backups });
  await made.state();
  const told: unknown[] = [];
  made.onChange((view) => told.push(view.busy ?? null));
  w.working('restore');
  w.working('restore');
  assert.equal(made.current().busy, 'restore');
  w.working(null);
  assert.deepEqual(told, ['restore', null]);
});

test('a setting that host.json refuses says why, and Windows is not changed', async () => {
  for (const [error, refused] of [[new HostControlError('busy'), 'busy'], [new Error('disk full'), 'not_saved']] as const) {
    const controller = fake('stopped');
    controller.saved = { ...config, keepAwake: true, startWithWindows: false } as never;
    controller.updateConfig = async () => Promise.reject(error);
    const written: boolean[] = [];
    const made = bridge(controller, { loginItem: { read: () => false, write: (on) => (written.push(on), on) } });
    assert.deepEqual(await made.setStartAtSignIn(true), { keepAwake: true, startAtSignIn: false, refused });
    assert.deepEqual(await made.setKeepAwake(false), { keepAwake: true, startAtSignIn: false, refused });
    assert.deepEqual(written, []);
    assert.deepEqual(await made.settings(), { keepAwake: true, startAtSignIn: false }, 'said once');
  }
});

test('where Windows refuses the change, host.json keeps what Windows has', async () => {
  for (const write of [() => false, () => assert.fail('registry')]) {
    const controller = fake('stopped');
    controller.saved = { ...config, keepAwake: true, startWithWindows: false } as never;
    const made = bridge(controller, { loginItem: { read: () => false, write } });
    assert.deepEqual(await made.setStartAtSignIn(true), { keepAwake: true, startAtSignIn: false, refused: 'startup_refused' });
    assert.equal((controller.saved as never as { startWithWindows: boolean }).startWithWindows, false);
  }
});

test('after another workspace is put in place, the Windows login item is made to match it', async () => {
  for (const [saved, was, written] of [
    [{ ...config, startWithWindows: false }, true, [false]],
    [{ ...config, startWithWindows: true }, false, [true]],
    [{ ...config, startWithWindows: true }, true, []],
    [null, true, [false]],
    // A run from source has no login item.
    [{ ...config, startWithWindows: true }, null, []],
  ] as const) {
    const w = whole();
    w.controller.saved = saved as never;
    let replaced: () => unknown = () => {};
    w.backups.onReplaced = (listener) => ((replaced = listener), () => {});
    const done: boolean[] = [];
    let entry: boolean | null = was;
    const made = bridge(w.controller, { backups: w.backups, loginItem: { read: () => entry, write: (on) => (done.push(on), (entry = on)) } });
    await made.state();
    await replaced();
    assert.deepEqual(done, written);
  }
});

test('the state says how things stand with others while hosting, and a new look is passed on', async () => {
  const controller = fake();
  let others: 'local' | 'waiting' = 'local';
  const made = bridge(controller, { others: () => others });
  assert.equal((await made.state()).others, undefined);
  assert.equal((await made.start()).others, 'local');
  const seen: (string | undefined)[] = [];
  made.onChange((view) => seen.push(view.others));
  others = 'waiting';
  made.redraw();
  assert.deepEqual(seen, ['waiting']);
});

test('a restart for the network goes through the backups, and not while hosted data is being changed', async () => {
  const w = whole(fake('running'));
  const made = bridge(w.controller, { backups: w.backups });
  await made.state();
  for (const kind of ['restore', 'workspace'] as const) {
    w.working(kind);
    await made.restart(() => false);
  }
  assert.deepEqual(w.calls, ['initialize']);
  w.working(null);
  await made.restart(() => false);
  assert.deepEqual(w.calls, ['initialize', 'stop']);
});

test('hosted data changed while a restart was stopping is not started by it', async () => {
  const w = whole(fake('running'));
  const stop = w.backups.stop;
  // A restore that comes and goes before the stop answers, and leaves hosting stopped.
  w.backups.stop = async () => {
    const state = await stop();
    w.working('restore');
    w.working(null);
    return state;
  };
  const made = bridge(w.controller, { backups: w.backups });
  await made.state();
  await made.restart(() => false);
  assert.deepEqual(w.calls, ['initialize', 'stop']);
  assert.ok(!w.controller.calls.includes('start'));
});

/** Hosting with what removing it needs, recording what is asked. */
function removable(results: { remove?: unknown; takeUp?: unknown; status?: object; aside?: unknown[]; phase?: HostState['phase'] } = {}) {
  const controller = fake(results.phase ?? 'running');
  controller.saved = { ...config, displayName: 'Studio PC' } as never;
  const login = { on: true, read: () => login.on, write: (on: boolean) => (login.on = on) };
  const backups = {
    initialize: controller.initialize,
    stop: controller.stop,
    shutdown: controller.shutdown,
    mayStillRun: controller.mayStillRun,
    working: () => null,
    onActivity: () => () => {},
    onReplaced: () => () => {},
    wake: async () => {},
    status: async () => ({ lastSuccess: '2026-03-04T05:06:07.000Z', recoveryKey: 'confirmed', folder: { name: 'b' }, folderAway: false, ...results.status }) as never,
    setAside: async () => (results.aside ?? []) as never,
    async removeHosting(data: string) {
      controller.calls.push(`remove ${data}`);
      // As the service does: hosting is stopped for the move, which then may fail.
      if (results.remove && (results.remove as { code: string }).code === 'files_failed') controller.set({ phase: 'stopped' });
      if (results.remove) return results.remove as never;
      controller.saved = null;
      controller.set({ phase: 'not-set-up' });
      return { ok: true } as const;
    },
    kept: async () => ({ label: 'Studio PC', date: '2026-03-04T05:06:07.000Z' }),
    async takeUp() {
      controller.calls.push('takeUp');
      if (results.takeUp) return results.takeUp as never;
      controller.saved = config;
      controller.set({ phase: 'stopped' });
      return { ok: true } as const;
    },
  };
  const made = bridge(controller, { backups, loginItem: login, removalLeft: async () => ['program'] });
  return { controller, login, made };
}

test('before removing hosting the page is told the name, the server, the last backup and what is left', async () => {
  const { made } = removable();
  assert.deepEqual(await made.removalInfo(), { name: 'Studio PC', server: `host:${config.hostId}`, lastBackup: '2026-03-04T05:06:07.000Z', left: ['program'], key: 'confirmed', asideKey: false, folderAway: false });
  const away = removable({ status: { recoveryKey: 'unconfirmed', folder: { name: 'b' }, folderAway: true }, aside: [{ id: 'x', unconfirmedKey: true }] });
  const info = await away.made.removalInfo();
  assert.deepEqual([info.key, info.asideKey, info.folderAway], ['unconfirmed', true, true]);
});

test('deleting the only copy of a recovery key needs that to be said', async () => {
  for (const lost of [{ status: { recoveryKey: 'unconfirmed', folder: { name: 'b' } } }, { aside: [{ id: 'x', unconfirmedKey: true }] }]) {
    const { made, controller } = removable(lost);
    for (const said of [undefined, false, 'yes']) {
      assert.equal((await made.removeHosting({ data: 'delete', name: 'Studio PC', loseKey: said })).refused, 'recovery_key_unconfirmed');
    }
    assert.ok(!controller.calls.includes('remove delete'));
    assert.equal((await made.removeHosting({ data: 'delete', name: 'Studio PC', loseKey: true })).refused, undefined);
    assert.ok(controller.calls.includes('remove delete'));
  }
  // Keeping the data keeps the key with it.
  const kept = removable({ status: { recoveryKey: 'unconfirmed', folder: { name: 'b' } } });
  assert.equal((await kept.made.removeHosting({ data: 'keep' })).refused, undefined);
});

test('hosting that was running is started again after a removal that failed', async () => {
  const { made, controller } = removable({ remove: { ok: false, code: 'files_failed' } });
  const view = await made.removeHosting({ data: 'keep' });
  assert.deepEqual([view.phase, view.refused, controller.calls.at(-1)], ['running', 'not_removed', 'start']);
  const stopped = removable({ remove: { ok: false, code: 'files_failed' }, phase: 'stopped' });
  await stopped.made.removeHosting({ data: 'keep' });
  assert.ok(!stopped.controller.calls.includes('start'));
});

test('deleting everything needs the computer’s name typed, and keeping does not', async () => {
  const { made, controller, login } = removable();
  for (const bad of [null, {}, { data: 'all' }, { data: 'delete' }, { data: 'delete', name: 7 }]) {
    assert.equal((await made.removeHosting(bad)).refused, 'invalid_input', JSON.stringify(bad));
  }
  assert.equal((await made.removeHosting({ data: 'delete', name: 'Studio' })).refused, 'wrong_name');
  assert.deepEqual([controller.calls.filter((c) => c.startsWith('remove')), login.on], [[], true]);
  const view = await made.removeHosting({ data: 'delete', name: '  studio pc ' });
  assert.deepEqual([view.phase, view.refused, login.on], ['not-set-up', undefined, false]);
  assert.ok(controller.calls.includes('remove delete'));

  const kept = removable();
  await kept.made.removeHosting({ data: 'keep' });
  assert.ok(kept.controller.calls.includes('remove keep'));
});

test('a removal that is refused says so and leaves starting at sign-in alone', async () => {
  for (const [code, refused] of [['busy', 'busy'], ['host_running', 'not_removed'], ['files_failed', 'not_removed']] as const) {
    const { made, login } = removable({ remove: { ok: false, code } });
    assert.equal((await made.removeHosting({ data: 'keep' })).refused, refused);
    assert.equal(login.on, true);
  }
  // What could not all be deleted is on its way out: nothing starts at sign-in for it.
  const part = removable({ remove: { ok: false, code: 'removal_unfinished' } });
  await part.made.removeHosting({ data: 'delete', name: 'Studio PC' });
  assert.equal(part.login.on, false);
});

test('the data kept here is offered, and taking it up starts hosting it', async () => {
  const { made, controller } = removable();
  await made.removeHosting({ data: 'keep' });
  assert.deepEqual((await made.check()).kept, { name: 'Studio PC', date: '2026-03-04T05:06:07.000Z' });
  controller.calls.length = 0;
  const view = await made.takeUp();
  assert.deepEqual([view.phase, controller.calls], ['running', ['takeUp', 'start']]);
  const failed = removable({ takeUp: { ok: false, code: 'files_failed' } });
  assert.equal((await failed.made.takeUp()).refused, 'not_taken_up');
});

const typedAccount = { email: 'sam@example.test', password: 'correct horse' };
const listed = { name: 'Sam Example', email: 'Sam@example.test', admin: true, disabled: false, locked: false, twoFactor: false, provider: false };

/** A bridge over a set-up host, recording what it signs in with. */
function signing(result: ConnectResult = 'connected', more: Partial<HostBridgeOptions> = {}, phase: HostState['phase'] = 'stopped') {
  const controller = fake(phase);
  controller.saved = config;
  const attempts: unknown[] = [];
  const made = bridge(controller, {
    connectOwnHost: async (_host, account, _signal, typed) => {
      attempts.push([account, Boolean(typed)]);
      return result;
    },
    ...more,
  });
  return { made, controller, attempts };
}

test('what is typed before a start signs in once the server is up, and is then dropped', async () => {
  const { made, attempts } = signing();
  await made.start(typedAccount);
  await settle();
  await made.stop();
  await made.start();
  await settle();
  assert.deepEqual(attempts, [
    [typedAccount, true],
    [null, false],
  ]);
});

/** A set-up host whose start stops at its update until `refused` is cleared. */
function needsUpdate(refused: 'no_folder' | 'disk_full' = 'no_folder', clock = new FakeClock()) {
  const w = whole();
  w.controller.saved = config;
  const state = { refused: refused as 'no_folder' | 'disk_full' | null };
  w.backups.updateRefused = () => state.refused;
  const stopAtUpdate = async () => {
    w.controller.set(state.refused ? { phase: 'failed', failure: { code: 'update_backup_failed', canRetry: true } } : { phase: 'running', port: config.port });
    return w.controller.state();
  };
  w.controller.start = stopAtUpdate;
  w.controller.retry = stopAtUpdate;
  const attempts: unknown[] = [];
  const made = bridge(w.controller, { backups: w.backups, clock, connectOwnHost: async (_host, account) => (attempts.push(account), account ? 'connected' : ('needs_sign_in' as const)) });
  return { made, attempts, state, clock, ...w };
}

test('a start that waits for a backup folder keeps what was typed, and signs in with it when it carries on', async () => {
  const { made, attempts, state } = needsUpdate();
  const waiting = await made.start(typedAccount);
  assert.deepEqual([waiting.phase, waiting.updateRefused], ['failed', 'no_folder']);
  // Looked at again with no folder yet, it is still kept.
  await made.retry();
  state.refused = null;
  assert.equal((await made.retry()).updateRefused, undefined);
  await settle();
  assert.deepEqual(attempts, [typedAccount]);
});

test('“Not now” at that step, and an update that fails for another reason, drop what was typed', async () => {
  for (const reason of ['no_folder', 'disk_full'] as const) {
    const { made, attempts, state } = needsUpdate(reason);
    await made.start(typedAccount);
    if (reason === 'no_folder') assert.equal((await made.stop()).updateRefused, undefined);
    state.refused = null;
    await made.retry();
    await settle();
    assert.deepEqual(attempts, [null], reason);
  }
});

const MINUTE = 60_000;

test('an account typed for a waiting start is dropped after 15 minutes, and the start still carries on', async () => {
  for (const [waited, used] of [[15 * MINUTE - 1, typedAccount], [15 * MINUTE, null]] as const) {
    const { made, attempts, state, clock } = needsUpdate();
    await made.start(typedAccount);
    await clock.advance(waited);
    state.refused = null;
    const carried = await made.retry();
    await settle();
    assert.equal(carried.phase, 'running');
    assert.deepEqual(attempts, [used]);
    // With no account, the sign-in step asks for one.
    assert.equal(made.current().ownHost, used ? 'connected' : 'needs_sign_in');
  }
});

test('the time a start spends working does not count against the typed account', async () => {
  for (const [last, used] of [[5 * MINUTE - 1, typedAccount], [5 * MINUTE, null]] as const) {
    const { made, attempts, state, clock, controller } = needsUpdate();
    const work = controller.start;
    // Each try takes longer than the whole limit.
    controller.start = controller.retry = async () => (await clock.advance(20 * MINUTE), work());
    await made.start(typedAccount);
    await clock.advance(10 * MINUTE);
    // Tried again with no folder yet: what is left is what was left.
    await made.retry();
    await clock.advance(last);
    state.refused = null;
    await made.retry();
    await settle();
    assert.deepEqual(attempts, [used], String(last));
  }
});

test('a typed account that was dropped or replaced leaves no timer behind to drop a later one', async () => {
  const { made, attempts, state, clock } = needsUpdate();
  await made.start(typedAccount);
  await clock.advance(10 * MINUTE);
  await made.stop();
  await made.start(typedAccount);
  // Past the first one's limit, and within the second's.
  await clock.advance(10 * MINUTE);
  state.refused = null;
  await made.retry();
  await settle();
  assert.deepEqual(attempts, [typedAccount]);
});

test('what is typed for a start that fails or is cancelled is not used by a later one', async () => {
  const { made, controller, attempts } = signing();
  const start = controller.start;
  controller.start = async () => {
    controller.set({ phase: 'failed', failure: { code: 'disk_full', canRetry: true } });
    return controller.state();
  };
  await made.start(typedAccount);
  controller.start = start;
  await made.start();
  await settle();
  assert.deepEqual(attempts, [[null, false]]);
});

test('an account that is typed badly starts nothing and signs nothing in', async () => {
  const { made, controller, attempts } = signing();
  for (const bad of ['x', {}, { email: 'sam', password: 'correct horse' }, { email: typedAccount.email, password: '' }, { ...typedAccount, name: '' }, { ...typedAccount, name: 'Sam', password: 'short' }]) {
    assert.equal((await made.start(bad)).refused, 'invalid_input', JSON.stringify(bad));
    assert.equal((await made.signInWith(bad)).refused, 'invalid_input', JSON.stringify(bad));
    assert.equal((await made.takeUp(bad)).refused, 'invalid_input', JSON.stringify(bad));
  }
  assert.deepEqual(controller.calls, ['initialize']);
  assert.deepEqual(attempts, []);
});

test('an account to be made is made first, and an address in use is said', async () => {
  const { made, controller, attempts } = signing('connected', {}, 'running');
  await made.signInWith({ ...typedAccount, name: 'Sam Example' });
  await settle();
  assert.deepEqual(controller.asked, [{ task: 'addAdmin', ...typedAccount, name: 'Sam Example' }]);
  assert.deepEqual(attempts, [[typedAccount, true]]);
  controller.answers.addAdmin = { ok: false, error: { code: 'user_exists' } };
  await made.signInWith({ ...typedAccount, name: 'Sam Example' });
  await settle();
  assert.equal((await made.state()).ownHost, 'email_used');
  assert.equal(attempts.length, 1);
});

test('a refused password says where the account is locked, disabled or has no password', async () => {
  for (const [account, said] of [
    [listed, 'wrong_password'],
    [{ ...listed, locked: true }, 'locked'],
    [{ ...listed, disabled: true }, 'disabled'],
    [{ ...listed, provider: true }, 'provider'],
  ] as const) {
    const { made, controller } = signing('wrong_password', {}, 'running');
    controller.answers.listAccounts = { ok: true, accounts: [account], count: 1 };
    await made.signInWith(typedAccount);
    await settle();
    assert.equal((await made.state()).ownHost, said);
  }
});

test('a two-factor code is taken only when one was asked for', async () => {
  const codes: string[] = [];
  const { made } = signing('code_needed', { connectCode: async (code) => (codes.push(code), 'connected') }, 'running');
  await made.signInCode('123456');
  await made.signInWith(typedAccount);
  await settle();
  assert.equal((await made.signInCode('')).refused, 'invalid_input');
  await made.signInCode(' 123456 ');
  await settle();
  assert.deepEqual(codes, ['123456']);
  assert.equal((await made.state()).ownHost, 'connected');
});

test('signing in and the accounts are refused while hosted data is changed or nothing runs', async () => {
  const stopped = signing();
  assert.equal((await stopped.made.signInWith(typedAccount)).refused, 'not_running');
  const restoring = signing('connected', { backups: { initialize: async () => ({ phase: 'running' }), working: () => 'restore', onActivity: () => {}, onReplaced: () => {} } as never }, 'running');
  assert.equal((await restoring.made.signInWith(typedAccount)).refused, 'busy');
  restoring.controller.accounts = async () => {
    throw new HostControlError('busy');
  };
  assert.deepEqual(await restoring.made.accounts(), { ok: false, code: 'busy' });
  assert.deepEqual(await restoring.made.resetPassword(typedAccount), { ok: false, code: 'busy' });
  assert.deepEqual(restoring.attempts, []);
});

test('the accounts are listed with their own fields only', async () => {
  const { made, controller } = signing('connected', {}, 'running');
  controller.answers.listAccounts = { ok: true, accounts: [{ ...listed, passwordHash: 'x' }], count: 7 };
  assert.deepEqual(await made.accounts(), { ok: true, accounts: [listed], count: 7 });
});

test('a reset checks its input, and signs this app in where it was its account or it is asked to', async () => {
  const { made, controller, attempts } = signing('connected', { ownEmail: () => 'Sam@Example.test' }, 'running');
  for (const bad of [null, { email: 'sam', password: 'correct horse' }, { ...typedAccount, password: 'seven77' }, { ...typedAccount, signIn: 'yes' }]) {
    assert.deepEqual(await made.resetPassword(bad), { ok: false, code: 'invalid_input' }, JSON.stringify(bad));
  }
  assert.deepEqual(controller.asked, []);
  const other = { email: 'kim@example.test', password: 'another horse' };
  assert.deepEqual(await made.resetPassword(other), { ok: true });
  await settle();
  assert.deepEqual(attempts, []);
  assert.deepEqual(await made.resetPassword(typedAccount), { ok: true });
  await settle();
  assert.deepEqual(await made.resetPassword({ ...other, signIn: true }), { ok: true });
  await settle();
  assert.deepEqual(attempts, [
    [typedAccount, true],
    [other, true],
  ]);
  controller.answers.resetPassword = { ok: false, error: { code: 'account_disabled' } };
  assert.deepEqual(await made.resetPassword(other), { ok: false, code: 'account_disabled' });
});

test('whether this app is signed in to its own server, taking what cannot be told for no', async () => {
  const signedInTo = (id: string) => id === config.hostId;
  const server = `host:${config.hostId}`;
  assert.deepEqual(await signing('connected', { signedInTo }).made.accountState(), { signedIn: true, server });
  assert.deepEqual(await signing('connected').made.accountState(), { signedIn: false, server });
  assert.deepEqual(await bridge(fake(), { signedInTo }).accountState(), { signedIn: false });
});

test('the view lists the steps of the start under way', async () => {
  const { made } = signing('needs_sign_in');
  const view = await made.start();
  await settle();
  assert.equal(view.run?.kind, 'start');
  assert.deepEqual((await made.state()).run?.steps.at(-1), { id: 'signin', mark: 'attention' });
  assert.equal((await made.stop()).run, undefined);
});

test('sleeping or waking drops a typed account that waits, and the sign-in step asks for it', async () => {
  for (const event of ['suspend', 'wake'] as const) {
    const { made, attempts, state } = needsUpdate();
    await made.start(typedAccount);
    await made[event]();
    state.refused = null;
    const carried = await made.retry();
    await settle();
    assert.deepEqual(attempts, [null], event);
    assert.equal(made.current().ownHost, 'needs_sign_in', event);
    assert.equal(made.current().run?.steps.at(-1)?.mark ?? carried.run?.steps.at(-1)?.mark, 'attention', event);
  }
});

test('the wait for a typed account is judged by the wall clock, also one that was set back', async () => {
  // Moved without waking any timer, as after a sleep that paused them.
  for (const moved of [20 * MINUTE, -60 * MINUTE]) {
    const { made, attempts, state, clock } = needsUpdate();
    await made.start(typedAccount);
    clock.time += moved;
    state.refused = null;
    await made.retry();
    await settle();
    assert.deepEqual(attempts, [null], String(moved));
  }
});

test('a start or try again answered busy leaves what the first one typed, and its steps, as they are', async () => {
  const other = { email: 'kim@example.test', password: 'another horse' };
  for (const again of ['retry', 'start', 'start with an account'] as const) {
    const { made, attempts, state, controller } = needsUpdate();
    const waiting = await made.start(typedAccount);
    controller.idle = () => false;
    const refused = await (again === 'retry' ? made.retry() : made.start(again === 'start' ? undefined : other));
    assert.equal(refused.refused, 'busy', again);
    assert.deepEqual(refused.run, waiting.run, again);
    controller.idle = () => true;
    state.refused = null;
    await made.retry();
    await settle();
    assert.deepEqual(attempts, [typedAccount], again);
  }
});

test('a busy answer does not stop the wait of the first account from running out', async () => {
  const { made, attempts, state, clock, controller } = needsUpdate();
  await made.start(typedAccount);
  controller.idle = () => false;
  await made.retry();
  await clock.advance(15 * MINUTE);
  controller.idle = () => true;
  state.refused = null;
  await made.retry();
  await settle();
  assert.deepEqual(attempts, [null]);
});

test('a second setup while one is under way is refused and changes nothing', async () => {
  const controller = fake();
  let finish!: () => void;
  const make = controller.setUp;
  let setups = 0;
  controller.setUp = async () => {
    setups++;
    await new Promise<void>((resolve) => (finish = resolve));
    return make();
  };
  const made = bridge(controller, { connectOwnHost: async () => 'connected' });
  const first = made.setUp(input);
  await settle();
  // Between setup and the first start, where only the bridge knows that work is under way.
  controller.set({ phase: 'stopped' });
  const before = made.current();
  assert.equal(before.phase, 'starting');
  const second = await made.setUp(input);
  assert.equal(second.refused, 'busy');
  // Still the first one's: hosting is being set up, at the step it was at.
  assert.deepEqual([second.phase, second.run], [before.phase, before.run]);
  assert.equal(made.current().phase, 'starting');
  assert.equal(setups, 1);
  finish();
  assert.equal((await first).phase, 'running');
});

test('a removal answered busy does not start hosting', async () => {
  const w = whole(fake('running'));
  w.controller.saved = config;
  w.backups.removeHosting = async () => {
    // The other removal has stopped hosting by now.
    w.controller.set({ phase: 'stopped' });
    return { ok: false, code: 'busy' };
  };
  const made = bridge(w.controller, { backups: w.backups });
  assert.equal((await made.removeHosting({ data: 'keep' })).refused, 'busy');
  assert.ok(!w.controller.calls.includes('start'));
});

/** A host whose start stays at work until `finish`, and says the step it is at. As the controller does, a second call joins it. */
function atWork() {
  const made = signing('connected');
  const { controller } = made;
  let done!: (state: HostState) => void;
  let working: Promise<HostState> | null = null;
  let starts = 0;
  controller.start = () => {
    if (controller.state().phase === 'running') return Promise.resolve(controller.state());
    return (working ??= new Promise<HostState>((resolve) => {
      starts++;
      done = resolve;
      controller.report({ phase: 'starting', step: 'database' });
    }));
  };
  const finish = () => {
    controller.report({ phase: 'running', port: config.port });
    done(controller.state());
  };
  return { ...made, finish, starts: () => starts };
}

test('a second start never takes the place of the account or the steps of one that is under way', async () => {
  const other = { email: 'kim@example.test', password: 'another horse' };
  for (const when of ['before the first has reached the controller', 'while the first is at work'] as const) {
    const { made, attempts, controller, finish, starts } = atWork();
    const passed: number[] = [];
    made.onChange((view) => view.run && passed.push(view.run.steps.filter((s) => s.mark === 'done').length));
    const first = made.start(typedAccount);
    if (when === 'while the first is at work') {
      await settle();
      controller.report({ phase: 'starting', step: 'server' });
    }
    const second = made.start(other);
    await settle();
    finish();
    assert.equal((await second).refused, 'busy', when);
    await first;
    await settle();
    assert.deepEqual(attempts, [[typedAccount, true]], when);
    assert.equal(starts(), 1, when);
    assert.deepEqual(passed, [...passed].sort((a, b) => a - b), when);
  }
});

test('a start and a try again while one is under way are refused before anything changes', async () => {
  const { made, finish } = atWork();
  const first = made.start(typedAccount);
  const asked = made.askCount();
  assert.deepEqual([(await made.retry()).refused, (await made.start()).refused], ['busy', 'busy']);
  assert.equal(made.askCount(), asked);
  finish();
  assert.equal((await first).phase, 'running');
});

test('after the first start has finished, a second is taken with its own account', async () => {
  const other = { email: 'kim@example.test', password: 'another horse' };
  const { made, attempts, finish } = atWork();
  const first = made.start(typedAccount);
  await settle();
  finish();
  await first;
  await settle();
  assert.equal((await made.start(other)).refused, undefined);
  await settle();
  assert.deepEqual(attempts, [
    [typedAccount, true],
    [other, true],
  ]);
});

test('stopping a start drops its account, and the next start is taken', async () => {
  const { made, attempts } = atWork();
  void made.start(typedAccount);
  await made.stop();
  await settle();
  assert.equal(made.current().refused, undefined);
  assert.deepEqual(attempts, []);
});

test('a setup or removal that is refused is not counted as something asked', async () => {
  const controller = fake();
  const made = bridge(controller, { checkFolder: async () => ({ freeBytes: null, blocked: 'network_drive' }) });
  await made.setUp({ ...input, email: 'sam' });
  await made.setUp(input);
  assert.equal(made.askCount(), 0);
  const w = whole(fake('running'));
  w.controller.saved = config;
  w.backups.removeHosting = async () => ({ ok: false, code: 'busy' });
  const removing = bridge(w.controller, { backups: w.backups });
  await removing.removeHosting({ data: 'keep' });
  assert.equal(removing.askCount(), 0);
  await bridge().setUp(input);
});

test('an accepted setup and removal are counted', async () => {
  const made = bridge();
  await made.setUp(input);
  assert.equal(made.askCount(), 1);
  const w = whole(fake('running'));
  w.backups.removeHosting = async () => ({ ok: true });
  const removing = bridge(w.controller, { backups: w.backups });
  await removing.removeHosting({ data: 'keep' });
  assert.equal(removing.askCount(), 1);
});

test('a stop that comes before a start has reached the controller is the last word', async () => {
  for (const again of ['start', 'retry'] as const) {
    const { made, controller } = signing();
    const first = made[again]();
    const stopped = made.stop();
    await Promise.all([first, stopped]);
    assert.deepEqual(controller.calls.filter((call) => call === 'start' || call === 'retry'), [], again);
    assert.equal(made.current().phase, 'stopped', again);
  }
});
