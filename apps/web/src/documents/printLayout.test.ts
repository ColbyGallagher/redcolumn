import { test } from 'node:test';
import assert from 'node:assert/strict';
import { arrangements, DEFAULT_SETUP, defaultColumns, layoutSheets, type PrintSource } from './printLayout.ts';

const page = (n: number, w: number, h: number): PrintSource => ({ page: n, rect: { x: 0, y: 0, w, h } });
const round = (v: number) => Math.round(v * 1000) / 1000;

test('fit to paper: A4 portrait by default, a wide page turned to match, centred inside the margin', () => {
  const [sheet] = layoutSheets([page(0, 1000, 500)], DEFAULT_SETUP);
  assert.deepEqual([sheet!.width, sheet!.height], [595, 842]);
  const item = sheet!.items[0]!;
  assert.equal(item.turns, 1);
  // Turned it is 500 × 1000; the area is 571 × 818, so height limits: 0.818.
  assert.equal(round(item.scale), 0.818);
  assert.equal(round(item.x), round((595 - 500 * 0.818) / 2));
  assert.equal(round(item.y), 12);
});

test('a chosen rotation and landscape paper are kept', () => {
  const [sheet] = layoutSheets([page(0, 1000, 500)], { ...DEFAULT_SETUP, landscape: true, rotation: 180 });
  assert.deepEqual([sheet!.width, sheet!.height], [842, 595]);
  assert.equal(sheet!.items[0]!.turns, 2);
});

test('custom scale places the page at that size, centred, even past the edges', () => {
  const [sheet] = layoutSheets([page(0, 400, 800)], { ...DEFAULT_SETUP, scaling: 'custom', scale: 200 });
  const item = sheet!.items[0]!;
  assert.deepEqual([item.scale, item.x, item.y], [2, (595 - 800) / 2, (842 - 1600) / 2]);
});

test('multiple pages per sheet fill across then down, or down then across', () => {
  const sources = [0, 1, 2, 3, 4].map((n) => page(n, 100, 200));
  const setup = { ...DEFAULT_SETUP, scaling: 'multiple' as const, perSheet: 4, columns: 2 };
  const across = layoutSheets(sources, setup);
  assert.deepEqual(across.map((s) => s.items.length), [4, 1]);
  const corner = (i: { x: number; y: number }) => [i.x > 297 ? 'right' : 'left', i.y > 421 ? 'bottom' : 'top'].join(' ');
  assert.deepEqual(across[0]!.items.map(corner), ['left top', 'right top', 'left bottom', 'right bottom']);
  const down = layoutSheets(sources, { ...setup, order: 'down' });
  assert.deepEqual(down[0]!.items.map(corner), ['left top', 'left bottom', 'right top', 'right bottom']);
  assert.deepEqual(arrangements(2), [1, 2]);
  assert.deepEqual(arrangements(6), [2, 3]);
  assert.deepEqual(arrangements(16), [2, 4, 8]);
  assert.deepEqual([defaultColumns(2, false), defaultColumns(2, true), defaultColumns(6, false), defaultColumns(6, true)], [1, 2, 2, 3]);
});

test('reverse order starts with the last page', () => {
  const sheets = layoutSheets([page(0, 100, 200), page(1, 100, 200)], { ...DEFAULT_SETUP, reverse: true });
  assert.deepEqual(sheets.map((s) => s.items[0]!.page), [1, 0]);
});

test('large pages tile at full size onto the paper; small ones take one sheet', () => {
  // 36 × 24 in on tabloid landscape (17 × 11 in), overlapping ¼ in: 3 columns by 3 rows.
  const sheets = layoutSheets([page(0, 2592, 1728), page(1, 612, 792)], { ...DEFAULT_SETUP, scaling: 'tile', paper: 'Tabloid', landscape: true, rotation: 0 });
  assert.equal(sheets.length, 10);
  assert.deepEqual([sheets[0]!.width, sheets[0]!.height], [1224, 792]);
  assert.equal(sheets[0]!.label, 'Page 1 · tile A1 of 3×3');
  assert.deepEqual([sheets[4]!.items[0]!.x, sheets[4]!.items[0]!.y], [-1206, -774]);
  assert.deepEqual(sheets[9]!.items[0], { ...page(1, 612, 792), turns: 0, scale: 1, x: 306, y: 0 });
});
