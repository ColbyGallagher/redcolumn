import type { ExcelLiveOptions, ExcelRead } from '../desktop/host';
import { NO, YES, plainText, replyIndex, type SyncColumn, type SyncTable } from './keyed';
import { mergeWorkbook, onByDefault, type CellChange } from './merge';
import { KEY_LABEL, buildSyncSheets, readSnapshot } from './syncWorkbook';
import type { TableCell } from './table';
import { HIDDEN_SHEET, excelSerial, isLinkUrl, type SheetLink, type SheetSpec } from './xlsx';
import { readWorkbook, type CellValue, type ReadWorkbook } from './xlsxRead';

/**
 * One cycle of two-way Sync to Excel: read what Excel has, merge it with the document, and work out
 * what to write back. Pure: the hook does the reading, applying and writing.
 *
 * Edits typed in Excel are applied to the document. A cell changed on both sides is a conflict: it
 * is left as it is in Excel, shown in the sync window, and stays that way until the person picks a
 * side. Rows keep the order they have in Excel, so a sorted sheet stays sorted.
 */

/** What the desktop app read, as a workbook: the saved file, or the cells of the workbook open in Excel. Null when there is none yet. */
export async function bookFromRead(read: ExcelRead): Promise<ReadWorkbook | null> {
  if (read.kind === 'none') return null;
  if (read.kind === 'file') return readWorkbook(read.bytes);
  return { date1904: false, sheets: read.sheets.map((s) => ({ name: s.name, state: s.name === HIDDEN_SHEET ? ('veryHidden' as const) : ('visible' as const), rows: s.rows, dates: new Set<string>() })) };
}

export interface SyncIssue {
  /** `<row key>\n<column key>`. */
  id: string;
  rowKey: string;
  column: SyncColumn;
  /**
   * `conflict`: changed in Excel and in the document. `replyEdit`: an earlier reply rewritten in
   * Excel. `unknown`: a value the column does not take. `blocked`: the document did not take the
   * change (someone else's markup, or a read-only document).
   */
  kind: 'conflict' | 'replyEdit' | 'unknown' | 'blocked';
  /** The document's value and Excel's, as text. */
  mine: string;
  theirs: string;
  /** The change that taking Excel's value makes; absent when Excel's value cannot be taken. */
  change?: CellChange;
}

export interface CyclePlan {
  /** Changes typed in Excel to apply to the document now. When there are any, nothing is written this cycle: the document changes first. */
  apply: CellChange[];
  issues: SyncIssue[];
  /** The visible sheet and the hidden one, as they should be after this cycle. */
  sheets: SheetSpec[];
  /** Excel already holds exactly these sheets: nothing to write. */
  upToDate: boolean;
  /** How the open workbook is rearranged before the table is written, when the sheet has columns of the person's own. Null when it has none. */
  layout: Layout | null;
  /** The headings of the person's own columns, left to right, and whether every value under one is a number. */
  excelColumns: { label: string; numeric: boolean }[];
  /** The values of the columns redcolumn takes from Excel (`fromExcel`), for each markup's row. */
  excelCells: ExcelCell[];
}

/** A value of a column taken from Excel: the markup, the custom column (`custom:<id>`), and the value as text. */
export interface ExcelCell {
  rowKey: string;
  key: string;
  value: string;
}

/**
 * Columns the person added to the right of the table are theirs: the sync never writes them, so
 * what they hold (formulas included) stays. Their cells stay beside the right markups because the
 * sheet's rows are deleted rather than rewritten, and the table is widened or narrowed by inserting
 * or deleting whole columns at its right edge.
 */
export interface Layout {
  /** The table's width (hidden key column included) as it was written last. */
  oldCols: number;
  /** Sheet rows (1-based) to delete, highest first: rows of markups that are gone, and rows that are not the table's. */
  deleteRows: number[];
  /** How many of the table's rows are already in the sheet: they come first, and new markups follow them. */
  keptRows: number;
}

export interface CycleOptions {
  sheet: string;
  docId: string;
  exportedAt: string;
  /** Changes already tried (`changeId`): one that is still there was not taken by the document. */
  attempted: ReadonlySet<string>;
  /** Issues answered "use redcolumn's value" (issue ids): written over Excel's value this cycle. */
  forced: ReadonlySet<string>;
  /** The address that opens a markup in redcolumn, by row key (the markup's id): put on each row's item number. */
  linkOf?: (rowKey: string) => string | undefined;
  /** Columns of the person's own that redcolumn takes, by Excel heading. */
  fromExcel?: readonly { label: string; key: string }[];
}

export const issueId = (rowKey: string, columnKey: string) => `${rowKey}\n${columnKey}`;
/** A change and the value it sets, so the same edit is not tried twice but a new one is. */
export const changeId = (c: CellChange) => `${c.rowKey}\n${c.column.key}\n${c.to}`;

/** A compared value as the cell Excel should show. */
function cellFor(col: SyncColumn, value: string): TableCell {
  if (col.kind === 'check') return value === 'true' ? YES : NO;
  if (col.kind === 'number') return value === '' || !Number.isFinite(Number(value)) ? value : Number(value);
  return value;
}

const norm = (rows: readonly (readonly (CellValue | TableCell)[])[]) => {
  const out = rows.map((row) => {
    const cells = row.map((v) => (v === null ? '' : v));
    while (cells.length && cells[cells.length - 1] === '') cells.pop();
    return cells;
  });
  while (out.length && !out[out.length - 1]!.length) out.pop();
  return JSON.stringify(out);
};

/** The cells a sheet spec writes, dates as the serial numbers Excel holds. */
const written = (spec: SheetSpec) => spec.table;

const filled = (v: CellValue | undefined) => v !== null && v !== undefined && v !== '';

/** Where the table was written last, when it was written by this document at the top-left of its sheet: only then are the person's own columns known. */
function tableAt(book: ReadWorkbook, sheet: string, docId: string): { rows: readonly (readonly CellValue[])[]; cols: number } | null {
  const snap = readSnapshot(book);
  if (!snap || snap.docId !== docId || snap.headerRow !== 0 || snap.firstCol !== 0 || !snap.columns.length) return null;
  const found = book.sheets.find((s) => s.name === sheet && s.state === 'visible');
  return found ? { rows: found.rows, cols: snap.columns.length + 1 } : null;
}

/** Works out one cycle. `book` is what Excel has now (null when the workbook does not exist yet); `table` is the document. */
export function planCycle(book: ReadWorkbook | null, table: SyncTable, opts: CycleOptions): CyclePlan {
  const snap = book ? readSnapshot(book) : null;
  // Only a sheet this document wrote is merged. Anything else (an older one-way sheet, another document's) is written over, as before.
  const result = book && snap && snap.docId === opts.docId ? mergeWorkbook(book, table, { docId: opts.docId }) : null;
  const apply: CellChange[] = [];
  const issues: SyncIssue[] = [];
  const keep = new Map<string, Map<string, { cell: TableCell; base: string }>>();
  const hold = (rowKey: string, col: SyncColumn, cell: TableCell) => {
    const base = snap?.rows.get(rowKey)?.values.get(col.key) ?? '';
    keep.set(rowKey, (keep.get(rowKey) ?? new Map()).set(col.key, { cell, base }));
  };
  if (result && !result.noTable) {
    for (const c of result.changes) {
      const id = issueId(c.rowKey, c.column.key);
      if (opts.forced.has(id)) continue;
      const firm = c.via === 'key' || c.via === 'hidden';
      if (firm && onByDefault(c) && !opts.attempted.has(changeId(c))) {
        apply.push(c);
        continue;
      }
      const kind = c.kind === 'conflict' ? 'conflict' : c.kind === 'replyEdit' ? 'replyEdit' : 'blocked';
      issues.push({ id, rowKey: c.rowKey, column: c.column, kind, mine: c.from, theirs: c.to, ...(kind === 'blocked' ? {} : { change: c }) });
      hold(c.rowKey, c.column, c.column.kind === 'date' && /^\d{4}-\d{2}-\d{2}$/.test(c.to) ? excelSerial(Date.parse(`${c.to}T00:00:00Z`)) : cellFor(c.column, c.to));
    }
    const index = new Map(table.columns.map((c, i) => [c.key, i]));
    const rowOf = new Map(table.rows.map((r) => [r.key, r]));
    for (const u of result.unknown) {
      for (const m of u.rows) {
        const id = issueId(m.key, u.column.key);
        if (opts.forced.has(id)) continue;
        const mine = rowOf.get(m.key)?.cells[index.get(u.column.key) ?? -1];
        issues.push({ id, rowKey: m.key, column: u.column, kind: 'unknown', mine: mine === undefined ? '' : String(mine), theirs: u.value });
        hold(m.key, u.column, u.value);
      }
    }
  }
  // Rows in the order Excel has them; markups it does not have yet go at the end.
  const order = new Map((result?.matched ?? []).map((m, i) => [m.key, i]));
  const rows = [...table.rows].sort((a, b) => (order.get(a.key) ?? Number.MAX_SAFE_INTEGER) - (order.get(b.key) ?? Number.MAX_SAFE_INTEGER));
  const sheets = buildSyncSheets({ columns: table.columns, rows }, { sheet: opts.sheet, docId: opts.docId, exportedAt: snap?.docId === opts.docId ? snap.exportedAt : opts.exportedAt, keep, hints: true });
  const links = opts.linkOf ? rowLinks(table.columns, rows, opts.linkOf) : [];
  if (links.length) sheets[0] = { ...sheets[0]!, links };
  // The person's own columns: any cell to the right of the table as it was written.
  const at = book && result && result.sheet === opts.sheet ? tableAt(book, opts.sheet, opts.docId) : null;
  const own = !!at && at.rows.some((row) => row.slice(at.cols).some(filled));
  let layout: Layout | null = null;
  if (at && own && result) {
    const kept = new Set(result.matched.map((m) => m.sheetRow));
    const deleteRows: number[] = [];
    for (let r = at.rows.length - 1; r >= 1; r--) if (!kept.has(r) && at.rows[r]!.some(filled)) deleteRows.push(r + 1);
    layout = { oldCols: at.cols, deleteRows, keptRows: kept.size };
  }
  const { excelColumns, excelCells } = at && own && result ? ownColumns(at, table, result.matched, opts.fromExcel ?? []) : { excelColumns: [], excelCells: [] };
  // The table's own columns are compared; the person's columns beside it are theirs to change.
  const width = table.columns.length + 1;
  const has = (name: string) => book?.sheets.find((s) => s.name === name)?.rows;
  const upToDate =
    !!book &&
    (!layout || (layout.oldCols === width && !layout.deleteRows.length)) &&
    sheets.every((s, i) => {
      const rows = has(s.name);
      return !!rows && norm(i === 0 && layout ? rows.map((r) => r.slice(0, width)) : rows) === norm(written(s));
    });
  return { apply, issues, sheets, upToDate, layout, excelColumns, excelCells };
}

/** A cell of the person's column as the text a custom column stores; null for an error. */
function excelText(v: CellValue | undefined): string | null {
  if (v === null || v === undefined) return '';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : null;
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  // An error cell reads as #ERROR from the open workbook, and as its code (#DIV/0!, #N/A) from the file.
  if (/^#[A-Z0-9/]+[!?]?$/.test(v.trim())) return null;
  return plainText(v).trim();
}

/** The headings of the person's own columns, and the values of those redcolumn takes, by markup. */
function ownColumns(at: { rows: readonly (readonly CellValue[])[]; cols: number }, table: SyncTable, matched: readonly { key: string; sheetRow: number }[], fromExcel: readonly { label: string; key: string }[]): Pick<CyclePlan, 'excelColumns' | 'excelCells'> {
  const header = at.rows[0] ?? [];
  // A heading that is one of the table's own is not a new column: it was typed or copied beside it.
  const taken = new Set([KEY_LABEL, ...table.columns.map((c) => c.label.trim().toLowerCase())]);
  const markups = matched.filter((m) => !m.key.includes('/'));
  const excelColumns: CyclePlan['excelColumns'] = [];
  const excelCells: ExcelCell[] = [];
  const seen = new Set<string>();
  for (let c = at.cols; c < header.length; c++) {
    const label = typeof header[c] === 'string' || typeof header[c] === 'number' ? String(header[c]).trim() : '';
    const lower = label.toLowerCase();
    if (!label || taken.has(lower) || seen.has(lower)) continue;
    seen.add(lower);
    const values = markups.map((m) => at.rows[m.sheetRow]?.[c] ?? null);
    const filledValues = values.filter((v) => v !== null && v !== '');
    excelColumns.push({ label, numeric: filledValues.length > 0 && filledValues.every((v) => typeof v === 'number') });
    const into = fromExcel.find((f) => f.label.trim().toLowerCase() === lower);
    if (!into) continue;
    markups.forEach((m, i) => {
      const value = excelText(values[i]);
      if (value !== null) excelCells.push({ rowKey: m.key, key: into.key, value });
    });
  }
  return { excelColumns, excelCells };
}

/**
 * A link on each row's item number (the first column when the sheet has none), opening the markup in
 * redcolumn. The visible sheet has the hidden key in its first column and the header in its first row.
 */
function rowLinks(columns: readonly SyncColumn[], rows: SyncTable['rows'], linkOf: (rowKey: string) => string | undefined): SheetLink[] {
  if (!columns.length) return [];
  const col = Math.max(0, columns.findIndex((c) => c.key === 'seq')) + 1;
  return rows.flatMap((r, i) => {
    const url = linkOf(r.key);
    return url && isLinkUrl(url) ? [{ row: i + 1, col, url }] : [];
  });
}

/** The dropdowns, checks and links of the visible sheet, and how to keep the person's own columns, in the form the desktop app sets them on an open workbook. */
export function liveOptions(visible: SheetSpec, stamp: string | undefined, layout: Layout | null = null): ExcelLiveOptions {
  const links = visible.links ?? [];
  const urls = links.length ? Array.from({ length: Math.max(0, visible.table.length - 1) }, () => '') : [];
  for (const l of links) if (l.row >= 1 && l.row <= urls.length) urls[l.row - 1] = l.url;
  return {
    ...(links.length ? { links: { col: links[0]!.col + 1, urls } } : {}),
    ...(layout ? { own: { oldCols: layout.oldCols, deleteRows: layout.deleteRows, keptRows: layout.keptRows } } : {}),
    ...(stamp ? { stamp } : {}),
    hideKey: true,
    text: true,
    hidden: [HIDDEN_SHEET],
    // Table rows are sheet rows one down: the table starts at the top-left cell.
    validations: (visible.validations ?? []).map((v) => ({
      col: v.column + 1,
      type: v.kind,
      ...(v.kind === 'list' ? { formula: `=${v.source}` } : {}),
      ...(v.rows ? { rows: v.rows.map(([a, b]): [number, number] => [a + 1, b + 1]) } : {}),
      ...((v.kind === 'refuse' || v.kind === 'prompt') && v.message ? { message: v.message } : {}),
      ...(v.kind === 'prompt' ? { title: v.title } : {}),
    })),
    ...(visible.shading ? { shading: visible.shading.map((s) => ({ kind: s.kind, rows: [s.rows[0] + 1, s.rows[1] + 1] as [number, number], cols: [s.cols[0] + 1, s.cols[1] + 1] as [number, number] })) } : {}),
  };
}

/** Whether a column is a thread column (a reply is added, not a value set). */
export const isThread = (col: SyncColumn) => replyIndex(col.key) !== null;
