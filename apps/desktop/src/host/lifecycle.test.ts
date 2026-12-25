import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createKeepAwake, createQuitGate, createSessionEnd, hostingOn, quitQuestion, type HostPhase, type QuitGateOptions } from './lifecycle';

const settle = () => new Promise((resolve) => setImmediate(resolve));
const english = (text: string) => text;

test('hosting is on while others are served or it is coming back', () => {
  const on: HostPhase[] = ['running', 'backing-up', 'starting', 'updating'];
  const off: HostPhase[] = ['not-set-up', 'downloading', 'setting-up', 'stopping', 'stopped', 'failed'];
  for (const phase of on) assert.equal(hostingOn(phase), true, phase);
  for (const phase of off) assert.equal(hostingOn(phase), false, phase);
});

test('the quit question names how many others are connected', () => {
  assert.deepEqual(quitQuestion(3, english), {
    message: 'Stop hosting and quit?',
    detail: 'People connected: 3\n\nTheir changes are kept on their computers and sync when you host again.',
    buttons: ['Stop hosting and quit', 'Cancel'],
  });
  assert.match(quitQuestion(0, english).detail, /^Nobody else is connected\.\n/);
});

function gate(more: Partial<QuitGateOptions> = {}, phase: HostPhase = 'running') {
  const log: unknown[] = [];
  let answer: ((yes: boolean) => void) | undefined;
  const before = createQuitGate({
    view: () => ({ phase, people: 3 }),
    pending: () => false,
    ask: (people) => {
      log.push(['ask', people]);
      return new Promise((resolve) => (answer = resolve));
    },
    quit: () => log.push('quit'),
    cancelled: () => log.push('cancelled'),
    ...more,
  });
  const quit = (ending = false) => {
    let held = false;
    before({ preventDefault: () => (held = true) }, ending);
    return held;
  };
  return { log, quit, answer: (yes: boolean) => answer!(yes) };
}

test('with hosting off a quit is not held and nothing is asked', () => {
  for (const phase of ['not-set-up', 'stopped', 'failed'] as const) {
    const g = gate({}, phase);
    assert.equal(g.quit(), false);
    assert.deepEqual(g.log, []);
  }
});

test('a quit while hosting waits for the answer, and asks once', async () => {
  const g = gate();
  assert.equal(g.quit(), true);
  assert.equal(g.quit(), true);
  g.answer(true);
  await settle();
  assert.deepEqual(g.log, [['ask', 3], 'quit']);
  // The quit that follows goes through.
  assert.equal(g.quit(), false);
});

test('keeping on hosting calls the quit off, and the next one asks again', async () => {
  const g = gate();
  g.quit();
  g.answer(false);
  await settle();
  assert.equal(g.quit(), true);
  assert.deepEqual(g.log, [['ask', 3], 'cancelled', ['ask', 3]]);
});

test('the questions about unsaved changes come first', () => {
  let unsaved = true;
  const g = gate({ pending: () => unsaved });
  assert.equal(g.quit(), false);
  assert.deepEqual(g.log, []);
  unsaved = false;
  assert.equal(g.quit(), true);
  assert.deepEqual(g.log, [['ask', 3]]);
});

test('nothing is asked while Windows is shutting down', () => {
  const g = gate();
  assert.equal(g.quit(true), false);
  assert.deepEqual(g.log, []);
});

test('a question that cannot be shown does not hold the app open', async () => {
  const g = gate({ ask: async () => Promise.reject(new Error('no dialog')) });
  g.quit();
  await settle();
  assert.deepEqual(g.log, ['quit']);
});

function session(hosting = true) {
  const log: string[] = [];
  const end = createSessionEnd({
    hosting: () => hosting,
    stop: async () => void log.push('stop'),
    start: async () => void log.push('start'),
    shutdown: async () => void log.push('shutdown'),
    limitMs: 1000,
  });
  return { log, end };
}

test('a session that is ending stops hosting at the first word of it', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const s = session();
  s.end.query();
  s.end.query();
  assert.equal(s.end.ending(), true);
  s.end.end();
  t.mock.timers.tick(5000);
  assert.deepEqual(s.log, ['stop', 'shutdown']);
});

test('a shutdown that was called off starts hosting again', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const s = session();
  s.end.query();
  t.mock.timers.tick(999);
  await settle();
  assert.deepEqual(s.log, ['stop']);
  t.mock.timers.tick(1);
  await settle();
  assert.deepEqual(s.log, ['stop', 'start']);
  assert.equal(s.end.ending(), false);
});

test('a called-off shutdown with hosting off starts nothing', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const s = session(false);
  s.end.query();
  t.mock.timers.tick(1000);
  await settle();
  assert.deepEqual(s.log, []);
});

test('the computer is held awake once, and let go once', () => {
  const log: unknown[] = [];
  const awake = createKeepAwake({ start: () => (log.push('start'), 7), stop: (id) => void log.push(['stop', id]) });
  awake(false);
  awake(true);
  awake(true);
  awake(false);
  awake(false);
  awake(true);
  assert.deepEqual(log, ['start', ['stop', 7], 'start']);
});
