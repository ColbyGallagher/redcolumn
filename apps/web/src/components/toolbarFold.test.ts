import { test } from 'node:test';
import assert from 'node:assert/strict';
import { foldWidths, inlineStartOffset, itemsThatFit } from './toolbarFold.ts';

test('everything stays when the last item ends inside the row', () => {
  assert.equal(itemsThatFit([40, 90, 150], 150, 30), 3);
  assert.equal(itemsThatFit([], 100, 30), 0);
});

test('when something folds, the More button takes room too', () => {
  // The row is 150 wide; the last item ends at 200 so it folds. With a 30-wide More button the
  // room is 120: items ending at 40 and 90 stay, the one ending at 130 folds with the last.
  assert.equal(itemsThatFit([40, 90, 130, 200], 150, 30), 2);
});

test('items fold in order: one that would fit after a folded one folds too', () => {
  // Ends only ever grow along a row, so the first item past the room ends the row.
  assert.equal(itemsThatFit([50, 200, 210], 150, 30), 1);
});

test('nothing fits beside the More button in a very narrow row', () => {
  assert.equal(itemsThatFit([80, 160], 100, 30), 0);
});

test('the More button counts the same whether it is on the bar or not', () => {
  // A 100-wide row whose last item ends at 120. Without the button, a 30-wide estimate and a 6 gap
  // leave 64: items ending at 40 and 60 stay. With the 30-wide button shown the row is 100 - 36 = 64
  // wide, which adds back to the same 100 and 36.
  const ends = [40, 60, 90, 120];
  const without = foldWidths(100, null, 6, 30);
  const shown = foldWidths(64, 30, 6, 30);
  assert.deepEqual(without, { rowWidth: 100, moreWidth: 36 });
  assert.deepEqual(shown, without);
  assert.equal(itemsThatFit(ends, without.rowWidth, without.moreWidth), 2);
});

test('a More button hidden by CSS takes no room, so the fold does not flip back and forth', () => {
  // A phone hides the button (the bar scrolls instead), so the row keeps its width. The last item
  // ends a fraction past it (100.28 in a 100-wide row): it folds without the button, and must still
  // fold with the hidden one, not count the button's room that the row never gave up.
  const ends = [40, 90, 100.28];
  const without = foldWidths(100, null, 6, 32);
  const hidden = foldWidths(100, 0, 6, 32);
  assert.deepEqual(hidden, { rowWidth: 100, moreWidth: 0 });
  assert.ok(itemsThatFit(ends, without.rowWidth, without.moreWidth) < ends.length);
  assert.ok(itemsThatFit(ends, hidden.rowWidth, hidden.moreWidth) < ends.length);
});

test('the open panel lines up with the row\'s inline-start edge in both directions', () => {
  // A 400-wide bar whose row starts 30 in from the left and is 300 wide, so it ends 70 short of the right.
  assert.equal(inlineStartOffset(false, 400, 30, 300), 30);
  // Right to left: the row's start is its right edge, 70 in from the bar's right (inset-inline-start counts from there).
  assert.equal(inlineStartOffset(true, 400, 30, 300), 70);
  // A row that fills the bar sits at 0 either way.
  assert.equal(inlineStartOffset(true, 400, 0, 400), 0);
});
