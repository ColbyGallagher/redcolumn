import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHostBlock } from './hostBlock.ts';

const A = 'A'.repeat(43);

test('a block counts only when it is about the key already held', () => {
  const block = { id: A, name: ' Studio PC ', addresses: ['studio-pc:47321', 7] };
  assert.deepEqual(parseHostBlock(block, `host:${A}`), { id: A, name: 'Studio PC', addresses: ['studio-pc:47321'] });
  assert.equal(parseHostBlock(block, `host:${'B'.repeat(43)}`), null);
  // An ordinary server is kept under its origin, so it has no name of its own to show.
  assert.equal(parseHostBlock(block, 'https://review.example.com'), null);
  for (const value of [null, undefined, 'x', {}]) assert.equal(parseHostBlock(value, `host:${A}`), null);
});

test('a name that could mislead is not shown', () => {
  for (const name of ['a‮b', 'a​b', 'a\nb', 'x'.repeat(65), '', 7]) {
    assert.equal(parseHostBlock({ id: A, name, addresses: [] }, `host:${A}`)?.name, null);
  }
});
