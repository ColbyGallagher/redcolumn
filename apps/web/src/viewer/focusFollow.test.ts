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

test('continuous side-by-side with a cover: the focus stays put at fit, and follows once zoomed in', () => {
  // Cover alone on the right, then pages 2 and 3: two 1224 pt pages and the 24 pt gap wide (2472 pt),
  // two 792 pt rows and a gap tall (1608 pt).
  const spreads = { w: 1224 * 2 + 24, h: 792 * 2 + 24 };
  // Fit width leaves 24 px each side of the 864 px view: (864 - 48) / 2472 = 0.33, so 816 x 531 px.
  const fitWidth = (864 - 48) / spreads.w;
  assert.equal(focusFollowsCentre(spreads, fitWidth, viewport), false);
  // Zoomed in three times the spreads are 2448 x 1592 px, so the view scrolls.
  assert.equal(focusFollowsCentre(spreads, fitWidth * 3, viewport), true);
});

test('wider but not taller still scrolls sideways, so the focus follows', () => {
  // 3000 x 800 pt at 0.33 is 990 x 264 px.
  assert.equal(focusFollowsCentre({ w: 3000, h: 800 }, 0.33, viewport), true);
});
