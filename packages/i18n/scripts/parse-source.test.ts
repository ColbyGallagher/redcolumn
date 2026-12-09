import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSource } from './parse-source.ts';

// One compiler process serves every call, so each parse must see its own text, not an earlier one.
test('returns the tree of the text just given, file after file', () => {
  for (const [ref, text] of [['a.ts', 'const one = 1;'], ['b.ts', 'const two = 2;'], ['c.tsx', '<p>three</p>;'], ['d.ts', ''], ['e.ts', 'const one = 1;']] as const) {
    const source = parseSource(ref, text);
    assert.equal(source.text, text);
    assert.equal(source.statements.length, text ? 1 : 0);
  }
});

test('reads a file that starts with a byte-order mark', () => {
  const source = parseSource('bom.ts', '﻿const a = 1;\nconst b = 2;');
  assert.equal(source.statements.length, 2);
  assert.equal(source.statements[1]!.getText(source), 'const b = 2;');
  assert.equal(source.getLineAndCharacterOfPosition(source.statements[1]!.getStart(source)).line, 1);
});
