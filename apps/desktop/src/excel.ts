import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { saveError, writeAtomic } from './atomic';
import { gridsFromRead, macExcel, macIsOpenScript, macReadScript, macSetCellsScript, macWriteScript, type MacExcel, type MacSheetWrite } from './excelMac';

/**
 * Sync to Excel on this computer. The page sends the Markups table and the .xlsx it builds from it.
 * While the workbook is closed the file is replaced; while it is open in Excel the cells are written
 * into the open workbook and Excel saves it: on Windows through Excel's COM interface (a PowerShell
 * script; the file is locked while open), on a Mac through AppleScript (excelMac.ts; asked only
 * when Excel is running). Without Excel (a Mac or Linux without it) only the file is written: a
 * workbook the person added sheets to is merged by the page (`merge`) and sent back whole.
 * The page sees opaque IDs, never paths.
 */

export type Cell = string | number;
export type Table = Cell[][];

const MAX_ROWS = 100_000;
const MAX_COLS = 256;
const MAX_CELL = 32_767;
/** Most bytes of a workbook the page may send back to be written. */
const MAX_WORKBOOK_BYTES = 100 * 1024 * 1024;
const ID = /^xl-[0-9a-f]{16}$/;

/** The table as the page sent it, or an error: only rows of strings and finite numbers, within Excel's limits. */
export function checkTable(value: unknown): Table {
  if (!Array.isArray(value) || value.length > MAX_ROWS) throw new Error('That table cannot be written to Excel.');
  return value.map((row) => {
    if (!Array.isArray(row) || row.length > MAX_COLS) throw new Error('That table cannot be written to Excel.');
    return row.map((cell) => {
      if (typeof cell === 'number' && Number.isFinite(cell)) return cell;
      if (typeof cell === 'string') return cell.slice(0, MAX_CELL);
      throw new Error('That table cannot be written to Excel.');
    });
  });
}

/** A further sheet of the workbook: the page sends its name and cells beside the main table. */
export interface ExtraSheet {
  name: string;
  table: Table;
}

const MAX_SHEETS = 8;

/** The extra sheets as the page sent them, or an error: a few sheets, each with a name Excel accepts and a valid table. */
export function checkSheets(value: unknown): ExtraSheet[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > MAX_SHEETS) throw new Error('That table cannot be written to Excel.');
  return value.map((s) => {
    const name = (s as { name?: unknown } | null)?.name;
    if (typeof name !== 'string' || !name.trim() || name.length > 31 || /[:\\/?*[\]]/.test(name)) throw new Error('That table cannot be written to Excel.');
    return { name, table: checkTable((s as { table?: unknown }).table) };
  });
}

/**
 * Text Excel would read as a formula (or a DDE call) gets a leading apostrophe, which Excel keeps
 * as "this is text" and does not show. Markup subjects and comments are other people's words.
 */
export function asText(cell: Cell): Cell {
  return typeof cell === 'string' && /^[=+\-@\t\r]/.test(cell) ? `'${cell}` : cell;
}

/**
 * Every text cell marked as text. Typed into Excel, "1/2" becomes a date and "12" a number; a
 * two-way sync would then read its own text back changed, and take that for an edit made in Excel.
 */
export function forceText(cell: Cell): Cell {
  return typeof cell === 'string' && cell !== '' ? `'${cell}` : cell;
}

/**
 * Writes the table into the workbook's sheet through Excel, then saves it. Uses the workbook when it
 * is open in Excel; otherwise, with `openIfClosed`, opens it in a hidden Excel and closes it again,
 * so the person's other sheets are kept. Input is UTF-8 JSON, base64 on stdin. Prints one word:
 * ok, not-open, read-only, busy or changed, or "error: <message>".
 *
 * With a `stamp` (two-way sync) nothing is written when the sheet no longer matches what was read:
 * someone typed in Excel since, so the page reads and merges again rather than write over it.
 */
const GRID_FUNCTIONS = String.raw`
# A sheet's cells from A1 to the end of its used range, as the JSON of its rows. Written out by hand:
# the serializer cannot take the values PowerShell hands back from Excel. An error cell (Excel gives
# its error code, an integer) reads as text.
function Read-Grid($ser, $ws) {
  $u = $ws.UsedRange
  $r = $u.Row + $u.Rows.Count - 1
  $c = $u.Column + $u.Columns.Count - 1
  $v = $ws.Range($ws.Cells(1, 1), $ws.Cells($r, $c)).Value2
  $single = ($r -eq 1 -and $c -eq 1)
  $inv = [Globalization.CultureInfo]::InvariantCulture
  $sb = New-Object Text.StringBuilder
  [void]$sb.Append('[')
  for ($i = 1; $i -le $r; $i++) {
    if ($i -gt 1) { [void]$sb.Append(',') }
    [void]$sb.Append('[')
    for ($j = 1; $j -le $c; $j++) {
      if ($j -gt 1) { [void]$sb.Append(',') }
      if ($single) { $x = $v } else { $x = $v.GetValue($i, $j) }
      if ($null -eq $x) { [void]$sb.Append('null') }
      elseif ($x -is [double]) { [void]$sb.Append($x.ToString('R', $inv)) }
      elseif ($x -is [bool]) { if ($x) { [void]$sb.Append('true') } else { [void]$sb.Append('false') } }
      elseif ($x -is [string]) { [void]$sb.Append($ser.Serialize($x)) }
      else { [void]$sb.Append('"#ERROR"') }
    }
    [void]$sb.Append(']')
  }
  [void]$sb.Append(']')
  return $sb.ToString()
}
# A fingerprint of a sheet's cells: the write is refused when it no longer matches what was read.
function Get-Stamp($json) {
  $sha = [Security.Cryptography.SHA1]::Create()
  return [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($json))).Replace('-', '')
}
`;

/**
 * Reads the workbook's sheet (and the hidden sheet that records what was written) out of the open
 * workbook. Prints not-open, "error: <message>", or base64 of UTF-8 JSON: { stamp, sheets: [{ name, rows }] }.
 */
export const READ_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$book = $null
$result = 'not-open'
${GRID_FUNCTIONS}
try {
  Add-Type -AssemblyName System.Web.Extensions
  $ser = New-Object System.Web.Script.Serialization.JavaScriptSerializer
  $ser.MaxJsonLength = [int]::MaxValue
  $in = $ser.DeserializeObject([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())))
  $xl = $null
  try { $xl = [Runtime.InteropServices.Marshal]::GetActiveObject('Excel.Application') } catch { }
  if ($xl) {
    foreach ($b in $xl.Workbooks) { if ([string]::Equals($b.FullName, $in['path'], [StringComparison]::OrdinalIgnoreCase)) { $book = $b; break } }
    if (-not $book) {
      # A workbook in a OneDrive folder reports a web address as its FullName. Only those are matched by
      # file name, and only when one matches: a local workbook of the same name elsewhere is never touched.
      $named = @($xl.Workbooks | Where-Object { $_.FullName -match '^https?://' -and [string]::Equals($_.Name, $in['name'], [StringComparison]::OrdinalIgnoreCase) })
      if ($named.Count -eq 1) { $book = $named[0] }
    }
  }
  if ($book) {
    $parts = @()
    $stamp = ''
    foreach ($name in @($in['sheets'])) {
      $ws = $null
      foreach ($s in $book.Worksheets) { if ($s.Name -eq $name) { $ws = $s; break } }
      if (-not $ws) { continue }
      $rows = Read-Grid $ser $ws
      if ($name -eq $in['sheet']) { $stamp = Get-Stamp $rows }
      $parts += ('{"name":' + $ser.Serialize([string]$name) + ',"rows":' + $rows + '}')
    }
    $result = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes('{"stamp":"' + $stamp + '","sheets":[' + ($parts -join ',') + ']}'))
  }
} catch {
  $m = $_.Exception.Message
  if ($m -match '0x8001010A|0x80010001') { $result = 'busy' } else { $result = 'error: ' + $m }
}
Write-Output $result
`;

export const LIVE_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
${GRID_FUNCTIONS}
$hidden = $null
$book = $null
$result = 'ok'
# The shades as Excel's colour numbers (blue, green, red bytes): apps/web/src/sheetsync/xlsx.ts SHADE_RGB.
$shades = @{ locked = 0xF2F2F2; lockedHead = 0xD9D9D9; openHead = 0xDAEFE2 }
try {
  # ConvertFrom-Json in Windows PowerShell 5.1 stops at about 2 MB; this serializer can be told otherwise.
  Add-Type -AssemblyName System.Web.Extensions
  $ser = New-Object System.Web.Script.Serialization.JavaScriptSerializer
  $ser.MaxJsonLength = [int]::MaxValue
  $in = $ser.DeserializeObject([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())))
  $xl = $null
  try { $xl = [Runtime.InteropServices.Marshal]::GetActiveObject('Excel.Application') } catch { }
  if ($xl) {
    foreach ($b in $xl.Workbooks) { if ([string]::Equals($b.FullName, $in['path'], [StringComparison]::OrdinalIgnoreCase)) { $book = $b; break } }
    if (-not $book) {
      # A workbook in a OneDrive folder reports a web address as its FullName. Only those are matched by
      # file name, and only when one matches: a local workbook of the same name elsewhere is never touched.
      $named = @($xl.Workbooks | Where-Object { $_.FullName -match '^https?://' -and [string]::Equals($_.Name, $in['name'], [StringComparison]::OrdinalIgnoreCase) })
      if ($named.Count -eq 1) { $book = $named[0] }
    }
  }
  if (-not $book -and $in['openIfClosed']) {
    $hidden = New-Object -ComObject Excel.Application
    $hidden.Visible = $false
    $hidden.DisplayAlerts = $false
    $book = $hidden.Workbooks.Open($in['path'], 0, $false)
  }
  if (-not $book) { $result = 'not-open' }
  elseif ($book.ReadOnly) { $result = 'read-only' }
  else {
    $stale = $false
    if ($in.ContainsKey('stamp') -and $in['stamp']) {
      foreach ($s in $book.Worksheets) { if ($s.Name -eq $in['sheet']) { $stale = ((Get-Stamp (Read-Grid $ser $s)) -ne $in['stamp']); break } }
    }
    # Hidden sheets first (validation on the main sheet points at them), then the main sheet, then any
    # further ones (such as the quantities), each replaced as a whole.
    $targets = @()
    if ($in.ContainsKey('extra')) { foreach ($e in @($in['extra'])) { if ($e['hidden']) { $targets += ,@{ sheet = $e['sheet']; cols = $e['cols']; rows = $e['rows']; hidden = $true } } } }
    $targets += ,@{ sheet = $in['sheet']; cols = $in['cols']; rows = $in['rows']; hideKey = $in['hideKey']; validations = $in['validations']; links = $in['links']; own = $in['own']; shading = $in['shading'] }
    if ($in.ContainsKey('extra')) { foreach ($e in @($in['extra'])) { if (-not $e['hidden']) { $targets += ,@{ sheet = $e['sheet']; cols = $e['cols']; rows = $e['rows'] } } } }
    if ($stale) { $targets = @(); $result = 'changed' }
    foreach ($t in $targets) {
      $ws = $null
      foreach ($s in $book.Worksheets) { if ($s.Name -eq $t['sheet']) { $ws = $s; break } }
      if (-not $ws) { $ws = $book.Worksheets.Add([Type]::Missing, $book.Worksheets.Item($book.Worksheets.Count)); $ws.Name = $t['sheet'] }
      $rows = @($t['rows'])
      $own = $t['own']
      if ($own) {
        # The person's own columns sit to the right of the table and are never written. Rows of gone
        # markups are deleted whole, so their cells go with them, and the table is widened or narrowed
        # at its right edge, so the person's columns move along rather than being written over.
        foreach ($d in @($own['deleteRows'])) { [void]$ws.Rows.Item([int]$d).Delete() }
        $was = [int]$own['oldCols']
        $now = [int]$t['cols']
        if ($now -gt $was) { [void]$ws.Range($ws.Cells(1, $was + 1), $ws.Cells(1, $now)).EntireColumn.Insert() }
        elseif ($now -lt $was) { [void]$ws.Range($ws.Cells(1, $now + 1), $ws.Cells(1, $was)).EntireColumn.Delete() }
      }
      $used = $ws.UsedRange
      $r = [Math]::Max([Math]::Max($rows.Count, $used.Row + $used.Rows.Count - 1), 1)
      $c = [Math]::Max([Math]::Max([int]$t['cols'], $used.Column + $used.Columns.Count - 1), 1)
      if ($own) { $c = [Math]::Max([int]$t['cols'], 1) }
      $grid = New-Object 'object[,]' $r, $c
      for ($i = 0; $i -lt $rows.Count; $i++) {
        $row = @($rows[$i])
        for ($j = 0; $j -lt $row.Count; $j++) { $grid[$i, $j] = $row[$j] }
      }
      $ws.Range($ws.Cells(1, 1), $ws.Cells($r, $c)).Value2 = $grid
      if ($t['hidden']) { $ws.Visible = 2 }
      if ($t['hideKey']) { $ws.Columns.Item(1).Hidden = $true }
      # Dropdowns and date and number checks on the data rows, as a file written while closed has them.
      # Which cells are taken back: green headers for the columns people can type in, grey for the rest.
      # Rows and columns move between writes, so the table's old shading and checks go first.
      $shading = $t['shading']
      if ($shading) {
        $blk = $ws.Range($ws.Cells(1, 1), $ws.Cells($r, $c))
        $blk.Validation.Delete()
        $blk.Interior.ColorIndex = -4142
        foreach ($sh in @($shading)) {
          $ws.Range($ws.Cells([int]$sh['rows'][0], [int]$sh['cols'][0]), $ws.Cells([int]$sh['rows'][1], [int]$sh['cols'][1])).Interior.Color = [int]$shades[[string]$sh['kind']]
        }
      }
      foreach ($v in @($t['validations'])) {
        if (-not $v) { continue }
        $col = [int]$v['col']
        if (-not $shading) { $ws.Columns.Item($col).Validation.Delete() }
        $spans = @()
        if ($v.ContainsKey('rows')) { foreach ($sp in @($v['rows'])) { $spans += ,@([int]$sp[0], [int]$sp[1]) } }
        elseif ($rows.Count -ge 2) { $spans += ,@(2, $rows.Count) }
        foreach ($sp in $spans) {
          $rng = $ws.Range($ws.Cells($sp[0], $col), $ws.Cells($sp[1], $col))
          if ($v['type'] -eq 'list') { [void]$rng.Validation.Add(3, 1, 1, $v['formula']) }
          elseif ($v['type'] -eq 'date') { $rng.NumberFormat = 'yyyy-mm-dd'; [void]$rng.Validation.Add(4, 1, 7, '1') }
          elseif ($v['type'] -eq 'number') { [void]$rng.Validation.Add(2, 1, 1, '-1E+300', '1E+300') }
          elseif ($v['type'] -eq 'refuse') {
            # A custom check that is never met: Excel refuses what is typed and says why.
            $x = $rng.Validation
            [void]$x.Add(7, 1, 1, '=FALSE')
            $x.ErrorTitle = 'Not changed here'
            $x.ErrorMessage = [string]$v['message']
          }
          elseif ($v['type'] -eq 'prompt') {
            $x = $rng.Validation
            [void]$x.Add(0)
            $x.InputTitle = [string]$v['title']
            $x.InputMessage = [string]$v['message']
            $x.ShowInput = $true
          }
        }
      }
      if ($own) {
        $used = $ws.UsedRange
        $lastCol = $used.Column + $used.Columns.Count - 1
        # New markups' rows take the formulas of the person's columns from the row above them.
        $kept = [int]$own['keptRows'] + 1
        if ($kept -ge 2 -and $rows.Count -gt $kept) {
          for ($j = $now + 1; $j -le $lastCol; $j++) {
            if ($ws.Cells($kept, $j).HasFormula) { [void]$ws.Range($ws.Cells($kept, $j), $ws.Cells($rows.Count, $j)).FillDown() }
          }
        }
        # The filter takes in the person's columns and the new rows, so sorting in Excel moves whole rows.
        # Left alone while a filter is on: turning it off would show rows the person hid.
        if ($ws.AutoFilterMode -and -not $ws.FilterMode) {
          $f = $ws.AutoFilter.Range
          if ($f.Columns.Count -lt $lastCol -or $f.Rows.Count -lt $rows.Count) {
            $ws.AutoFilterMode = $false
            [void]$ws.Range($ws.Cells(1, 1), $ws.Cells([Math]::Max($rows.Count, 2), $lastCol)).AutoFilter()
          }
        }
      }
      # Each item number links to its markup. Rows move between writes, so the table's old links go first.
      if ($t['links']) {
        $ws.Range($ws.Cells(1, 1), $ws.Cells($r, $c)).Hyperlinks.Delete()
        $col = [int]$t['links']['col']
        $urls = @($t['links']['urls'])
        for ($i = 0; $i -lt $urls.Count; $i++) {
          if ($urls[$i]) { [void]$ws.Hyperlinks.Add($ws.Cells($i + 2, $col), [string]$urls[$i]) }
        }
      }
    }
    if (-not $stale) { $book.Save() }
  }
} catch {
  $m = $_.Exception.Message
  if ($m -match '0x8001010A|0x80010001') { $result = 'busy' } else { $result = 'error: ' + $m }
} finally {
  if ($hidden) {
    if ($book) { try { $book.Close($false) } catch { } }
    $hidden.Quit()
    [void][Runtime.InteropServices.Marshal]::ReleaseComObject($hidden)
  }
}
Write-Output $result
`;

/**
 * Runs a PowerShell script with `input` (base64 of its UTF-8) on stdin and returns what it printed.
 * The script goes on the command line encoded; the table never does.
 */
export function runPowerShell(script: string, input: string, timeoutMs = 30_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], { windowsHide: true });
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
      else reject(new Error(err.trim() || 'PowerShell could not run.'));
    });
    child.stdin.end(Buffer.from(input, 'utf8').toString('base64'));
  });
}

const LOCKED = new Set(['EBUSY', 'EPERM', 'EACCES']);

/** Larger than the workbook.xml of any real workbook (one line per sheet). */
const MAX_WORKBOOK_XML = 16 * 1024 * 1024;

/**
 * The sheet names in an .xlsx (from xl/workbook.xml), or null when the bytes are not a zip this can
 * read. Enough to tell a workbook the app wrote from one the person has added sheets to.
 */
export function sheetNames(zip: Uint8Array): string[] | null {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 0xffff); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return null;
  const count = view.getUint16(eocd + 10, true);
  let p = view.getUint32(eocd + 16, true);
  for (let n = 0; n < count && p + 46 <= zip.length; n++) {
    if (view.getUint32(p, true) !== 0x02014b50) return null;
    const method = view.getUint16(p + 10, true);
    const size = view.getUint32(p + 20, true);
    const nameLen = view.getUint16(p + 28, true);
    const name = Buffer.from(zip.subarray(p + 46, p + 46 + nameLen)).toString('utf8');
    if (name === 'xl/workbook.xml') {
      const local = view.getUint32(p + 42, true);
      if (local + 30 > zip.length) return null;
      const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
      const raw = zip.subarray(start, start + size);
      let xml = '';
      try {
        if (method === 0 && raw.length <= MAX_WORKBOOK_XML) xml = Buffer.from(raw).toString('utf8');
        // workbook.xml is a few kilobytes: a far larger one is not inflated (the bytes may come from the page).
        else if (method === 8) xml = inflateRawSync(raw, { maxOutputLength: MAX_WORKBOOK_XML }).toString('utf8');
      } catch {
        return null;
      }
      if (!xml) return null;
      const unescape = (t: string) => t.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
      return [...xml.matchAll(/<(?:\w+:)?sheet\b[^<>]*?\bname="([^"]*)"/g)].map((m) => unescape(m[1]!));
    }
    p += 46 + nameLen + view.getUint16(p + 30, true) + view.getUint16(p + 32, true);
  }
  return null;
}

export interface WorkbookDeps {
  read: (filePath: string) => Promise<Uint8Array>;
  write: (filePath: string, data: Uint8Array) => Promise<void>;
  run: (script: string, input: string) => Promise<string>;
  /** Whether another program (Excel) holds the file open for writing. */
  locked?: (filePath: string) => Promise<boolean>;
  /** Which system's Excel to reach (tests set it); Windows when left out. */
  platform?: NodeJS.Platform;
  /** Excel on a Mac. */
  mac?: MacExcel;
}

/** Excel holds a workbook it has open so nobody else can write it: opening it for writing fails. */
async function isLocked(filePath: string): Promise<boolean> {
  try {
    await (await fs.open(filePath, 'r+')).close();
    return false;
  } catch (err) {
    return LOCKED.has((err as NodeJS.ErrnoException).code ?? '');
  }
}

const defaultDeps: WorkbookDeps = { read: (p) => fs.readFile(p), write: (p, d) => writeAtomic(p, d), run: (s, i) => runPowerShell(s, i, 60_000), locked: isLocked, platform: process.platform, mac: macExcel };

/** A fingerprint of a sheet's cells as a Mac read gives them: a write is refused when it no longer matches. */
export function stampOf(rows: unknown): string {
  return createHash('sha1').update(JSON.stringify(rows)).digest('hex').toUpperCase();
}

/** Runs a script against Excel on a Mac, turning a refused Automation permission into what to do about it. */
async function askMac(mac: MacExcel, script: string): Promise<string> {
  const answer = await mac.run(script);
  if (answer === 'not-permitted') throw new Error('macOS does not let redcolumn control Microsoft Excel. Open System Settings, then Privacy & Security, then Automation, turn on Microsoft Excel under redcolumn, and try again.');
  return answer;
}

/** The sheets of a Mac read, or null when Excel does not have the workbook open. Throws on Excel's errors. */
async function macRead(mac: MacExcel, filePath: string, sheets: readonly string[]): Promise<{ name: string; rows: (string | number | boolean | null)[][] }[] | null> {
  const name = path.basename(filePath);
  if (!(await mac.running())) return null;
  const answer = await askMac(mac, macReadScript(filePath, name, sheets));
  if (answer === 'not-open') return null;
  if (answer === 'busy') throw new Error(`Excel is busy (a cell in ${name} may be being edited). It is tried again shortly.`);
  if (!answer.startsWith('[')) throw new Error(`Excel could not read ${name}${answer.startsWith('error: ') ? `: ${answer.slice(7)}` : '.'}`);
  return gridsFromRead(answer);
}

/** What a column of the sheet accepts: set on the open workbook, as a file written while closed has it. */
export interface LiveValidation {
  /** 1-based column. */
  col: number;
  /** `refuse` takes nothing typed; `prompt` shows its message when a cell is selected. */
  type: 'list' | 'date' | 'number' | 'refuse' | 'prompt';
  /** For a list: the range holding its values, `='_redcolumn'!$N$4:$N$7`. */
  formula?: string;
  /** Runs of sheet rows (1-based, inclusive). Every row under the header when left out. */
  rows?: [number, number][];
  /** What `refuse` says, or what `prompt` shows. */
  message?: string;
  /** `prompt`'s title. */
  title?: string;
}

/** A shaded block of the main sheet (1-based, inclusive). */
export interface LiveShade {
  kind: 'locked' | 'lockedHead' | 'openHead';
  rows: [number, number];
  cols: [number, number];
}

/** Two-way sync's extras for a write into the open workbook. */
export interface LiveOptions {
  /** The fingerprint the read gave. The write is refused (`changed`) when the sheet no longer matches it. */
  stamp?: string;
  /** Hide the first column (the row keys). */
  hideKey?: boolean;
  /** Write every text cell as text, never as the number or date Excel would read it as. */
  text?: boolean;
  validations?: LiveValidation[];
  /** Shaded blocks; with them, the table's old shading and checks are cleared first. */
  shading?: LiveShade[];
  /** Extra sheets to make very hidden. */
  hidden?: string[];
  /** A column whose cells link to their markups (1-based), and each data row's address ('' for none). */
  links?: { col: number; urls: string[] };
  /** The sheet has columns of the person's own: see `own` in apps/web/src/desktop/host.ts. Written through Excel, never by replacing the file. */
  own?: { oldCols: number; deleteRows: number[]; keptRows: number };
  /** The page merged the sheets into the file it read (after a `merge` answer): the file is replaced when it keeps every sheet. */
  merged?: boolean;
}

/** The options as the page sent them, or an error. A list's formula is a plain range on one of the workbook's own sheets, nothing else. */
export function checkLive(value: unknown): LiveOptions {
  if (value === undefined || value === null) return {};
  const bad = () => new Error('That table cannot be written to Excel.');
  if (typeof value !== 'object') throw bad();
  const v = value as { stamp?: unknown; hideKey?: unknown; text?: unknown; merged?: unknown; validations?: unknown; hidden?: unknown; links?: unknown; own?: unknown; shading?: unknown };
  const EXCEL_ROWS = 1_048_576;
  const span = (x: unknown, max: number): [number, number] => {
    if (!Array.isArray(x) || x.length !== 2 || !x.every((n) => typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= max) || x[1] < x[0]) throw bad();
    return [x[0], x[1]];
  };
  const words = (x: unknown, max: number): string => {
    if (typeof x !== 'string' || x.length > max) throw bad();
    return x;
  };
  const out: LiveOptions = {};
  if (v.stamp !== undefined) {
    if (typeof v.stamp !== 'string' || !/^[0-9A-F]{0,40}$/.test(v.stamp)) throw bad();
    out.stamp = v.stamp;
  }
  if (v.hideKey === true) out.hideKey = true;
  if (v.text === true) out.text = true;
  if (v.merged === true) out.merged = true;
  if (v.validations !== undefined) {
    if (!Array.isArray(v.validations) || v.validations.length > MAX_COLS) throw bad();
    out.validations = v.validations.map((x): LiveValidation => {
      const { col, type, formula, rows, message, title } = (x ?? {}) as { col?: unknown; type?: unknown; formula?: unknown; rows?: unknown; message?: unknown; title?: unknown };
      if (typeof col !== 'number' || !Number.isInteger(col) || col < 1 || col > MAX_COLS) throw bad();
      // Excel takes 255 characters of a message and 32 of a title.
      if (rows !== undefined && (!Array.isArray(rows) || rows.length > MAX_ROWS)) throw bad();
      const where = Array.isArray(rows) ? { rows: rows.map((r: unknown) => span(r, EXCEL_ROWS)) } : {};
      if (type === 'date' || type === 'number') return { col, type, ...where };
      if (type === 'refuse') return { col, type, ...where, message: words(message, 255) };
      if (type === 'prompt') return { col, type, ...where, message: words(message, 255), title: words(title, 32) };
      if (type !== 'list' || typeof formula !== 'string' || !/^='[^'!\[\]:\\/?*]{1,31}'!\$[A-Z]{1,3}\$\d{1,7}:\$[A-Z]{1,3}\$\d{1,7}$/.test(formula)) throw bad();
      return { col, type, formula, ...where };
    });
  }
  if (v.hidden !== undefined) {
    if (!Array.isArray(v.hidden) || v.hidden.length > MAX_SHEETS || v.hidden.some((n) => typeof n !== 'string')) throw bad();
    out.hidden = v.hidden as string[];
  }
  if (v.links !== undefined) {
    // Only a web page or this app's own link scheme: never a file, a share or a script.
    const { col, urls } = (v.links ?? {}) as { col?: unknown; urls?: unknown };
    if (typeof col !== 'number' || !Number.isInteger(col) || col < 1 || col > MAX_COLS) throw bad();
    if (!Array.isArray(urls) || urls.length > MAX_ROWS || urls.some((u) => typeof u !== 'string' || (u !== '' && !LINK_URL.test(u)))) throw bad();
    out.links = { col, urls: urls as string[] };
  }
  if (v.shading !== undefined) {
    if (!Array.isArray(v.shading) || v.shading.length > MAX_ROWS) throw bad();
    out.shading = v.shading.map((x): LiveShade => {
      const { kind, rows, cols } = (x ?? {}) as { kind?: unknown; rows?: unknown; cols?: unknown };
      if (kind !== 'locked' && kind !== 'lockedHead' && kind !== 'openHead') throw bad();
      return { kind, rows: span(rows, EXCEL_ROWS), cols: span(cols, MAX_COLS) };
    });
  }
  if (v.own !== undefined) {
    const { oldCols, deleteRows, keptRows } = (v.own ?? {}) as { oldCols?: unknown; deleteRows?: unknown; keptRows?: unknown };
    const whole = (n: unknown, max: number): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= max;
    if (!whole(oldCols, MAX_COLS) || oldCols < 1 || !whole(keptRows, MAX_ROWS)) throw bad();
    // Rows of the sheet, below the header, highest first, so deleting one does not move the next.
    if (!Array.isArray(deleteRows) || deleteRows.length > MAX_ROWS || deleteRows.some((r, i) => !whole(r, 1_048_576) || r < 2 || (i > 0 && r >= deleteRows[i - 1]))) throw bad();
    out.own = { oldCols, deleteRows: deleteRows as number[], keptRows };
  }
  return out;
}

/** What Excel has now: nothing yet, the saved file, or the cells of the workbook open in Excel (with edits not saved yet). */
export type WorkbookRead = { kind: 'none' } | { kind: 'file'; bytes: Uint8Array } | { kind: 'live'; stamp: string; sheets: { name: string; rows: (string | number | boolean | null)[][] }[] };

/**
 * Reads the workbook for a two-way sync. While Excel has it open, the cells come from Excel itself,
 * so what is typed there is seen before it is saved; otherwise the file is read.
 */
export async function readWorkbookNow(filePath: string, sheets: readonly string[], deps: WorkbookDeps = defaultDeps): Promise<WorkbookRead> {
  const name = path.basename(filePath);
  let bytes: Uint8Array | null = null;
  let unread: unknown = null;
  try {
    bytes = await deps.read(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'none' };
    // Windows locks an open workbook: Excel is asked below.
    unread = err;
  }
  const platform = deps.platform ?? 'win32';
  if (platform !== 'win32') {
    // A Mac does not lock an open workbook: Excel is asked first, when it is running.
    const grids = platform === 'darwin' ? await macRead(deps.mac ?? macExcel, filePath, sheets) : null;
    if (grids) return { kind: 'live', stamp: stampOf(grids.find((g) => g.name === (sheets[0] ?? 'Markups'))?.rows ?? []), sheets: grids };
    if (bytes) return { kind: 'file', bytes };
    // There, but unreadable: saying there is no workbook yet would have it written anew.
    throw new Error(`${name} could not be read${unread instanceof Error ? `: ${unread.message}` : '.'}`);
  }
  if (bytes && !(await (deps.locked ?? isLocked)(filePath))) return { kind: 'file', bytes };
  const answer = await deps.run(READ_SCRIPT, JSON.stringify({ path: filePath, name, sheet: sheets[0] ?? 'Markups', sheets }));
  if (answer === 'not-open') {
    if (bytes) return { kind: 'file', bytes };
    throw new Error(`${name} is open in another program, so it cannot be read. Close it there.`);
  }
  if (answer === 'busy') throw new Error(`Excel is busy (a cell in ${name} may be being edited). It is tried again shortly.`);
  if (answer.startsWith('error: ') || !answer) throw new Error(`Excel could not read ${name}${answer ? `: ${answer.slice(7)}` : '.'}`);
  const parsed = JSON.parse(Buffer.from(answer, 'base64').toString('utf8')) as { stamp?: unknown; sheets?: unknown };
  const list = Array.isArray(parsed.sheets) ? parsed.sheets : [];
  return {
    kind: 'live',
    stamp: typeof parsed.stamp === 'string' ? parsed.stamp : '',
    sheets: list.map((s: { name?: unknown; rows?: unknown }) => ({
      name: String(s.name ?? ''),
      rows: (Array.isArray(s.rows) ? s.rows : []).map((row: unknown) => (Array.isArray(row) ? row.map((c) => (typeof c === 'string' || typeof c === 'number' || typeof c === 'boolean' ? c : null)) : [])),
    })),
  };
}

/**
 * Keeps the workbook's sheet up to date without losing anything else in the file. A new workbook,
 * or one holding only that sheet, is replaced while closed; while Excel has it open (and so locked)
 * the cells are written into it. A workbook the person has added sheets to is always updated
 * through Excel, opened hidden when it is closed, so their sheets are kept.
 */
export async function writeWorkbook(filePath: string, xlsx: Uint8Array, table: Table, sheet = 'Markups', deps: WorkbookDeps = defaultDeps, extra: readonly ExtraSheet[] = [], live: LiveOptions = {}): Promise<'file' | 'live' | 'changed' | 'merge'> {
  if (xlsx.length > MAX_WORKBOOK_BYTES) throw new Error('That table cannot be written to Excel.');
  const platform = deps.platform ?? 'win32';
  if (platform !== 'win32') return writeWithoutCom(filePath, xlsx, table, sheet, deps, extra, live, platform);
  const name = path.basename(filePath);
  let existing: Uint8Array | null | undefined;
  try {
    existing = await deps.read(filePath);
  } catch (err) {
    // Missing: a new workbook. Unreadable (locked even for reading): let Excel sort it out.
    existing = (err as NodeJS.ErrnoException).code === 'ENOENT' ? null : undefined;
  }
  const names = existing ? sheetNames(existing) : null;
  // Ours: new, or holding only the sheets this app writes (the main one and any extras).
  const mine = new Set([sheet, ...extra.map((e) => e.name)]);
  // A sheet with the person's own columns is always written through Excel, so their formulas stay.
  const ours = !live.own && (existing === null || (names !== null && names.length > 0 && names.every((n) => mine.has(n)) && names.includes(sheet)));
  if (ours) {
    try {
      await deps.write(filePath, xlsx);
      return 'file';
    } catch (err) {
      if (!LOCKED.has((err as NodeJS.ErrnoException).code ?? '')) throw new Error(`${name} could not be saved${err instanceof Error ? `: ${err.message}` : '.'}`);
    }
  }
  const cols = table.reduce((n, row) => Math.max(n, row.length), 0);
  const sized = (t: Table) => t.reduce((n, row) => Math.max(n, row.length), 0);
  const input = JSON.stringify({
    path: filePath,
    name,
    sheet,
    cols,
    openIfClosed: !ours,
    rows: table.map((row) => row.map(live.text ? forceText : asText)),
    ...(extra.length ? { extra: extra.map((e) => ({ sheet: e.name, cols: sized(e.table), rows: e.table.map((row) => row.map(live.text && live.hidden?.includes(e.name) ? forceText : asText)), ...(live.hidden?.includes(e.name) ? { hidden: true } : {}) })) } : {}),
    ...(live.stamp ? { stamp: live.stamp } : {}),
    ...(live.hideKey ? { hideKey: true } : {}),
    ...(live.validations?.length ? { validations: live.validations } : {}),
    ...(live.shading ? { shading: live.shading } : {}),
    ...(live.links ? { links: live.links } : {}),
    ...(live.own ? { own: live.own } : {}),
  });
  const answer = await deps.run(LIVE_SCRIPT, input);
  if (answer === 'ok') return 'live';
  if (answer === 'changed') return 'changed';
  if (answer === 'busy') throw new Error(`Excel is busy (a cell in ${name} may be being edited). It is tried again shortly.`);
  if (answer === 'read-only') throw new Error(`${name} is read-only, or open in another program, so it cannot be updated. Close it there.`);
  if (answer === 'not-open') throw new Error(`${name} is open in another program, so it cannot be updated. Close it there.`);
  throw new Error(`Excel could not update ${name}${answer.startsWith('error: ') ? `: ${answer.slice(7)}` : '.'}`);
}

/** Whether `next` keeps every sheet of `existing` (Excel ignores case in sheet names). */
function keepsSheets(existing: Uint8Array, next: Uint8Array): boolean {
  const had = sheetNames(existing);
  const has = sheetNames(next);
  if (!had || !has) return false;
  const now = new Set(has.map((n) => n.toLowerCase()));
  return had.every((n) => now.has(n.toLowerCase()));
}

/**
 * Sync to Excel on a Mac or Linux. While Excel (Mac) has the workbook open, the cells go into it
 * through AppleScript. Otherwise the file is written: replaced when it holds only this app's sheets,
 * or when the page sent it already merged (`live.merged`) and it keeps every sheet the file has.
 * Anything else answers `merge`: the page reads the file, merges the sheets in and sends it again.
 * A sheet with the person's own columns needs Excel to move them along; Excel opens it when installed.
 */
async function writeWithoutCom(filePath: string, xlsx: Uint8Array, table: Table, sheet: string, deps: WorkbookDeps, extra: readonly ExtraSheet[], live: LiveOptions, platform: NodeJS.Platform): Promise<'file' | 'live' | 'changed' | 'merge'> {
  const name = path.basename(filePath);
  const mac = platform === 'darwin' ? (deps.mac ?? macExcel) : null;
  const sized = (t: Table) => t.reduce((n, row) => Math.max(n, row.length), 0);
  const hidden = (n: string) => !!live.hidden?.includes(n);
  // As on Windows: hidden sheets first (the main sheet's dropdowns point at them), then the main sheet, then the rest.
  const targets: MacSheetWrite[] = [
    ...extra.filter((e) => hidden(e.name)).map((e) => ({ sheet: e.name, cols: sized(e.table), rows: e.table.map((row) => row.map(live.text ? forceText : asText)), hidden: true })),
    { sheet, cols: sized(table), rows: table.map((row) => row.map(live.text ? forceText : asText)) },
    ...extra.filter((e) => !hidden(e.name)).map((e) => ({ sheet: e.name, cols: sized(e.table), rows: e.table.map((row) => row.map(asText)) })),
  ];
  const request = { targets, main: sheet, ...(live.own ? { own: { oldCols: live.own.oldCols, deleteRows: live.own.deleteRows } } : {}) };
  const answered = (answer: string): boolean => {
    if (answer === 'ok') return true;
    if (answer === 'not-open') return false;
    if (answer === 'busy') throw new Error(`Excel is busy (a cell in ${name} may be being edited). It is tried again shortly.`);
    if (answer === 'read-only') throw new Error(`${name} is read-only, so it cannot be updated.`);
    throw new Error(`Excel could not update ${name}${answer.startsWith('error: ') ? `: ${answer.slice(7)}` : '.'}`);
  };
  if (mac && (await mac.running())) {
    if (live.stamp) {
      // Someone typed in Excel since the read: nothing is written, and the page reads again.
      const grids = await macRead(mac, filePath, [sheet]);
      if (grids && stampOf(grids[0]?.rows ?? []) !== live.stamp) return 'changed';
    }
    if (answered(await askMac(mac, macWriteScript(filePath, name, request)))) return 'live';
  }
  let existing: Uint8Array | null;
  try {
    existing = await deps.read(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error(`${name} could not be read${err instanceof Error ? `: ${err.message}` : '.'}`);
    existing = null;
  }
  if (live.own) {
    if (mac && (await mac.installed()) && answered(await askMac(mac, macWriteScript(filePath, name, { ...request, openIfClosed: true })))) return 'live';
    throw new Error(`${name} has columns of your own beside the table, and only Excel can move them along with it. Open ${name} in Excel, then sync again.`);
  }
  const names = existing ? sheetNames(existing) : null;
  const mine = new Set([sheet, ...extra.map((e) => e.name)]);
  const ours = existing === null || (names !== null && names.length > 0 && names.every((n) => mine.has(n)) && names.includes(sheet)) || (live.merged === true && keepsSheets(existing, xlsx));
  if (!ours) return 'merge';
  try {
    await deps.write(filePath, xlsx);
    return 'file';
  } catch (err) {
    throw new Error(`${name} could not be saved${err instanceof Error ? `: ${err.message}` : '.'}`);
  }
}

// Quantity Link: single cells of a workbook the person made.

/** One cell to set: a sheet of the workbook and an A1 address. */
export interface CellWrite {
  sheet: string;
  cell: string;
  value: number | string | null;
  /** On a sheet of this app's own (`_redcolumn…`, the Quantity Link definitions): made very hidden, and added when missing. */
  hidden?: boolean;
}

const MAX_CELL_WRITES = 5_000;
/** Most text, in characters, one request may put into cells: it all goes into one script. */
const MAX_CELL_TEXT = 4 * 1024 * 1024;

/** Whether an A1 address (already letters then digits) lies on Excel's grid. */
function onGrid(cell: string): boolean {
  const [, letters, row] = /^([A-Z]+)(\d+)$/.exec(cell)!;
  const col = [...letters!].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0);
  return col <= EXCEL_COLS && Number(row) <= EXCEL_ROWS;
}

/** The cells as the page sent them, or an error: plain addresses on sheets Excel can name, and plain values. */
export function checkCells(value: unknown): CellWrite[] {
  const bad = () => new Error('Those cells cannot be written to Excel.');
  if (!Array.isArray(value) || value.length > MAX_CELL_WRITES) throw bad();
  let text = 0;
  return value.map((c) => {
    const { sheet, cell, value: v, hidden } = (c ?? {}) as { sheet?: unknown; cell?: unknown; value?: unknown; hidden?: unknown };
    if (typeof sheet !== 'string' || !SHEET_NAME.test(sheet) || !sheet.trim()) throw bad();
    if (typeof cell !== 'string' || !/^[A-Z]{1,3}[1-9]\d{0,6}$/.test(cell) || !onGrid(cell)) throw bad();
    if (!(v === null || (typeof v === 'number' && Number.isFinite(v)) || (typeof v === 'string' && v.length <= MAX_CELL))) throw bad();
    if (typeof v === 'string' && (text += v.length) > MAX_CELL_TEXT) throw bad();
    // Only this app's own sheets are ever added or hidden.
    if (hidden !== undefined && (hidden !== true || !sheet.startsWith('_redcolumn'))) throw bad();
    return { sheet, cell, value: typeof v === 'string' ? (asText(v) as string) : v, ...(hidden ? { hidden: true } : {}) };
  });
}

/**
 * Sets cells of the open workbook and saves it. Every cell is checked first: when one holds a
 * formula nothing is written, and it prints "formula: Sheet!B4". Also ok, not-open, read-only,
 * "no-sheet: <name>", busy or "error: <message>".
 */
export const SET_CELLS_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$book = $null
$result = 'not-open'
try {
  Add-Type -AssemblyName System.Web.Extensions
  $ser = New-Object System.Web.Script.Serialization.JavaScriptSerializer
  $in = $ser.DeserializeObject([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())))
  $xl = $null
  try { $xl = [Runtime.InteropServices.Marshal]::GetActiveObject('Excel.Application') } catch { }
  if ($xl) {
    foreach ($b in $xl.Workbooks) { if ([string]::Equals($b.FullName, $in['path'], [StringComparison]::OrdinalIgnoreCase)) { $book = $b; break } }
    if (-not $book) {
      $named = @($xl.Workbooks | Where-Object { $_.FullName -match '^https?://' -and [string]::Equals($_.Name, $in['name'], [StringComparison]::OrdinalIgnoreCase) })
      if ($named.Count -eq 1) { $book = $named[0] }
    }
  }
  if ($book) {
    if ($book.ReadOnly) { $result = 'read-only' }
    else {
      $result = 'ok'
      $ranges = @()
      foreach ($c in @($in['cells'])) {
        $ws = $null
        foreach ($s in $book.Worksheets) { if ($s.Name -eq $c['sheet']) { $ws = $s; break } }
        # This app's own very hidden sheet (Quantity Link definitions) is added when missing.
        if (-not $ws -and $c.ContainsKey('hidden') -and $c['hidden']) { $ws = $book.Worksheets.Add([Type]::Missing, $book.Worksheets.Item($book.Worksheets.Count)); $ws.Name = $c['sheet'] }
        if (-not $ws) { $result = 'no-sheet: ' + $c['sheet']; break }
        if ($c.ContainsKey('hidden') -and $c['hidden']) { $ws.Visible = 2 }
        $rng = $ws.Range($c['cell'])
        if ($rng.HasFormula) { $result = 'formula: ' + $c['sheet'] + '!' + $c['cell']; break }
        $ranges += ,@($rng, $c['value'])
      }
      if ($result -eq 'ok') {
        foreach ($r in $ranges) { $r[0].Value2 = $r[1] }
        $book.Save()
      }
    }
  }
} catch {
  $m = $_.Exception.Message
  if ($m -match '0x8001010A|0x80010001') { $result = 'busy' } else { $result = 'error: ' + $m }
}
Write-Output $result
`;

/**
 * Quantity Link: writes the cells into the workbook while Excel has it open (`live`). When it is
 * not open nothing is written (`closed`): the page then writes the cells into the file itself and
 * sends it back through `replaceWorkbook`.
 */
export async function setCellsNow(filePath: string, cells: readonly CellWrite[], deps: WorkbookDeps = defaultDeps): Promise<'live' | 'closed'> {
  const name = path.basename(filePath);
  const platform = deps.platform ?? 'win32';
  let answer: string;
  if (platform === 'win32') {
    if (!(await (deps.locked ?? isLocked)(filePath))) return 'closed';
    answer = await deps.run(SET_CELLS_SCRIPT, JSON.stringify({ path: filePath, name, cells }));
  } else if (platform === 'darwin') {
    const mac = deps.mac ?? macExcel;
    if (!(await mac.running())) return 'closed';
    answer = await askMac(mac, macSetCellsScript(filePath, name, cells));
  } else return 'closed';
  if (answer === 'ok') return 'live';
  if (answer === 'not-open') return 'closed';
  if (answer === 'busy') throw new Error(`Excel is busy (a cell in ${name} may be being edited). Try again in a moment.`);
  if (answer === 'read-only') throw new Error(`${name} is read-only, so it cannot be updated.`);
  if (answer.startsWith('formula: ')) throw new Error(`${answer.slice(9)} holds a formula, so nothing was written. Link a cell without one.`);
  if (answer.startsWith('no-sheet: ')) throw new Error(`${name} has no sheet named “${answer.slice(10)}”.`);
  throw new Error(`Excel could not update ${name}${answer.startsWith('error: ') ? `: ${answer.slice(7)}` : '.'}`);
}

/** A file's SHA-256 as hex: the page sends the one of the bytes it read, so a file changed since is never written over. */
export function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Replaces the workbook with the bytes the page made from it. `changed`: the file is no longer the
 * one the page read (`base`, its SHA-256). `open`: Excel has it open now, so the cells go there
 * instead. The new bytes must be a workbook that keeps every sheet the file has.
 */
export async function replaceWorkbook(filePath: string, next: Uint8Array, base: string, deps: WorkbookDeps = defaultDeps): Promise<'file' | 'changed' | 'open'> {
  const name = path.basename(filePath);
  if (next.length > MAX_WORKBOOK_BYTES) throw new Error(`${name} could not be updated: the new copy is too large.`);
  // Excel is asked first: that can take seconds, and the hash must be checked right before the write,
  // or a save made in the meantime would be lost.
  const platform = deps.platform ?? 'win32';
  if (platform === 'win32' && (await (deps.locked ?? isLocked)(filePath))) return 'open';
  if (platform === 'darwin') {
    const mac = deps.mac ?? macExcel;
    if (await mac.running()) {
      // Written only on a plain "not open": after "busy" or an error Excel may well hold the workbook.
      const answer = await askMac(mac, macIsOpenScript(filePath, name));
      if (answer === 'open') return 'open';
      if (answer === 'busy') throw new Error(`Excel is busy (a cell in ${name} may be being edited). Try again in a moment.`);
      if (answer !== 'not-open') throw new Error(`Excel could not update ${name}${answer.startsWith('error: ') ? `: ${answer.slice(7)}` : '.'}`);
    }
  }
  let current: Uint8Array;
  try {
    current = await deps.read(filePath);
  } catch {
    throw new Error(`${name} is no longer where it was. Choose it again.`);
  }
  if (sha256(current) !== base) return 'changed';
  if (!keepsSheets(current, next)) throw new Error(`${name} could not be updated: the new copy is missing some of its sheets.`);
  try {
    await deps.write(filePath, next);
  } catch (err) {
    // Only Windows refuses a write because Excel holds the file: elsewhere it is a permission problem.
    if (platform === 'win32' && LOCKED.has((err as NodeJS.ErrnoException).code ?? '')) return 'open';
    throw new Error(`${name} could not be saved${err instanceof Error ? `: ${err.message}` : '.'}`);
  }
  return 'file';
}

// A comment register in the client's own file.

/** Where a register's rows go in the client's file and what is written with them (apps/web/src/sheetsync/clientFile.ts). Rows and columns count from 1. */
export interface FillRequest {
  sheet: string;
  headerRow: number;
  firstRow: number;
  count: number;
  columns: { col: number; cells: Cell[] }[];
  key: { col: number; label: string; cells: string[] };
  firstCol: number;
  /** The first row under the header that already holds something; 0 when there is none. */
  below: number;
  cells: { row: number; col: number; value: string }[];
  hidden: { name: string; table: Table };
  validations: LiveValidation[];
  dates: number[];
  /** A column whose cells link to their comments: one address per row, '' for none. */
  links?: { col: number; urls: string[] };
}

/** The addresses a cell may link to: a web page, or this app's own link scheme. */
const LINK_URL = /^(https?|redcolumn):\/\/[^\s<>"']{1,2000}$/i;

const EXCEL_ROWS = 1_048_576;
const EXCEL_COLS = 16_384;
const SHEET_NAME = /^[^:\\/?*[\]]{1,31}$/;
const LIST_FORMULA = /^='[^'!\[\]:\\/?*]{1,31}'!\$[A-Z]{1,3}\$\d{1,7}:\$[A-Z]{1,3}\$\d{1,7}$/;

/** The request as the page sent it, or an error: positions on the sheet, plain values, and nothing Excel would run or fetch. */
export function checkFill(value: unknown): FillRequest {
  const bad = () => new Error('That register cannot be written to Excel.');
  const obj = (v: unknown): Record<string, unknown> => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw bad();
    return v as Record<string, unknown>;
  };
  const int = (v: unknown, min: number, max: number): number => {
    if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw bad();
    return v;
  };
  const list = (v: unknown, max: number): unknown[] => {
    if (!Array.isArray(v) || v.length > max) throw bad();
    return v;
  };
  const text = (v: unknown): string => {
    if (typeof v !== 'string') throw bad();
    return v.slice(0, MAX_CELL);
  };
  const name = (v: unknown): string => {
    if (typeof v !== 'string' || !SHEET_NAME.test(v) || !v.trim()) throw bad();
    return v;
  };
  const cell = (v: unknown): Cell => {
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    return text(v);
  };
  const v = obj(value);
  const headerRow = int(v.headerRow, 1, EXCEL_ROWS - 1);
  const firstRow = int(v.firstRow, headerRow + 1, EXCEL_ROWS);
  const count = int(v.count, 0, Math.min(MAX_ROWS, EXCEL_ROWS - firstRow + 1));
  const col = (x: unknown) => int(x, 1, EXCEL_COLS);
  const key = obj(v.key);
  const hidden = obj(v.hidden);
  const out: FillRequest = {
    sheet: name(v.sheet),
    headerRow,
    firstRow,
    count,
    columns: list(v.columns, MAX_COLS).map((c) => {
      const cells = list(obj(c).cells, MAX_ROWS).map(cell);
      if (cells.length !== count) throw bad();
      return { col: col(obj(c).col), cells };
    }),
    key: { col: col(key.col), label: text(key.label), cells: list(key.cells, MAX_ROWS).map(text) },
    firstCol: col(v.firstCol),
    below: v.below === 0 ? 0 : int(v.below, firstRow, EXCEL_ROWS),
    cells: list(v.cells, 500).map((c) => ({ row: int(obj(c).row, 1, headerRow - 1), col: col(obj(c).col), value: text(obj(c).value) })),
    hidden: { name: name(hidden.name), table: checkTable(hidden.table) },
    validations: list(v.validations ?? [], MAX_COLS).map((x) => {
      const { type, formula } = obj(x);
      if (type === 'date' || type === 'number') return { col: col(obj(x).col), type };
      if (type !== 'list' || typeof formula !== 'string' || !LIST_FORMULA.test(formula)) throw bad();
      return { col: col(obj(x).col), type, formula };
    }),
    dates: list(v.dates ?? [], MAX_COLS).map(col),
  };
  if (out.key.cells.length !== count || out.hidden.name === out.sheet) throw bad();
  if (v.links !== undefined) {
    const l = obj(v.links);
    const urls = list(l.urls, MAX_ROWS).map((u) => {
      if (u === '') return '';
      if (typeof u !== 'string' || !LINK_URL.test(u)) throw bad();
      return u;
    });
    if (urls.length !== count) throw bad();
    out.links = { col: col(l.col), urls };
  }
  return out;
}

/**
 * Fills a copy of the client's register file in, in an Excel of its own that nobody sees, and saves
 * it. The file is somebody else's: macros and events are off, links to other files are not followed,
 * and only values, a hidden column, a hidden sheet and (where the file has none) dropdowns are set.
 * Prints ok, no-excel, no-sheet, protected or "error: <message>".
 */
export const FILL_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$xl = $null
$book = $null
$result = 'ok'
function Put($ws, $row, $col, $cells) {
  $list = @($cells)
  if ($list.Count -eq 0) { return }
  $grid = New-Object 'object[,]' $list.Count, 1
  for ($i = 0; $i -lt $list.Count; $i++) { $grid[$i, 0] = $list[$i] }
  $ws.Range($ws.Cells($row, $col), $ws.Cells($row + $list.Count - 1, $col)).Value2 = $grid
}
try {
  Add-Type -AssemblyName System.Web.Extensions
  $ser = New-Object System.Web.Script.Serialization.JavaScriptSerializer
  $ser.MaxJsonLength = [int]::MaxValue
  $in = $ser.DeserializeObject([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())))
  try { $xl = New-Object -ComObject Excel.Application } catch { $xl = $null }
  if (-not $xl) { $result = 'no-excel' }
  else {
    $xl.Visible = $false
    $xl.DisplayAlerts = $false
    $xl.EnableEvents = $false
    $xl.AskToUpdateLinks = $false
    # msoAutomationSecurityForceDisable: no macro in the file runs.
    try { $xl.AutomationSecurity = 3 } catch { }
    # UpdateLinks 0: links to other workbooks are left as they are.
    $book = $xl.Workbooks.Open($in['path'], 0, $false)
    $ws = $null
    foreach ($s in $book.Worksheets) { if ($s.Name -eq $in['sheet']) { $ws = $s; break } }
    if (-not $ws) { $result = 'no-sheet' }
    elseif ($ws.ProtectContents -or $book.ProtectStructure) { $result = 'protected' }
    else {
      $shown = $book.ActiveSheet
      $first = [int]$in['firstRow']
      $count = [int]$in['count']
      # Room for the comments above whatever the file has under its table (a sign-off block). The table's
      # blank rows are those that look like its first one: a spacer row above the block is not one of them.
      $below = [int]$in['below']
      if ($below -gt 0) {
        $room = $below - $first
        if ($room -gt 1) {
          $c1 = [int]$in['firstCol']
          $line = $ws.Cells($first, $c1).Borders.Item(9).LineStyle
          $shade = $ws.Cells($first, $c1).Interior.ColorIndex
          while ($room -gt 1) {
            $c = $ws.Cells($first + $room - 1, $c1)
            if ($c.Borders.Item(9).LineStyle -eq $line -and $c.Interior.ColorIndex -eq $shade) { break }
            $room--
          }
        }
        $need = $count - $room
        if ($need -gt 0) {
          # Inserted before the table's last blank row, so that ranges over the table (a total under it)
          # grow with it. xlShiftDown; the look comes from the row above (0), or from the row below (1)
          # when the row above is the header.
          $at = $first + [Math]::Max($room - 1, 0)
          $origin = 0
          if ($room -lt 2) { $origin = 1 }
          [void]$ws.Range("$($at):$($at + $need - 1)").Insert(-4121, $origin)
        }
      }
      foreach ($c in @($in['columns'])) { Put $ws $first ([int]$c['col']) $c['cells'] }
      $k = [int]$in['key']['col']
      $ws.Cells([int]$in['headerRow'], $k).Value2 = $in['key']['label']
      Put $ws $first $k $in['key']['cells']
      $ws.Columns.Item($k).Hidden = $true
      # A merged cell holds its value in its first cell.
      foreach ($c in @($in['cells'])) { $ws.Cells([int]$c['row'], [int]$c['col']).MergeArea.Cells.Item(1, 1).Value2 = $c['value'] }
      $h = $null
      foreach ($s in $book.Worksheets) { if ($s.Name -eq $in['hidden']['name']) { $h = $s; break } }
      if ($h) { $h.Visible = -1; [void]$h.Cells.Clear() }
      else { $h = $book.Worksheets.Add([Type]::Missing, $book.Worksheets.Item($book.Worksheets.Count)); $h.Name = $in['hidden']['name'] }
      $rows = @($in['hidden']['rows'])
      $cols = [Math]::Max([int]$in['hidden']['cols'], 1)
      if ($rows.Count -gt 0) {
        $grid = New-Object 'object[,]' $rows.Count, $cols
        for ($i = 0; $i -lt $rows.Count; $i++) {
          $row = @($rows[$i])
          for ($j = 0; $j -lt $row.Count; $j++) { $grid[$i, $j] = $row[$j] }
        }
        $h.Range($h.Cells(1, 1), $h.Cells($rows.Count, $cols)).Value2 = $grid
      }
      $h.Visible = 2
      try { $shown.Activate() } catch { }
      if ($count -gt 0) {
        foreach ($v in @($in['validations'])) {
          $col = [int]$v['col']
          # The client's own dropdown on a column stays.
          $has = $false
          try { $has = ($ws.Cells($first, $col).Validation.Type -ge 0) } catch { $has = $false }
          if ($has) { continue }
          $rng = $ws.Range($ws.Cells($first, $col), $ws.Cells($first + $count - 1, $col))
          $rng.Validation.Delete()
          if ($v['type'] -eq 'list') { [void]$rng.Validation.Add(3, 1, 1, $v['formula']) }
          elseif ($v['type'] -eq 'date') { [void]$rng.Validation.Add(4, 1, 7, '1') }
          elseif ($v['type'] -eq 'number') { [void]$rng.Validation.Add(2, 1, 1, '-1E+300', '1E+300') }
        }
        foreach ($d in @($in['dates'])) {
          $col = [int]$d
          if ($ws.Cells($first, $col).NumberFormat -eq 'General') { $ws.Range($ws.Cells($first, $col), $ws.Cells($first + $count - 1, $col)).NumberFormat = 'yyyy-mm-dd' }
        }
      }
      # Each item number links to its comment.
      if ($in.ContainsKey('links') -and $in['links']) {
        $col = [int]$in['links']['col']
        $urls = @($in['links']['urls'])
        for ($i = 0; $i -lt $urls.Count; $i++) {
          if ($urls[$i]) { [void]$ws.Hyperlinks.Add($ws.Cells($first + $i, $col), [string]$urls[$i]) }
        }
      }
      $book.Save()
    }
  }
} catch {
  $result = 'error: ' + $_.Exception.Message
} finally {
  if ($book) { try { $book.Close($false) } catch { } }
  if ($xl) {
    try { $xl.Quit() } catch { }
    [void][Runtime.InteropServices.Marshal]::ReleaseComObject($xl)
  }
}
Write-Output $result
`;

/** The client's file may be large (logos), but not without end: the page reads it too. */
const MAX_SOURCE = 50 * 1024 * 1024;

/** The client's register file, for the page to find the table in, or a workbook picked for Quantity Link. */
export async function readSource(filePath: string, use: 'register' | 'workbook' = 'register'): Promise<Uint8Array> {
  const name = path.basename(filePath);
  const gone = use === 'register' ? `${name} is no longer where it was. Choose the client’s file again in the template.` : `${name} is no longer where it was. Choose it again.`;
  // One handle for the check and the read, so the file checked is the file read.
  const handle = await fs.open(filePath, 'r').catch(() => null);
  if (!handle) throw new Error(gone);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error(gone);
    if (stat.size > MAX_SOURCE) throw new Error(use === 'register' ? `${name} is too large to use as a register file.` : `${name} is too large to link.`);
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

export interface FillDeps {
  copy: (from: string, to: string) => Promise<void>;
  remove: (filePath: string) => Promise<void>;
  /** Moves `from` over `to` in one step. */
  replace: (from: string, to: string) => Promise<void>;
  run: (script: string, input: string) => Promise<string>;
}

const fillDeps: FillDeps = {
  copy: async (from, to) => writeAtomic(to, await readSource(from)),
  remove: (p) => fs.rm(p, { force: true }),
  replace: (from, to) => fs.rename(from, to),
  run: (s, i) => runPowerShell(s, i, 180_000),
};

/**
 * Makes `dest` a copy of the client's file with the register's rows in it. The client's file is
 * never written. Excel fills a copy beside `dest`, which replaces it only once filled: a file that
 * was already there stays as it was when anything fails.
 */
export async function fillWorkbook(source: string, dest: string, fill: FillRequest, deps: FillDeps = fillDeps): Promise<void> {
  // Windows paths, wherever this runs (the tests run on other systems too).
  const name = path.win32.basename(dest);
  if (path.win32.resolve(source).toLowerCase() === path.win32.resolve(dest).toLowerCase()) throw new Error('Save the register under another name: the client’s blank file is kept as it is.');
  // Short, for Excel's limit on the length of a path.
  const temp = dest.replace(/[^\\/]*$/, `rc-${randomBytes(4).toString('hex')}.xlsx`);
  try {
    await deps.copy(source, temp);
  } catch (err) {
    throw new Error(`${name} could not be saved${err instanceof Error ? `: ${err.message}` : '.'}`);
  }
  const cols = fill.hidden.table.reduce((n, row) => Math.max(n, row.length), 0);
  const input = JSON.stringify({
    path: temp,
    sheet: fill.sheet,
    headerRow: fill.headerRow,
    firstRow: fill.firstRow,
    count: fill.count,
    columns: fill.columns.map((c) => ({ col: c.col, cells: c.cells.map(forceText) })),
    key: { col: fill.key.col, label: fill.key.label, cells: fill.key.cells.map(forceText) },
    firstCol: fill.firstCol,
    below: fill.below,
    cells: fill.cells.map((c) => ({ ...c, value: forceText(c.value) })),
    hidden: { name: fill.hidden.name, cols, rows: fill.hidden.table.map((row) => row.map(forceText)) },
    validations: fill.validations,
    dates: fill.dates,
    ...(fill.links ? { links: fill.links } : {}),
  });
  let answer: string;
  try {
    answer = await deps.run(FILL_SCRIPT, input);
  } catch (err) {
    await deps.remove(temp).catch(() => undefined);
    throw err;
  }
  if (answer === 'ok') {
    try {
      await deps.replace(temp, dest);
    } catch (err) {
      await deps.remove(temp).catch(() => undefined);
      throw saveError(err, name);
    }
    return;
  }
  await deps.remove(temp).catch(() => undefined);
  const from = path.win32.basename(source);
  if (answer === 'no-excel') throw new Error('Filling in the client’s file needs Excel, and Excel was not found on this computer. Export a new workbook instead.');
  if (answer === 'protected') throw new Error(`${from} is protected, so rows cannot be written into it. Unprotect the sheet and the workbook in Excel, save it, and export again.`);
  if (answer === 'no-sheet') throw new Error(`${from} no longer has a sheet named “${fill.sheet}”.`);
  throw new Error(`Excel could not fill in ${from}${answer.startsWith('error: ') ? `: ${answer.slice(7)}` : '.'}`);
}

/**
 * What a workbook ID was granted for: `sync` (chosen in Sync to Excel's Save dialog), `source` (a
 * client's blank register, only ever read) or `linked` (chosen for Quantity Link). A workbook chosen
 * more than one way holds each.
 */
export type ExcelRole = 'sync' | 'source' | 'linked';

/** The roles each IPC channel accepts (main.ts). `open` and `show` take any linked workbook. */
export const EXCEL_NEEDS = {
  write: ['sync'],
  read: ['sync'],
  readSource: ['source', 'linked'],
  setCells: ['linked', 'sync'],
  replace: ['linked', 'sync'],
  fillSource: ['source'],
} as const satisfies Record<string, readonly ExcelRole[]>;

const ROLES: readonly ExcelRole[] = ['sync', 'source', 'linked'];

/** Links saved without roles came from Sync to Excel or a client's register, which cannot be told apart. */
const UNMARKED: readonly ExcelRole[] = ['sync', 'source'];

/** Workbooks the person chose in a dialog, by ID. Persisted by the caller. */
export class ExcelLinks {
  private paths: Map<string, string>;
  private roles = new Map<string, Set<ExcelRole>>();

  /** `saved`: IDs to paths, and under `roles` (which older builds skip) IDs to roles. */
  constructor(saved: Record<string, unknown> = {}) {
    this.paths = new Map(Object.entries(saved).filter((e): e is [string, string] => ID.test(e[0]) && typeof e[1] === 'string' && /\.xlsx$/i.test(e[1])));
    const roles = (saved.roles ?? {}) as Record<string, unknown>;
    for (const id of this.paths.keys()) {
      const had = roles[id];
      this.roles.set(id, new Set(had === undefined ? UNMARKED : ROLES.filter((r) => Array.isArray(had) && had.includes(r))));
    }
  }

  /** The workbook's ID, with `role` added to what it may be used for. */
  add(filePath: string, role?: ExcelRole): string {
    let id = [...this.paths].find(([, p]) => p === filePath)?.[0];
    if (!id) {
      id = `xl-${randomBytes(8).toString('hex')}`;
      this.paths.set(id, filePath);
      this.roles.set(id, new Set());
    }
    if (role) this.roles.get(id)!.add(role);
    return id;
  }

  /** Whether the ID was granted `role`. */
  has(id: unknown, role: ExcelRole): boolean {
    return typeof id === 'string' && !!this.roles.get(id)?.has(role);
  }

  /** The ID's path; with `needs`, only when it holds one of those roles. */
  path(id: unknown, needs?: readonly ExcelRole[]): string {
    const p = typeof id === 'string' ? this.paths.get(id) : undefined;
    if (!p || (needs && !needs.some((r) => this.has(id, r)))) throw new Error('That workbook is no longer linked. Choose it again.');
    return p;
  }

  saved(): Record<string, unknown> {
    return { ...Object.fromEntries(this.paths), roles: Object.fromEntries([...this.roles].map(([id, r]) => [id, [...r]])) };
  }
}

/** Reads the saved links, or none. */
export async function loadExcelLinks(file: string): Promise<ExcelLinks> {
  const saved = await fs
    .readFile(file, 'utf8')
    .then((t) => JSON.parse(t) as Record<string, unknown>)
    .catch(() => ({}));
  return new ExcelLinks(saved);
}
