import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KeystrokeFilter, diffEdit } from './keystrokeFilter.ts';

/** A number field: digits and one point. */
const numeric = async (_before: string, after: string) => /^\d*\.?\d*$/.test(after);

/** Types `keys` one at a time into a box, as fast as a test can (nothing waits for an answer), and returns what ends up in it. */
async function typeAll(keys: string, ask: (b: string, a: string) => Promise<boolean>, initial = '') {
  let box = initial;
  let release!: () => void;
  const settled = new Promise<void>((resolve) => (release = resolve));
  const f = new KeystrokeFilter(initial, ask, (text) => {
    box = text;
    release();
  });
  for (const k of keys) {
    box += k;
    f.type(box);
  }
  // Answers come after a tick; the box is put right only if something was refused.
  await Promise.race([settled, new Promise((r) => setTimeout(r, 50))]);
  return { box, accepted: f.accepted };
}

test('what a change is, as the start, the count removed and the text added', () => {
  assert.deepEqual(diffEdit('12', '12a'), { start: 2, remove: 0, add: 'a' });
  assert.deepEqual(diffEdit('abc', 'ac'), { start: 1, remove: 1, add: '' });
  assert.deepEqual(diffEdit('abc', 'aXYc'), { start: 1, remove: 1, add: 'XY' });
  assert.deepEqual(diffEdit('aa', 'aaa'), { start: 2, remove: 0, add: 'a' });
});

test('a letter typed into a number field is taken out, and what was typed after it stays', async () => {
  const r = await typeAll('12a3.5', numeric);
  assert.equal(r.accepted, '123.5');
  assert.equal(r.box, '123.5');
});

test('several refused letters in a row, and one refused first', async () => {
  assert.equal((await typeAll('1ab2', numeric)).box, '12');
  assert.equal((await typeAll('x12', numeric)).box, '12');
  assert.equal((await typeAll('1..2', numeric)).box, '1.2');
});

test('typing that is all accepted is not touched', async () => {
  const r = await typeAll('42.5', numeric);
  assert.equal(r.box, '42.5');
});

test('a refused change in the middle of the text, and a deletion', async () => {
  let box = '12';
  const f = new KeystrokeFilter(box, numeric, (t) => (box = t));
  // The cursor is between 1 and 2 and "x" is typed, then the 1 is deleted.
  box = '1x2';
  f.type(box);
  box = 'x2';
  f.type(box);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(f.accepted, '2');
  assert.equal(box, '2');
});

test('a script that cannot be run does not stop typing', async () => {
  const r = await typeAll('abc', async () => {
    throw new Error('no worker');
  });
  assert.equal(r.box, 'abc');
});
