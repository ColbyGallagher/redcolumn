import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bidiLines } from './check-bidi.mjs';

test('finds each raw bidirectional control character and reports its line', () => {
  for (const code of [0x061c, 0x200e, 0x200f, 0x202a, 0x202e, 0x2066, 0x2069]) {
    assert.deepEqual(bidiLines(`ok\nplan${String.fromCharCode(code)}x\nok`), [2], code.toString(16));
  }
});

test('plain text, a \\u escape and a no-break space are fine', () => {
  assert.deepEqual(bidiLines('a\nconst re = /[\\u202e]/;\nb c\nمرحبا'), []);
});
