import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';

/**
 * Excel on a Mac, through AppleScript. Used only while Excel has the workbook open (a Mac does not
 * lock an open file, so writing the file then would be lost the next time Excel saves); a closed
 * workbook is written as a file, with no Excel needed. Each script is built here as text, with every
 * value from the page written as an AppleScript literal, and run by `osascript` from stdin.
 *
 * Scripts print one word as Windows' PowerShell scripts do (excel.ts): ok, not-open, read-only,
 * busy, or "error: <message>", or the data asked for.
 */

const BAD_VALUE = 'That value cannot be written to Excel.';

/** A value as an AppleScript string literal. Control characters other than tab and line breaks are dropped. */
export function asString(s: string): string {
  const body = s
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t');
  return `"${body}"`;
}

/** A finite number as an AppleScript literal: `12`, `-0.5`, `1.0E-7` (AppleScript's own way of writing an exponent). */
export function asNumber(n: number): string {
  if (!Number.isFinite(n)) throw new Error('That value cannot be written to Excel.');
  if (Object.is(n, -0)) return '0';
  const plain = String(n);
  if (!/e/i.test(plain)) return plain;
  const [mantissa, exp] = n.toExponential().split('e') as [string, string];
  return `${mantissa.includes('.') ? mantissa : `${mantissa}.0`}E${exp.startsWith('-') ? exp : `+${exp.replace('+', '')}`}`;
}

export function asValue(v: string | number | null): string {
  return v === null ? '""' : typeof v === 'number' ? asNumber(v) : asString(v);
}

/** Column letters of a 1-based column number. */
export function colLetters(n: number): string {
  let s = '';
  for (let x = n; x > 0; x = Math.floor((x - 1) / 26)) s = String.fromCharCode(65 + ((x - 1) % 26)) + s;
  return s;
}

/** A whole number from 1 to Excel's last row or column count, else an error: it goes into the script as text. */
function wholeIndex(n: number): number {
  if (!Number.isInteger(n) || n < 1 || n > 1_048_576) throw new Error(BAD_VALUE);
  return n;
}

/** A single cell such as B4, else an error: it goes into the script as text. */
function cellAddress(cell: string): string {
  if (typeof cell !== 'string' || !/^[A-Z]{1,3}[1-9][0-9]{0,6}$/.test(cell)) throw new Error(BAD_VALUE);
  return cell;
}

/** Rows written per statement, so no single list is too large for AppleScript. */
export const CHUNK_ROWS = 500;

/**
 * Finds the workbook: by its path (Excel gives a POSIX or an old-style colon path), or, for a
 * workbook in a OneDrive folder (whose full name is a web address), by file name when only one
 * matches. Returns missing value when Excel does not have it open.
 */
const EXCEL_HANDLERS = String.raw`
on findBook(p, hfs, nm)
  tell application "Microsoft Excel"
    repeat with b in workbooks
      set fn to full name of b
      if fn is p or fn is hfs then return contents of b
    end repeat
    set named to {}
    repeat with b in workbooks
      set fn to full name of b
      if (fn starts with "http://" or fn starts with "https://") and (name of b is nm) then set end of named to contents of b
    end repeat
    if (count of named) is 1 then return item 1 of named
  end tell
  return missing value
end findBook

on sheetNamed(wb, sn, create)
  tell application "Microsoft Excel"
    repeat with s in worksheets of wb
      if name of s is sn then return contents of s
    end repeat
    if not create then return missing value
    set ws to make new worksheet at end of wb
    set name of ws to sn
    return ws
  end tell
end sheetNamed

`;

/** Plain AppleScript that needs no Excel: text replacement, and values as JSON (tests run these through osascript). */
export const JSON_HANDLERS = String.raw`
on replaceText(t, a, b)
  set AppleScript's text item delimiters to a
  set parts to text items of t
  set AppleScript's text item delimiters to b
  set t to parts as text
  set AppleScript's text item delimiters to ""
  return t
end replaceText

-- A value as JSON: lists, text, numbers (a decimal comma made a point), true/false, null.
on js(v)
  if v is missing value then return "null"
  set c to class of v
  if c is list then
    set out to {}
    repeat with x in v
      set end of out to my js(contents of x)
    end repeat
    set AppleScript's text item delimiters to ","
    set s to "[" & (out as text) & "]"
    set AppleScript's text item delimiters to ""
    return s
  end if
  if c is boolean then
    if v then return "true"
    return "false"
  end if
  if c is integer or c is real then return my replaceText(v as text, ",", ".")
  set t to v as text
  set t to my replaceText(t, "\\", "\\\\")
  set t to my replaceText(t, "\"", "\\\"")
  set t to my replaceText(t, return, "\\r")
  set t to my replaceText(t, linefeed, "\\n")
  set t to my replaceText(t, tab, "\\t")
  return "\"" & t & "\""
end js
`;

/** The script around a body: finds the workbook (`wb`), and turns Excel's errors into answers. */
function wrap(path: string, name: string, body: string): string {
  return `${EXCEL_HANDLERS}${JSON_HANDLERS}
set p to ${asString(path)}
set hfs to (POSIX file p) as text
set nm to ${asString(name)}
try
  with timeout of 120 seconds
    set wb to my findBook(p, hfs, nm)
${body}
  end timeout
on error errMsg number errNum
  -- -1712: Excel did not answer in time (a cell being edited, a dialog open).
  if errNum is -1712 then return "busy"
  return "error: " & errMsg
end try
`;
}

const indent = (lines: string[], n = 4) => lines.map((l) => `${' '.repeat(n)}${l}`).join('\n');

/**
 * Reads sheets of the open workbook: not-open, or JSON of [{ name, row, col, values }], where
 * `values` are the used range's rows and `row`, `col` its top-left cell (1-based).
 */
export function macReadScript(path: string, name: string, sheets: readonly string[]): string {
  return wrap(
    path,
    name,
    indent([
      'if wb is missing value then return "not-open"',
      'set out to {}',
      `repeat with sn in {${sheets.map(asString).join(', ')}}`,
      '  set ws to my sheetNamed(wb, contents of sn, false)',
      '  if ws is not missing value then',
      '    tell application "Microsoft Excel"',
      '      set ur to used range of ws',
      '      set r0 to first row index of ur',
      '      set c0 to first column index of ur',
      '      set v to value of ur',
      '    end tell',
      '    set end of out to "{\\"name\\":" & my js(contents of sn) & ",\\"row\\":" & r0 & ",\\"col\\":" & c0 & ",\\"values\\":" & my js(v) & "}"',
      '  end if',
      'end repeat',
      'set AppleScript\'s text item delimiters to ","',
      'set answer to "[" & (out as text) & "]"',
      'set AppleScript\'s text item delimiters to ""',
      'return answer',
    ]),
  );
}

/** Whether Excel has the workbook open: prints open or not-open. */
export function macIsOpenScript(path: string, name: string): string {
  return wrap(path, name, indent(['if wb is missing value then return "not-open"', 'return "open"']));
}

/** One sheet to write: its cells from A1, as rows. */
export interface MacSheetWrite {
  sheet: string;
  rows: (string | number)[][];
  cols: number;
  /** Make it very hidden. */
  hidden?: boolean;
}

/** The statements that set a block of cells from A1, CHUNK_ROWS rows at a time; every row padded to `cols`. */
function setRows(ws: string, rows: readonly (readonly (string | number)[])[], cols: number): string[] {
  const out: string[] = [];
  if (!rows.length || cols < 1) return out;
  for (let start = 0; start < rows.length; start += CHUNK_ROWS) {
    const part = rows.slice(start, start + CHUNK_ROWS);
    const list = part.map((row) => `{${Array.from({ length: cols }, (_, j) => asValue(row[j] ?? null)).join(', ')}}`).join(', ');
    out.push(`set value of range "A${start + 1}:${colLetters(cols)}${start + part.length}" of ${ws} to {${list}}`);
  }
  return out;
}

export interface MacWriteRequest {
  /** Sheets in the order they are written (hidden ones first, as on Windows). */
  targets: MacSheetWrite[];
  /** The main sheet, which `own` applies to. */
  main: string;
  /** The person's own columns beside the table: only the table's columns are cleared and written; rows are deleted and columns moved first. */
  own?: { oldCols: number; deleteRows: number[] };
  /** Open the workbook in Excel when it is not open, and close it again after saving. */
  openIfClosed?: boolean;
}

/** Writes the sheets into the open workbook and saves it. Prints ok, not-open, read-only, busy or "error: …". */
export function macWriteScript(path: string, name: string, req: MacWriteRequest): string {
  const lines: string[] = [];
  lines.push('set opened to false');
  if (req.openIfClosed) {
    lines.push('if wb is missing value then');
    lines.push('  tell application "Microsoft Excel" to set wb to open workbook workbook file name hfs');
    lines.push('  set opened to true');
    lines.push('end if');
  }
  lines.push('if wb is missing value then return "not-open"');
  lines.push('tell application "Microsoft Excel"');
  lines.push('  if read only of wb then');
  lines.push('    if opened then close wb saving no');
  lines.push('    return "read-only"');
  lines.push('  end if');
  lines.push('end tell');
  for (const t of req.targets) {
    wholeIndex(t.cols);
    const own = t.sheet === req.main ? req.own : undefined;
    lines.push(`set ws to my sheetNamed(wb, ${asString(t.sheet)}, true)`);
    lines.push('tell application "Microsoft Excel"');
    const body: string[] = [];
    if (own) {
      wholeIndex(own.oldCols);
      // Rows of gone markups go whole, highest first; the table widens or narrows at its right edge, so the person's columns move along.
      for (const d of own.deleteRows) body.push(`delete range "${wholeIndex(d)}:${wholeIndex(d)}" of ws shift shift up`);
      if (t.cols > own.oldCols) body.push(`insert into range "${colLetters(own.oldCols + 1)}:${colLetters(t.cols)}" of ws shift shift to right`);
      else if (t.cols < own.oldCols) body.push(`delete range "${colLetters(t.cols + 1)}:${colLetters(own.oldCols)}" of ws shift shift to left`);
      if (t.cols >= 1) body.push(`clear contents of range "A:${colLetters(t.cols)}" of ws`);
    } else body.push('clear contents of used range of ws');
    body.push(...setRows('ws', t.rows, t.cols));
    if (t.hidden) body.push('set visible of ws to sheet very hidden');
    lines.push(indent(body, 2));
    lines.push('end tell');
  }
  lines.push('tell application "Microsoft Excel"');
  lines.push('  save wb');
  lines.push('  if opened then close wb saving no');
  lines.push('end tell');
  lines.push('return "ok"');
  return wrap(path, name, indent(lines));
}

/**
 * Sets single cells of the open workbook and saves it (Quantity Link). A cell holding a formula is
 * left alone: prints "formula: Sheet!B4". Also ok, not-open, read-only, "no-sheet: <name>", busy or "error: …".
 */
export function macSetCellsScript(path: string, name: string, cells: readonly { sheet: string; cell: string; value: string | number | null; hidden?: boolean }[]): string {
  for (const c of cells) cellAddress(c.cell);
  const lines: string[] = ['if wb is missing value then return "not-open"', 'tell application "Microsoft Excel"', '  if read only of wb then return "read-only"', 'end tell'];
  // Every cell is checked before any is written, so a refusal writes nothing.
  const sheets = [...new Set(cells.map((c) => c.sheet))];
  sheets.forEach((s, i) => {
    // This app's own sheet (Quantity Link definitions) is added when missing, and kept very hidden.
    const own = cells.some((c) => c.sheet === s && c.hidden);
    lines.push(`set ws${i} to my sheetNamed(wb, ${asString(s)}, ${own})`);
    lines.push(`if ws${i} is missing value then return ${asString(`no-sheet: ${s}`)}`);
    if (own) lines.push(`tell application "Microsoft Excel" to set visible of ws${i} to sheet very hidden`);
  });
  const ws = (c: { sheet: string }) => `ws${sheets.indexOf(c.sheet)}`;
  lines.push('tell application "Microsoft Excel"');
  for (const c of cells) lines.push(`  if has formula of range "${c.cell}" of ${ws(c)} then return ${asString(`formula: ${c.sheet}!${c.cell}`)}`);
  for (const c of cells) lines.push(`  set value of range "${c.cell}" of ${ws(c)} to ${asValue(c.value)}`);
  lines.push('  save wb');
  lines.push('end tell');
  lines.push('return "ok"');
  return wrap(path, name, indent(lines));
}

/** Runs an AppleScript (given on stdin, never on the command line) and returns what it printed. */
export function runAppleScript(script: string, timeoutMs = 150_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('osascript', ['-'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('Excel did not answer in time.'));
    }, timeoutMs);
    child.stdout.setEncoding('utf8').on('data', (d: string) => (out += d));
    child.stderr.setEncoding('utf8').on('data', (d: string) => (err += d));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out.trim());
      else reject(new Error(err.trim() || 'AppleScript could not run.'));
    });
    child.stdin.end(script, 'utf8');
  });
}

/** Whether Excel is running. Checked first, so a script never starts Excel (or asks where it is) just to look. */
export function excelRunning(): Promise<boolean> {
  return new Promise((resolve) => {
    execFile('pgrep', ['-x', 'Microsoft Excel'], (err) => resolve(!err));
  });
}

/** Whether Excel is installed in the usual place. */
export async function excelInstalled(): Promise<boolean> {
  for (const dir of ['/Applications/Microsoft Excel.app', `${process.env.HOME ?? ''}/Applications/Microsoft Excel.app`]) {
    if (await fs.stat(dir).then((s) => s.isDirectory(), () => false)) return true;
  }
  return false;
}

/** How the desktop app reaches Excel on a Mac; tests pass their own. */
export interface MacExcel {
  running: () => Promise<boolean>;
  installed: () => Promise<boolean>;
  run: (script: string) => Promise<string>;
}

export const macExcel: MacExcel = { running: excelRunning, installed: excelInstalled, run: (s) => runAppleScript(s) };

/** The used ranges a read script printed, as each sheet's rows from A1 (blank cells null). */
export function gridsFromRead(answer: string): { name: string; rows: (string | number | boolean | null)[][] }[] {
  const parsed = JSON.parse(answer) as { name?: unknown; row?: unknown; col?: unknown; values?: unknown }[];
  if (!Array.isArray(parsed)) throw new Error('Excel gave an answer that could not be read.');
  return parsed.map((s) => {
    const row0 = typeof s.row === 'number' && s.row >= 1 ? s.row : 1;
    const col0 = typeof s.col === 'number' && s.col >= 1 ? s.col : 1;
    // A one-cell range is a single value, a one-row range may come as one list.
    const v = s.values;
    const list: unknown[][] = Array.isArray(v) ? (v.length && !Array.isArray(v[0]) ? [v] : (v as unknown[][])) : [[v]];
    const cell = (x: unknown) => (x === '' || x === undefined ? null : typeof x === 'string' || typeof x === 'number' || typeof x === 'boolean' ? x : null);
    const rows: (string | number | boolean | null)[][] = Array.from({ length: row0 - 1 }, () => []);
    for (const r of list) rows.push([...Array.from({ length: col0 - 1 }, () => null), ...(Array.isArray(r) ? r : [r]).map(cell)]);
    // Blank rows at the end of the used range carry nothing.
    while (rows.length && rows[rows.length - 1]!.every((x) => x === null)) rows.pop();
    return { name: String(s.name ?? ''), rows };
  });
}
