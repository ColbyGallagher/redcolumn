// A restart for the network (HostBridge.restart) is hosting throughout, for everything that asks
// whether hosting is on; and a person's Stop or a quit during it is the last word.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HostBridge, REQUIRED_FREE_BYTES, type HostView } from './bridge';
import type { HostState } from './controller';
import { createQuitGate, createSessionEnd, hostingOn, stopForInstaller, stopForUpdate } from './lifecycle';
import { createResidency, type TrayModel } from './residency';

const english = (s: string) => s;
const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
};

/** A controller whose stop and start take until the test lets them finish. */
function world({ connectOwnHost }: { connectOwnHost?: () => Promise<'connected'> } = {}) {
  const calls: string[] = [];
  let state: HostState = { phase: 'running' };
  let changed: (s: HostState) => void = () => {};
  let finish: ((next: HostState) => void) | undefined;
  let stopping: Promise<HostState> | undefined;
  /** Ends a start that a stop calls off, as the controller does. */
  let abort: (() => void) | undefined;
  let closed = false;
  const set = (next: HostState) => {
    state = next;
    changed(state);
  };
  const held = (phase: HostState['phase']) => {
    set({ phase });
    return new Promise<HostState>((resolve) => {
      finish = (next) => {
        set(next);
        resolve(next);
      };
    });
  };
  const stop = () => {
    // As the controller does: a second stop is the first one.
    if (!stopping) {
      calls.push('stop');
      abort?.();
      abort = undefined;
      stopping = held('stopping').finally(() => (stopping = undefined));
    }
    return stopping;
  };
  const controller = {
    state: () => state,
    onChange: (listener: (s: HostState) => void) => ((changed = listener), () => {}),
    initialize: async () => state,
    reachable: () => false,
    idle: () => stopping === undefined && abort === undefined,
    start: async () => {
      assert.equal(closed, false, 'started after the quit');
      calls.push('start');
      set({ phase: 'starting' });
      return new Promise<HostState>((resolve) => {
        abort = () => resolve(state);
        finish = (next) => {
          abort = undefined;
          set(next);
          resolve(next);
        };
      });
    },
    stop,
    shutdown: async () => {
      closed = true;
      return { ...(await stop()), mayStillRun: false };
    },
    mayStillRun: async () => false,
    config: async () => (connectOwnHost ? { hostId: 'h', port: 47321 } : null),
    setUp: async () => state,
    retry: async () => state,
    updateConfig: async () => null as never,
    projectCreation: () => undefined,
    setProjectCreation: async () => state,
  };
  const bridge = new HostBridge({ controller: controller as never, checkFolder: async () => ({ freeBytes: REQUIRED_FREE_BYTES, blocked: null }), openLogs: async () => {}, computerName: 'PC', downloadBytes: 1, connectOwnHost });
  return {
    bridge,
    calls,
    set,
    /** The stop or the start under way ends as `phase`. */
    async done(phase: HostState['phase']) {
      finish!({ phase });
      await settle();
    },
  };
}

/** A restart under way, stopped at the point named. */
async function restarting(at: 'stop' | 'start') {
  const w = world();
  await settle();
  const restarted = w.bridge.restart(() => false);
  await settle();
  if (at === 'start') await w.done('stopped');
  return { ...w, restarted };
}

const POINTS = ['stop', 'start'] as const;

test('a restart stops, then starts, and says it is starting all the while', async () => {
  const w = world();
  const seen: HostView['phase'][] = [];
  w.bridge.onChange((view) => seen.push(view.phase));
  const restarted = w.bridge.restart(() => false);
  await settle();
  await w.done('stopped');
  await w.done('running');
  await restarted;
  assert.deepEqual(w.calls, ['stop', 'start']);
  assert.ok(seen.every((phase) => phase === 'starting' || phase === 'running'), seen.join());
  assert.equal(seen.at(-1), 'running');
  assert.equal(w.bridge.current().phase, 'running');
});

test('a restart that does not come up ends as that says', async () => {
  for (const phase of ['failed', 'stopped'] as const) {
    const w = await restarting('start');
    await w.done(phase);
    await w.restarted;
    assert.equal(w.bridge.current().phase, phase);
  }
});

test('a server that will not stop is not started beside', async () => {
  const w = await restarting('stop');
  await w.done('failed');
  await w.restarted;
  assert.deepEqual(w.calls, ['stop']);
  assert.equal(w.bridge.current().phase, 'failed');
});

test('no restart where the server already listens as wanted', async () => {
  const w = world();
  await w.bridge.restart(() => true);
  assert.deepEqual(w.calls, []);
});

test('a restart waits for a backup, and for a start or an update under way', async () => {
  for (const phase of ['backing-up', 'starting', 'updating'] as const) {
    const w = world();
    await settle();
    w.set({ phase });
    const restarted = w.bridge.restart(() => false);
    await settle();
    assert.deepEqual(w.calls, []);
    w.set({ phase: 'running' });
    await settle();
    await w.done('stopped');
    await w.done('running');
    await restarted;
    assert.deepEqual(w.calls, ['stop', 'start']);
  }
});

test('closing the last window during a restart leaves the app hosting', async () => {
  for (const at of POINTS) {
    for (const close of ['before', 'during'] as const) {
      const w = world();
      await settle();
      let windows = 1;
      let quit = false;
      let tray: TrayModel | null = null;
      const residency = createResidency({
        view: () => w.bridge.current(),
        windows: () => windows,
        tray: (model) => (tray = model),
        notify: () => {},
        firstStillHosting: async () => false,
        quit: () => (quit = true),
        ending: () => false,
        resuming: () => false,
        background: () => {},
        t: english,
      });
      w.bridge.onChange(() => residency.update());
      residency.update();
      const closeWindow = () => {
        windows = 0;
        assert.equal(residency.lastWindowClosed(), true, `${at}: stays`);
      };
      if (close === 'before') closeWindow();
      const restarted = w.bridge.restart(() => false);
      await settle();
      if (close === 'during' && at === 'stop') closeWindow();
      await w.done('stopped');
      if (close === 'during' && at === 'start') closeWindow();
      await w.done('running');
      await restarted;
      assert.equal(quit, false, `${at}, closed ${close}`);
      assert.ok(tray, 'the icon is there');
    }
  }
});

test('quitting during a restart asks, and agreeing leaves nothing to start', async () => {
  for (const at of POINTS) {
    for (const agrees of [true, false]) {
      const w = await restarting(at);
      const asked: number[] = [];
      let quit: Promise<unknown> | undefined;
      let held = false;
      const gate = createQuitGate({
        view: () => w.bridge.current(),
        pending: () => false,
        ask: async (people) => (asked.push(people), agrees),
        quit: () => (quit = w.bridge.shutdown()),
        cancelled: () => {},
      });
      gate({ preventDefault: () => (held = true) }, false);
      await settle();
      assert.equal(held, true, `${at}: the quit is held for the question`);
      assert.equal(asked.length, 1);
      // Whatever was under way ends; the quit's stop follows it.
      await w.done('stopped');
      if (agrees) {
        await quit;
        await w.restarted;
        assert.deepEqual(w.calls, at === 'stop' ? ['stop'] : ['stop', 'start', 'stop']);
      } else {
        if (at === 'stop') await w.done('running');
        await w.restarted;
        assert.deepEqual(w.calls, ['stop', 'start']);
      }
    }
  }
});

test('a person’s Stop during a restart wins', async () => {
  for (const at of POINTS) {
    const w = await restarting(at);
    const stopped = w.bridge.stop();
    await settle();
    assert.notEqual(w.bridge.current().phase, 'starting', `${at}: stopping is said`);
    await w.done('stopped');
    await stopped;
    await w.restarted;
    assert.equal(w.bridge.current().phase, 'stopped');
    assert.deepEqual(w.calls, at === 'stop' ? ['stop'] : ['stop', 'start', 'stop']);
  }
});

test('an update during a restart asks, stops it, and starts again if it is called off', async () => {
  for (const at of POINTS) {
    const w = await restarting(at);
    const asked: number[] = [];
    let noted = false;
    const stopped = stopForUpdate({
      current: () => w.bridge.current(),
      ask: async (people) => (asked.push(people), true),
      stop: () => w.bridge.stop(),
      mayStillRun: () => w.bridge.mayStillRun(),
      start: () => w.bridge.start(),
      marker: { set: async () => void (noted = true), clear: async () => {} },
    });
    await settle();
    assert.equal(asked.length, 1, `${at}: asks`);
    await w.done('stopped');
    const takeBack = await stopped;
    await w.restarted;
    assert.equal(typeof takeBack, 'function');
    assert.equal(noted, true, 'to be started after the update');
    assert.equal(w.bridge.current().phase, 'stopped');
  }
});

test('the installer’s request during a restart stops it and leaves the note', async () => {
  for (const at of POINTS) {
    const w = await restarting(at);
    let noted = false;
    const done = stopForInstaller({
      state: () => w.bridge.state(),
      mayStillRun: () => w.bridge.mayStillRun(),
      marker: { set: async () => void (noted = true) },
      stop: () => w.bridge.stop(),
    });
    await settle();
    await w.done('stopped');
    await done;
    await w.restarted;
    assert.equal(noted, true, `${at}: noted`);
    assert.equal(w.bridge.current().phase, 'stopped');
  }
});

test('Windows shutting down during a restart stops it, and starts it again if the shutdown is called off', async () => {
  for (const at of POINTS) {
    const w = await restarting(at);
    const end = createSessionEnd({
      hosting: () => hostingOn(w.bridge.current().phase),
      stop: () => w.bridge.stop(),
      start: () => w.bridge.start(),
      shutdown: () => w.bridge.shutdown(),
      asks: () => w.bridge.askCount(),
      limitMs: 20,
    });
    end.query();
    await settle();
    await w.done('stopped');
    await w.restarted;
    assert.equal(w.bridge.current().phase, 'stopped', `${at}: nothing starts while Windows may close`);
    await new Promise((resolve) => setTimeout(resolve, 40));
    await settle();
    assert.equal(w.calls.at(-1), 'start', `${at}: called off, so it is started again`);
    await w.done('running');
  }
});

test('hosting being started again is not started twice', async () => {
  const w = await restarting('start');
  await w.bridge.startIfStopped();
  await w.done('running');
  await w.restarted;
  assert.deepEqual(w.calls, ['stop', 'start']);
});

test('while a restart is under way something may still run, also between its stop and its start', async () => {
  const w = await restarting('stop');
  assert.equal(await w.bridge.mayStillRun(), true);
  await w.done('stopped');
  await w.done('running');
  await w.restarted;
  assert.equal(await w.bridge.mayStillRun(), false);
});

test('a restart waits for this app’s own sign-in', async () => {
  let connected!: (result: 'connected') => void;
  const { bridge, calls, done } = world({ connectOwnHost: () => new Promise((resolve) => (connected = resolve)) });
  await bridge.connect();
  await settle();
  const restarting = bridge.restart(() => false);
  await settle();
  assert.deepEqual(calls, [], 'not stopped under the sign-in');
  connected('connected');
  await settle();
  assert.deepEqual(calls, ['stop']);
  await done('stopped');
  await done('running');
  await restarting;
});
