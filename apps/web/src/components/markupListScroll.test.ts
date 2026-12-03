import assert from 'node:assert/strict';
import test from 'node:test';
import { selectedRowScroll } from './markupListScroll';

test('selecting a markup from the page scrolls it to the top of the list', () => {
  // Below the current view (would previously land behind the sticky Total footer).
  assert.equal(selectedRowScroll(0, 200, 30, 30, 300, 330, false), 300);
  // Above the current view.
  assert.equal(selectedRowScroll(300, 200, 30, 30, 60, 90, false), 60);
  // Already visible mid-list: still moves to the top of the list.
  assert.equal(selectedRowScroll(0, 200, 30, 30, 90, 120, false), 90);
  // Hidden behind the sticky footer at the bottom of the viewport.
  assert.equal(selectedRowScroll(0, 200, 30, 30, 150, 180, false), 150);
  // First row clamps at zero.
  assert.equal(selectedRowScroll(120, 200, 30, 30, 0, 30, false), 0);
  assert.equal(selectedRowScroll(120, 200, 30, 30, -2, 28, false), 0);
});

test('clicking a row inside the list stays put when visible and clears header/footer when clipped', () => {
  // Visible band between header (30) and footer (30) is 140px: [scrollTop, scrollTop + 140].
  assert.equal(selectedRowScroll(0, 200, 30, 30, 60, 90, true), 0);
  assert.equal(selectedRowScroll(0, 200, 30, 30, 110, 140, true), 0);
  // Partially behind the sticky footer: scrolls down just enough to clear it.
  assert.equal(selectedRowScroll(0, 200, 30, 30, 130, 160, true), 20);
  // Partially behind the sticky header: scrolls up to its top.
  assert.equal(selectedRowScroll(95, 200, 30, 30, 80, 110, true), 80);
  // Taller than the visible band: shows the top of the row.
  assert.equal(selectedRowScroll(0, 200, 30, 30, 100, 300, true), 100);
});
