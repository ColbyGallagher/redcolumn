import { test } from 'node:test';
import assert from 'node:assert/strict';
import { edgeScrollStep, reorderPages, sideBySide, thumbDropIndex, visibleScrollBounds } from './thumbDrop.ts';

// Thumbnail of page index 1: 100 wide, 140 high, at (20, 200). Middle: x 70, y 270.
const box = { left: 20, top: 200, width: 100, height: 140 };

test('in one column the top half drops before the page and the bottom half after it', () => {
  const column = { sideBySide: false };
  assert.equal(thumbDropIndex(1, box, 70, 210, column), 1); // 10 below the top
  assert.equal(thumbDropIndex(1, box, 70, 269, column), 1); // just above the middle
  assert.equal(thumbDropIndex(1, box, 70, 271, column), 2); // just below it
  assert.equal(thumbDropIndex(1, box, 115, 330, column), 2); // near the bottom; x does not matter
});

test('side by side the left half drops before the page and the right half after it', () => {
  const row = { sideBySide: true };
  assert.equal(thumbDropIndex(1, box, 30, 330, row), 1); // left edge, low down: y does not matter
  assert.equal(thumbDropIndex(1, box, 110, 210, row), 2); // right edge, high up
});

test('side by side, right to left: the right half comes first', () => {
  const row = { sideBySide: true, rtl: true };
  assert.equal(thumbDropIndex(1, box, 110, 270, row), 1);
  assert.equal(thumbDropIndex(1, box, 30, 270, row), 2);
});

test('thumbnails are side by side when the neighbour starts on the same row', () => {
  assert.equal(sideBySide(box, { left: 130, top: 200, width: 100, height: 140 }), true); // to its right
  assert.equal(sideBySide(box, { left: 20, top: 350, width: 100, height: 140 }), false); // below it
  assert.equal(sideBySide(box, null), false); // a single page
});

// A list visible from y 100 to y 600; the bands are 48 deep and the fastest step is 18.
test('dragging near an edge scrolls towards it, faster the closer to the edge', () => {
  assert.equal(edgeScrollStep(350, 100, 600), 0); // the middle
  assert.equal(edgeScrollStep(148, 100, 600), 0); // the top band's inner edge
  assert.equal(edgeScrollStep(124, 100, 600), -9); // halfway into the top band: 18 × 24/48 up
  assert.equal(edgeScrollStep(100, 100, 600), -18); // at the top edge
  assert.equal(edgeScrollStep(90, 100, 600), -18); // above it: no faster
  assert.equal(edgeScrollStep(576, 100, 600), 9); // halfway into the bottom band: 18 × 24/48 down
  assert.equal(edgeScrollStep(612, 100, 600), 18); // below the bottom edge
  assert.equal(edgeScrollStep(100, 300, 300), 0); // collapsed visible area never scrolls
});

test('visibleScrollBounds subtracts sticky header and footer from the scrolling panel', () => {
  // Panel runs from y 100 to y 600; sticky header ends at 180, sticky zoom bar starts at 568.
  const bounds = visibleScrollBounds({ top: 100, bottom: 600 }, { bottom: 180 }, { top: 568 });
  assert.deepEqual(bounds, { top: 180, bottom: 568 });
  // Dragging 24 px below the sticky header (y 204) is halfway into the top band -> scrolls up.
  assert.equal(edgeScrollStep(204, bounds.top, bounds.bottom), -9);
  // Dragging 24 px above the sticky footer (y 544) is halfway into the bottom band -> scrolls down.
  assert.equal(edgeScrollStep(544, bounds.top, bounds.bottom), 9);
  // Dragging in the middle of the visible thumbnails does not scroll.
  assert.equal(edgeScrollStep(374, bounds.top, bounds.bottom), 0);
  // Missing header/footer falls back to the list bounds.
  assert.deepEqual(visibleScrollBounds({ top: 100, bottom: 600 }), { top: 100, bottom: 600 });
});

test('reorderPages computes the new page order and inverse old-to-new map', () => {
  // Move last page (3) to index 0: [3, 0, 1, 2].
  assert.deepEqual(reorderPages(4, [3], 0), { order: [3, 0, 1, 2], oldToNew: [1, 2, 3, 0] });
  // Move two non-contiguous pages [0, 2] to index 1: [1, 0, 2, 3].
  assert.deepEqual(reorderPages(4, [0, 2], 1), { order: [1, 0, 2, 3], oldToNew: [1, 0, 2, 3] });
});
