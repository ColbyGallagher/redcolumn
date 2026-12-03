import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SETTLE_MS, settleWait, sharpCovers, sharpMatches, sharpRect, sharpWanted, type SharpCandidate } from './settleRender';

const flat: SharpCandidate = { ladder: 1, exact: 0.75, heavy: false, axisAligned: true, stitched: false };

test('a sharp render is wanted when the zoom level is larger than the screen needs', () => {
  // 75 % at 100 % scaling: 0.75 device px per point, drawn from the 2^0 = 1 level, a third too large.
  assert.equal(sharpWanted(flat), true);
  // 125 % scaling at 100 %: 1.25 px per point, from the 2^0.5 = 1.414 level.
  assert.equal(sharpWanted({ ...flat, ladder: Math.SQRT2, exact: 1.25 }), true);
});

test('no sharp render when the zoom level already is the screen scale', () => {
  assert.equal(sharpWanted({ ...flat, ladder: 1, exact: 1 }), false);
  // 0.1 % apart is below the 0.2 % tolerance: rounding, not blur.
  assert.equal(sharpWanted({ ...flat, ladder: 1.001, exact: 1 }), false);
  // 0.3 % apart is above it.
  assert.equal(sharpWanted({ ...flat, ladder: 1.003, exact: 1 }), true);
});

test('no sharp render for heavy pages, pages at an angle, stitched sheets or a broken scale', () => {
  assert.equal(sharpWanted({ ...flat, heavy: true }), false);
  assert.equal(sharpWanted({ ...flat, axisAligned: false }), false);
  assert.equal(sharpWanted({ ...flat, stitched: true }), false);
  assert.equal(sharpWanted({ ...flat, exact: 0 }), false);
  assert.equal(sharpWanted({ ...flat, exact: Number.NaN }), false);
});

test('the view settles SETTLE_MS after its last change', () => {
  assert.equal(SETTLE_MS, 200);
  // Changed at 900: settles at 1100.
  assert.equal(settleWait(1000, 900), 100);
  assert.equal(settleWait(1100, 900), 0);
  assert.equal(settleWait(1500, 900), 0);
  assert.equal(settleWait(950, 900, 50), 0);
});

test('the visible part of a page widens out to whole device pixels', () => {
  // A 1224 x 792 pt sheet at 0.75: 100.2 x 0.75 = 75.15 -> 75, 50.5 x 0.75 = 37.875 -> 37,
  // 400.9 x 0.75 = 300.675 -> 301, 300.1 x 0.75 = 225.075 -> 226.
  assert.deepEqual(sharpRect(100.2, 50.5, 400.9, 300.1, { width: 1224, height: 792 }, 0.75), { x: 75, y: 37, w: 226, h: 189 });
});

test('the visible part is cut to the page image', () => {
  // A 1000.5 x 700 pt page at 1.5 is ceil(1500.75) = 1501 by 1050 px. Seen from -10 to past the
  // far edge, the rect is the whole image.
  assert.deepEqual(sharpRect(-10, -3, 1000.5, 800, { width: 1000.5, height: 700 }, 1.5), { x: 0, y: 0, w: 1501, h: 1050 });
  assert.equal(sharpRect(20, 10, 20, 30, { width: 100, height: 100 }, 1), null);
  assert.equal(sharpRect(120, 10, 150, 30, { width: 100, height: 100 }, 1), null);
});

test('a sharp image is drawn only at its own scale and line setting', () => {
  const img = { x: 0, y: 0, w: 10, h: 10, scale: 0.75, thinLines: false };
  assert.equal(sharpMatches(img, 0.75, false), true);
  assert.equal(sharpMatches(img, 0.75, true), false);
  assert.equal(sharpMatches(img, 0.76, false), false);
  // The same zoom worked out along another path: equal up to floating point.
  assert.equal(sharpMatches(img, 0.1 * 7.5, false), true);
});

test('a sharp image covers a rect only when it contains all of it', () => {
  const img = { x: 10, y: 20, w: 100, h: 50 };
  assert.equal(sharpCovers(img, { x: 10, y: 20, w: 100, h: 50 }), true);
  assert.equal(sharpCovers(img, { x: 30, y: 30, w: 20, h: 20 }), true);
  // One pixel past the right edge (10 + 100 = 110).
  assert.equal(sharpCovers(img, { x: 30, y: 30, w: 81, h: 20 }), false);
  assert.equal(sharpCovers(img, { x: 9, y: 30, w: 20, h: 20 }), false);
});
