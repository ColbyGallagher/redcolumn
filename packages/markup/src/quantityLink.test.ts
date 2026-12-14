import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkQuantityLinks, matchesQuantityFilter, normalizeCell, parsePages, parseTarget, quantityTotal, targetText, type QuantityRecord } from './quantityLink.ts';

const rec = (o: Partial<QuantityRecord>): QuantityRecord => ({
  subject: '', label: '', layer: '', color: '#ff0000', author: 'Estimator', status: '', spaces: [], page: 1, values: {}, units: { length: 'ft', area: 'sf', volume: 'cy' }, ...o,
});

// Four walls of 5/8 GWB and one of 1/2 GWB, over three pages and two layers.
const takeoff: QuantityRecord[] = [
  rec({ subject: '5/8 GWB', layer: 'Walls', page: 1, values: { area: 120, length: 40, perimeter: 40 }, spaces: ['Level 1', 'Room 101'] }),
  rec({ subject: '5/8 GWB', layer: 'Walls', page: 2, values: { area: 80.5, length: 30, perimeter: 30 }, spaces: ['Level 1'] }),
  rec({ subject: '5/8 gwb ', layer: 'Ceilings', page: 3, values: { area: 200 } }),
  rec({ subject: '5/8 GWB', layer: 'Walls', page: 4, values: { area: 999 } }),
  rec({ subject: '1/2 GWB', layer: 'Walls', page: 1, values: { area: 50 }, color: '#00FF00', status: 'Approved' }),
  rec({ subject: 'Door', page: 2, values: { count: 3 } }),
  rec({ subject: 'Door', page: 3, values: { count: 2 }, author: 'Checker' }),
];

test('page ranges read as people type them', () => {
  const p = parsePages('1-3, 5, 8-')!;
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8, 100].map(p), [true, true, true, false, true, false, false, true, true]);
  assert.equal(parsePages('')!(42), true);
  assert.equal(parsePages('3-1'), null);
  assert.equal(parsePages('0'), null);
  assert.equal(parsePages('a-b'), null);
});

test('the area of one subject on pages 1-3: case and outer spaces are ignored, page 4 is left out', () => {
  // 120 + 80.5 + 200 = 400.5 (pages 1, 2, 3); the page 4 wall and the 1/2 GWB are not counted.
  assert.deepEqual(quantityTotal(takeoff, { subjects: ['5/8 GWB'], pages: '1-3' }, 'area'), { ok: true, value: 400.5, unit: 'sf', matched: 3 });
});

test('filters combine: subject, layer and page range together', () => {
  // Only the Walls layer on pages 1-3: 120 + 80.5.
  assert.deepEqual(quantityTotal(takeoff, { subjects: ['5/8 GWB'], layers: ['walls'], pages: '1-3' }, 'area'), { ok: true, value: 200.5, unit: 'sf', matched: 2 });
  // Length of the same walls: 40 + 30.
  assert.deepEqual(quantityTotal(takeoff, { subjects: ['5/8 GWB'], layers: ['Walls'], pages: '1-3' }, 'length'), { ok: true, value: 70, unit: 'ft', matched: 2 });
});

test('several values in one filter are alternatives', () => {
  // Both GWB subjects on page 1: 120 + 50.
  assert.deepEqual(quantityTotal(takeoff, { subjects: ['5/8 GWB', '1/2 GWB'], pages: '1' }, 'area'), { ok: true, value: 170, unit: 'sf', matched: 2 });
});

test('colour, author, status and space filters', () => {
  assert.deepEqual(quantityTotal(takeoff, { colors: ['#00ff00'] }, 'area'), { ok: true, value: 50, unit: 'sf', matched: 1 });
  assert.deepEqual(quantityTotal(takeoff, { statuses: ['approved'] }, 'markups'), { ok: true, value: 1, unit: '', matched: 1 });
  // Doors by the checker: one markup of 2.
  assert.deepEqual(quantityTotal(takeoff, { subjects: ['Door'], authors: ['Checker'] }, 'count'), { ok: true, value: 2, unit: '', matched: 1 });
  // A markup in Room 101 is also in Level 1, which holds it: both walls on Level 1 are 120 + 80.5.
  assert.deepEqual(quantityTotal(takeoff, { spaces: ['Level 1'] }, 'area'), { ok: true, value: 200.5, unit: 'sf', matched: 2 });
  assert.deepEqual(quantityTotal(takeoff, { spaces: ['Room 101'] }, 'area'), { ok: true, value: 120, unit: 'sf', matched: 1 });
  assert.equal(matchesQuantityFilter(takeoff[0]!, { spaces: ['Room 102'] }), false);
});

test('count adds up count measurements; markups counts the markups', () => {
  // 3 + 2 doors, in 2 markups.
  assert.deepEqual(quantityTotal(takeoff, { subjects: ['Door'] }, 'count'), { ok: true, value: 5, unit: '', matched: 2 });
  assert.deepEqual(quantityTotal(takeoff, { subjects: ['Door'] }, 'markups'), { ok: true, value: 2, unit: '', matched: 2 });
});

test('no matching markup totals zero', () => {
  assert.deepEqual(quantityTotal(takeoff, { subjects: ['Window'] }, 'area'), { ok: true, value: 0, unit: '', matched: 0 });
});

test('quantities in different units are not added', () => {
  const mixed = [rec({ subject: 'Slab', values: { area: 10 } }), rec({ subject: 'Slab', values: { area: 5 }, units: { area: 'm²' } })];
  assert.deepEqual(quantityTotal(mixed, { subjects: ['Slab'] }, 'area'), { ok: false, error: 'mixedUnits', units: ['m²', 'sf'] });
  // Counts have no unit, so the same markups still count.
  assert.deepEqual(quantityTotal(mixed, { subjects: ['Slab'] }, 'markups'), { ok: true, value: 2, unit: '', matched: 2 });
});

test('cost and custom number columns add up; sums lose floating-point noise', () => {
  const rows = [rec({ values: { cost: 0.1, 'custom:abc': 1.25 } }), rec({ values: { cost: 0.2, 'custom:abc': 2 } })];
  // 0.1 + 0.2 is 0.30000000000000004 in floating point; the cell gets 0.3.
  assert.deepEqual(quantityTotal(rows, {}, 'cost'), { ok: true, value: 0.3, unit: '', matched: 2 });
  assert.deepEqual(quantityTotal(rows, {}, 'custom:abc'), { ok: true, value: 3.25, unit: '', matched: 2 });
});

test('an unreadable page range is an error, not a total of nothing', () => {
  assert.deepEqual(quantityTotal(takeoff, { pages: 'two' }, 'area'), { ok: false, error: 'badPages' });
});

test('cell addresses and targets', () => {
  assert.equal(normalizeCell('$b$4'), 'B4');
  assert.equal(normalizeCell('XFD1048576'), 'XFD1048576');
  assert.equal(normalizeCell('XFE1'), null);
  assert.equal(normalizeCell('A0'), null);
  assert.deepEqual(parseTarget('Takeoff!$C$7'), { sheet: 'Takeoff', cell: 'C7' });
  assert.deepEqual(parseTarget("'Level 1 ''East'' wing'!B2"), { sheet: "Level 1 'East' wing", cell: 'B2' });
  assert.deepEqual(parseTarget('GWB_Total'), { name: 'GWB_Total' });
  // A cell address on its own is not a name: it needs its sheet.
  assert.equal(parseTarget('B4'), null);
  assert.equal(parseTarget('R1C1'), null);
  assert.equal(targetText({ sheet: "Level 1 'East' wing", cell: 'B2' }), "'Level 1 ''East'' wing'!B2");
  assert.equal(targetText({ sheet: 'Takeoff', cell: 'C7' }), 'Takeoff!C7');
});

test('links read back from storage are checked; bad ones are dropped', () => {
  const links = checkQuantityLinks([
    { id: 'a', title: 'GWB', target: { sheet: 'Takeoff', cell: '$b$4' }, filter: { subjects: ['5/8 GWB', 7], pages: ' 1-3 ', bogus: 1 }, total: 'area' },
    { id: 'b', title: 'Doors', target: { name: 'Door_Count' }, filter: {}, total: 'count' },
    { id: 'a', title: 'duplicate', target: { name: 'X' }, filter: {}, total: 'area' },
    { id: 'c', target: { sheet: 'Bad:Name', cell: 'A1' }, filter: {}, total: 'area' },
    { id: 'd', target: { name: 'Ok' }, filter: {}, total: 'weight' },
    { id: 'e', target: { name: 'Ok' }, filter: {}, total: 'custom:col-1' },
    'nonsense',
  ]);
  assert.deepEqual(links, [
    { id: 'a', title: 'GWB', target: { sheet: 'Takeoff', cell: 'B4' }, filter: { subjects: ['5/8 GWB'], pages: '1-3' }, total: 'area' },
    { id: 'b', title: 'Doors', target: { name: 'Door_Count' }, filter: {}, total: 'count' },
    { id: 'e', title: '', target: { name: 'Ok' }, filter: {}, total: 'custom:col-1' },
  ]);
});
