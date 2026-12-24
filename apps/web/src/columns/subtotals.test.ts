import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setNumberLocale } from '@nb/i18n';
import { cellDecimals, cellTextLocale, columnTotal, combine, decimalsOf, defaultTotal, totalForType, isRateColumn, maxDecimals, splitQuantity, subtotalsOf, subtotalText, sumByUnit, unitOf } from './subtotals.ts';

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

test('feet and inches are one quantity in feet, whole or fractional, with or without the dash', () => {
  for (const t of [`5'-6"`, `2'-0 1/2"`, `5'-6 3/4"`, `5' 6"`, `6 1/2"`, `-5'-6"`, `-2'-0 1/2"`, `10'`]) {
    assert.equal(unitOf(t), 'ft', t);
    assert.deepEqual(splitQuantity(t), { value: t, unit: 'ft' }, t);
  }
  assert.deepEqual(splitQuantity('200 sf'), { value: '200', unit: 'sf' });
  assert.deepEqual(splitQuantity('1,500.5 sq ft'), { value: '1,500.5', unit: 'sq ft' });
  assert.deepEqual(splitQuantity('12'), { value: '12', unit: '' });
});

test('decimals are counted from the number, not from its digit groups', () => {
  // English: a comma is a group, a point is the decimal.
  assert.equal(decimalsOf('1,500 sf', 'en-US'), 0);
  assert.equal(decimalsOf('1,500.25 sf', 'en-US'), 2);
  assert.equal(decimalsOf('1,234,567', 'en-US'), 0);
  assert.equal(decimalsOf('1.500', 'en-US'), 3);
  assert.equal(decimalsOf('0,500', 'en-US'), 3);
  assert.equal(decimalsOf('12.50 m', 'en-US'), 2);
  assert.equal(decimalsOf('1 500 sf', 'en-US'), 0);
  assert.equal(decimalsOf('1 500,5', 'en-US'), 1);
  // German: the point is the group, the comma the decimal.
  assert.equal(decimalsOf('1.500 m²', 'de-DE'), 0);
  assert.equal(decimalsOf('1.500,25', 'de-DE'), 2);
  assert.equal(decimalsOf('10,50', 'de-DE'), 2);
  assert.equal(decimalsOf('1,500', 'de-DE'), 3);
  assert.equal(decimalsOf('1.234.567', 'de-DE'), 0);
  // French: spaces (also no-break and narrow) are the group, so a comma or point is decimal.
  assert.equal(decimalsOf('1 500 m', 'fr-FR'), 0);
  assert.equal(decimalsOf('1 500,25 m', 'fr-FR'), 2);
  assert.equal(decimalsOf('1,500', 'fr-FR'), 3);
  assert.equal(decimalsOf('1.500', 'fr-FR'), 3);
  // A fraction of an inch is not a digit group, and feet and inches show two places.
  assert.equal(decimalsOf('5 1/2 sf', 'en-US'), 0);
  assert.equal(decimalsOf(`2'-0 1/2"`, 'en-US'), 2);
  assert.equal(maxDecimals(['1,500 sf', '2.5 sf', '3'], 'en-US'), 1);
});

test('a subtotal of whole quantities with thousands separators has no decimals', () => {
  const columns = [{ key: 'measurement', label: 'Measurement' }];
  const cells = (text: string, num: number) => ({ cells: { measurement: { text, num } } });
  // 1,500 + 2,000 = 3,500 (it showed 3,500.000: the comma was read as a decimal point).
  assert.deepEqual(subtotalsOf([cells('1,500 sf', 1500), cells('2,000 sf', 2000)], columns, (n, d) => n.toFixed(d ?? 0)), { measurement: '3500 sf' });
});

test('a subtotal that is not a finite number is left out, and a huge group does not throw', () => {
  const columns = [{ key: 'measurement', label: 'Measurement' }];
  assert.deepEqual(subtotalsOf([{ cells: { measurement: { text: '1 sf', num: Infinity } } }, { cells: { measurement: { text: '2 sf', num: NaN } } }], columns, (n) => String(n)), {});
  const n = 200_000;
  const t0 = performance.now();
  const rows = Array.from({ length: n }, () => ({ cells: { measurement: { text: '2.5 sf', num: 2.5 } } }));
  assert.deepEqual(subtotalsOf(rows, columns, (v, d) => v.toFixed(d ?? 0)), { measurement: '500000.0 sf' });
  assert.ok(performance.now() - t0 < 1000);
});

test('changing a column to a type that is not totalled clears its Total setting', () => {
  assert.equal(totalForType('text', 'sum'), undefined);
  assert.equal(totalForType('choice', 'average'), undefined);
  assert.equal(totalForType('number', 'average'), 'average');
  assert.equal(totalForType('formula', undefined), 'sum');
  assert.equal(totalForType('number', 'none'), 'none');
});

test('decimals are read through every locale’s digit-group marks, apostrophes included', () => {
  const NB = '\u00a0';
  const NNB = '\u202f';
  const table: [string, string, number][] = [
    // Swiss: either apostrophe groups, the point is the decimal (it read 1'234.56 as 0 decimals).
    ["1'234.56 m", 'de-CH', 2],
    ['1\u2019234.56 m', 'de-CH', 2],
    ["1'234'567 m", 'de-CH', 0],
    ["2'000 m", 'de-CH', 0],
    // Indian lakh grouping.
    ['1,00,000 sf', 'en-IN', 0],
    ['1,00,000.5 sf', 'en-IN', 1],
    ['12,345 sf', 'en-IN', 0],
    // French: no-break and narrow no-break spaces group, the comma is decimal.
    [`1${NB}234 m`, 'fr-FR', 0],
    [`1${NB}234,56 m`, 'fr-FR', 2],
    [`1${NNB}234,5 m`, 'fr-FR', 1],
    [`1${NNB}234${NNB}567 m`, 'fr-FR', 0],
    // German and Spanish: the point groups, the comma is decimal.
    ['1.234,5 m', 'de-DE', 1],
    ['1.234 m', 'de-DE', 0],
    ['1.234,5 m', 'es-ES', 1],
    // English.
    ['1,234.5 m', 'en-US', 1],
    ['1,234 m', 'en-US', 0],
  ];
  for (const [text, locale, want] of table) assert.equal(decimalsOf(text, locale), want, `${text} in ${locale}`);
});

test('a subtotal keeps the decimals its rows show, in every number locale', () => {
  const NB = '\u00a0';
  const NNB = '\u202f';
  const columns = [{ key: 'measurement', label: 'Measurement' }];
  const total = (rows: [string, number][]) => subtotalsOf(rows.map(([text, num]) => ({ cells: { measurement: { text, num } } })), columns, (n, d) => n.toFixed(d ?? 0)).measurement;
  // [locale, rows, the total worked out by hand]
  const table: [string, [string, number][], string][] = [
    ['de-CH', [["1'234.56 m", 1234.56], ["2'000.25 m", 2000.25]], '3234.81 m'], // it gave 3235 m
    ['de-CH', [['1\u2019234.56 m', 1234.56], ['2\u2019000.25 m', 2000.25]], '3234.81 m'],
    ['en-IN', [['1,00,000.5 m', 100000.5], ['2,00,000.25 m', 200000.25]], '300000.75 m'],
    ['en-IN', [['1,00,000 m', 100000], ['2,00,000 m', 200000]], '300000 m'],
    ['fr-FR', [[`1${NNB}234,5 m`, 1234.5], [`2${NNB}000,25 m`, 2000.25]], '3234.75 m'],
    ['fr-FR', [[`1${NB}500 m`, 1500], [`2${NB}500 m`, 2500]], '4000 m'],
    ['de-DE', [['1.234,5 m', 1234.5], ['1,25 m', 1.25]], '1235.75 m'],
    ['es-ES', [['1.234,5 m', 1234.5], ['1,25 m', 1.25]], '1235.75 m'],
    ['en-US', [['1,234.5 m', 1234.5], ['0.25 m', 0.25]], '1234.75 m'],
  ];
  try {
    for (const [locale, rows, want] of table) {
      setNumberLocale(locale);
      assert.equal(total(rows), want, `${locale}: ${rows.map((r) => r[0]).join(' + ')}`);
    }
  } finally {
    setNumberLocale('en-US');
  }
});

test('the decimals shown come only from cells with a finite value', () => {
  // The unparsed cell "v1.2345" has no number, so it is not read (it made 10 + 20 show 30.0000).
  const cells = [
    { text: '10', num: 10 },
    { text: '20', num: 20 },
    { text: 'v1.2345', num: null },
    { text: '9.99999', num: NaN },
  ];
  assert.equal(cellDecimals(cells, 'en-US'), 0);
  assert.equal(cellDecimals([...cells, { text: '0.5', num: 0.5 }], 'en-US'), 1);
  const columns = [{ key: 'measurement', label: 'Measurement' }];
  assert.deepEqual(subtotalsOf(cells.map((c) => ({ cells: { measurement: c } })), columns, (n, d) => n.toFixed(d ?? 0)), { measurement: '30' });
});

test('cells are read in the locale that wrote them: measurements always the number locale, numbers only with FormatNumbers', () => {
  try {
    setNumberLocale('de-DE');
    assert.equal(cellTextLocale(true, true), 'de-DE');
    assert.equal(cellTextLocale(true, false), 'de-DE');
    assert.equal(cellTextLocale(false, true), 'de-DE');
    assert.equal(cellTextLocale(false, false), 'en-US');
  } finally {
    setNumberLocale('en-US');
  }
});
