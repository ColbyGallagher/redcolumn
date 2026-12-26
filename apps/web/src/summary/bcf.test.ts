import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { DEFAULT_STYLES, type CustomColumn, type Markup } from '@nb/markup';
import { calibratedScale, DEFAULT_SCALE } from '@nb/measure';
import type { SheetInfo } from '@nb/sheets';
import type { CellContext } from '../columns/listColumns.ts';
import {
  applyIncludeMode,
  choicesToRemember,
  defaultBcf,
  defaultColumns,
  filterFromValues,
  includeMode,
  parseBatchFile,
  parseBcf,
  parsePageSpec,
  readFilter,
  rememberedChoices,
  serializeBatchFile,
  serializeBcf,
  type BcfConfig,
} from './bcf.ts';
import { buildSummary, sumRows, type SummarySource, type Table } from './exportSummary.ts';

const real = readFileSync(new URL('./fixtures/batch-config.bcf', import.meta.url), 'utf8');

test('BatchConfig.bcf is Revu JSON version 3 with the saved columns, sort and output flags', () => {
  const config = parseBcf(real);
  assert.equal(config.Version, 3);
  assert.equal(config.ExportFormat, 0);
  assert.equal(config.Location, 'C:\\Users\\Colby\\OneDrive\\Desktop');
  assert.equal(config.Title, 'bluebeam-sample-do-not-edit');
  assert.deepEqual(
    config.Columns.map((c) => [c.Key, c.Name, c.Type, c.FilterOnly]),
    [
      ['Subject', 'Subject', 0, false],
      ['Author', 'Author', 0, false],
      ['Page', 'Page Label', 0, false],
      ['Comments', 'Comments', 0, false],
      ['Date', 'Date', 0, false],
      ['Status', 'Status', 7, false],
      ['Color', 'Colour', 4, false],
      ['Layer', 'Layer', 8, false],
      ['Space', 'Space', 0, false],
      ['C:\\Projects\\redcolumn\\reference_data\\bluebeam-sample-do-not-edit.pdf|UserDefined0', 'CUSTOM COLUMN 1', 0, false],
      ['C:\\Projects\\redcolumn\\reference_data\\bluebeam-sample-do-not-edit.pdf|UserDefined1', 'CUSTOM COLUMN 2', 2, false],
      ['C:\\Projects\\redcolumn\\reference_data\\bluebeam-sample-do-not-edit.pdf|UserDefined2', 'CUSTOM COLUMN 3', 3, false],
      ['C:\\Projects\\redcolumn\\reference_data\\bluebeam-sample-do-not-edit.pdf|UserDefined3', 'CUSTOM COLUMN 4', 6, false],
      ['C:\\Projects\\redcolumn\\reference_data\\bluebeam-sample-do-not-edit.pdf|UserDefined4', 'CUSTOM COLUMN NUMBER', 6, false],
    ],
  );
  assert.deepEqual(config.Sorts, [{ Item1: 'Subject', Item2: true }]);
  assert.equal(config.SplitReportOnPrimarySort, false);
  assert.equal(config.AppendDateToTitle, false);
  assert.equal(config.ReplaceExistingFiles, false);
  assert.equal(config.IncludeReplies, true);
  assert.equal(config.IncludeContent, true);
  assert.equal(config.IncludeTotals, true);
  assert.equal(config.IncludeTotalsStyle, 0);
  // In Revu 21, IncludeTotalsStyle 0 means Markups only for CSV even though PDF's IncludeTotals is true.
  assert.equal(includeMode(config), 'markups');
  assert.equal(includeMode({ ...config, ExportFormat: 2 }), 'both');
  assert.equal(config.IncludeHeaders, true);
  assert.equal(config.IncludeIDColumn, true);
  assert.equal(config.OpenDocument, true);
  assert.equal(config.IncludeUnits, true);
  assert.equal(config.FormatNumbers, true);
  assert.equal(config.IncludeFullStatusHistory, true);
  assert.equal(config.IncludeStatusAuthorAndTime, true);
  assert.equal(config.ShowEmptyColumns, false);
  assert.equal(config.ShowUnselectedColumns, false);
  assert.equal(config.Padding, 25);
  assert.equal(config.Columns.every((c) => c.Filter === undefined), true);
});

test('saving a .bcf round-trips Revu fields and keeps unknown ones', () => {
  const parsed = parseBcf(real);
  parsed.Columns[0] = { ...parsed.Columns[0]!, Note: 'keep me' };
  const withExtra = { ...parsed, FutureFlag: true } as BcfConfig;
  const again = parseBcf(serializeBcf(withExtra));
  assert.equal(again.FutureFlag, true);
  assert.equal(again.Columns[0]?.Note, 'keep me');
  assert.deepEqual(again.Columns.map((c) => c.Key), parsed.Columns.map((c) => c.Key));
  assert.deepEqual(again.Sorts, parsed.Sorts);
  assert.deepEqual(
    Object.keys(JSON.parse(serializeBcf(parseBcf(real))) as object),
    Object.keys(JSON.parse(real) as object),
  );
  const filtered = parseBcf(serializeBcf({ ...parsed, Columns: parsed.Columns.map((c, i) => (i === 0 ? { ...c, Filter: filterFromValues(['Line']) } : c)) }));
  assert.deepEqual(readFilter(filtered.Columns[0]?.Filter), { values: ['Line'], custom: false });
  const cleared = parseBcf(serializeBcf({ ...filtered, Columns: filtered.Columns.map((c, i) => (i === 0 ? { ...c, Filter: undefined } : c)) }));
  assert.equal(cleared.Columns[0]?.Filter, undefined);
});

test('a basic filter is an OR of Equals, and [All] writes no Filter', () => {
  assert.equal(filterFromValues(null), undefined);
  assert.deepEqual(readFilter(filterFromValues(['A', 'B'])), { values: ['A', 'B'], custom: false });
  assert.deepEqual(readFilter(undefined), { values: null, custom: false });
  assert.equal(readFilter({ AndConditions: [{ OrConditions: [{ Test: 2, Value: 'x' }] }] }).custom, true);
  assert.equal(includeMode(applyIncludeMode(defaultBcf('t', []), 'totals')), 'totals');
  assert.equal(includeMode(applyIncludeMode(defaultBcf('t', []), 'both')), 'both');
  assert.equal(includeMode(applyIncludeMode(defaultBcf('t', []), 'markups')), 'markups');
});

test('page lists and the batch file list round-trip', () => {
  assert.deepEqual(parsePageSpec('1-2, 4', 5), [0, 1, 3]);
  assert.deepEqual(parsePageSpec('3-1', 0), [0, 1, 2]);
  const xml = serializeBatchFile([
    { filename: 'a.pdf', scope: { kind: 'all' } },
    { filename: 'b.pdf', scope: { kind: 'custom', text: '1-2' } },
  ]);
  assert.match(xml, /<BatchMatchSet Version="3">/);
  assert.deepEqual(parseBatchFile(xml), [
    { filename: 'a.pdf', scope: { kind: 'all' } },
    { filename: 'b.pdf', scope: { kind: 'custom', text: '1-2' } },
  ]);
});

const sheet: SheetInfo = { number: 'PAGE LABEL 1', title: null, discipline: null, scaleText: null, revision: null, source: 'manual', confidence: 1 };

const custom: CustomColumn[] = [
  { id: 'bluebeam:CUSTOM COLUMN 1', name: 'CUSTOM COLUMN 1', type: 'text' },
  { id: 'bluebeam:CUSTOM COLUMN NUMBER', name: 'CUSTOM COLUMN NUMBER', type: 'number', decimals: 2 },
];

function markup(extra: Partial<Markup> & Pick<Markup, 'id' | 'subject'>): Markup {
  return {
    type: 'line',
    pageIndex: 0,
    points: [
      [0, 0],
      [10, 0],
    ],
    style: { ...DEFAULT_STYLES.line, stroke: '#ff0000' },
    status: 'none',
    author: 'Colby',
    createdAt: 1,
    modifiedAt: Date.parse('2026-10-08T00:00:00Z'),
    ...extra,
  };
}

function source(markups: Markup[], scope: SummarySource['scope'] = { kind: 'all' }): SummarySource {
  const ctx: CellContext = {
    scaleOf: () => DEFAULT_SCALE,
    sheets: { 0: sheet, 1: { ...sheet, number: 'PAGE LABEL 2' } },
    statuses: [{ id: 'accepted', name: 'Accepted', color: '#16a34a' }],
    columns: custom,
  };
  return { id: 'f', fileName: 'bluebeam-sample-do-not-edit.pdf', pageCount: 2, currentPage: 1, scope, markups, ctx };
}

test('CSV export follows columns, filters, sort, ids, replies, status and keeps chosen empty columns', () => {
  const config = parseBcf(real);
  config.Columns = config.Columns.map((c) => (c.Key === 'Subject' ? { ...c, Filter: filterFromValues(['Line']) } : c));
  config.Sorts = [{ Item1: 'Subject', Item2: false }];
  const markups = [
    markup({
      id: 'a',
      seq: 2,
      subject: 'Line',
      comment: 'TEXTBOX',
      status: 'accepted',
      statusHistory: [{ state: 'Accepted', model: 'Review', author: 'Colby', at: Date.parse('2026-05-10T00:00:00Z') }],
      replies: [{ id: 'r', author: 'Colby', text: 'noted', createdAt: 2 }],
      fields: { 'bluebeam:CUSTOM COLUMN 1': 'DSFSDFDG', 'bluebeam:CUSTOM COLUMN NUMBER': '7' },
      layer: '',
    }),
    markup({ id: 'b', seq: 1, subject: 'Cloud', pageIndex: 1, groupId: 'g', fields: { 'bluebeam:CUSTOM COLUMN NUMBER': '1.5' } }),
    markup({ id: 'c', seq: 3, subject: 'Line', pageIndex: 1, groupId: 'g' }),
  ];
  markups[0]!.groupId = 'g';
  const [file] = buildSummary(config, [source(markups)]);
  const csv = file?.text ?? '';
  const lines = csv.split('\r\n');
  assert.match(lines[0]!, /^ID,Parent,Subject,/);
  // Chosen columns with no values are kept in CSV even when ShowEmptyColumns is false, matching Revu 21.
  assert.equal(lines[0]!.includes('Layer'), true);
  assert.equal(lines[0]!.includes('Space'), true);
  assert.match(lines[0]!, /CUSTOM COLUMN 1/);
  assert.match(lines[0]!, /CUSTOM COLUMN NUMBER/);
  // IncludeTotalsStyle: 0 exports markups only (header + 2 Line markups, no total rows).
  assert.equal(lines.length, 3);
  assert.match(lines[1]!, /DSFSDFDG/);
  assert.match(lines[1]!, /7\.00/);
  assert.match(lines[1]!, /noted/);
  assert.match(lines[1]!, /Accepted set by Colby on/);
  assert.match(lines[1]!, /PAGE LABEL/);
  const page2 = lines.find((line) => line.includes('PAGE LABEL 2'));
  assert.ok(page2);
  assert.match(page2!, /^3,/);
  assert.match(page2!, /,2,/);
});

test('page scope, unformatted numbers and totals-only change the CSV', () => {
  const config = parseBcf(real);
  config.ShowEmptyColumns = true;
  config.IncludeContent = false;
  config.IncludeTotals = true;
  config.IncludeIDColumn = false;
  config.IncludeReplies = false;
  config.IncludeFullStatusHistory = false;
  config.FormatNumbers = false;
  config.Columns = config.Columns.filter((c) => c.Key === 'Subject' || c.Key.endsWith('UserDefined4'));
  const markups = [
    markup({ id: 'a', seq: 5, subject: 'Line', fields: { 'bluebeam:CUSTOM COLUMN NUMBER': '7' } }),
    markup({ id: 'b', subject: 'Line', pageIndex: 1, fields: { 'bluebeam:CUSTOM COLUMN NUMBER': '1.5' } }),
  ];
  const scoped = buildSummary(config, [source(markups, { kind: 'custom', text: '1' })]);
  const lines = (scoped[0]?.text ?? '').split('\r\n');
  assert.equal(lines.length, 2);
  assert.match(lines[1]!, /7/);
  assert.doesNotMatch(lines[1]!, /7\.00/);
  assert.equal(lines[1]!.includes('1.5'), false);
  config.IncludeIDColumn = true;
  const withId = buildSummary(config, [source(markups, { kind: 'custom', text: '1' })])[0]?.text ?? '';
  assert.match(withId, /ID,Parent,Subject/);
  assert.match(withId, /\r\n,,Line,/);
  assert.doesNotMatch(withId, /\r\n5,/);
});

test('the report starts with the Markups list\'s visible columns ticked, in the list\'s order', () => {
  const columns = defaultColumns([], 'plan.pdf', ['subject', 'measurement', 'wallArea', 'seq']);
  const ticked = columns.filter((c) => !c.FilterOnly).map((c) => c.Key);
  // ID (seq) is not a summary column; the other three are, in the list's order.
  assert.deepEqual(ticked, ['Subject', 'Measurement', 'WallArea']);
  // The other built-ins are still offered, unticked.
  assert.ok(columns.some((c) => c.Key === 'Author' && c.FilterOnly));
  // Without a list, every built-in starts ticked, as before.
  assert.ok(defaultColumns([], 'plan.pdf').every((c) => !c.FilterOnly));
});

test('the last export\'s choices come back with the new title and without filters', () => {
  const config = defaultBcf('plan - Markup Summary', defaultColumns([], 'plan.pdf', ['subject', 'measurement']));
  const chosen: BcfConfig = { ...config, ExportFormat: 2, Columns: config.Columns.map((c) => (c.Key === 'Subject' ? { ...c, FilterOnly: true, Filter: filterFromValues(['Door']) } : c)) };
  const back = rememberedChoices(choicesToRemember(chosen), 'other - Markup Summary')!;
  assert.equal(back.Title, 'other - Markup Summary');
  assert.equal(back.ExportFormat, 2);
  assert.deepEqual(back.Columns.filter((c) => !c.FilterOnly).map((c) => c.Key), ['Measurement']);
  assert.equal(back.Columns.find((c) => c.Key === 'Subject')!.Filter, undefined);
  assert.equal(rememberedChoices(null, 't'), null);
  assert.equal(rememberedChoices('not json', 't'), null);
});

test('totals are rows under their columns, one per unit, and the unit column is headed Unit', () => {
  const base = defaultBcf('t', defaultColumns([], 'f.pdf', ['subject', 'measurement']));
  const config: BcfConfig = { ...base, ExportFormat: 2, IncludeContent: true, IncludeTotals: true, IncludeUnits: true, Sorts: [{ Item1: 'Subject', Item2: true }] };
  // Two 10 pt lines (lengths) and a 10 x 10 pt area: feet and square feet must not be added together.
  const area = markup({ id: 'c', subject: 'Floor', type: 'area', points: [[0, 0], [10, 0], [10, 10], [0, 10]] });
  const [file] = buildSummary(config, [source([markup({ id: 'a', subject: 'Wall', type: 'length' }), markup({ id: 'b', subject: 'Wall', type: 'length' }), area])]);
  const pdf = file!.pdf!;
  assert.deepEqual(pdf.columns.map((c) => c.label), ['Subject', 'Measurement', 'Unit']);
  assert.deepEqual(pdf.totals, []);
  const rows = pdf.rows.filter((r) => !r.total);
  const totals = pdf.rows.filter((r) => r.total);
  const lengthUnit = rows.find((r) => r.cells[0] === 'Wall')!.cells[2]!;
  const areaUnit = rows.find((r) => r.cells[0] === 'Floor')!.cells[2]!;
  assert.notEqual(lengthUnit, areaUnit);
  const wall = Number(rows.find((r) => r.cells[0] === 'Wall')!.cells[1]);
  const floor = Number(rows.find((r) => r.cells[0] === 'Floor')!.cells[1]);
  // A total per subject, then a grand total for each unit.
  assert.deepEqual(
    totals.map((r) => r.cells),
    [
      ['Floor total', String(floor), areaUnit],
      ['Wall total', String(wall * 2), lengthUnit],
      [`Grand Total (${areaUnit})`, String(floor), areaUnit],
      [`Grand Total (${lengthUnit})`, String(wall * 2), lengthUnit],
    ],
  );
});

test('a rate column such as Unit Cost is not totalled; an amount is', () => {
  const cols: CustomColumn[] = [
    { id: 'rate', name: 'Unit Cost', type: 'number' },
    { id: 'cost', name: 'Cost', type: 'number' },
  ];
  const config: BcfConfig = { ...defaultBcf('t', defaultColumns(cols, 'f.pdf', ['subject', 'custom:rate', 'custom:cost'])), IncludeTotals: true, IncludeContent: false, FormatNumbers: false };
  const src = source([markup({ id: 'a', subject: 'Door', fields: { rate: '4', cost: '8' } }), markup({ id: 'b', subject: 'Door', fields: { rate: '6', cost: '12' } })]);
  src.ctx = { ...src.ctx, columns: cols };
  const lines = buildSummary(config, [src])[0]!.text!.split('\r\n');
  assert.deepEqual(lines, ['Subject,Unit Cost,Cost', 'Door,,20']);
});

test("a column's Total setting decides its total, whatever its name", () => {
  const cols: CustomColumn[] = [
    { id: 'rate', name: 'Unit Cost', type: 'number', total: 'average' },
    { id: 'cost', name: 'Cost', type: 'number', total: 'none' },
    { id: 'waste', name: 'Waste %', type: 'number', total: 'sum' },
  ];
  const config: BcfConfig = { ...defaultBcf('t', defaultColumns(cols, 'f.pdf', ['subject', 'custom:rate', 'custom:cost', 'custom:waste'])), IncludeTotals: true, IncludeContent: false, FormatNumbers: false };
  const src = source([markup({ id: 'a', subject: 'Door', fields: { rate: '4', cost: '8', waste: '1' } }), markup({ id: 'b', subject: 'Door', fields: { rate: '6', cost: '12', waste: '2' } })]);
  src.ctx = { ...src.ctx, columns: cols };
  const lines = buildSummary(config, [src])[0]!.text!.split('\r\n');
  // Unit Cost: (4 + 6) / 2 = 5, an average; Cost: set to none; Waste %: 1 + 2 = 3, set to sum.
  assert.deepEqual(lines, ['Subject,Unit Cost,Cost,Waste %', 'Door,Avg 5,,3']);
});

test('feet and inches stay whole under IncludeUnits: one unit ft, one total', () => {
  const base = defaultBcf('t', defaultColumns([], 'f.pdf', ['subject', 'measurement']));
  const config: BcfConfig = { ...base, ExportFormat: 2, IncludeContent: true, IncludeTotals: true, IncludeUnits: true, Sorts: [{ Item1: 'Subject', Item2: true }] };
  // A 10 pt line is 5.5 ft (5'-6"); a 10 * (24.5 / 12) / 5.5 pt line is 24.5 in = 2.041666… ft (2'-0 1/2").
  const scale = calibratedScale(10, 5.5, 'ft');
  const long = markup({ id: 'a', subject: 'Wall', type: 'length' });
  const short = markup({ id: 'b', subject: 'Wall', type: 'length', points: [[0, 0], [(10 * (24.5 / 12)) / 5.5, 0]] });
  const src = source([long, short]);
  src.ctx = { ...src.ctx, scaleOf: () => scale };
  const pdf = buildSummary(config, [src])[0]!.pdf!;
  assert.deepEqual(pdf.columns.map((c) => c.label), ['Subject', 'Measurement', 'Unit']);
  // Before the fix the second row was ["Wall", "2'-0", "1/2\""].
  assert.deepEqual(pdf.rows.filter((r) => !r.total).map((r) => r.cells), [
    ['Wall', `5'-6"`, 'ft'],
    ['Wall', `2'-0 1/2"`, 'ft'],
  ]);
  // 5.5 + 2.041666… = 7.541666…, shown to two places: one total, not one per "unit".
  assert.deepEqual(pdf.rows.filter((r) => r.total).map((r) => r.cells), [['Wall total', '7.54', 'ft']]);
});

test('totals read the numbers the way the number locale writes them', async () => {
  const { setNumberLocale } = await import('@nb/i18n');
  const cols: CustomColumn[] = [{ id: 'cost', name: 'Cost', type: 'number', decimals: 2, total: 'sum' }];
  const config: BcfConfig = { ...applyIncludeMode(defaultBcf('t', defaultColumns(cols, 'f.pdf', ['subject', 'custom:cost'])), 'both'), FormatNumbers: true };
  const src = source([markup({ id: 'a', subject: 'Door', fields: { cost: '10.5' } }), markup({ id: 'b', subject: 'Door', fields: { cost: '2.25' } })]);
  src.ctx = { ...src.ctx, columns: cols };
  try {
    setNumberLocale('de-DE');
    const lines = buildSummary(config, [src])[0]!.text!.split('\r\n');
    // The rows read "10,50" and "2,25": two decimals, so 10.5 + 2.25 = 12.75 (it was rounded to 13).
    assert.deepEqual(lines, ['Subject,Cost', 'Door,"10,50"', 'Door,"2,25"', 'Door total,"12,75"']);
  } finally {
    setNumberLocale('en-US');
  }
});

test('a total of numbers that are not finite is blank, not 0', () => {
  const base = defaultBcf('t', defaultColumns([], 'f.pdf', ['subject', 'measurement']));
  const config: BcfConfig = { ...base, ExportFormat: 2, IncludeContent: false, IncludeTotals: true, IncludeUnits: false, Sorts: [{ Item1: 'Subject', Item2: true }] };
  const src = source([markup({ id: 'a', subject: 'Wall', type: 'length' }), markup({ id: 'b', subject: 'Wall', type: 'length' })]);
  src.ctx = { ...src.ctx, scaleOf: () => ({ ...DEFAULT_SCALE, metersPerPoint: Infinity }) };
  const rows = buildSummary(config, [src])[0]!.pdf!.rows;
  // combine() has no finite number to add, so there is nothing to show (it was "0").
  assert.deepEqual(rows.map((r) => r.cells[1]), ['']);
});

test('a group of 100,000 rows is totalled in a single pass without throwing', () => {
  const n = 100_000;
  const table: Table = {
    columns: [
      { id: 'Subject', label: 'Subject', width: 100 },
      { id: 'Cost', label: 'Cost', width: 50, numeric: true, total: 'sum' },
    ],
    rows: Array.from({ length: n }, () => ({ texts: ['Wall', '1.50'], nums: [null, 1.5], color: '' })),
  };
  const t0 = performance.now();
  const rows = sumRows('Wall', table, Array.from({ length: n }, (_, i) => i), 0, 'en-US');
  // 100,000 * 1.5 = 150000, with the two decimals the rows show.
  assert.deepEqual(rows.map((r) => r.texts), [['Wall', '150000.00']]);
  assert.ok(performance.now() - t0 < 1000, `took ${performance.now() - t0} ms`);
});

test('a total reads each column in the locale its cells were written in (measurements: number locale; numbers: only with FormatNumbers)', async () => {
  const { setNumberLocale, numberLocale } = await import('@nb/i18n');
  const mk = (measure: boolean, rows: [string, number][]): Table => ({
    columns: [
      { id: 'Subject', label: 'Subject', width: 100 },
      { id: 'Q', label: 'Q', width: 50, numeric: true, ...(measure ? { measure: true } : { total: 'sum' as const }) },
    ],
    rows: rows.map(([t, n]) => ({ texts: ['Wall', t], nums: [null, n], color: '' })),
  });
  const total = (table: Table, formatNumbers: boolean) => sumRows('Wall', table, table.rows.map((_, i) => i), 0, formatNumbers ? numberLocale() : null)[0]!.texts[1];
  try {
    setNumberLocale('de-DE');
    // Measurements are in de-DE even with FormatNumbers off: "1,500 m" has three decimals (it was read as 0: 2.75 → 3 m).
    assert.equal(total(mk(true, [['1,500 m', 1.5], ['1,250 m', 1.25]]), false), '2.750 m');
    // "1.500 mm" is a digit group, 0 decimals (it was read as 3: 1750.000 mm).
    assert.equal(total(mk(true, [['1.500 mm', 1500], ['250 mm', 250]]), false), '1750 mm');
    assert.equal(total(mk(true, [['1,500 m', 1.5], ['1,250 m', 1.25]]), true), '2,750 m');
    assert.equal(total(mk(true, [['1.500 mm', 1500], ['250 mm', 250]]), true), '1750 mm');
    // A number column with FormatNumbers off is plain: "1.5" and "1.25" have 1 and 2 decimals, point as the mark.
    assert.equal(total(mk(false, [['1.5', 1.5], ['1.25', 1.25]]), false), '2.75');
    assert.equal(total(mk(false, [['1,50', 1.5], ['1,25', 1.25]]), true), '2,75');
    setNumberLocale('en-US');
    assert.equal(total(mk(true, [['1,500 m', 1500], ['1,250 m', 1250]]), false), '2750 m');
    assert.equal(total(mk(false, [['1.5', 1.5], ['1.25', 1.25]]), true), '2.75');
  } finally {
    setNumberLocale('en-US');
  }
});

test('a cell without a number does not set the decimals of a total', () => {
  const table: Table = {
    columns: [
      { id: 'Subject', label: 'Subject', width: 100 },
      { id: 'Q', label: 'Q', width: 50, numeric: true, total: 'sum' },
    ],
    rows: [['10', 10], ['20', 20], ['v1.2345', null]].map(([t, n]) => ({ texts: ['Wall', t as string], nums: [null, n as number | null], color: '' })),
  };
  // 10 + 20 = 30 with no decimals; "v1.2345" is not a number (it made 30.0000).
  assert.deepEqual(sumRows('Wall', table, [0, 1, 2], 0, 'en-US').map((r) => r.texts), [['Wall', '30']]);
});

test('CSV export omits thousands separators on measurements, respects FormatNumbers, and supports custom delimiters', async () => {
  const { setNumberLocale } = await import('@nb/i18n');
  // 10 pt line calibrated to 3213.54 m.
  const scale = calibratedScale(10, 3213.54, 'm');
  const wall = markup({ id: 'w1', subject: 'Wall', type: 'length', comment: '=check note' });
  const src = source([wall]);
  src.ctx = { ...src.ctx, scaleOf: () => scale };

  const base = defaultBcf('t', defaultColumns([], 'f.pdf', ['subject', 'measurement', 'comment']));
  const csvConfig: BcfConfig = { ...base, ExportFormat: 0, IncludeUnits: true, FormatNumbers: true, IncludeTotals: false };
  const pdfConfig: BcfConfig = { ...base, ExportFormat: 2, IncludeUnits: true, FormatNumbers: true, IncludeTotals: false };

  try {
    setNumberLocale('en-US');
    const csvLines = buildSummary(csvConfig, [src])[0]!.text!.split('\r\n');
    // No thousands separator in CSV (unquoted 3213.54), and formula-like comment is neutralized.
    assert.deepEqual(csvLines, ['Subject,Measurement,Unit,Comments', "Wall,3213.54,m,'=check note"]);
    // PDF still shows thousands separators for human reading.
    const pdfRows = buildSummary(pdfConfig, [src])[0]!.pdf!.rows;
    assert.equal(pdfRows[0]!.cells[1], '3,213.54');

    // German locale: no dot grouping in CSV; semicolon delimiter keeps decimal commas unquoted.
    setNumberLocale('de-DE');
    const semiConfig: BcfConfig = { ...applyIncludeMode(csvConfig, 'both'), CsvDelimiter: ';' };
    const semiLines = buildSummary(semiConfig, [src])[0]!.text!.split('\r\n');
    assert.deepEqual(semiLines, [
      'Subject;Measurement;Unit;Comments',
      "Wall;3213,54;m;'=check note",
      'Wall total;3213,54;m;',
    ]);

    // FormatNumbers off: plain point decimal for both measurement rows and totals, even in de-DE.
    const plainConfig: BcfConfig = { ...applyIncludeMode(csvConfig, 'both'), FormatNumbers: false };
    const plainLines = buildSummary(plainConfig, [src])[0]!.text!.split('\r\n');
    assert.deepEqual(plainLines, [
      'Subject,Measurement,Unit,Comments',
      "Wall,3213.54,m,'=check note",
      'Wall total,3213.54,m,',
    ]);

    // Tab delimiter round-trips through serializeBcf / parseBcf and rememberedChoices.
    const tabConfig: BcfConfig = { ...csvConfig, CsvDelimiter: '\t' };
    assert.equal(parseBcf(serializeBcf(tabConfig)).CsvDelimiter, '\t');
    assert.equal(rememberedChoices(choicesToRemember(tabConfig), 't')?.CsvDelimiter, '\t');
    const tabLines = buildSummary(tabConfig, [src])[0]!.text!.split('\r\n');
    assert.equal(tabLines[0], 'Subject\tMeasurement\tUnit\tComments');
    assert.equal(tabLines[1], "Wall\t3213,54\tm\t'=check note");

    // Default comma delimiter is omitted when serializing .bcf so Revu files stay clean.
    assert.equal('CsvDelimiter' in JSON.parse(serializeBcf({ ...csvConfig, CsvDelimiter: ',' })), false);
  } finally {
    setNumberLocale('en-US');
  }
});

test('a Revu CSV .bcf with IncludeTotalsStyle 0 and ShowEmptyColumns false keeps all chosen columns, populates Page Index and writes no total rows', () => {
  const bcf = parseBcf(
    JSON.stringify({
      Version: 3,
      Columns: [
        { Key: 'Subject', Name: 'Subject', Type: 0, FilterOnly: false },
        { Key: 'Comments', Name: 'Comments', Type: 0, FilterOnly: false },
        { Key: 'Page Index', Name: 'Page Index', Type: 6, FilterOnly: false },
        { Key: 'Measurement', Name: 'Measurement', Type: 5, FilterOnly: false },
        { Key: 'Depth', Name: 'Depth', Type: 6, FilterOnly: false },
        { Key: 'Status', Name: 'Status', Type: 7, FilterOnly: false },
        { Key: 'Count', Name: 'Count', Type: 6, FilterOnly: false },
        { Key: 'Legend', Name: 'Legend', Type: 0, FilterOnly: false },
        { Key: 'Measurement Width', Name: 'Width', Type: 5, FilterOnly: false },
        { Key: 'Measurement Height', Name: 'Height', Type: 5, FilterOnly: false },
        { Key: 'Page', Name: 'Page Label', Type: 0, FilterOnly: false },
      ],
      Sorts: [{ Item1: 'Subject', Item2: true }],
      ExportFormat: 0,
      Title: 'Document1',
      IncludeContent: true,
      IncludeTotals: true,
      IncludeTotalsStyle: 0,
      IncludeHeaders: true,
      IncludeIDColumn: true,
      IncludeUnits: true,
      ShowEmptyColumns: false,
    }),
  );
  const scale = calibratedScale(10, 2, 'm');
  const markups = [
    markup({ id: 'a', seq: 1, subject: 'Wall', type: 'length', pageIndex: 0 }),
    // 10 x 15 pt at 2 m / 10 pt = 2.00 m wide by 3.00 m high.
    markup({ id: 'b', seq: 2, subject: 'Pane', type: 'area', pageIndex: 1, points: [[0, 0], [10, 0], [10, 15], [0, 15]] }),
    markup({ id: 'c', seq: 3, subject: 'Anchor', type: 'count', pageIndex: 0, points: [[1, 1], [2, 2], [3, 3]] }),
  ];
  const src = source(markups);
  src.ctx = { ...src.ctx, scaleOf: () => scale };
  const lines = (buildSummary(bcf, [src])[0]?.text ?? '').split('\r\n');
  const header = lines[0]!.split(',');
  // Header + 3 markups only: no group total rows, no Grand Total row.
  assert.equal(lines.length, 4);
  assert.equal(lines.some((l) => l.includes('total') || l.includes('Grand Total')), false);
  // Every chosen column is present even when empty (Comments, Depth, Status, Legend).
  for (const name of ['ID', 'Parent', 'Subject', 'Comments', 'Page Index', 'Measurement', 'Unit', 'Depth', 'Status', 'Count', 'Legend', 'Width', 'Height', 'Page Label']) {
    assert.ok(header.includes(name), `expected column ${name} in ${header.join(', ')}`);
  }
  // "Page Index" (with a space) maps to the 1-based page number; Width/Height populate with units on areas; Count populates on counts.
  const pageIdx = header.indexOf('Page Index');
  const countIdx = header.indexOf('Count');
  const widthIdx = header.indexOf('Width');
  const heightIdx = header.indexOf('Height');
  const paneRow = lines.find((l) => l.includes(',Pane,'))!.split(',');
  const wallRow = lines.find((l) => l.includes(',Wall,'))!.split(',');
  const anchorRow = lines.find((l) => l.includes(',Anchor,'))!.split(',');
  assert.equal(wallRow[pageIdx], '1');
  assert.equal(paneRow[pageIdx], '2');
  assert.equal(paneRow[widthIdx], '2.00');
  assert.equal(paneRow[widthIdx + 1], 'm');
  assert.equal(paneRow[heightIdx], '3.00');
  assert.equal(paneRow[heightIdx + 1], 'm');
  assert.equal(paneRow[countIdx], '');
  assert.equal(anchorRow[countIdx], '3');
  assert.equal(anchorRow[widthIdx], '');
  assert.equal(anchorRow[heightIdx], '');
});
