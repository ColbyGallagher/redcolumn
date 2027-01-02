import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ATTEMPT_LIMIT_MS, ATTEMPT_MIN_MS, ATTEMPT_OK_SHOWN_MS, createAttempts } from './attempt.ts';

/** A clock that moves only when told to, running what falls due on the way. */
function fakeClock(start = 1000) {
  let now = start;
  let next = 1;
  const due = new Map<number, { at: number; run: () => void }>();
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  return {
    now: () => now,
    set: (run: () => void, ms: number) => {
      due.set(next, { at: now + ms, run });
      return next++;
    },
    clear: (id: unknown) => void due.delete(id as number),
    async pass(ms: number) {
      const end = now + ms;
      for (;;) {
        await settle();
        const [first] = [...due].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at);
        if (!first) break;
        due.delete(first[0]);
        now = first[1].at;
        first[1].run();
      }
      now = end;
      await settle();
    },
  };
}

test('an attempt is busy at once, and a second press does nothing while it is', async () => {
  const clock = fakeClock();
  const attempts = createAttempts(clock);
  let calls = 0;
  const work = async () => (calls++, 'unreached' as const);
  const first = attempts.run('a', work);
  assert.equal(attempts.get('a')?.phase, 'busy');
  assert.equal(await attempts.run('a', work), null);
  assert.equal(calls, 1);
  await clock.pass(ATTEMPT_MIN_MS);
  assert.equal(await first, 'unreached');
});

test('an instant answer is still seen to be worked on', async () => {
  const clock = fakeClock(1000);
  const attempts = createAttempts(clock);
  void attempts.run('a', async () => 'unreached' as const);
  await clock.pass(ATTEMPT_MIN_MS - 1);
  assert.equal(attempts.get('a')?.phase, 'busy');
  await clock.pass(1);
  assert.deepEqual(attempts.get('a'), { phase: 'failed', at: 1000 + ATTEMPT_MIN_MS, why: 'unreached' });
});

test('a second failure has a later time, to the second', async () => {
  const clock = fakeClock(1000);
  const attempts = createAttempts(clock);
  void attempts.run('a', async () => 'unreached' as const);
  await clock.pass(ATTEMPT_MIN_MS);
  const first = attempts.get('a')!.at;
  void attempts.run('a', async () => 'unreached' as const);
  await clock.pass(ATTEMPT_MIN_MS);
  assert.ok(Math.floor(attempts.get('a')!.at / 1000) > Math.floor(first / 1000));
});

test('an attempt that is never answered ends as a failure at the time limit', async () => {
  const clock = fakeClock(0);
  const attempts = createAttempts(clock);
  const result = attempts.run('a', () => new Promise<never>(() => {}));
  await clock.pass(ATTEMPT_LIMIT_MS - 1);
  assert.equal(attempts.get('a')?.phase, 'busy');
  await clock.pass(1);
  assert.deepEqual(attempts.get('a'), { phase: 'failed', at: ATTEMPT_LIMIT_MS, why: 'unreached' });
  assert.equal(await result, 'unreached');
});

test('work that throws is a failure', async () => {
  const clock = fakeClock();
  const attempts = createAttempts(clock);
  const result = attempts.run('a', () => Promise.reject(new Error('no')));
  await clock.pass(ATTEMPT_MIN_MS);
  assert.equal(await result, 'unreached');
  assert.equal(attempts.get('a')?.phase, 'failed');
});

test('success is said for a short while, each server apart, and listeners hear each change', async () => {
  const clock = fakeClock();
  const attempts = createAttempts(clock);
  let heard = 0;
  const off = attempts.subscribe(() => heard++);
  void attempts.run('a', async () => 'connected' as const);
  await clock.pass(ATTEMPT_MIN_MS);
  assert.equal(attempts.get('a')?.phase, 'ok');
  assert.equal(attempts.get('b'), null);
  await clock.pass(ATTEMPT_OK_SHOWN_MS);
  assert.equal(attempts.get('a'), null);
  assert.equal(heard, 3);
  off();
});

test('a clock set back during an attempt does not keep the button busy', async () => {
  const clock = fakeClock(100_000);
  const attempts = createAttempts(clock);
  let answer!: () => void;
  const result = attempts.run('a', () => new Promise((resolve) => (answer = () => resolve('unreached'))));
  await clock.pass(0);
  const real = clock.now;
  clock.now = () => real() - 60_000;
  answer();
  await clock.pass(ATTEMPT_MIN_MS);
  assert.equal(attempts.get('a')?.phase, 'failed');
  assert.equal(await result, 'unreached');
});
