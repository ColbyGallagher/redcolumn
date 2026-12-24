import assert from 'node:assert/strict';
import { test } from 'node:test';
import { asNumber, gridsFromRead, colLetters, EXCEL_COLS, EXCEL_ROWS, JSON_HANDLERS, macIsOpenScript, macSetCellsScript, macWriteScript, runProcess } from './excelMac.ts';

const PATH = '/Users/someone/Estimates/Takeoff.xlsx';

const one = (o: { oldCols?: number; deleteRows?: number[]; cols: number; rows?: (string | number)[][] }) =>
  macWriteScript(PATH, 'T.xlsx', {
    main: 'M',
    own: o.oldCols === undefined ? undefined : { oldCols: o.oldCols, deleteRows: o.deleteRows ?? [] },
    targets: [{ sheet: 'M', rows: o.rows ?? [['a']], cols: o.cols }],
  });

test('an empty table (no rows, no columns) is written: it only clears the sheet', () => {
  const s = macWriteScript(PATH, 'T.xlsx', { main: 'M', targets: [{ sheet: 'M', rows: [], cols: 0 }] });
  assert.match(s, /clear contents of used range of ws/);
  assert.doesNotMatch(s, /set value of range/);
  assert.doesNotThrow(() => one({ oldCols: 2, cols: 0, rows: [] }));
});

test('rows and columns have their own limits', () => {
  assert.equal(EXCEL_ROWS, 1_048_576);
  assert.equal(EXCEL_COLS, 16_384);
  assert.doesNotThrow(() => one({ cols: EXCEL_COLS, rows: [] }));
  assert.doesNotThrow(() => one({ oldCols: EXCEL_COLS, cols: 1 }));
  assert.doesNotThrow(() => one({ oldCols: 1, cols: 1, deleteRows: [EXCEL_ROWS] }));
  for (const bad of [EXCEL_COLS + 1, 1_048_576, -1, 1.5, Number.NaN]) {
    assert.throws(() => one({ cols: bad, rows: [] }), /cannot be written/, `cols ${bad}`);
    assert.throws(() => one({ oldCols: bad, cols: 1 }), /cannot be written/, `oldCols ${bad}`);
  }
  assert.throws(() => one({ oldCols: 0, cols: 1 }), /cannot be written/, 'oldCols 0');
  assert.throws(() => one({ oldCols: 1, cols: 1, deleteRows: [EXCEL_ROWS + 1] }), /cannot be written/);
  assert.throws(() => one({ oldCols: 1, cols: 1, deleteRows: [0] }), /cannot be written/);
});

test("cell addresses stay inside Excel's grid", () => {
  const cell = (c: string) => () => macSetCellsScript(PATH, 'T.xlsx', [{ sheet: 'S', cell: c, value: 1 }]);
  for (const ok of ['A1', 'XFD1', 'XFD1048576', 'A1048576']) assert.doesNotThrow(cell(ok), ok);
  for (const bad of ['XFE1', 'ZZZ1', 'A1048577', 'A9999999']) assert.throws(cell(bad), /cannot be written/, bad);
});

test('column letters at the boundaries', () => {
  assert.deepEqual([1, 26, 27, 52, 53, 702, 703, 16_384].map(colLetters), ['A', 'Z', 'AA', 'AZ', 'BA', 'ZZ', 'AAA', 'XFD']);
});

test('the is-open check only asks whether the workbook is open', () => {
  const s = macIsOpenScript(PATH, 'Takeoff.xlsx');
  assert.match(s, /set p to "\/Users\/someone\/Estimates\/Takeoff\.xlsx"/);
  assert.match(s, /if wb is missing value then return "not-open"\n\s+return "open"/);
  assert.doesNotMatch(s, /save wb/);
});

test('infinite numbers are refused like NaN', () => {
  assert.throws(() => asNumber(Infinity), /cannot be written/);
  assert.throws(() => asNumber(-Infinity), /cannot be written/);
});

test('the JSON text handler escapes the control characters U+0001-U+001F, so a cell with U+000B or U+0007 still parses', () => {
  for (let n = 1; n < 32; n++) {
    if (n === 9 || n === 10 || n === 13) continue;
    const hex = n.toString(16).padStart(4, '0');
    assert.ok(JSON_HANDLERS.includes(`replaceText(t, character id ${n}, "\\\\u${hex}")`), `U+${hex}`);
  }
  // The backslash is doubled first, or the new escapes would be doubled too.
  assert.ok(JSON_HANDLERS.indexOf('replaceText(t, "\\\\", ') < JSON_HANDLERS.indexOf('character id 11'));
});

const node = process.execPath;

test('a process that prints and exits is read to the end', async () => {
  assert.equal(await runProcess(node, ['-e', 'process.stdin.pipe(process.stdout)'], 'hello é'), 'hello é');
});

test('a failing process reports what it wrote to stderr', async () => {
  await assert.rejects(runProcess(node, ['-e', "console.error('boom'); process.exit(3)"], ''), /boom/);
});

test('output beyond the cap is refused', async () => {
  await assert.rejects(runProcess(node, ['-e', "process.stdout.write('x'.repeat(5000))"], '', { maxBytes: 1000 }), /too much/);
  await assert.rejects(runProcess(node, ['-e', "process.stderr.write('x'.repeat(5000))"], '', { maxBytes: 1000 }), /too much/);
});

test('stdout and stderr share the cap', async () => {
  await assert.rejects(runProcess(node, ['-e', "process.stdout.write('x'.repeat(600)); process.stderr.write('y'.repeat(600))"], '', { maxBytes: 1000 }), /too much/);
});

test('all the output is read before the answer', async () => {
  assert.equal((await runProcess(node, ['-e', "process.stdout.write('y'.repeat(200000))"], '')).length, 200000);
});

test('a process that exits before reading its input does not raise an unhandled error', async () => {
  const big = 'z'.repeat(8 * 1024 * 1024);
  assert.equal(await runProcess(node, ['-e', "process.stdout.write('done')"], big), 'done');
});

test('a hung process is stopped, with SIGKILL when it ignores SIGTERM', async () => {
  await assert.rejects(runProcess(node, ['-e', 'setInterval(() => {}, 1000)'], '', { timeoutMs: 200, graceMs: 200 }), /did not answer/);
  const t0 = Date.now();
  const stubborn = "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)";
  await assert.rejects(runProcess(node, ['-e', stubborn], '', { timeoutMs: 1000, graceMs: 200 }), /did not answer/);
  assert.ok(Date.now() - t0 < 5000);
});

test('a table of empty rows has no columns and is written, but cells with no columns are refused', () => {
  assert.doesNotThrow(() => one({ cols: 0, rows: [[]] }));
  assert.doesNotThrow(() => one({ cols: 0, rows: [[], []] }));
  assert.throws(() => one({ cols: 0, rows: [['a']] }), /cannot be written/);
  assert.throws(() => one({ cols: 0, rows: [[], ['a']] }), /cannot be written/);
});

// A detached grandchild keeps the pipes open after the child is killed, so `close` alone would never come.
const withGrandchild = `require("child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { stdio: "inherit", detached: true }).unref(); setInterval(() => {}, 1000)`;
const hangGuard = <T>(p: Promise<T>) => Promise.race([p, new Promise<never>((_, no) => setTimeout(() => no(new Error("runProcess is still waiting")), 4000).unref())]);
const timers = () => process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;

test("a timed-out process whose pipes a grandchild keeps open is still rejected, and no timer is left pending", async () => {
  const before = timers();
  await assert.rejects(hangGuard(runProcess(node, ["-e", withGrandchild], "", { timeoutMs: 300, graceMs: 200 })), /did not answer/);
  assert.equal(timers(), before);
});

test("output over the cap with a grandchild holding the pipes is rejected at once, and the long timeout is cleared", async () => {
  const flood = `${withGrandchild.replace("setInterval(() => {}, 1000)", "")} setTimeout(() => process.stdout.write("x".repeat(5000)), 400); setInterval(() => {}, 1000)`;
  const before = timers();
  await assert.rejects(hangGuard(runProcess(node, ["-e", flood], "", { maxBytes: 1000, timeoutMs: 150_000, graceMs: 60_000 })), /too much/);
  assert.equal(timers(), before);
});

test('a NUL in what Excel printed is dropped, so one odd cell does not fail the whole read', () => {
  // The JSON handler cannot escape U+0000 (see CONTROL_ESCAPES), so the reader drops it.
  const answer = '[{"name":"S","row":1,"col":1,"values":[["a\u0000b","c"]]}]';
  assert.throws(() => JSON.parse(answer), SyntaxError);
  assert.deepEqual(gridsFromRead(answer), [{ name: 'S', rows: [['ab', 'c']] }]);
});
