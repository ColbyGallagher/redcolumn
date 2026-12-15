import { test } from 'node:test';
import assert from 'node:assert/strict';
import { commandPages } from './pageTargets.ts';

test('with no thumbnails selected, a page command acts on the current page', () => {
  assert.deepEqual(commandPages([], 4), [4]);
});

test('with thumbnails selected, a page command acts on all of them, in page order', () => {
  assert.deepEqual(commandPages([5, 2, 3], 2), [2, 3, 5]);
});

test('the selection wins even when the current page is not in it', () => {
  assert.deepEqual(commandPages([7, 6], 0), [6, 7]);
});

test('the selection is not changed by the call', () => {
  const selection = [3, 1];
  commandPages(selection, 0);
  assert.deepEqual(selection, [3, 1]);
});
