import assert from 'node:assert/strict';
import { test } from 'node:test';
import { previewWidth } from './previewWidth.ts';

test('a markup with no line gets none in its tile, whatever the scale', () => {
  assert.equal(previewWidth('image', 0, 0.5), 0);
  assert.equal(previewWidth('image', 0, 4), 0);
});

test('a line keeps between 1 and 3 px on screen (a highlighter 3 and 10)', () => {
  // At half size: 0.5 pt is 0.25 px, raised to 1 px (2 pt); 20 pt is 10 px, held to 3 px (6 pt).
  assert.equal(previewWidth('rect', 0.5, 0.5), 2);
  assert.equal(previewWidth('rect', 20, 0.5), 6);
  assert.equal(previewWidth('rect', 4, 0.5), 4);
  assert.equal(previewWidth('highlighter', 2, 0.5), 6);
  assert.equal(previewWidth('highlighter', 40, 0.5), 20);
});
