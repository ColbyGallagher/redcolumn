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

/** A script that answers after a delay, the way the worker does. */
const slow = (ms = 8) => async (before: string, after: string) => {
  await new Promise((r) => setTimeout(r, ms));
  return numeric(before, after);
};

/** Types and deletes with no wait between, then lets every answer in: what the box ends up showing. `steps` are the texts the box shows in turn. */
async function steps(initial: string, texts: string[], ask = slow()) {
  let box = initial;
  const f = new KeystrokeFilter(initial, ask, (text) => (box = text));
  for (const t of texts) {
    box = t;
    f.type(t);
  }
  const accepted = await f.whenSettled();
  return { box, accepted };
}

test('a refused letter deleted again before the answer arrives deletes that letter and nothing else', async () => {
  // These ended as '13', '1', '2' and '12' before: the delete took an accepted neighbour with it.
  assert.deepEqual(await steps('123', ['1a23', '123']), { box: '123', accepted: '123' });
  assert.deepEqual(await steps('12', ['12ab', '12a']), { box: '12', accepted: '12' });
  assert.deepEqual(await steps('12', ['a12', '12']), { box: '12', accepted: '12' });
  assert.deepEqual(await steps('12', ['12a', '129a', '129']), { box: '129', accepted: '129' });
});

test('more typing around a refused letter that is still waiting for its answer', async () => {
  assert.equal((await steps('', ['1', '1a', '1a2', '1a23', '123x']) ).box, '123');
  // The letter is refused, a digit goes in front of it and one after it, then the letter is deleted.
  assert.equal((await steps('12', ['12a', '912a', '912a7', '9127'])).box, '9127');
  // A refused paste, and part of it deleted before the answer.
  assert.equal((await steps('1', ['1abc', '1ac'])).box, '1');
});

test('a change the script refuses that also replaced text puts the replaced text back', async () => {
  // "23" selected and replaced by "x": refused, so "123" stays.
  assert.deepEqual(await steps('123', ['1x']), { box: '123', accepted: '123' });
});

test('the caret of the settled text: where an offset in what the box showed lands in it', async () => {
  let at = -1;
  let map: (n: number) => number = (n) => n;
  const f = new KeystrokeFilter('123', slow(), (_t, caret) => ((map = caret), (at = caret(2))));
  f.type('1a23'); // the caret is after the "a" (offset 2)
  await f.whenSettled();
  assert.equal(at, 1, 'after the refused "a" the caret sits after the "1"');
  assert.equal(map(4), 3);
  assert.equal(map(0), 0);
});

/** A small seeded generator, so a failure can be repeated. */
function seeded(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('property: typing, deleting and delayed answers settle on the user edits minus exactly the refused characters', async () => {
  const rand = seeded(20260101);
  const int = (n: number) => Math.floor(rand() * n);
  for (let run = 0; run < 400; run++) {
    // The oracle: every character the user has typed and not deleted, and whether the script will refuse it
    // (a letter: the script accepts digits only). Pastes are all digits or all letters.
    let items = [...String(int(1000))].map((ch) => ({ ch, bad: false }));
    const text = () => items.map((i) => i.ch).join('');
    let box = text();
    let gate: (() => void) | null = null;
    let release!: () => void;
    const ask = (before: string, after: string) =>
      new Promise<boolean>((resolve) => {
        void before;
        const answer = () => resolve(/^\d*$/.test(after));
        // Each answer waits until the test lets it in.
        release = () => ((gate = null), answer());
        gate = release;
      });
    const f = new KeystrokeFilter(box, ask, (settled) => {
      // Every character still waiting has been answered: the refused ones go.
      items = items.filter((i) => !i.bad);
      assert.equal(settled, text(), `run ${run}: the settled text`);
      box = settled;
    });
    const tick = async () => {
      await new Promise((r) => setImmediate(r));
      if (gate) (gate as () => void)();
      await new Promise((r) => setImmediate(r));
    };
    const ops = 4 + int(14);
    for (let n = 0; n < ops; n++) {
      const kind = rand();
      if (kind < 0.55 || items.length === 0) {
        const bad = rand() < 0.4;
        const len = rand() < 0.8 ? 1 : 2 + int(2);
        const chars = Array.from({ length: len }, () => (bad ? 'abx'[int(3)]! : String(int(10)))).join('');
        const at = int(items.length + 1);
        items.splice(at, 0, ...[...chars].map((ch) => ({ ch, bad })));
      } else {
        const at = int(items.length);
        items.splice(at, 1 + int(Math.min(3, items.length - at)));
      }
      box = text();
      f.type(box);
      if (rand() < 0.5) await tick();
    }
    // Let every answer in.
    let done = false;
    void f.whenSettled().then(() => (done = true));
    for (let k = 0; k < 200 && !done; k++) await tick();
    assert.ok(done, `run ${run}: did not settle`);
    const want = items.filter((i) => !i.bad).map((i) => i.ch).join('');
    assert.equal(f.accepted, want, `run ${run}: accepted`);
    assert.equal(box, want, `run ${run}: what the box shows`);
  }
});
