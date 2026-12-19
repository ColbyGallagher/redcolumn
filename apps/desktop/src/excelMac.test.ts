import assert from 'node:assert/strict';
import { test } from 'node:test';
import { asNumber, asString, CHUNK_ROWS, gridsFromRead, JSON_HANDLERS, macReadScript, macSetCellsScript, macWriteScript, runAppleScript } from './excelMac.ts';

const PATH = '/Users/someone/Estimates/Takeoff.xlsx';

test('values become AppleScript literals', () => {
  assert.equal(asString('Wall "A"\\B\nnext\tcol\r'), '"Wall \\"A\\"\\\\B\\nnext\\tcol\\r"');
  assert.equal(asString('bell\u0007'), '"bell"');
  assert.deepEqual([12, -0.5, 0.1 + 0.2, -0, 1e-7, 1.5e21, -2e-10].map(asNumber), ['12', '-0.5', '0.30000000000000004', '0', '1.0E-7', '1.5E+21', '-2.0E-10']);
  assert.throws(() => asNumber(Number.NaN));
});

test('setting cells checks every cell for a formula before writing any, then saves', () => {
  const s = macSetCellsScript(PATH, 'Takeoff.xlsx', [
    { sheet: 'Takeoff', cell: 'B4', value: 400.5 },
    { sheet: 'Level "2"', cell: 'C7', value: 'n/a' },
    { sheet: 'Takeoff', cell: 'B5', value: null },
  ]);
  assert.match(s, /set p to "\/Users\/someone\/Estimates\/Takeoff\.xlsx"/);
  assert.match(s, /set ws0 to my sheetNamed\(wb, "Takeoff", false\)\n\s+if ws0 is missing value then return "no-sheet: Takeoff"/);
  assert.match(s, /set ws1 to my sheetNamed\(wb, "Level \\"2\\"", false\)/);
  const checks = s.indexOf('if has formula of range "B4" of ws0 then return "formula: Takeoff!B4"');
  const firstSet = s.indexOf('set value of range "B4" of ws0 to 400.5');
  assert.ok(checks > 0 && firstSet > checks && s.indexOf('if has formula of range "C7" of ws1') < firstSet);
  assert.match(s, /set value of range "C7" of ws1 to "n\/a"/);
  assert.match(s, /set value of range "B5" of ws0 to ""/);
  assert.ok(s.indexOf('save wb') > s.indexOf('set value of range "B5"'));
});

test('a sheet is written in blocks of rows, every row as wide as the table', () => {
  const rows: (string | number)[][] = [['Subject', 'Area', 'Note']];
  for (let i = 1; i <= CHUNK_ROWS; i++) rows.push([`Wall ${i}`, i]);
  // 501 rows: rows 1-500, then row 501 alone.
  const s = macWriteScript(PATH, 'Takeoff.xlsx', { main: 'Markups', targets: [{ sheet: 'Markups', rows, cols: 3 }] });
  assert.match(s, /set value of range "A1:C500" of ws to \{\{"Subject", "Area", "Note"\}, \{"Wall 1", 1, ""\}/);
  assert.match(s, /set value of range "A501:C501" of ws to \{\{"Wall 500", 500, ""\}\}/);
  assert.match(s, /clear contents of used range of ws/);
  assert.doesNotMatch(s, /open workbook/);
});

test('with the person’s own columns, rows are deleted and the table widened before only its columns are written', () => {
  const s = macWriteScript(PATH, 'Takeoff.xlsx', {
    main: 'Markups',
    own: { oldCols: 3, deleteRows: [9, 4] },
    openIfClosed: true,
    targets: [
      { sheet: '_redcolumn', rows: [['k']], cols: 1, hidden: true },
      { sheet: 'Markups', rows: [['A', 'B', 'C', 'D', 'E']], cols: 5 },
    ],
  });
  const order = ['delete range "9:9" of ws shift shift up', 'delete range "4:4" of ws shift shift up', 'insert into range "D:E" of ws shift shift to right', 'clear contents of range "A:E" of ws', 'set value of range "A1:E1" of ws'].map((x) => s.indexOf(x));
  assert.ok(order.every((at, i) => at > 0 && (i === 0 || at > order[i - 1]!)), String(order));
  // The hidden sheet is not the main one: it is cleared whole and made very hidden.
  assert.match(s, /set ws to my sheetNamed\(wb, "_redcolumn", true\)\n\s+tell application "Microsoft Excel"\n\s+clear contents of used range of ws\n\s+set value of range "A1:A1" of ws to \{\{"k"\}\}\n\s+set visible of ws to sheet very hidden/);
  assert.match(s, /set wb to open workbook workbook file name hfs/);
  assert.match(s, /if opened then close wb saving no/);
  // Narrower than before: the extra columns go.
  assert.match(macWriteScript(PATH, 'T.xlsx', { main: 'M', own: { oldCols: 4, deleteRows: [] }, targets: [{ sheet: 'M', rows: [['a', 'b']], cols: 2 }] }), /delete range "C:D" of ws shift shift to left/);
});

test('a read asks for each sheet by name', () => {
  const s = macReadScript(PATH, 'Takeoff.xlsx', ['Markups', '_redcolumn']);
  assert.match(s, /repeat with sn in \{"Markups", "_redcolumn"\}/);
  assert.match(s, /set v to value of ur/);
});

test('a read’s used ranges become rows from A1', () => {
  const answer = JSON.stringify([
    { name: 'Markups', row: 2, col: 2, values: [['Subject', 'Area'], ['Wall', 12.5], ['', '']] },
    { name: 'One', row: 1, col: 1, values: 7 },
    { name: 'Row', row: 1, col: 1, values: ['a', 'b'] },
  ]);
  assert.deepEqual(gridsFromRead(answer), [
    { name: 'Markups', rows: [[], [null, 'Subject', 'Area'], [null, 'Wall', 12.5]] },
    { name: 'One', rows: [[7]] },
    { name: 'Row', rows: [['a', 'b']] },
  ]);
});

test('the JSON handlers and literals run in real AppleScript', { skip: process.platform !== 'darwin' && 'AppleScript is on a Mac' }, async () => {
  const text = 'a"b\\c\nd\te';
  const script = `${JSON_HANDLERS}\nreturn my js({{1, 2.5, -3, ${asString(text)}, true, missing value}, {${asNumber(1e-7)}, ${asNumber(1.5e21)}, false}})`;
  const out = JSON.parse(await runAppleScript(script, 30_000));
  assert.equal(out[0][3], text);
  assert.deepEqual(out, [[1, 2.5, -3, text, true, null], [1e-7, 1.5e21, false]]);
});

test('the Quantity Link definitions sheet is added when missing and kept very hidden; no other sheet is', () => {
  const s = macSetCellsScript(PATH, 'T.xlsx', [{ sheet: 'Takeoff', cell: 'B4', value: 1 }, { sheet: '_redcolumn_qlinks', cell: 'A1', value: 'x', hidden: true }]);
  assert.match(s, /set ws0 to my sheetNamed\(wb, "Takeoff", false\)/);
  assert.match(s, /set ws1 to my sheetNamed\(wb, "_redcolumn_qlinks", true\)\n\s+if ws1 is missing value then return "no-sheet: _redcolumn_qlinks"\n\s+tell application "Microsoft Excel" to set visible of ws1 to sheet very hidden/);
  assert.doesNotMatch(s, /set visible of ws0/);
});

test('cell addresses, row numbers and column counts are checked before they go into a script', () => {
  for (const cell of ['B4" of ws0 to 1\nquit', '$B$4', 'B0', 'B', '4', 'A1:B2', '']) {
    assert.throws(() => macSetCellsScript(PATH, 'T.xlsx', [{ sheet: 'S', cell, value: 1 }]), /cannot be written/, cell);
  }
  assert.doesNotThrow(() => macSetCellsScript(PATH, 'T.xlsx', [{ sheet: 'S', cell: 'AB12', value: 1 }]));
  for (const bad of [0, -1, 1.5, Number.NaN, 2 ** 40]) {
    assert.throws(() => macWriteScript(PATH, 'T.xlsx', { main: 'M', own: { oldCols: 2, deleteRows: [bad] }, targets: [{ sheet: 'M', rows: [['a']], cols: 1 }] }), /cannot be written/, String(bad));
    assert.throws(() => macWriteScript(PATH, 'T.xlsx', { main: 'M', targets: [{ sheet: 'M', rows: [['a']], cols: bad }] }), /cannot be written/, String(bad));
  }
});

test('a path or sheet name cannot break out of its AppleScript string', () => {
  const s = macSetCellsScript('/a/"quoted"\\y.xlsx', 'x.xlsx', [{ sheet: 'Sheet" & (do shell script "id") & "', cell: 'A1', value: 1 }]);
  assert.match(s, /set p to "\/a\/\\"quoted\\"\\\\y\.xlsx"/);
  assert.ok(s.includes('my sheetNamed(wb, "Sheet\\" & (do shell script \\"id\\") & \\"", false)'));
});
