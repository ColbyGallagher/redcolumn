import { test } from 'node:test';
import assert from 'node:assert/strict';
import { revealPan } from './revealPan.ts';

const size = { w: 1000, h: 800 };
const rect = (minX: number, minY: number, maxX: number, maxY: number) => ({ minX, minY, maxX, maxY });

test('a match already in view leaves the pan alone', () => {
  assert.deepEqual(revealPan({ x: 0, y: 0 }, 1, size, rect(100, 100, 200, 120)), { x: 0, y: 0 });
});

test('a match past the right edge moves just far enough to show it with the margin', () => {
  // Spans 1200–1300 on screen; its right edge must land at 1000 - 24.
  assert.deepEqual(revealPan({ x: 0, y: 0 }, 1, size, rect(1200, 100, 1300, 120)), { x: -324, y: 0 });
});

test('a match left of and above the view moves to the margin', () => {
  // At pan (0,0) it spans -200..-100 and -50..-30; left/top edges go to 24.
  assert.deepEqual(revealPan({ x: 0, y: 0 }, 1, size, rect(-200, -50, -100, -30)), { x: 224, y: 74 });
});

test('zoom scales the match on screen', () => {
  // 2x: spans 600..800 horizontally, in view. 2x vertically 1000..1040 is below 800-24.
  assert.deepEqual(revealPan({ x: 0, y: 0 }, 2, size, rect(300, 500, 400, 520)), { x: 0, y: -264 });
});

test('a match too large for the view is centred on that axis', () => {
  assert.deepEqual(revealPan({ x: 0, y: 0 }, 1, size, rect(0, 100, 2000, 120)).x, 1000 / 2 - 1000);
});
