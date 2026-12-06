import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LIVE_SCRIPT, READ_SCRIPT, checkLive, forceText, readWorkbookNow, writeWorkbook, type WorkbookDeps } from './excel.ts';

const never = async () => assert.fail('not expected');
const locked = async (): Promise<never> => {
  throw Object.assign(new Error('busy'), { code: 'EBUSY' });
};
const answer = (value: unknown) => Buffer.from(JSON.stringify(value), 'utf8').toString('base64');

test('forceText marks every text cell as text', () => {
  assert.equal(forceText('1/2'), "'1/2");
  assert.equal(forceText('=SUM(A1)'), "'=SUM(A1)");
  assert.equal(forceText(''), '');
  assert.equal(forceText(12), 12);
});

test('checkLive keeps what a two-way write may set and refuses the rest', () => {
  assert.deepEqual(checkLive(undefined), {});
  assert.deepEqual(checkLive({ stamp: 'AB12', hideKey: true, text: true, hidden: ['_redcolumn'], validations: [{ col: 4, type: 'list', formula: "='_redcolumn'!$N$4:$N$7" }, { col: 5, type: 'date' }, { col: 6, type: 'number', formula: 'ignored' }] }), {
    stamp: 'AB12',
    hideKey: true,
    text: true,
    hidden: ['_redcolumn'],
    validations: [{ col: 4, type: 'list', formula: "='_redcolumn'!$N$4:$N$7" }, { col: 5, type: 'date' }, { col: 6, type: 'number' }],
  });
  // A list's formula is a range on a sheet of the workbook, never anything Excel would run or fetch.
  for (const formula of ['=cmd|\'/c calc\'!A1', "='[other.xlsx]Sheet1'!$A$1:$A$2", '=HYPERLINK("http://x")', "='_redcolumn'!$A$1:$A$2+1", 'Open,Closed']) {
    assert.throws(() => checkLive({ validations: [{ col: 1, type: 'list', formula }] }), /cannot be written/, formula);
  }
  assert.throws(() => checkLive({ stamp: 'not hex' }), /cannot be written/);
  assert.throws(() => checkLive({ validations: [{ col: 0, type: 'date' }] }), /cannot be written/);
  assert.throws(() => checkLive({ validations: [{ col: 1, type: 'custom' }] }), /cannot be written/);
  assert.throws(() => checkLive('x'), /cannot be written/);
});

test('checkLive keeps links to a web page or this app, and refuses any other address', () => {
  const links = { col: 2, urls: ['redcolumn://markup/?doc=d1&markup=m1', '', 'https://example.com/a?b=c'] };
  assert.deepEqual(checkLive({ links }), { links });
  for (const url of ['file:///C:/x.xlsx', '\\\\server\\share\\x.xlsx', 'javascript:alert(1)', 'redcolumn://markup/?a b', 3]) {
    assert.throws(() => checkLive({ links: { col: 2, urls: [url] } }), /cannot be written/, String(url));
  }
  assert.throws(() => checkLive({ links: { col: 0, urls: [] } }), /cannot be written/);
  assert.throws(() => checkLive({ links: { col: 2, urls: 'redcolumn://markup/' } }), /cannot be written/);
  assert.throws(() => checkLive({ links: null }), /cannot be written/);
});

test('readWorkbookNow gives nothing for a workbook that is not there yet', async () => {
  const missing = async (): Promise<never> => {
    throw Object.assign(new Error('gone'), { code: 'ENOENT' });
  };
  assert.deepEqual(await readWorkbookNow('C:/x/Plan.xlsx', ['Markups'], { read: missing, write: never, run: never, locked: never }), { kind: 'none' });
});

test('readWorkbookNow reads the file while the workbook is closed, without starting PowerShell', async () => {
  const bytes = new Uint8Array([1, 2, 3]);
  assert.deepEqual(await readWorkbookNow('C:/x/Plan.xlsx', ['Markups'], { read: async () => bytes, write: never, run: never, locked: async () => false }), { kind: 'file', bytes });
});

test('readWorkbookNow reads the cells from Excel while the workbook is open there', async () => {
  const ran: { script: string; input: { path: string; name: string; sheet: string; sheets: string[] } }[] = [];
  const deps: WorkbookDeps = {
    read: async () => new Uint8Array([1]),
    write: never,
    locked: async () => true,
    run: async (script, input) => {
      ran.push({ script, input: JSON.parse(input) });
      return answer({ stamp: 'ABCDEF', sheets: [{ name: 'Markups', rows: [['ID', 'Status'], [1, 'Open', true, null, { odd: 1 }]] }] });
    },
  };
  const read = await readWorkbookNow('C:/x/Plan.xlsx', ['Markups', '_redcolumn'], deps);
  assert.deepEqual(read, { kind: 'live', stamp: 'ABCDEF', sheets: [{ name: 'Markups', rows: [['ID', 'Status'], [1, 'Open', true, null, null]] }] });
  assert.equal(ran[0]!.script, READ_SCRIPT);
  assert.deepEqual(ran[0]!.input, { path: 'C:/x/Plan.xlsx', name: 'Plan.xlsx', sheet: 'Markups', sheets: ['Markups', '_redcolumn'] });
});

test('readWorkbookNow falls back to the file when another program has it, and explains what Excel says', async () => {
  const bytes = new Uint8Array([7]);
  const base = { write: never, locked: async () => true };
  assert.deepEqual(await readWorkbookNow('C:/x/Plan.xlsx', ['Markups'], { ...base, read: async () => bytes, run: async () => 'not-open' }), { kind: 'file', bytes });
  await assert.rejects(readWorkbookNow('C:/x/Plan.xlsx', ['Markups'], { ...base, read: locked, run: async () => 'not-open' }), /open in another program/);
  await assert.rejects(readWorkbookNow('C:/x/Plan.xlsx', ['Markups'], { ...base, read: async () => bytes, run: async () => 'busy' }), /Excel is busy/);
  await assert.rejects(readWorkbookNow('C:/x/Plan.xlsx', ['Markups'], { ...base, read: async () => bytes, run: async () => 'error: boom' }), /could not read Plan.xlsx: boom/);
});

test('a two-way write sends the stamp, the checks and text cells, and reports a sheet that changed', async () => {
  const inputs: Record<string, unknown>[] = [];
  const deps: WorkbookDeps = {
    read: locked,
    write: never,
    run: async (script, input) => {
      assert.equal(script, LIVE_SCRIPT);
      inputs.push(JSON.parse(input));
      return inputs.length === 1 ? 'changed' : 'ok';
    },
  };
  const live = { stamp: 'AB', hideKey: true, text: true, hidden: ['_redcolumn'], validations: [{ col: 2, type: 'date' as const }], links: { col: 2, urls: ['redcolumn://markup/?doc=d1&markup=m1'] } };
  const table = [['redcolumn key', 'Comments'], ['m1', '1/2 way']];
  const extra = [{ name: '_redcolumn', table: [['redcolumn-sync', 1, '12']] }, { name: 'Quantities', table: [['Item'], ['=A1']] }];
  assert.equal(await writeWorkbook('C:/x/Plan.xlsx', new Uint8Array([1]), table, 'Markups', deps, extra, live), 'changed');
  assert.equal(await writeWorkbook('C:/x/Plan.xlsx', new Uint8Array([1]), table, 'Markups', deps, extra, live), 'live');
  const sent = inputs[0]!;
  assert.equal(sent.stamp, 'AB');
  assert.equal(sent.hideKey, true);
  assert.deepEqual(sent.validations, [{ col: 2, type: 'date' }]);
  assert.deepEqual(sent.links, { col: 2, urls: ['redcolumn://markup/?doc=d1&markup=m1'] });
  assert.deepEqual(sent.rows, [["'redcolumn key", "'Comments"], ["'m1", "'1/2 way"]]);
  assert.deepEqual(sent.extra, [
    { sheet: '_redcolumn', cols: 3, rows: [["'redcolumn-sync", 1, "'12"]], hidden: true },
    { sheet: 'Quantities', cols: 1, rows: [['Item'], ["'=A1"]] },
  ]);
});

test('the write script replaces the main sheet’s links, one per data row under the header', () => {
  assert.ok(LIVE_SCRIPT.includes("validations = $in['validations']; links = $in['links'];"));
  // Only the table's own links: a link in one of the person's columns stays.
  assert.ok(LIVE_SCRIPT.includes("if ($t['links']) {\n        $ws.Range($ws.Cells(1, 1), $ws.Cells($r, $c)).Hyperlinks.Delete()"));
  assert.ok(LIVE_SCRIPT.includes('[void]$ws.Hyperlinks.Add($ws.Cells($i + 2, $col), [string]$urls[$i])'));
});

test('the write script checks the stamp before it writes, and saves nothing when it is stale', () => {
  assert.match(LIVE_SCRIPT, /\$stale = \(\(Get-Stamp \(Read-Grid \$ser \$s\)\) -ne \$in\['stamp'\]\)/);
  assert.match(LIVE_SCRIPT, /if \(\$stale\) \{ \$targets = @\(\); \$result = 'changed' \}/);
  assert.match(LIVE_SCRIPT, /if \(-not \$stale\) \{ \$book\.Save\(\) \}/);
  // Both scripts read the grid the same way, so their stamps agree.
  assert.ok(READ_SCRIPT.includes('function Read-Grid($ser, $ws)') && LIVE_SCRIPT.includes('function Read-Grid($ser, $ws)'));
});

test('checkLive keeps how to keep the person\u2019s own columns, and refuses rows out of order', () => {
  const own = { oldCols: 6, deleteRows: [9, 4, 2], keptRows: 3 };
  assert.deepEqual(checkLive({ own }), { own });
  for (const bad of [{ ...own, oldCols: 0 }, { ...own, deleteRows: [2, 4] }, { ...own, deleteRows: [4, 4] }, { ...own, deleteRows: [1] }, { ...own, deleteRows: [2.5] }, { ...own, keptRows: -1 }, { ...own, deleteRows: 'x' }]) {
    assert.throws(() => checkLive({ own: bad }), /cannot be written/, JSON.stringify(bad));
  }
});

test('a sheet with the person\u2019s own columns is written through Excel even when the file could be replaced', async () => {
  const inputs: Record<string, unknown>[] = [];
  const workbook = new Uint8Array([1]);
  const deps: WorkbookDeps = {
    read: async () => workbook,
    write: never,
    locked: async () => false,
    run: async (script, input) => {
      assert.equal(script, LIVE_SCRIPT);
      inputs.push(JSON.parse(input));
      return 'ok';
    },
  };
  const own = { oldCols: 3, deleteRows: [4], keptRows: 2 };
  assert.equal(await writeWorkbook('C:/x/Plan.xlsx', workbook, [['redcolumn key', 'ID']], 'Markups', deps, [], { own }), 'live');
  assert.deepEqual(inputs[0]!.own, own);
  // Closed in Excel: it is opened, out of sight, to be written.
  assert.equal(inputs[0]!.openIfClosed, true);
});

test('the write script deletes rows, moves the person\u2019s columns along, and writes only the table\u2019s columns', () => {
  assert.ok(LIVE_SCRIPT.includes("foreach ($d in @($own['deleteRows'])) { [void]$ws.Rows.Item([int]$d).Delete() }"));
  assert.ok(LIVE_SCRIPT.includes('if ($now -gt $was) { [void]$ws.Range($ws.Cells(1, $was + 1), $ws.Cells(1, $now)).EntireColumn.Insert() }'));
  assert.ok(LIVE_SCRIPT.includes('elseif ($now -lt $was) { [void]$ws.Range($ws.Cells(1, $now + 1), $ws.Cells(1, $was)).EntireColumn.Delete() }'));
  assert.ok(LIVE_SCRIPT.includes("if ($own) { $c = [Math]::Max([int]$t['cols'], 1) }"));
  // New rows take the formulas of the row above, and the filter covers the person's columns.
  assert.ok(LIVE_SCRIPT.includes('.FillDown()'));
  assert.ok(LIVE_SCRIPT.includes('if ($ws.AutoFilterMode -and -not $ws.FilterMode)'));
});

test('checkLive keeps edit hints within what Excel takes, and refuses anything else', () => {
  const hints = {
    validations: [
      { col: 2, type: 'refuse', rows: [[2, 4]], message: 'ID comes from redcolumn.' },
      { col: 3, type: 'prompt', rows: [[1, 1]], message: 'You can change Label here.', title: 'Goes to redcolumn' },
      { col: 4, type: 'date', rows: [[2, 2], [4, 9]] },
    ],
    shading: [{ kind: 'locked', rows: [2, 4], cols: [2, 2] }],
  };
  assert.deepEqual(checkLive(hints), hints);
  for (const bad of [
    { validations: [{ col: 2, type: 'refuse', message: 'x'.repeat(256) }] },
    { validations: [{ col: 2, type: 'prompt', message: 'x', title: 'x'.repeat(33) }] },
    { validations: [{ col: 2, type: 'refuse' }] },
    { validations: [{ col: 2, type: 'date', rows: [[4, 2]] }] },
    { validations: [{ col: 2, type: 'date', rows: [[0, 2]] }] },
    { shading: [{ kind: 'red', rows: [1, 1], cols: [1, 1] }] },
    { shading: [{ kind: 'locked', rows: [1, 1], cols: [1, 99999] }] },
  ]) {
    assert.throws(() => checkLive(bad), /cannot be written/, JSON.stringify(bad));
  }
});

test('the write script clears the table\u2019s old hints before it shades and checks again', () => {
  assert.ok(LIVE_SCRIPT.includes('$blk.Validation.Delete()'));
  assert.ok(LIVE_SCRIPT.includes('$blk.Interior.ColorIndex = -4142'));
  assert.ok(LIVE_SCRIPT.includes("[void]$x.Add(7, 1, 1, '=FALSE')"));
  // Excel's colour numbers are blue, green, red: the open header's E2EFDA is DAEFE2.
  assert.ok(LIVE_SCRIPT.includes('$shades = @{ locked = 0xF2F2F2; lockedHead = 0xD9D9D9; openHead = 0xDAEFE2 }'));
});
