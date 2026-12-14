import { test } from 'node:test';
import assert from 'node:assert/strict';
import { columnTotal, combine, defaultTotal, isRateColumn, subtotalsOf, subtotalText, sumByUnit, unitOf } from './subtotals.ts';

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

test("a column's Total setting wins over its name; without one the name rule is the starting point and says so", () => {
  assert.deepEqual(columnTotal({ type: 'number', name: 'Unit Cost', total: 'sum' }), { total: 'sum', fromName: false });
  assert.deepEqual(columnTotal({ type: 'formula', name: 'Cost', total: 'none' }), { total: 'none', fromName: false });
  assert.deepEqual(columnTotal({ type: 'number', name: 'Unit Cost' }), { total: 'none', fromName: true });
  assert.deepEqual(columnTotal({ type: 'number', name: 'Qty' }), { total: 'sum', fromName: true });
  // Only numbers and calculations have totals.
  assert.deepEqual(columnTotal({ type: 'text', name: 'Qty', total: 'sum' }), { total: 'none', fromName: false });
  assert.equal(defaultTotal('number'), 'sum');
  assert.equal(defaultTotal('formula'), 'sum');
  assert.equal(defaultTotal('text'), undefined);
});

test('combine sums, averages, or shows nothing; blanks are left out', () => {
  // 2 + 4 + 9 = 15; average over the three numbers (not the blank) is 5.
  const nums = [2, null, 4, 9, undefined];
  assert.equal(combine(nums, 'sum'), 15);
  assert.equal(combine(nums, 'average'), 5);
  assert.equal(combine(nums, 'none'), null);
  assert.equal(combine([null], 'sum'), null);
});

test('group subtotals follow each column’s Total setting', () => {
  const columns = [
    { key: 'custom:rate', label: 'Unit Cost', custom: { type: 'number', decimals: 2, total: 'average' as const } },
    { key: 'custom:cost', label: 'Cost', custom: { type: 'formula', decimals: 2, total: 'none' as const } },
    { key: 'custom:waste', label: 'Waste %', custom: { type: 'number', decimals: 0, total: 'sum' as const } },
  ];
  const row = (rate: number, cost: number, waste: number) => ({ cells: { 'custom:rate': { text: '', num: rate }, 'custom:cost': { text: '', num: cost }, 'custom:waste': { text: '', num: waste } } });
  // Rates 2.50 and 3.00 average 2.75; wastes 5 + 10 = 15.
  const totals = subtotalsOf([row(2.5, 250, 5), row(3, 150, 10)], columns, (n, d) => n.toFixed(d ?? 0));
  assert.deepEqual(totals, { 'custom:rate': 'Avg 2.75', 'custom:waste': '15' });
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
