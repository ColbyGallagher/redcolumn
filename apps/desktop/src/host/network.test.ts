import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { HostConfig } from './config';
import type { AllowOutcome, Firewall, FirewallState, FirewallTarget } from './firewall';
import type { HostPhase } from './lifecycle';
import { createHostNetwork } from './network';

const PROGRAM = 'C:\\Programs\\redcolumn\\resources\\assistant\\node.exe';
const RIGHT: FirewallState = { rule: 'ok', blocked: false, publicNetwork: false, policy: false };
const settled = () => new Promise<void>((resolve) => setImmediate(resolve));

function world(over: Partial<HostConfig> = {}) {
  const w = {
    config: { port: 47321, ...over } as HostConfig | null,
    saveFails: false,
    looks: [] as FirewallTarget[],
    asked: [] as FirewallTarget[],
    seen: RIGHT as FirewallState | null,
    outcome: 'allowed' as AllowOutcome,
    phase: 'running' as HostPhase,
    elsewhere: undefined as boolean | undefined,
    listening: false,
    restarts: 0,
    /** What each restart was asked to end up as: listening or not. */
    wanted: [] as boolean[],
    restartFails: false,
    stillListens: false,
    refusal: undefined as string | undefined,
    looked: 0,
    busy: false,
    time: 0,
    logged: [] as string[],
    change: () => {},
    /** Looks that wait to be answered, one for each. */
    holdLooks: false,
    held: [] as ((state: FirewallState) => void)[],
    /** What happens while a restart is under way. */
    during: undefined as (() => unknown) | undefined,
  };
  const firewall: Firewall = {
    read: async (target) => (w.looks.push(target), w.holdLooks ? new Promise<FirewallState>((resolve) => w.held.push(resolve)) : w.seen),
    allow: async (target) => (w.asked.push(target), w.outcome),
  };
  const network = createHostNetwork({
    firewall,
    program: PROGRAM,
    config: async () => w.config,
    updateConfig: async (change) => {
      if (w.refusal) throw Object.assign(new Error(w.refusal), { code: w.refusal });
      if (w.saveFails) throw new Error('disk');
      w.config = change(w.config!);
    },
    state: () => ({ phase: w.phase, elsewhere: w.elsewhere }),
    onChange: (listener) => (w.change = listener),
    listening: () => w.listening,
    restart: async (listen) => {
      w.restarts++;
      w.wanted.push(listen);
      if (w.restartFails) throw new Error('no');
      await w.during?.();
      if (!w.stillListens) w.listening = listen;
    },
    looked: () => w.looked++,
    busy: () => w.busy,
    now: () => w.time,
    log: (event) => w.logged.push(event),
  });
  return { w, network };
}

test('tells the page how things stand, and no path', async () => {
  const { w, network } = world();
  w.seen = { rule: 'none', blocked: false, publicNetwork: false, policy: false };
  const view = await network.view();
  assert.deepEqual(view, { listening: false, chosen: false, deviceSeen: false, rule: 'none', blocked: false, publicNetwork: false, policy: false });
  assert.deepEqual(w.looks, [{ port: 47321, program: PROGRAM }]);
  assert.ok(!JSON.stringify(view).includes('node.exe'));
});

test('keeps a look for a few seconds, and looks again for another port', async () => {
  const { w, network } = world();
  await network.view();
  // Long enough for the questions one change brings; short enough that coming back to the window sees a
  // network that was changed meanwhile.
  w.time = 2_999;
  await network.view();
  assert.equal(w.looks.length, 1);
  w.time = 3_000;
  await network.view();
  assert.equal(w.looks.length, 2);
  w.config = { ...w.config!, port: 47999 };
  await network.view();
  assert.equal(w.looks.at(-1)!.port, 47999);
});

test('says unknown when Windows would not say, and nothing before setup', async () => {
  const { w, network } = world();
  w.seen = null;
  assert.equal((await network.view()).rule, 'unknown');
  w.config = null;
  assert.equal((await network.view()).rule, 'none');
  assert.equal(await network.listenAllowed(), false);
  assert.deepEqual((await network.allow()).result, 'failed');
  assert.deepEqual(w.asked, []);
});

test('is listening only while the server runs and gives its address out', async () => {
  const { w, network } = world();
  w.listening = true;
  assert.equal((await network.view()).listening, true);
  w.phase = 'backing-up';
  assert.equal((await network.view()).listening, true);
  w.phase = 'stopped';
  assert.equal((await network.view()).listening, false);
});

test('may listen only when chosen, with the right rule, and not on a public network only', async () => {
  const cases: [Partial<HostConfig>, FirewallState | null, boolean][] = [
    [{ allowNetwork: true }, RIGHT, true],
    [{}, RIGHT, false],
    [{ allowNetwork: true }, { ...RIGHT, rule: 'none' }, false],
    [{ allowNetwork: true }, { ...RIGHT, rule: 'stale' }, false],
    [{ allowNetwork: true }, { ...RIGHT, blocked: true }, false],
    [{ allowNetwork: true }, { ...RIGHT, publicNetwork: true }, false],
    [{ allowNetwork: true }, { ...RIGHT, policy: true }, false],
    [{ allowNetwork: true }, null, false],
  ];
  for (const [config, seen, expected] of cases) {
    const { w, network } = world(config);
    w.seen = seen;
    assert.equal(await network.listenAllowed(), expected, JSON.stringify([config, seen]));
  }
});

test('looks again each time the server starts', async () => {
  const { w, network } = world({ allowNetwork: true });
  assert.equal(await network.listenAllowed(), true);
  w.seen = { ...RIGHT, rule: 'none' };
  assert.equal(await network.listenAllowed(), false);
});

test('once allowed, keeps the choice and starts the server again so that it listens', async () => {
  const { w, network } = world();
  const answer = await network.allow();
  assert.equal(answer.result, 'allowed');
  assert.equal(answer.network.chosen, true);
  assert.equal(w.config!.allowNetwork, true);
  assert.deepEqual(w.asked, [{ port: 47321, program: PROGRAM }]);
  assert.equal(w.restarts, 1);
});

test('does not restart a server that already listens, or one that is stopped', async () => {
  for (const change of [{ listening: true }, { phase: 'stopped' as HostPhase }]) {
    const { w, network } = world();
    Object.assign(w, change);
    assert.equal((await network.allow()).result, 'allowed');
    assert.equal(w.restarts, 0);
  }
});

test('every other answer is passed on, and nothing is changed', async () => {
  for (const outcome of ['public_network', 'policy', 'refused', 'needs_admin', 'elevation_blocked', 'timeout', 'failed'] as const) {
    const { w, network } = world();
    w.outcome = outcome;
    assert.equal((await network.allow()).result, outcome);
    assert.equal(w.config!.allowNetwork, undefined);
    assert.equal(w.restarts, 0);
  }
});

test('a choice that cannot be saved is a failure, not an open port', async () => {
  const { w, network } = world();
  w.saveFails = true;
  assert.equal((await network.allow()).result, 'failed');
  assert.equal(w.restarts, 0);
  assert.deepEqual(w.logged, ['setting_not_saved']);
});

test('a second press while Windows is asking does not ask twice', async () => {
  const { w, network } = world();
  const [a, b] = await Promise.all([network.allow(), network.allow()]);
  assert.deepEqual([a.result, b.result], ['allowed', 'allowed']);
  assert.equal(w.asked.length, 1);
  await network.allow();
  assert.equal(w.asked.length, 2);
});

test('remembers that another device has connected', async () => {
  const { w, network } = world();
  w.change();
  await settled();
  assert.equal(w.config!.deviceConnected, undefined);
  w.elsewhere = true;
  assert.equal((await network.view()).deviceSeen, true);
  w.change();
  await settled();
  assert.equal(w.config!.deviceConnected, true);
  w.elsewhere = undefined;
  assert.equal((await network.view()).deviceSeen, true);
});

test('tries to remember it again if it could not be saved', async () => {
  const { w } = world();
  w.saveFails = true;
  w.elsewhere = true;
  w.change();
  await settled();
  w.saveFails = false;
  w.change();
  await settled();
  assert.equal(w.config!.deviceConnected, true);
});

test('writes the details for IT, and none before setup', async () => {
  const { w, network } = world();
  const text = (await network.details((english) => english, 'https://example.invalid/postgres.zip'))!;
  for (const part of [PROGRAM, 'TCP 47321', 'redcolumn host', 'Domain, Private', 'https://example.invalid/postgres.zip', 'local network', 'DisabledFeatures', 'AllowedServers', 'DisableAutoUpdate', 'allows incoming connections', 'exactly this name, program and port']) {
    assert.ok(text.includes(part), part);
  }
  assert.ok(text.includes('\r\n'));
  w.config = null;
  assert.equal(await network.details((english) => english, 'x'), null);
});

test('lets only this computer in again: saved first, then the server starts again', async () => {
  const { w, network } = world({ allowNetwork: true });
  w.listening = true;
  const answer = await network.onlyThisComputer();
  assert.equal(answer.result, 'done');
  assert.equal(answer.network.chosen, false);
  assert.equal(answer.network.listening, false);
  assert.equal(w.config!.allowNetwork, undefined);
  assert.deepEqual(w.wanted, [false]);
  // Whatever starts the server from now on, it may not listen on the network.
  assert.equal(await network.listenAllowed(), false);
  // And Windows is not asked anything.
  assert.deepEqual(w.asked, []);
});

test('turning it on again asks Windows nothing while the rule is right', async () => {
  const { w, network } = world({ allowNetwork: true });
  w.listening = true;
  await network.onlyThisComputer();
  assert.equal((await network.allow()).result, 'allowed');
  assert.equal(w.config!.allowNetwork, true);
  assert.deepEqual(w.wanted, [false, true]);
});

test('a starting server is restarted too: it may have been told to listen already', async () => {
  const { w, network } = world({ allowNetwork: true });
  w.phase = 'starting';
  await network.onlyThisComputer();
  assert.deepEqual(w.wanted, [false]);
  for (const phase of ['stopped', 'failed'] as const) {
    const other = world({ allowNetwork: true });
    other.w.phase = phase;
    assert.equal((await other.network.onlyThisComputer()).result, 'done');
    assert.deepEqual(other.w.wanted, []);
  }
});

test('a choice that may not be saved now changes nothing, and says why', async () => {
  for (const [refusal, result] of [['busy', 'busy'], [undefined, 'not_saved']] as const) {
    const { w, network } = world({ allowNetwork: true });
    w.listening = true;
    w.refusal = refusal;
    w.saveFails = !refusal;
    assert.equal((await network.onlyThisComputer()).result, result);
    assert.equal(w.config!.allowNetwork, true);
    assert.equal(w.restarts, 0);
  }
});

test('a restart that fails is said, and the server may not come back on the network', async () => {
  for (const failure of [{ restartFails: true }, { stillListens: true }]) {
    const { w, network } = world({ allowNetwork: true });
    w.listening = true;
    Object.assign(w, failure);
    assert.equal((await network.onlyThisComputer()).result, 'not_applied');
    assert.equal(await network.listenAllowed(), false);
  }
});

test('not while Windows is being asked: its answer would undo the choice', async () => {
  const { w, network } = world();
  const allowing = network.allow();
  assert.equal((await network.onlyThisComputer()).result, 'busy');
  await allowing;
  assert.equal(w.config!.allowNetwork, true);
});

test('says how things stand with others, for the window and the notification area alike', async () => {
  const { w, network } = world();
  // Nothing is said while it cannot be known.
  w.listening = true;
  assert.equal(network.others(), undefined);
  w.listening = false;
  assert.equal(network.others(), 'local');
  w.listening = true;
  await network.view();
  assert.equal(network.others(), 'waiting');
  w.elsewhere = true;
  assert.equal(network.others(), 'nobody');
  w.elsewhere = undefined;
  for (const shut of [{ publicNetwork: true }, { policy: true }, { rule: 'none' as const }, { rule: 'stale' as const }, { blocked: true }]) {
    w.seen = { ...RIGHT, ...shut };
    w.time += 3_000;
    await network.view();
    assert.equal(network.others(), 'shut', JSON.stringify(shut));
  }
  // Windows would not say, and no device has ever connected: that it cannot be told is what is said.
  w.seen = null;
  w.time += 3_000;
  await network.view();
  assert.equal(network.others(), 'unsure');
  // One that has connected shows that others can.
  w.elsewhere = true;
  w.time += 3_000;
  await network.view();
  assert.equal(network.others(), 'nobody');
});

test('looks as hosting comes up, and says when what is shown has changed', async () => {
  const { w, network } = world();
  w.listening = true;
  w.change();
  await settled();
  assert.equal(w.looks.length, 1);
  assert.equal(w.looked, 1);
  // The same answer again is nothing new.
  w.time = 3_000;
  await network.view();
  assert.equal(w.looked, 1);
  w.seen = { ...RIGHT, publicNetwork: true };
  w.time = 6_000;
  await network.view();
  assert.equal(w.looked, 2);
});

test('nothing is changed while hosted data is being changed, and Windows is not asked', async () => {
  const { w, network } = world({ allowNetwork: true });
  w.busy = true;
  w.listening = true;
  assert.equal((await network.allow()).result, 'busy');
  assert.equal((await network.onlyThisComputer()).result, 'busy');
  assert.deepEqual([w.asked, w.restarts, w.config!.allowNetwork], [[], 0, true]);
});

test('a look that was slow does not undo what a later one found', async () => {
  const { w, network } = world({ allowNetwork: true });
  w.listening = true;
  w.holdLooks = true;
  const slow = network.view();
  await settled();
  // The rule is added, or the network becomes private, while the first look is still out.
  w.time = 3_000;
  const later = network.view();
  await settled();
  w.held[1]!(RIGHT);
  assert.equal((await later).rule, 'ok');
  w.held[0]!({ ...RIGHT, rule: 'none' });
  assert.equal((await slow).rule, 'ok');
  assert.equal(network.others(), 'waiting');
});

test('ending network access while hosting is stopping is done: the next start is local only', async () => {
  const stopping = world({ allowNetwork: true });
  stopping.w.listening = true;
  stopping.w.phase = 'stopping';
  assert.equal((await stopping.network.onlyThisComputer()).result, 'done');
  assert.equal(stopping.w.config!.allowNetwork, undefined);
  // Stopped by the person while the restart was still waiting for a backup.
  for (const phase of ['stopping', 'stopped'] as const) {
    const { w, network } = world({ allowNetwork: true });
    w.listening = true;
    w.stillListens = true;
    w.phase = 'backing-up';
    w.during = () => (w.phase = phase);
    assert.equal((await network.onlyThisComputer()).result, 'done', phase);
  }
});

test('allowed while hosting is still starting takes effect without a second press', async () => {
  for (const phase of ['starting', 'updating', 'backing-up'] as const) {
    const { w, network } = world();
    w.phase = phase;
    assert.equal((await network.allow()).result, 'allowed');
    assert.deepEqual(w.wanted, [true], phase);
  }
  for (const phase of ['failed', 'stopping', 'not-set-up'] as const) {
    const { w, network } = world();
    w.phase = phase;
    await network.allow();
    assert.deepEqual(w.wanted, [], phase);
  }
});

test('allowing waits for “only this computer” to finish, and has the last word', async () => {
  const { w, network } = world({ allowNetwork: true });
  w.listening = true;
  let release!: () => void;
  w.during = () => new Promise<void>((resolve) => (release = resolve));
  const shutting = network.onlyThisComputer();
  await settled();
  w.during = undefined;
  const allowing = network.allow();
  await settled();
  assert.deepEqual(w.asked, [], 'Windows is not asked while hosting is starting again');
  release();
  assert.equal((await shutting).result, 'done');
  assert.equal((await allowing).result, 'allowed');
  assert.equal(w.config!.allowNetwork, true);
  assert.deepEqual(w.wanted, [false, true]);
});
