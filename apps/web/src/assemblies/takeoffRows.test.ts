import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Assembly, Markup } from '@nb/markup';
import type { Scale } from '@nb/measure';
import type { CellContext } from '../columns/listColumns';
import { takeoffRows } from './takeoffRows';

/** One PDF point is one foot. */
const FEET: Scale = { metersPerPoint: 0.3048, unit: 'ft', feetInches: false, precision: 2, label: 'test' };
const ctx = (assemblies: Assembly[]): CellContext => ({ scaleOf: () => FEET, sheets: {}, statuses: [], columns: [], assemblies });

const fence: Assembly = {
  id: 'fence',
  name: 'Fence',
  variables: [{ name: 'Spacing', value: 5 }],
  items: [
    { id: 'posts', name: 'Posts', unit: 'ea', formula: '[Length] / [Spacing] + 1', roundUp: true },
    { id: 'rail', name: 'Rail', unit: 'ft', formula: '[Length] * 1.5' },
    { id: 'bad', name: 'Broken', unit: 'ea', formula: '' },
  ],
};

const line = (extra: Partial<Markup> = {}): Markup => ({
  id: 'm1',
  type: 'length',
  pageIndex: 0,
  points: [[0, 0], [20, 0]],
  style: { stroke: '#f00', fill: null, width: 1, opacity: 1 },
  status: 'none',
  author: 'me',
  createdAt: 0,
  modifiedAt: 0,
  assemblyId: 'fence',
  ...extra,
});

test('a measurement breaks down into its assembly items with quantities and units', () => {
  const rows = takeoffRows(line(), [fence], ctx([fence]));
  // 20 ft long: posts 20 / 5 + 1 = 5; rail 20 * 1.5 = 30.
  assert.deepEqual(rows.slice(0, 2).map((r) => [r.name, r.quantity]), [['Posts', '5 ea'], ['Rail', '30 ft']]);
});

test('an item whose formula fails is listed without a quantity, with the reason', () => {
  const bad = takeoffRows(line(), [fence], ctx([fence]))[2]!;
  assert.equal(bad.quantity, '');
  assert.ok(bad.error);
});

test('a markup without an assembly, or with a deleted one, has no breakdown', () => {
  assert.deepEqual(takeoffRows(line({ assemblyId: undefined }), [fence], ctx([fence])), []);
  assert.deepEqual(takeoffRows(line({ assemblyId: 'gone' }), [fence], ctx([fence])), []);
});

test('quantities set by hand are marked', () => {
  const rows = takeoffRows(line({ assemblyOverrides: { rail: 12.5 } }), [fence], ctx([fence]));
  assert.deepEqual([rows[1]!.quantity, rows[1]!.set], ['12.50 ft', true]);
});
