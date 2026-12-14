import { test } from 'node:test';
import assert from 'node:assert/strict';
import { focusFollowsCentre } from './focusFollow.ts';

// Three 1224 x 792 pt pages side by side with a gap: two rows about 2458 pt wide and 1604 pt tall.
const doc = { w: 2458, h: 1604 };
const viewport = { width: 864, height: 605 };

test('the whole document on screen: the focus stays put', () => {
  // At 0.33 the pages take 811 x 529 px, inside the 864 x 605 view.
  assert.equal(focusFollowsCentre(doc, 0.33, viewport), false);
});

test('taller than the view: the focus follows the middle as it scrolls', () => {
  // At 0.667 they take 1639 x 1070 px, more than the view both ways.
  assert.equal(focusFollowsCentre(doc, 0.667, viewport), true);
  // 2000 x 1604 pt at 0.4 is 800 x 642 px: narrower than the view but taller.
  assert.equal(focusFollowsCentre({ w: 2000, h: 1604 }, 0.4, viewport), true);
});

test('wider but not taller still scrolls sideways, so the focus follows', () => {
  // 3000 x 800 pt at 0.33 is 990 x 264 px.
  assert.equal(focusFollowsCentre({ w: 3000, h: 800 }, 0.33, viewport), true);
});
