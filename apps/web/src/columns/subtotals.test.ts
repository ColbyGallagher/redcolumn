import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isRateColumn, subtotalsOf, subtotalText, sumByUnit, unitOf } from './subtotals.ts';

test('a group heading subtotals quantities and costs, not rates or text', () => {
  const columns = [
    { key: 'subject', label: 'Subject' },
    { key: 'measurement', label: 'Measurement' },
    { key: 'custom:rate', label: 'Unit Cost', custom: { type: 'number', decimals: 2 } },
    { key: 'custom:cost', label: 'Cost', custom: { type: 'formula', decimals: 2 } },
  ];
  const row = (measure: string, n: number, rate: number, cost: number) => ({
    cells: { subject: { text: 'Floor', num: null }, measurement: { text: measure, num: n }, 'custom:rate': { text: rate.toFixed(2), num: rate }, 'custom:cost': { text: cost.toFixed(2), num: cost } },
  });
  // 100 sf at 2.50 = 250.00; 50.5 sf at 3.00 = 151.50.
  const totals = subtotalsOf([row('100.0 sf', 100, 2.5, 250), row('50.5 sf', 50.5, 3, 151.5)], columns, (n, d) => n.toFixed(d ?? 0));
  assert.deepEqual(totals, { measurement: '150.5 sf', 'custom:cost': '401.50' });
  // Lengths in feet and inches: 10'-6" + 12'-3" is 22.75 ft.
  const lengths = subtotalsOf([{ cells: { measurement: { text: `10'-6"`, num: 10.5 } } }, { cells: { measurement: { text: `12'-3"`, num: 12.25 } } }], columns, (n, d) => n.toFixed(d ?? 0));
  assert.deepEqual(lengths, { measurement: '22.75 ft' });
});

test('rates and factors are not summed; quantities and costs are', () => {
  for (const rate of ['Unit Cost', 'Rate', 'Cost per SF', 'Waste %', 'Waste Factor', 'Unit Price', '$/sf']) assert.equal(isRateColumn(rate), true, rate);
  for (const amount of ['Cost', 'Total Cost', 'Labor Hours', 'Qty', 'Extended Price', 'Count']) assert.equal(isRateColumn(amount), false, amount);
});

test('the unit is read from the end of a shown quantity', () => {
  assert.equal(unitOf('200 sf'), 'sf');
  assert.equal(unitOf('1,500.5 sq ft'), 'sq ft');
  assert.equal(unitOf('25'), '');
  assert.equal(unitOf('$1,200'), '');
  // Feet and inches are read as feet (their number is in feet), not as an inch mark.
  assert.equal(unitOf(`10'-6"`), 'ft');
  assert.equal(unitOf(`12'-3 1/2"`), 'ft');
  assert.equal(unitOf(`8'`), 'ft');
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
