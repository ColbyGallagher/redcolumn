import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Item } from '@nb/markup';
import { activeFilterCount, matchesFilter, NO_FILTER, unitsInUse } from './itemFilter.ts';

const it = (id: string, extra: Partial<Item> = {}): Item => ({ id, name: id, category: 'material', unit: 'ea', ...extra });
const items = [it('a', { itemNo: 'A-1' }), it('b', { category: 'labor', unit: 'hr' }), it('c', { unit: 'M', itemNo: '  ' }), it('d', { unit: 'm' })];
const ids = (f: Parameters<typeof matchesFilter>[1]) => items.filter((i) => matchesFilter(i, f)).map((i) => i.id);

test('no filter keeps everything and counts nothing', () => {
  assert.deepEqual(ids(NO_FILTER), ['a', 'b', 'c', 'd']);
  assert.equal(activeFilterCount(NO_FILTER), 0);
});

test('category, unit and item number narrow together', () => {
  assert.deepEqual(ids({ ...NO_FILTER, category: 'labor' }), ['b']);
  assert.deepEqual(ids({ ...NO_FILTER, unit: 'm' }), ['c', 'd']);
  assert.deepEqual(ids({ ...NO_FILTER, itemNo: 'has' }), ['a']);
  assert.deepEqual(ids({ ...NO_FILTER, itemNo: 'missing' }), ['b', 'c', 'd']);
  const both = { category: 'material' as const, unit: 'ea', itemNo: 'missing' as const };
  assert.deepEqual(ids(both), []);
  assert.equal(activeFilterCount(both), 3);
});

test('units in use are listed once, case-insensitively', () => {
  assert.deepEqual(unitsInUse(items), ['ea', 'hr', 'M']);
});
