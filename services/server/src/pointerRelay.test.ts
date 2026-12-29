import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { ServerFrame } from '@nb/sync';
import { Allowance, parsePointer, POINTER_FLUSH_MS, POINTER_MAX_BACKLOG_BYTES, PointerOutbox, PointerThrottle } from './pointerRelay.ts';

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const place = (x: number) => ({ pageIndex: 0, x, y: 2 });

test('takes a place, or none, and ignores anything else', () => {
  assert.deepEqual(parsePointer({ pageIndex: 3, x: 1.5, y: -2, name: 'x' }, 10), { pageIndex: 3, x: 1.5, y: -2 });
  assert.equal(parsePointer(null, 10), null);
  assert.deepEqual(parsePointer({ pageIndex: 0, x: 0, y: 0, revisionId: 'rev-2' }, 10), { pageIndex: 0, x: 0, y: 0, revisionId: 'rev-2' });
  for (const bad of [
    undefined,
    'here',
    {},
    { pageIndex: -1, x: 0, y: 0 },
    { pageIndex: 0.5, x: 0, y: 0 },
    { pageIndex: 11, x: 0, y: 0 },
    { pageIndex: 0, x: Number.NaN, y: 0 },
    { pageIndex: 0, x: Number.POSITIVE_INFINITY, y: 0 },
    { pageIndex: 0, x: 0, y: 1_000_001 },
    { pageIndex: 0, x: '1', y: 0 },
    { pageIndex: 0, x: 1 },
    { pageIndex: 0, x: 1, y: 1, revisionId: 7 },
    { pageIndex: 0, x: 1, y: 1, revisionId: 'x'.repeat(129) },
  ]) {
    assert.equal(parsePointer(bad, 10), undefined, JSON.stringify(bad));
  }
});

test('lets a burst through and then only the rate', () => {
  let now = 1000;
  const allowance = new Allowance(10, 3, () => now);
  assert.deepEqual([1, 2, 3, 4].map(() => allowance.take()), [true, true, true, false]);
  now += 100; // one more at ten a second
  assert.deepEqual([allowance.take(), allowance.take()], [true, false]);
  now += 60_000; // never more than the burst
  assert.deepEqual([1, 2, 3, 4].map(() => allowance.take()), [true, true, true, false]);
});

/** The wall clock and the steady one, moved by hand and separately. */
function clocks(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10_000_000 });
  let steady = 1000;
  t.mock.method(performance, 'now', () => steady);
  return {
    tick(ms: number) {
      for (let i = 0; i < ms; i++) {
        steady += 1;
        t.mock.timers.tick(1);
      }
    },
    stepWallClockBack: () => t.mock.timers.setTime(Date.now() - 3_600_000),
  };
}

test('goes on allowing and sending after the wall clock is put back', (t) => {
  const { tick, stepWallClockBack } = clocks(t);
  const allowance = new Allowance(10, 1);
  const { sent, box } = outbox();
  assert.equal(allowance.take(), true);
  box.put('doc', 'ada', place(1));
  stepWallClockBack();
  tick(200);
  assert.equal(allowance.take(), true);
  box.put('doc', 'ada', place(2));
  assert.equal(sent.length, 2);
  box.dispose();
});

function throttle(rate: number, burst: number) {
  const passed: [string, number | null][] = [];
  const held = new PointerThrottle<string>(new Allowance(rate, burst), (key, at) => passed.push([key, at?.x ?? null]));
  return { passed, held };
}

test('passes on the last of a burst that was more than the allowance, once there is room', (t) => {
  const { tick } = clocks(t);
  const { passed, held } = throttle(10, 3);
  for (let x = 1; x <= 60; x++) held.move('a', place(x));
  held.move('b', place(99));
  assert.deepEqual(passed, [['a', 1], ['a', 2], ['a', 3]]);
  tick(100);
  assert.deepEqual(passed.slice(3), [['a', 60]]);
  tick(100);
  assert.deepEqual(passed.slice(4), [['b', 99]]);
  assert.equal(held.idle, true);
});

test('keeps no place and no timer once its owner has no pointer, or has gone', (t) => {
  const { tick } = clocks(t);
  const { passed, held } = throttle(10, 1);
  held.move('a', place(1));
  held.move('a', place(2));
  assert.equal(held.idle, false);
  held.forget('a');
  assert.equal(held.idle, true);
  held.move('b', place(3));
  held.move('c', place(4));
  held.dispose();
  assert.equal(held.idle, true);
  tick(1000);
  assert.deepEqual(passed, [['a', 1]]);
});

function outbox() {
  const sent: ServerFrame[] = [];
  const slow = { bytes: 0 };
  return { sent, slow, box: new PointerOutbox({ send: (frame) => sent.push(frame), backlog: () => slow.bytes }) };
}

test('sends the first move at once and gathers those that follow closely', async () => {
  const { sent, box } = outbox();
  box.put('doc', 'ada', place(1));
  assert.deepEqual(sent, [{ type: 'pointers', streamId: 'doc', moves: [{ connectionId: 'ada', at: place(1) }] }]);
  box.put('doc', 'ada', place(2));
  box.put('doc', 'cy', place(3));
  box.put('doc', 'ada', place(4));
  assert.equal(sent.length, 1);
  await pause(POINTER_FLUSH_MS * 3);
  assert.deepEqual(sent.slice(1), [
    { type: 'pointers', streamId: 'doc', moves: [{ connectionId: 'ada', at: place(4) }, { connectionId: 'cy', at: place(3) }] },
  ]);
});

test('keeps only the newest place for a connection that is not keeping up', async () => {
  const { sent, slow, box } = outbox();
  slow.bytes = POINTER_MAX_BACKLOG_BYTES + 1;
  for (let x = 0; x < 1000; x++) box.put('doc', 'ada', place(x));
  await pause(POINTER_FLUSH_MS * 3);
  assert.equal(sent.length, 0);
  slow.bytes = 0;
  await pause(POINTER_FLUSH_MS * 3);
  assert.deepEqual(sent, [{ type: 'pointers', streamId: 'doc', moves: [{ connectionId: 'ada', at: place(999) }] }]);
});

test('sends nothing of someone who left, or of a stream that was closed', async () => {
  const { sent, slow, box } = outbox();
  slow.bytes = POINTER_MAX_BACKLOG_BYTES + 1;
  box.put('doc', 'ada', place(1));
  box.put('doc', 'cy', place(2));
  box.put('other', 'ada', place(3));
  box.forgetSender('doc', 'ada');
  box.forgetStream('other');
  slow.bytes = 0;
  await pause(POINTER_FLUSH_MS * 3);
  assert.deepEqual(sent, [{ type: 'pointers', streamId: 'doc', moves: [{ connectionId: 'cy', at: place(2) }] }]);
  box.dispose();
});
