import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isRateColumn, subtotalText, sumByUnit, unitOf } from './subtotals.ts';

test('rates and factors are not summed; quantities and costs are', () => {
  for (const rate of ['Unit Cost', 'Rate', 'Cost per SF', 'Waste %', 'Waste Factor', 'Unit Price', '$/sf']) assert.equal(isRateColumn(rate), true, rate);
  for (const amount of ['Cost', 'Total Cost', 'Labor Hours', 'Qty', 'Extended Price', 'Count']) assert.equal(isRateColumn(amount), false, amount);
});

test('the unit is read from the end of a shown quantity', () => {
  assert.equal(unitOf('200 sf'), 'sf');
  assert.equal(unitOf('1,500.5 sq ft'), 'sq ft');
  assert.equal(unitOf('25'), '');
  assert.equal(unitOf('$1,200'), '');
});

test('quantities in different units are totalled apart, never added together', () => {
  // 200 sf + 1500 sf, 25 ft, 0 ea: sums are 1700 sf, 25 ft and 0 ea (not 1725).
  const cells = [
    { text: '200 sf', num: 200 },
    { text: '25 ft', num: 25 },
    { text: '1500 sf', num: 1500 },
    { text: '', num: null },
  ];
  assert.deepEqual(sumByUnit(cells), [
    { unit: 'sf', sum: 1700 },
    { unit: 'ft', sum: 25 },
  ]);
  assert.equal(subtotalText(cells, (n) => String(n)), '1700 sf · 25 ft');
  assert.equal(subtotalText([{ text: '3', num: 3 }, { text: '4', num: 4 }], (n) => n.toFixed(2)), '7.00');
});
