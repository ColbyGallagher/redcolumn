import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_STYLES, type CustomColumn, type Markup } from '@nb/markup';
import { DEFAULT_SCALE } from '@nb/measure';
import { cellsFor, type CellContext } from './listColumns.ts';

// A 10 x 20 pt area: its quantity is the Measurement column's number, whatever the scale makes it.
const area: Markup = {
  id: 'a',
  type: 'area',
  pageIndex: 0,
  points: [
    [0, 0],
    [10, 0],
    [10, 20],
    [0, 20],
  ],
  style: DEFAULT_STYLES.area,
  author: 'Estimator',
  createdAt: 1,
  modifiedAt: 1,
  status: 'none',
  fields: { cost: '3' },
};

const unitCost: CustomColumn = { id: 'cost', name: 'Unit Cost', type: 'number' };
const total = (formula: string): CustomColumn => ({ id: 'total', name: 'Total', type: 'formula', formula });
const ctx = (columns: CustomColumn[]): CellContext => ({ scaleOf: () => DEFAULT_SCALE, sheets: {}, statuses: [], columns });

test('the Calculation hint [Quantity] * [Unit Cost] works: Quantity is the measurement value', () => {
  const cells = cellsFor(area, ctx([unitCost, total('[Quantity] * [Unit Cost]')]));
  const quantity = cells.measurement!.num!;
  assert.ok(quantity > 0);
  assert.equal(cells['custom:total']!.error, undefined);
  assert.equal(cells['custom:total']!.num, quantity * 3);
});

test('a column of their own named Quantity wins over the alias', () => {
  const own: CustomColumn = { id: 'q', name: 'Quantity', type: 'number' };
  const cells = cellsFor({ ...area, fields: { cost: '3', q: '7' } }, ctx([own, unitCost, total('[Quantity] * [Unit Cost]')]));
  assert.equal(cells['custom:total']!.num, 21);
});
