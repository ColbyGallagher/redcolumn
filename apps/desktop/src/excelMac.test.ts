import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkCells, readWorkbookNow, replaceWorkbook, SET_CELLS_SCRIPT, setCellsNow, sha256, stampOf, writeWorkbook, type WorkbookDeps } from './excel.ts';
import { asNumber, asString, CHUNK_ROWS, gridsFromRead, JSON_HANDLERS, macReadScript, macSetCellsScript, macWriteScript, runAppleScript, type MacExcel } from './excelMac.ts';

const PATH = '/Users/someone/Estimates/Takeoff.xlsx';

/** A zip holding only xl/workbook.xml (stored): all sheetNames reads. */
function workbookZip(sheets: string[]): Uint8Array {
  const name = Buffer.from('xl/workbook.xml');
  const xml = Buffer.from(`<workbook xmlns="x"><sheets>${sheets.map((s, i) => `<sheet name="${s}" sheetId="${i + 1}"/>`).join('')}</sheets></workbook>`);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt32LE(xml.length, 18);
  local.writeUInt32LE(xml.length, 22);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt32LE(xml.length, 20);
  central.writeUInt32LE(xml.length, 24);
  central.writeUInt16LE(name.length, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + name.length, 12);
  end.writeUInt32LE(local.length + name.length + xml.length, 16);
  return new Uint8Array(Buffer.concat([local, name, xml, central, name, end]));
}

/** A Mac whose Excel answers each script with the next of `answers`; the scripts it was given are kept. */
function fakeMac(o: { running?: boolean; installed?: boolean; answers?: string[] } = {}): MacExcel & { scripts: string[] } {
  const answers = [...(o.answers ?? [])];
  const scripts: string[] = [];
  return {
    scripts,
    running: async () => o.running ?? false,
    installed: async () => o.installed ?? false,
    run: async (s) => {
      scripts.push(s);
      const a = answers.shift();
      if (a === undefined) throw new Error('no answer left');
      return a;
    },
  };
}

/** Deps for a Mac with the given file on disk; what is written is kept. */
function macDeps(file: Uint8Array | null, mac: MacExcel, platform: NodeJS.Platform = 'darwin'): WorkbookDeps & { written: Uint8Array[] } {
  const written: Uint8Array[] = [];
  return {
    written,
    platform,
    mac,
    read: async () => {
      if (!file) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return file;
    },
    write: async (_p, d) => void written.push(d),
    run: async () => {
      throw new Error('PowerShell is never used here');
    },
  };
}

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

test('Mac, Excel not running: a workbook with the person’s own sheet is merged by the page, then replaced', async () => {
  const file = workbookZip(['Markups', 'Summary']);
  const mac = fakeMac({ running: false });
  const deps = macDeps(file, mac);
  assert.equal(await writeWorkbook(PATH, workbookZip(['Markups']), [['Subject']], 'Markups', deps), 'merge');
  assert.equal(deps.written.length, 0);
  // Merged, but the person's sheet is missing: still not written.
  assert.equal(await writeWorkbook(PATH, workbookZip(['Markups']), [['Subject']], 'Markups', deps, [], { merged: true }), 'merge');
  const merged = workbookZip(['Markups', 'summary']);
  assert.equal(await writeWorkbook(PATH, merged, [['Subject']], 'Markups', deps, [], { merged: true }), 'file');
  assert.deepEqual(deps.written, [merged]);
  assert.equal(mac.scripts.length, 0);
});

test('Mac: a workbook holding only this app’s sheets is replaced, and a new one written', async () => {
  const deps = macDeps(workbookZip(['Markups']), fakeMac({ running: true, answers: ['not-open'] }));
  const xlsx = workbookZip(['Markups']);
  assert.equal(await writeWorkbook(PATH, xlsx, [['Subject']], 'Markups', deps), 'file');
  assert.deepEqual(deps.written, [xlsx]);
  const fresh = macDeps(null, fakeMac());
  assert.equal(await writeWorkbook(PATH, xlsx, [['Subject']], 'Markups', fresh), 'file');
});

test('Mac, open in Excel: the cells go in through AppleScript and the file is left to Excel', async () => {
  const mac = fakeMac({ running: true, answers: ['ok'] });
  const deps = macDeps(workbookZip(['Markups', 'Summary']), mac);
  assert.equal(await writeWorkbook(PATH, workbookZip(['Markups']), [['Subject', 'Area'], ['=cmd', 2]], 'Markups', deps, [{ name: 'Quantities', table: [['Item']] }]), 'live');
  assert.equal(deps.written.length, 0);
  // Text Excel would run as a formula goes as text; the extra sheet follows the main one.
  assert.match(mac.scripts[0]!, /\{\{"Subject", "Area"\}, \{"'=cmd", 2\}\}/);
  assert.ok(mac.scripts[0]!.indexOf('"Quantities", true') > mac.scripts[0]!.indexOf('"Markups", true'));
});

test('Mac, open in Excel: a two-way write is refused when the sheet changed since it was read', async () => {
  const read = JSON.stringify([{ name: 'Markups', row: 1, col: 1, values: [['Subject'], ['Typed in Excel']] }]);
  const mac = fakeMac({ running: true, answers: [read] });
  const deps = macDeps(workbookZip(['Markups']), mac);
  assert.equal(await writeWorkbook(PATH, workbookZip(['Markups']), [['Subject']], 'Markups', deps, [], { stamp: stampOf([['Subject'], ['Was']]) }), 'changed');
  assert.equal(mac.scripts.length, 1);
  // Unchanged: written.
  const same = fakeMac({ running: true, answers: [read, 'ok'] });
  assert.equal(await writeWorkbook(PATH, workbookZip(['Markups']), [['Subject']], 'Markups', macDeps(workbookZip(['Markups']), same), [], { stamp: stampOf([['Subject'], ['Typed in Excel']]) }), 'live');
});

test('Mac: the person’s own columns need Excel; it opens the workbook when installed', async () => {
  const own = { own: { oldCols: 2, deleteRows: [], keptRows: 1 } };
  await assert.rejects(writeWorkbook(PATH, workbookZip(['Markups']), [['A']], 'Markups', macDeps(workbookZip(['Markups']), fakeMac({ installed: false })), [], own), /columns of your own.*Open Takeoff\.xlsx in Excel/);
  const mac = fakeMac({ installed: true, answers: ['ok'] });
  assert.equal(await writeWorkbook(PATH, workbookZip(['Markups']), [['A']], 'Markups', macDeps(workbookZip(['Markups']), mac), [], own), 'live');
  assert.match(mac.scripts[0]!, /open workbook workbook file name hfs/);
});

test('Linux: the file only, never a script', async () => {
  const mac = fakeMac({ running: true });
  const deps = macDeps(workbookZip(['Markups', 'Mine']), mac, 'linux');
  assert.equal(await writeWorkbook(PATH, workbookZip(['Markups']), [['A']], 'Markups', deps), 'merge');
  assert.deepEqual(await readWorkbookNow(PATH, ['Markups'], deps), { kind: 'file', bytes: workbookZip(['Markups', 'Mine']) });
  assert.equal(mac.scripts.length, 0);
});

test('Mac reads: the file while Excel is not running, the open workbook while it is', async () => {
  const file = workbookZip(['Markups']);
  assert.deepEqual(await readWorkbookNow(PATH, ['Markups'], macDeps(file, fakeMac({ running: false }))), { kind: 'file', bytes: file });
  assert.deepEqual(await readWorkbookNow(PATH, ['Markups'], macDeps(null, fakeMac({ running: false }))), { kind: 'none' });
  assert.deepEqual(await readWorkbookNow(PATH, ['Markups'], macDeps(file, fakeMac({ running: true, answers: ['not-open'] }))), { kind: 'file', bytes: file });
  const read = JSON.stringify([{ name: 'Markups', row: 1, col: 1, values: [['Subject'], ['Wall']] }]);
  const live = await readWorkbookNow(PATH, ['Markups', '_redcolumn'], macDeps(file, fakeMac({ running: true, answers: [read] })));
  assert.deepEqual(live, { kind: 'live', stamp: stampOf([['Subject'], ['Wall']]), sheets: [{ name: 'Markups', rows: [['Subject'], ['Wall']] }] });
  await assert.rejects(readWorkbookNow(PATH, ['Markups'], macDeps(file, fakeMac({ running: true, answers: ['busy'] }))), /Excel is busy/);
});

test('Quantity Link cells: through Excel when it has the workbook open, else left to the page', async () => {
  const cells = [{ sheet: 'Takeoff', cell: 'B4', value: 400.5 }];
  // Windows, closed (not locked): nothing runs.
  let ran = 0;
  const win: WorkbookDeps = { read: async () => new Uint8Array(), write: async () => undefined, run: async (s, i) => (ran++, assert.equal(s, SET_CELLS_SCRIPT), assert.deepEqual(JSON.parse(i).cells, cells), 'ok'), locked: async () => false };
  assert.equal(await setCellsNow('C:\\x\\T.xlsx', cells, win), 'closed');
  assert.equal(ran, 0);
  assert.equal(await setCellsNow('C:\\x\\T.xlsx', cells, { ...win, locked: async () => true }), 'live');
  assert.equal(ran, 1);
  assert.equal(await setCellsNow(PATH, cells, macDeps(null, fakeMac({ running: false }))), 'closed');
  assert.equal(await setCellsNow(PATH, cells, macDeps(null, fakeMac({ running: true, answers: ['not-open'] }))), 'closed');
  assert.equal(await setCellsNow(PATH, cells, macDeps(null, fakeMac({ running: true, answers: ['ok'] }))), 'live');
  await assert.rejects(setCellsNow(PATH, cells, macDeps(null, fakeMac({ running: true, answers: ['formula: Takeoff!B4'] }))), /Takeoff!B4 holds a formula, so nothing was written/);
  await assert.rejects(setCellsNow(PATH, cells, macDeps(null, fakeMac({ running: true, answers: ['no-sheet: Takeoff'] }))), /no sheet named “Takeoff”/);
  assert.equal(await setCellsNow('/x/T.xlsx', cells, macDeps(null, fakeMac({ running: true }), 'linux')), 'closed');
});

test('cells from the page are checked', () => {
  assert.deepEqual(checkCells([{ sheet: 'Takeoff', cell: 'B4', value: 1.5 }, { sheet: 'Notes', cell: 'A1', value: '=bad' }, { sheet: 'N', cell: 'C2', value: null }]), [
    { sheet: 'Takeoff', cell: 'B4', value: 1.5 },
    { sheet: 'Notes', cell: 'A1', value: "'=bad" },
    { sheet: 'N', cell: 'C2', value: null },
  ]);
  for (const bad of [[{ sheet: 'A:B', cell: 'B4', value: 1 }], [{ sheet: 'A', cell: '$B$4', value: 1 }], [{ sheet: 'A', cell: 'B0', value: 1 }], [{ sheet: 'A', cell: 'B4', value: Number.NaN }], [{ sheet: 'A', cell: 'B4', value: {} }], 'x']) {
    assert.throws(() => checkCells(bad), /cannot be written/);
  }
});

test('replacing a closed workbook: only the file the page read, only with every sheet kept, never under an open Excel', async () => {
  const file = workbookZip(['Takeoff', 'Notes']);
  const next = workbookZip(['Takeoff', 'Notes']);
  const base = sha256(file);
  const deps = macDeps(file, fakeMac({ running: false }));
  assert.equal(await replaceWorkbook(PATH, next, sha256(workbookZip(['Other'])), deps), 'changed');
  await assert.rejects(replaceWorkbook(PATH, workbookZip(['Takeoff']), base, deps), /missing some of its sheets/);
  assert.equal(deps.written.length, 0);
  assert.equal(await replaceWorkbook(PATH, next, base, macDeps(file, fakeMac({ running: true, answers: ['open'] }))), 'open');
  assert.equal(await replaceWorkbook(PATH, next, base, deps), 'file');
  assert.deepEqual(deps.written, [next]);
  const win = macDeps(file, fakeMac(), 'win32');
  assert.equal(await replaceWorkbook('C:\\T.xlsx', next, base, { ...win, locked: async () => true }), 'open');
});

// Only the definitions sheet may be added or hidden.
test('the hidden cell option is only for this app’s own sheets', () => {
  const own = { sheet: '_redcolumn_qlinks', cell: 'C2', value: '[]', hidden: true };
  assert.deepEqual(checkCells([own]), [own]);
  assert.throws(() => checkCells([{ sheet: 'Takeoff', cell: 'A1', value: 1, hidden: true }]), /cannot be written/);
  assert.throws(() => checkCells([{ ...own, hidden: 'yes' }]), /cannot be written/);
});

test('cells off Excel’s grid, too many cells or too much text are refused on every system', () => {
  const at = (cell: string) => () => checkCells([{ sheet: 'S', cell, value: 1 }]);
  assert.doesNotThrow(at('XFD1048576'));
  for (const bad of ['XFE1', 'ZZZ1', 'A1048577', 'A9999999']) assert.throws(at(bad), /cannot be written/, bad);
  const many = (n: number, value: string | number) => Array.from({ length: n }, () => ({ sheet: 'S', cell: 'A1', value }));
  assert.equal(checkCells(many(5_000, 1)).length, 5_000);
  assert.throws(() => checkCells(many(5_001, 1)), /cannot be written/);
  assert.throws(() => checkCells([{ sheet: 'S', cell: 'A1', value: 'x'.repeat(32_768) }]), /cannot be written/);
  // 129 cells of 32,767 characters are just over 4 MB of text; 128 are just under.
  assert.equal(checkCells(many(128, 'x'.repeat(32_767))).length, 128);
  assert.throws(() => checkCells(many(129, 'x'.repeat(32_767))), /cannot be written/);
});

test('a closed-workbook replacement is not written when Excel cannot say the workbook is closed', async () => {
  const file = workbookZip(['Takeoff']);
  for (const [answer, message] of [['busy', /Excel is busy/], ['error: no permission', /no permission/], ['', /could not update/]] as const) {
    const deps = macDeps(file, fakeMac({ running: true, answers: [answer] }));
    await assert.rejects(replaceWorkbook(PATH, file, sha256(file), deps), message);
    assert.equal(deps.written.length, 0, answer);
  }
  const closed = macDeps(file, fakeMac({ running: true, answers: ['not-open'] }));
  assert.equal(await replaceWorkbook(PATH, file, sha256(file), closed), 'file');
});

test('workbook bytes from the page are capped', async () => {
  const file = workbookZip(['Takeoff']);
  const huge = new Uint8Array(100 * 1024 * 1024 + 1);
  const deps = macDeps(file, fakeMac());
  await assert.rejects(replaceWorkbook(PATH, huge, sha256(file), deps), /too large/);
  await assert.rejects(writeWorkbook(PATH, huge, [['A']], 'Markups', deps), /cannot be written/);
  assert.equal(deps.written.length, 0);
});

test('replacing a workbook: Excel is asked first, and the file is checked right before the write', async () => {
  const file = workbookZip(['Takeoff']);
  const saved = workbookZip(['Takeoff', 'Added']);
  const order: string[] = [];
  let now = file;
  const deps: WorkbookDeps = {
    platform: 'darwin',
    mac: { running: async () => true, installed: async () => true, run: async () => (order.push('excel'), (now = saved), 'not-open') },
    read: async () => (order.push('read'), now),
    write: async () => void order.push('write'),
    run: async () => '',
  };
  // Saved while Excel was being asked: not written over.
  assert.equal(await replaceWorkbook(PATH, file, sha256(file), deps), 'changed');
  assert.deepEqual(order, ['excel', 'read']);
  order.length = 0;
  assert.equal(await replaceWorkbook(PATH, saved, sha256(saved), deps), 'file');
  assert.deepEqual(order, ['excel', 'read', 'write']);
});

test('a refused write is “open” on Windows only; elsewhere it is an error', async () => {
  const file = workbookZip(['Takeoff']);
  for (const code of ['EACCES', 'EPERM']) {
    const write = async () => {
      throw Object.assign(new Error(code), { code });
    };
    for (const platform of ['darwin', 'linux'] as const) await assert.rejects(replaceWorkbook(PATH, file, sha256(file), { ...macDeps(file, fakeMac(), platform), write }), (e: Error) => e.message.includes(`could not be saved: ${code}`));
    assert.equal(await replaceWorkbook('C:\\T.xlsx', file, sha256(file), { ...macDeps(file, fakeMac(), 'win32'), write, locked: async () => false }), 'open');
  }
});

test('Mac and Linux: a workbook that is there but cannot be read is an error, not a missing one', async () => {
  const read = async (): Promise<Uint8Array> => {
    throw Object.assign(new Error('no permission'), { code: 'EACCES' });
  };
  for (const platform of ['darwin', 'linux'] as const) await assert.rejects(readWorkbookNow(PATH, ['Markups'], { ...macDeps(null, fakeMac(), platform), read }), /could not be read: no permission/);
});

test('cell writes: a busy or read-only workbook is said', async () => {
  const cells = [{ sheet: 'Takeoff', cell: 'B4', value: 1 }];
  await assert.rejects(setCellsNow(PATH, cells, macDeps(null, fakeMac({ running: true, answers: ['busy'] }))), /Excel is busy/);
  await assert.rejects(setCellsNow(PATH, cells, macDeps(null, fakeMac({ running: true, answers: ['read-only'] }))), /is read-only/);
});

test('Mac without Automation permission: every way into Excel says how to allow it', async () => {
  const file = workbookZip(['Markups']);
  const deps = () => macDeps(file, fakeMac({ running: true, answers: ['not-permitted'] }));
  const how = /System Settings.*Automation/;
  await assert.rejects(readWorkbookNow(PATH, ['Markups'], deps()), how);
  await assert.rejects(writeWorkbook(PATH, file, [['A']], 'Markups', deps()), how);
  await assert.rejects(setCellsNow(PATH, [{ sheet: 'S', cell: 'A1', value: 1 }], deps()), how);
  await assert.rejects(replaceWorkbook(PATH, file, sha256(file), deps()), how);
  assert.match(macSetCellsScript(PATH, 'Takeoff.xlsx', []), /if errNum is -1743 then return "not-permitted"/);
});
