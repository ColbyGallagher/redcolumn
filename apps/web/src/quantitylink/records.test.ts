import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_STYLES, type Markup } from '@nb/markup';
import { DEFAULT_SCALE } from '@nb/measure';
import { cellsFor, type CellContext } from '../columns/listColumns.ts';
import { quantityRecords, totalChoiceNames } from './records.ts';

const area: Markup = {
  id: 'a',
  type: 'area',
  pageIndex: 0,
  points: [
    [0, 0],
    [100, 0],
    [100, 100],
    [0, 100],
  ],
  style: DEFAULT_STYLES.area,
  author: 'Estimator',
  createdAt: 1,
  modifiedAt: 1,
  status: 'none',
};

test('Quantity Link names area and volume units as the Markups list does (sf, not ft²)', () => {
  const feet = { ...DEFAULT_SCALE, unit: 'ft' as const };
  const ctx: CellContext = { scaleOf: () => feet, sheets: {}, statuses: [], columns: [] };
  const [record] = quantityRecords([area], ctx);
  assert.equal(record!.units.area, 'sf');
  assert.equal(record!.units.volume, 'cf');
  // The list's Area cell ends in the same unit.
  assert.match(cellsFor(area, ctx).area!.text, / sf$/);
});

test('a custom column named like a built-in total is told apart in the Total list', () => {
  const names = totalChoiceNames({ area: 'Area', cost: 'Cost' }, [{ key: 'custom:c', label: 'Cost' }, { key: 'custom:h', label: 'Hours' }], (n) => `${n} (custom column)`);
  assert.deepEqual(names, { area: 'Area', cost: 'Cost', 'custom:c': 'Cost (custom column)', 'custom:h': 'Hours' });
  assert.equal(new Set(Object.values(names)).size, Object.keys(names).length);
});
