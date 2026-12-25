import { msg } from '@nb/i18n';
import type { DesktopExcel, ExcelFill } from '../desktop/host';
import { fromExcelSerial } from './xlsx';
import { colLetters, WorkbookPatch, XlsxPatchError } from './xlsxPatch';
import { dateStyles, workbookParts } from './xlsxRead';

/**
 * A comment register filled into a copy of the client's file without Excel: what
 * apps/desktop/src/excel.ts FILL_SCRIPT has Excel do, done to the file. The file's title block,
 * merged headings, styles and other sheets stay as they are.
 *
 * Not done here, unlike with Excel: links on the item numbers, and a date format for date cells the
 * client's file has none on (the date is written as yyyy-mm-dd text there).
 */
export async function fillCopy(source: Uint8Array, fill: ExcelFill): Promise<Uint8Array> {
  const patch = await WorkbookPatch.open(source);
  const sheet = patch.sheetNames().find((n) => n.toLowerCase() === fill.sheet.toLowerCase()) ?? fill.sheet;
  if (await patch.isProtected(sheet)) throw new XlsxPatchError(msg('The client’s file is protected, so rows cannot be written into it. Unprotect the sheet and the workbook in Excel, save it, and export again.'));
  const first = fill.firstRow;
  const count = fill.count;
  // Room for the comments above whatever the file has under its table (a sign-off block). The table's
  // blank rows are those formatted like its first one: a spacer row above the block is not one of them.
  if (fill.below > 0) {
    let room = fill.below - first;
    if (room > 1) {
      const styles = await patch.columnStyles(sheet, fill.firstCol);
      const look = styles(first);
      while (room > 1 && styles(first + room - 1) !== look) room--;
    }
    const need = count - room;
    // Inserted before the table's last blank row, so that ranges over the table (a total under it)
    // grow with it; the look comes from the row above, or from the row below when that is the header.
    if (need > 0) {
      const at = first + Math.max(room - 1, 0);
      await patch.insertRows(sheet, at, need, room < 2 ? at : at - 1);
    }
  }
  const cells: { cell: string; value: string | number | null }[] = [];
  const put = (row: number, col: number, value: string | number) => cells.push({ cell: `${colLetters(col)}${row}`, value });
  const parts = workbookParts(source);
  const isDate = fill.dates.length ? dateStyles((await parts.text('xl/styles.xml')) ?? '') : [];
  const date1904 = fill.dates.length > 0 && /<(?:\w+:)?workbookPr\b[^>]*\bdate1904\s*=\s*["'](?:1|true)["']/.test((await parts.text('xl/workbook.xml')) ?? '');
  for (const c of fill.columns) {
    const styles = fill.dates.includes(c.col) ? await patch.columnStyles(sheet, c.col) : null;
    c.cells.forEach((v, i) => {
      // A date arrives as an Excel serial: it reads as a number unless the cell is formatted for it.
      if (!styles || typeof v !== 'number') return put(first + i, c.col, v);
      if (isDate[Number(styles(first + i) ?? 0)]) return put(first + i, c.col, date1904 ? v - 1462 : v);
      put(first + i, c.col, new Date(fromExcelSerial(v)).toISOString().slice(0, 10));
    });
  }
  put(fill.headerRow, fill.key.col, fill.key.label);
  fill.key.cells.forEach((v, i) => put(first + i, fill.key.col, v));
  for (const c of fill.cells) {
    const at = await patch.mergedOrigin(sheet, c.row, c.col);
    put(at.row, at.col, c.value);
  }
  // A formula in the table's blank rows (a row number, say) is the client's: it is written over like any value.
  await patch.setCells(sheet, cells, { replaceFormulas: true, unshare: true, quoteText: true });
  await patch.hideColumn(sheet, fill.key.col);
  await patch.replaceSheet(fill.hidden.name, fill.hidden.table, 'veryHidden');
  if (count > 0) {
    for (const v of fill.validations) {
      // The client's own dropdown on a column stays.
      if (await patch.hasValidation(sheet, first, v.col)) continue;
      await patch.addValidation(sheet, v.col, first, first + count - 1, v.type, v.formula);
    }
  }
  return patch.bytes();
}

/**
 * For the save dialog: refuses the client's blank file (or a copy of it), which the export must not
 * replace. The page has no path to compare, so the chosen file's bytes are compared; then `allow` is asked.
 */
export function refuseBlankFile(source: Uint8Array, allow: (picked: FileSystemFileHandle) => Promise<boolean>) {
  return async (picked: FileSystemFileHandle): Promise<boolean> => {
    let there: Uint8Array | null = null;
    try {
      there = new Uint8Array(await (await picked.getFile()).arrayBuffer());
    } catch {
      // Nothing there yet.
    }
    if (there && there.length === source.length && there.every((b, i) => b === source[i])) throw new Error(msg('Save the register under another name: the client’s blank file is kept as it is.'));
    return allow(picked);
  };
}

/** What the desktop app's fill says on a computer without Excel (apps/desktop/src/excel.ts). */
export const NO_EXCEL = /Excel was not found on this computer/;

/**
 * Has Excel fill a copy of the client's file and save it. On a computer without Excel the page fills
 * the copy itself and gives back its bytes, for the caller to save. Null when the person cancels.
 */
export async function fillRegister(excel: Pick<DesktopExcel, 'fill'>, sourceId: string, name: string, source: Uint8Array, fill: ExcelFill): Promise<{ name: string; bytes?: Uint8Array } | null> {
  // No `fill` at all: the desktop app on a Mac or Linux.
  if (!excel.fill) return { name: `${name}.xlsx`, bytes: await fillCopy(source, fill) };
  try {
    return await excel.fill(sourceId, name, fill);
  } catch (err) {
    if (!(err instanceof Error) || !NO_EXCEL.test(err.message)) throw err;
    return { name: `${name}.xlsx`, bytes: await fillCopy(source, fill) };
  }
}
