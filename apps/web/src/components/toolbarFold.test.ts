import { test } from 'node:test';
import assert from 'node:assert/strict';
import { itemsThatFit } from './toolbarFold.ts';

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
