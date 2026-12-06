import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ExcelRead } from '../desktop/host.ts';
import { NEW_REPLY, replyColumn, type SyncColumn, type SyncRow, type SyncTable } from './keyed.ts';
import { bookFromRead, changeId, issueId, liveOptions, planCycle, type CycleOptions, type CyclePlan } from './liveSync.ts';
import type { TableCell } from './table.ts';
import { HIDDEN_SHEET, buildWorkbook, excelSerial, type SheetSpec } from './xlsx.ts';

const COLUMNS: SyncColumn[] = [
  { key: 'seq', label: 'ID', edit: 'locked', kind: 'text' },
  { key: 'comment', label: 'Comments', edit: 'editable', kind: 'text' },
  { key: 'status', label: 'Status', edit: 'editable', kind: 'choice', options: ['Accepted', 'Rejected'] },
  { key: 'custom:due', label: 'Due', edit: 'editable', kind: 'date' },
  replyColumn(NEW_REPLY, 'New reply'),
];
const AT = { key: 0, seq: 1, comment: 2, status: 3, due: 4, reply: 5 };
const row = (n: number, comment: string, status = '', due = '', replies: string[] = []): SyncRow => ({ key: `m${n}`, cells: [n, comment, status, due, ''], match: { itemNo: n, sheet: '', comment }, replies });
const doc = (): SyncTable => ({ columns: COLUMNS, rows: [row(1, 'Kerb line'), row(2, '1/2 way along', 'Accepted', '2026-11-20'), row(3, 'Culvert label')] });

const opts = (o: Partial<CycleOptions> = {}): CycleOptions => ({ sheet: 'Markups', docId: 'doc-1', exportedAt: 't0', attempted: new Set(), forced: new Set(), ...o });

/** What Excel holds after a write: the sheets' cells, read back live (the desktop app reads Value2, so no formats). */
const live = (sheets: readonly SheetSpec[], edit?: (visible: TableCell[][]) => void): ExcelRead => {
  const copy = sheets.map((s) => ({ name: s.name, rows: s.table.map((r) => r.map((v): string | number | null => (v === '' ? null : v))) }));
  edit?.(copy[0]!.rows as TableCell[][]);
  return { kind: 'live', stamp: 'ABC', sheets: copy };
};
const cycle = async (read: ExcelRead, table: SyncTable, o?: Partial<CycleOptions>): Promise<CyclePlan> => planCycle(await bookFromRead(read), table, opts(o));
const brief = (p: CyclePlan) => p.apply.map((c) => `${c.rowKey} ${c.column.key}: ${c.to}`);

test('no workbook yet: everything is written, nothing applied', async () => {
  const plan = await cycle({ kind: 'none' }, doc());
  assert.deepEqual([plan.apply, plan.issues, plan.upToDate], [[], [], false]);
  assert.deepEqual(plan.sheets.map((s) => s.name), ['Markups', HIDDEN_SHEET]);
  assert.equal(plan.sheets[0]!.table[2]![AT.due], excelSerial(Date.UTC(2026, 10, 20)));
});

test('what was written reads back as up to date, from the open workbook and from the file', async () => {
  const first = await cycle({ kind: 'none' }, doc());
  const again = await cycle(live(first.sheets), doc());
  assert.deepEqual([again.apply, again.issues, again.upToDate], [[], [], true]);
  const file = await cycle({ kind: 'file', bytes: buildWorkbook(first.sheets) }, doc());
  assert.deepEqual([file.apply, file.issues, file.upToDate], [[], [], true]);
});

test('edits typed in Excel are applied; once the document has them the sheet is written with a new base', async () => {
  const first = await cycle({ kind: 'none' }, doc());
  const typed = live(first.sheets, (v) => {
    v[1]![AT.status] = 'Rejected';
    v[1]![AT.reply] = 'Moved the pit';
    v[3]![AT.due] = 46357;
  });
  const plan = await cycle(typed, doc());
  assert.deepEqual(brief(plan), ['m1 status: Rejected', 'm1 newReply: Moved the pit', 'm3 custom:due: 2026-12-01']);
  // The document after the changes were applied.
  const after = doc();
  after.rows[0]!.cells[AT.status - 1] = 'Rejected';
  after.rows[0]!.replies = ['Moved the pit'];
  after.rows[2]!.cells[AT.due - 1] = '2026-12-01';
  const next = await cycle(typed, after, { attempted: new Set(plan.apply.map(changeId)) });
  assert.deepEqual([next.apply, next.issues], [[], []]);
  assert.equal(next.upToDate, false, 'the base and the answered reply cell are still to write');
  assert.equal(next.sheets[0]!.table[1]![AT.reply], '', 'the New reply cell is cleared once it is a reply');
  const settled = await cycle(live(next.sheets), after);
  assert.deepEqual([settled.apply, settled.upToDate], [[], true]);
});

test('a change the document did not take is not tried again: it is held as an issue', async () => {
  const first = await cycle({ kind: 'none' }, doc());
  const typed = live(first.sheets, (v) => void (v[1]![AT.comment] = 'Kerb line, east side'));
  const plan = await cycle(typed, doc());
  assert.equal(plan.apply.length, 1);
  const stuck = await cycle(typed, doc(), { attempted: new Set(plan.apply.map(changeId)) });
  assert.deepEqual(stuck.apply, []);
  assert.deepEqual(stuck.issues.map((i) => `${i.kind} ${i.rowKey} ${i.mine} / ${i.theirs} ${i.change ? 'takeable' : 'held'}`), ['blocked m1 Kerb line / Kerb line, east side held']);
  assert.equal(stuck.sheets[0]!.table[1]![AT.comment], 'Kerb line, east side', 'Excel keeps what was typed');
  // A different edit to the same cell is a new change.
  const retyped = await cycle(live(first.sheets, (v) => void (v[1]![AT.comment] = 'Kerb line, west side')), doc(), { attempted: new Set(plan.apply.map(changeId)) });
  assert.equal(retyped.apply.length, 1);
});

test('a conflict pauses that cell only, until a side is picked', async () => {
  const first = await cycle({ kind: 'none' }, doc());
  const typed = live(first.sheets, (v) => {
    v[2]![AT.status] = 'Rejected';
    v[3]![AT.status] = 'Accepted';
  });
  const changed = doc();
  changed.rows[1]!.cells[AT.status - 1] = '';
  changed.rows[0]!.cells[AT.comment - 1] = 'Kerb line moved';
  const plan = await cycle(typed, changed);
  assert.deepEqual(brief(plan), ['m3 status: Accepted'], 'the other edit still goes through');
  assert.deepEqual(plan.issues.map((i) => `${i.kind} ${i.rowKey} ${i.column.key} ${i.mine || '(blank)'} / ${i.theirs}`), ['conflict m2 status (blank) / Rejected']);
  assert.equal(plan.sheets[0]!.table[2]![AT.status], 'Rejected', 'left as it is in Excel');
  assert.equal(plan.sheets[0]!.table[1]![AT.comment], 'Kerb line moved', 'the rest of the sheet is still written');
  assert.equal(plan.sheets[1]!.table[4]![2 + AT.status - 1], 'Accepted', 'the exported value is kept, so the conflict is still one next time');
  // Written like that, the conflict is found again.
  const held = await cycle(live(plan.sheets), changed, { attempted: new Set(plan.apply.map(changeId)) });
  assert.equal(held.issues.filter((i) => i.kind === 'conflict').length, 1);
  // "Use this document's": the document's value is written over Excel's.
  const mine = await cycle(live(plan.sheets), changed, { forced: new Set([issueId('m2', 'status')]), attempted: new Set(plan.apply.map(changeId)) });
  assert.equal(mine.issues.filter((i) => i.kind === 'conflict').length, 0);
  assert.equal(mine.sheets[0]!.table[2]![AT.status], '');
  // "Use Excel's" is the conflict's change, applied by the hook.
  assert.equal(plan.issues[0]!.change!.to, 'Rejected');
});

test('a value the column does not take is held, not applied', async () => {
  const first = await cycle({ kind: 'none' }, doc());
  const plan = await cycle(live(first.sheets, (v) => void (v[1]![AT.status] = 'Closed out')), doc());
  assert.deepEqual(plan.apply, []);
  assert.deepEqual(plan.issues.map((i) => `${i.kind} ${i.theirs} ${i.change ? 'takeable' : 'held'}`), ['unknown Closed out held']);
  assert.equal(plan.sheets[0]!.table[1]![AT.status], 'Closed out');
});

test('rows keep the order Excel has; a deleted row comes back, a new markup goes at the end', async () => {
  const first = await cycle({ kind: 'none' }, doc());
  const sorted = live(first.sheets, (v) => {
    const [head, a, b, c] = v;
    v.splice(0, v.length, head!, c!, a!);
    void b;
  });
  const table = doc();
  table.rows.push(row(4, 'New since'));
  const plan = await cycle(sorted, table);
  assert.deepEqual(plan.sheets[0]!.table.slice(1).map((r) => r[AT.key]), ['m3', 'm1', 'm2', 'm4']);
  assert.deepEqual(plan.apply, []);
});

test('a sheet from before two-way sync, or from another document, is written over without reading edits from it', async () => {
  const legacy: ExcelRead = { kind: 'live', stamp: 'X', sheets: [{ name: 'Markups', rows: [['ID', 'Comments', 'Status'], [1, 'Kerb line', 'Rejected']] }] };
  const plan = await cycle(legacy, doc());
  assert.deepEqual([plan.apply, plan.issues, plan.upToDate], [[], [], false]);
  const other = await planCycle(await bookFromRead({ kind: 'none' }), doc(), opts({ docId: 'doc-2' }));
  const foreign = await cycle(live(other.sheets, (v) => void (v[1]![AT.status] = 'Rejected')), doc());
  assert.deepEqual([foreign.apply, foreign.issues, foreign.upToDate], [[], [], false]);
});

test('liveOptions carries the stamp and the dropdowns for the open workbook', async () => {
  const plan = await cycle({ kind: 'none' }, doc());
  const o = liveOptions(plan.sheets[0]!, 'ABC');
  assert.equal(o.stamp, 'ABC');
  assert.equal(o.hideKey, true);
  assert.equal(o.text, true);
  assert.deepEqual(o.hidden, [HIDDEN_SHEET]);
  // The columns' own checks, and ID refusing what is typed (it comes from redcolumn).
  assert.deepEqual(
    o.validations?.filter((v) => v.type !== 'prompt'),
    [
      { col: AT.seq + 1, type: 'refuse', rows: [[2, 4]], message: 'ID comes from redcolumn. Change it there.' },
      { col: AT.status + 1, type: 'list', formula: "='_redcolumn'!$I$4:$I$5" },
      { col: AT.due + 1, type: 'date' },
    ],
  );
  // Every header says, when selected, whether what is typed under it goes to redcolumn.
  assert.deepEqual(
    o.validations?.filter((v) => v.type === 'prompt').map((v) => [v.col, v.rows, v.title]),
    [AT.seq, AT.comment, AT.status, AT.due, AT.reply].map((c) => [c + 1, [[1, 1]], c === AT.seq ? 'From redcolumn' : 'Goes to redcolumn']),
  );
  assert.equal(liveOptions(plan.sheets[0]!, undefined).stamp, undefined);
  assert.equal(o.links, undefined);
});

const linkOf = (key: string) => `redcolumn://markup/?doc=doc-1&markup=${key}`;

test('with linkOf, each row’s item number links to its markup', async () => {
  const plan = await cycle({ kind: 'none' }, doc(), { linkOf });
  const visible = plan.sheets[0]!;
  // Row 0 is the header and column 0 the hidden key, so m1..m3 sit on rows 1..3 of the ID column.
  assert.deepEqual(visible.links, [
    { row: 1, col: AT.seq, url: linkOf('m1') },
    { row: 2, col: AT.seq, url: linkOf('m2') },
    { row: 3, col: AT.seq, url: linkOf('m3') },
  ]);
  assert.equal(plan.sheets[1]!.links, undefined);
  // The same links for the open workbook: 1-based column, one address per data row.
  assert.deepEqual(liveOptions(visible, 'ABC').links, { col: AT.seq + 1, urls: [linkOf('m1'), linkOf('m2'), linkOf('m3')] });
});

test('links follow the rows when Excel has them in another order', async () => {
  const first = await cycle({ kind: 'none' }, doc(), { linkOf });
  // Sorted in Excel: the data rows upside down.
  const sorted = live(first.sheets, (rows) => rows.splice(1, 3, ...rows.slice(1, 4).reverse()));
  const plan = await cycle(sorted, doc(), { linkOf });
  const visible = plan.sheets[0]!;
  assert.deepEqual(visible.table.slice(1).map((r) => r[AT.key]), ['m3', 'm2', 'm1']);
  assert.deepEqual(liveOptions(visible, 'ABC').links, { col: AT.seq + 1, urls: [linkOf('m3'), linkOf('m2'), linkOf('m1')] });
});

test('a sheet without an ID column links its first column, and an address that is not a link is left out', async () => {
  const noSeq: SyncTable = { columns: COLUMNS.slice(1), rows: doc().rows.map((r) => ({ ...r, cells: r.cells.slice(1) })) };
  const plan = await cycle({ kind: 'none' }, noSeq, { linkOf: (key) => (key === 'm2' ? 'file:///C:/x.xlsx' : linkOf(key)) });
  assert.deepEqual(plan.sheets[0]!.links, [
    { row: 1, col: 1, url: linkOf('m1') },
    { row: 3, col: 1, url: linkOf('m3') },
  ]);
  assert.deepEqual(liveOptions(plan.sheets[0]!, undefined).links, { col: 2, urls: [linkOf('m1'), '', linkOf('m3')] });
});

// Columns of the person's own, to the right of the table. The table is 6 columns wide: the hidden key and the 5 of COLUMNS.
const WIDTH = COLUMNS.length + 1;
/** The sheet as written, with a Cost column the person added beside it (Excel reads a formula's result). */
const withCost = (sheets: readonly SheetSpec[], costs: number[]) =>
  live(sheets, (rows) => {
    rows[0]![WIDTH] = 'Cost';
    costs.forEach((c, i) => (rows[i + 1]![WIDTH] = c));
  });

test('a sheet without columns of the person\u2019s own is written as before', async () => {
  const first = await cycle({ kind: 'none' }, doc());
  assert.equal(first.layout, null);
  assert.equal((await cycle(live(first.sheets), doc())).layout, null);
  assert.equal(liveOptions(first.sheets[0]!, 'ABC').own, undefined);
});

test('the person\u2019s own column is left alone: the sheet stays up to date, and the write keeps it', async () => {
  const first = await cycle({ kind: 'none' }, doc());
  const plan = await cycle(withCost(first.sheets, [10, 20, 30]), doc());
  assert.deepEqual(plan.layout, { oldCols: WIDTH, deleteRows: [], keptRows: 3 });
  assert.equal(plan.upToDate, true);
  // A change in the document is written, and the write is told to keep the person's column.
  const changed = doc();
  changed.rows[0]!.cells[AT.comment - 1] = 'Kerb line moved';
  const next = await cycle(withCost(first.sheets, [10, 20, 30]), changed);
  assert.equal(next.upToDate, false);
  assert.deepEqual(liveOptions(next.sheets[0]!, 'ABC', next.layout).own, { oldCols: WIDTH, deleteRows: [], keptRows: 3 });
  // Only the table's columns are written.
  assert.ok(next.sheets[0]!.table.every((r) => r.length <= WIDTH));
});

test('a markup removed from the document takes its whole row with it, so the person\u2019s cells stay beside the right markups', async () => {
  const first = await cycle({ kind: 'none' }, doc());
  const gone = doc();
  gone.rows.splice(1, 1);
  const plan = await cycle(withCost(first.sheets, [10, 20, 30]), gone);
  // m2 is on sheet row 3 (row 1 is the header).
  assert.deepEqual(plan.layout, { oldCols: WIDTH, deleteRows: [3], keptRows: 2 });
  assert.deepEqual(plan.sheets[0]!.table.slice(1).map((r) => r[AT.key]), ['m1', 'm3']);
  assert.equal(plan.upToDate, false);
});

test('a row added in Excel that is no markup is deleted, highest rows first; a new markup goes after the kept rows', async () => {
  const first = await cycle({ kind: 'none' }, doc());
  const read = live(first.sheets, (rows) => {
    rows[0]![WIDTH] = 'Cost';
    rows.push(['', '', 'Total', '', '', '', 60]);
  });
  const more = doc();
  more.rows.push(row(4, 'Headwall'));
  const plan = await cycle(read, more);
  assert.deepEqual(plan.layout, { oldCols: WIDTH, deleteRows: [5], keptRows: 3 });
  assert.deepEqual(plan.sheets[0]!.table.slice(1).map((r) => r[AT.key]), ['m1', 'm2', 'm3', 'm4']);
});

test('a column added to the table moves the person\u2019s columns along: the old width goes with the write', async () => {
  const first = await cycle({ kind: 'none' }, doc());
  const wider: SyncTable = { columns: [...COLUMNS, { key: 'layer', label: 'Layer', edit: 'editable', kind: 'text' }], rows: doc().rows.map((r) => ({ ...r, cells: [...r.cells, ''] })) };
  const plan = await cycle(withCost(first.sheets, [10, 20, 30]), wider);
  assert.deepEqual(plan.layout, { oldCols: WIDTH, deleteRows: [], keptRows: 3 });
  assert.equal(plan.upToDate, false);
  assert.equal(plan.sheets[0]!.table[0]!.length, WIDTH + 1);
});

test('edit hints: grey cells that refuse typing, green headers for what goes to redcolumn', async () => {
  const plan = await cycle({ kind: 'none' }, doc());
  const visible = plan.sheets[0]!;
  const shade = (kind: string) => visible.shading!.filter((s) => s.kind === kind).map((s) => [s.rows, s.cols]);
  assert.deepEqual(shade('lockedHead'), [[[0, 0], [AT.seq, AT.seq]]]);
  assert.deepEqual(shade('openHead'), [AT.comment, AT.status, AT.due, AT.reply].map((c) => [[0, 0], [c, c]]));
  assert.deepEqual(shade('locked'), [[[1, 3], [AT.seq, AT.seq]]]);
});

test('someone else\u2019s markup: only its status, checkmark and replies are open; a reply row is closed; a document that cannot change closes them all', async () => {
  const table = doc();
  table.rows[0] = { ...table.rows[0]!, readOnly: 'author' };
  table.rows[1] = { ...table.rows[1]!, locked: true };
  const visible = (await cycle({ kind: 'none' }, table)).sheets[0]!;
  const refused = (col: number) => visible.validations!.filter((v) => v.column === col && v.kind === 'refuse').map((v) => [v.rows, v.message]);
  assert.deepEqual(refused(AT.comment), [
    [[[1, 1]], 'This markup is someone else\u2019s: here you can change its Status, Checkmark and replies, not its Comments.'],
    [[[2, 2]], 'This row is a reply. Answer in the New reply column of its comment\u2019s row.'],
  ]);
  // Status is open on someone else's markup, so only the reply row refuses; its dropdown covers the rest.
  assert.deepEqual(refused(AT.status).map(([rows]) => rows), [[[2, 2]]]);
  assert.deepEqual(visible.validations!.filter((v) => v.column === AT.status && v.kind === 'list').map((v) => v.rows), [[[1, 1], [3, 3]]]);
  // The open reply column takes an answer on someone else's markup.
  assert.deepEqual(refused(AT.reply).map(([rows]) => rows), [[[2, 2]]]);
  const shut = doc();
  shut.rows.forEach((r, i) => (shut.rows[i] = { ...r, readOnly: 'document' }));
  const closed = (await cycle({ kind: 'none' }, shut)).sheets[0]!;
  assert.deepEqual(closed.validations!.filter((v) => v.column === AT.status && v.kind === 'refuse').map((v) => v.rows), [[[1, 3]]]);
  assert.equal(closed.validations!.some((v) => v.kind === 'list'), false);
});

test('liveOptions carries the shading and the checks\u2019 rows as sheet rows', async () => {
  const table = doc();
  table.rows[1] = { ...table.rows[1]!, readOnly: 'author' };
  const plan = await cycle({ kind: 'none' }, table);
  const o = liveOptions(plan.sheets[0]!, undefined);
  assert.deepEqual(o.shading?.find((s) => s.kind === 'locked' && s.cols[0] === AT.comment + 1), { kind: 'locked', rows: [3, 3], cols: [AT.comment + 1, AT.comment + 1] });
  // Due is not open on someone else's markup: its date check skips that row.
  assert.deepEqual(o.validations?.find((v) => v.type === 'date')?.rows, [[2, 2], [4, 4]]);
});

test('columns of the person\u2019s own are listed by heading, with whether they hold only numbers; a heading of the table\u2019s own is not one', async () => {
  const first = await cycle({ kind: 'none' }, doc());
  const read = live(first.sheets, (rows) => {
    rows[0]!.push('Cost', 'Note', 'Status', '');
    rows[1]!.push(10, 'see RFI', 'x', 'stray');
    rows[2]!.push(20.5, '');
    rows[3]!.push('', 'ok');
  });
  const plan = await cycle(read, doc());
  assert.deepEqual(plan.excelColumns, [
    { label: 'Cost', numeric: true },
    { label: 'Note', numeric: false },
  ]);
  // Nothing is taken until the person says so.
  assert.deepEqual(plan.excelCells, []);
});

test('a column taken from Excel gives each markup its value, as text; an error cell is left out', async () => {
  const first = await cycle({ kind: 'none' }, doc());
  const read = live(first.sheets, (rows) => {
    rows[0]![WIDTH] = 'cost ';
    rows[1]![WIDTH] = 10;
    rows[2]![WIDTH] = '#DIV/0!';
  });
  const plan = await cycle(read, doc(), { fromExcel: [{ label: 'Cost', key: 'custom:cost' }] });
  assert.deepEqual(plan.excelCells, [
    { rowKey: 'm1', key: 'custom:cost', value: '10' },
    { rowKey: 'm3', key: 'custom:cost', value: '' },
  ]);
  // The taken column is still the person's: the table is not widened over it.
  assert.deepEqual(plan.layout, { oldCols: WIDTH, deleteRows: [], keptRows: 3 });
});
