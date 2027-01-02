import assert from 'node:assert/strict';
import { test } from 'node:test';
import { durations, weights } from './e2e-shard-weights.mjs';

test('a CI log gives each test its time under the name --list uses, averaged over runs, and none for a skip', () => {
  const log = (took) => `job\tstep\t2027-01-01T00:00:00Z   ✓    1 [web] › specs/a.spec.ts:3:1 › opens (${took})\njob\tstep\t2027-01-01T00:00:01Z   -    2 [web] › specs/server/b.spec.ts:9:3 › group › waits`;
  assert.deepEqual([...durations([log('2.0s'), log('1.0m')])], [
    ['a.spec.ts › opens', 31],
    ['server/b.spec.ts › group › waits', 0],
  ]);
});

test('the cuts even out time, not counts', () => {
  assert.deepEqual(weights([10, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1], 2), [1, 10]);
  assert.deepEqual(weights([1, 1, 1, 1], 4), [1, 1, 1, 1]);
});
