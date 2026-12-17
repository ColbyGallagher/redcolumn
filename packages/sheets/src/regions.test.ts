import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pageTurn, regionOnPage, textInRegion } from './regions.ts';
import type { Word } from './types.ts';

const word = (text: string, x0: number, y0: number, x1: number, y1: number, angle = 0): Word => ({ text, x0, y0, x1, y1, size: 10, angle });

test('a box drawn on a 1224 × 792 sheet lands on the same title block of a 1836 × 1188 scan', () => {
  // Title block at the bottom right of the small sheet; the scan is the same sheet at 1.5 times.
  const box = { x: 1000, y: 700, w: 200, h: 60, pageIndex: 0 };
  const placed = regionOnPage(box, { width: 1224, height: 792 }, { width: 1836, height: 1188 });
  assert.deepEqual(placed, { x: 1500, y: 1050, w: 300, h: 90 });
  // The sheet number sits at (1100, 730) on the small sheet, so at (1650, 1095) on the scan.
  const scanWords = [word('A-201', 1620, 1085, 1680, 1105)];
  assert.equal(textInRegion(scanWords, box), '', 'the fixed box misses it');
  assert.equal(textInRegion(scanWords, placed), 'A-201');
});

test('on a page turned a quarter, the box turns with the drawing', () => {
  // Landscape 1224 × 792, read upright; the same drawing on a portrait 792 × 1224 page, turned a
  // quarter clockwise (its text reads downwards). Bottom right of the drawing is then bottom left.
  const box = { x: 1000, y: 700, w: 200, h: 60 };
  const placed = regionOnPage(box, { width: 1224, height: 792, turn: 0 }, { width: 792, height: 1224, turn: 1 });
  // Shares of the page: x 1000/1224..1200/1224, y 700/792..760/792. Turned: x' = 1 - y, y' = x.
  const close = (a: number, b: number) => Math.abs(a - b) < 1e-9;
  assert.ok(close(placed.x, (1 - 760 / 792) * 792) && close(placed.w, (60 / 792) * 792), JSON.stringify(placed));
  assert.ok(close(placed.y, (1000 / 1224) * 1224) && close(placed.h, (200 / 1224) * 1224), JSON.stringify(placed));
});

test('a turn the page shapes do not agree with is not believed', () => {
  const box = { x: 100, y: 100, w: 50, h: 20 };
  // Both landscape: whatever the text says, the box only scales.
  assert.deepEqual(regionOnPage(box, { width: 1000, height: 500, turn: 0 }, { width: 2000, height: 1000, turn: 1 }), { x: 200, y: 200, w: 100, h: 40 });
});

test("a page's turn is the direction most of its text reads", () => {
  assert.equal(pageTurn([word('GENERAL NOTES', 0, 0, 10, 10), word('A', 0, 0, 1, 1, Math.PI / 2)]), 0);
  assert.equal(pageTurn([word('GENERAL NOTES', 0, 0, 10, 10, Math.PI / 2), word('A', 0, 0, 1, 1)]), 1);
  assert.equal(pageTurn([word('X', 0, 0, 1, 1, -Math.PI / 2)]), 3);
});
