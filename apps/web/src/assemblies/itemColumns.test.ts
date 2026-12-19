import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_COLUMN_WIDTHS, ITEM_COLUMNS, resizeColumn } from './itemColumns.ts';

test('a column grows and shrinks by the drag distance', () => {
  const w = resizeColumn(DEFAULT_COLUMN_WIDTHS, 'name', 30);
  assert.equal(w.name, DEFAULT_COLUMN_WIDTHS.name + 30);
  assert.equal(resizeColumn(w, 'name', -30).name, DEFAULT_COLUMN_WIDTHS.name);
  assert.equal(DEFAULT_COLUMN_WIDTHS.name, 170, 'the original is not changed');
});

test('a column stops at its minimum width', () => {
  const w = resizeColumn(DEFAULT_COLUMN_WIDTHS, 'description', -1000);
  assert.equal(w.description, 100);
  assert.equal(resizeColumn(w, 'description', -5), w);
});

test('every default width is at least its minimum', () => {
  assert.ok(ITEM_COLUMNS.every((c) => c.width >= c.min));
});
