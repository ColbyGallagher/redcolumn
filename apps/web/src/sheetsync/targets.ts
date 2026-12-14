import { msg } from '@nb/i18n';
import { desktop, type DesktopExcel, type ExcelLiveOptions } from '../desktop/host';
import type { TableCell } from './table';
import { buildWorkbook, uniqueNames, type SheetSpec } from './xlsx';
import { WorkbookPatch } from './xlsxPatch';

/** `excel-local`: a workbook on this computer, through the desktop app (the only kind there is). */
export type SheetProvider = 'excel-local';

/** Where a document's markups are kept in sync. Saved per document so it carries on after a reload. */
export interface SyncLink {
  provider: SheetProvider;
  /** The desktop app's ID for the workbook. */
  id: string;
  /** Always empty: kept so links saved by older builds still read. */
  url: string;
  title: string;
  /** Also keep the quantities in a second sheet of the workbook. */
  quantities?: boolean;
  /**
   * Set on a two-way link (links from before two-way sync have none). The columns it lists are no
   * longer used: a two-way sheet has the list's visible columns, and follows them.
   */
  columns?: string[];
  /**
   * Columns the person added in Excel that redcolumn takes: each Excel heading and the custom column
   * (`custom:<id>`) its values go into. Excel's values replace the document's at each sync.
   */
  excelColumns?: { label: string; key: string }[];
  /** Excel headings (lower case) the person chose not to take into redcolumn. */
  ignoredColumns?: string[];
}

/** A failure that trying again will not fix: sync shows it and stops retrying until the next change or click. */
export class SyncStoppedError extends Error {}

/** Writes the whole table to the spreadsheet, replacing what was there, and any further sheets beside it. */
export interface SyncTarget {
  push(table: readonly (readonly TableCell[])[], extras?: readonly SheetSpec[]): Promise<void>;
}

/**
 * A workbook on this computer, written by the desktop app: the file is replaced while it is
 * closed, and the cells are written into it through Excel while it is open.
 */
export class LocalExcelTarget implements SyncTarget {
  private id: string;
  private excel: DesktopExcel;
  private sheet: string;

  constructor(id: string, excel: DesktopExcel, sheet = 'Markups') {
    this.id = id;
    this.excel = excel;
    this.sheet = sheet;
  }

  async push(table: readonly (readonly TableCell[])[], extras: readonly SheetSpec[] = []): Promise<void> {
    try {
      await writeLocal(this.excel, this.id, [{ name: this.sheet, table }, ...extras]);
    } catch (err) {
      // The desktop app forgot this workbook (its settings were reset): only choosing it again helps.
      if (err instanceof Error && /no longer linked/i.test(err.message)) throw new SyncStoppedError(err.message);
      throw err;
    }
  }

  /** Asks where the workbook goes, then writes it; null when the person cancels. */
  static async create(title: string, table: readonly (readonly TableCell[])[], excel: DesktopExcel, extras: readonly SheetSpec[] = [], quantities = false): Promise<{ target: LocalExcelTarget; link: SyncLink } | null> {
    const picked = await excel.pick(title);
    if (!picked) return null;
    const target = new LocalExcelTarget(picked.id, excel);
    await target.push(table, extras);
    return { target, link: { provider: 'excel-local', id: picked.id, url: '', title: picked.name, ...(quantities ? { quantities: true } : {}) } };
  }
}

/**
 * Writes the sheets (the first is the main one) to the workbook through the desktop app. Where the
 * app answers `merge` (a closed workbook with sheets of the person's own, and no Excel to write it),
 * the sheets are merged into the file as it is on disk, keeping everything else in it, and that is written.
 */
export async function writeLocal(excel: DesktopExcel, id: string, sheets: readonly SheetSpec[], live?: ExcelLiveOptions): Promise<'file' | 'live' | 'changed'> {
  const names = uniqueNames(sheets.map((s) => s.name));
  const copy = (t: readonly (readonly TableCell[])[]) => t.map((row) => [...row]);
  const table = copy(sheets[0]!.table);
  const extra = sheets.slice(1).map((s, i) => ({ name: names[i + 1]!, table: copy(s.table) }));
  const answer = await excel.write(id, buildWorkbook(sheets), table, extra.length ? extra : undefined, live);
  if (answer !== 'merge') return answer;
  const read = excel.read ? await excel.read(id) : null;
  if (read?.kind !== 'file') throw new Error(msg('The workbook could not be read, so your own sheets in it could not be kept. Try again.'));
  const patch = await WorkbookPatch.open(read.bytes);
  for (const [i, s] of sheets.entries()) await patch.replaceSheet(names[i]!, s.table, s.state);
  const again = await excel.write(id, patch.bytes(), table, extra.length ? extra : undefined, { ...live, merged: true });
  if (again === 'merge') throw new Error(msg('The workbook changed while it was being updated. It is tried again shortly.'));
  return again;
}

/** Sync to Excel on this computer: the desktop app has it. */
export const localExcel = (): DesktopExcel | null => desktop()?.excel ?? null;

/** The target a saved link points at. */
export function targetFor(link: SyncLink): SyncTarget {
  const excel = localExcel();
  if (!excel) throw new SyncStoppedError('This workbook is on a computer with the redcolumn desktop app: open this document there to keep syncing it.');
  return new LocalExcelTarget(link.id, excel);
}
