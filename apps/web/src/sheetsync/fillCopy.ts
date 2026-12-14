import type { ExcelFill } from '../desktop/host';
import { colLetters, WorkbookPatch } from './xlsxPatch';

/**
 * A comment register filled into a copy of the client's file without Excel (the desktop app on a Mac
 * or Linux): what apps/desktop/src/excel.ts FILL_SCRIPT has Excel do on Windows, done to the file.
 * The file's title block, merged headings, styles and other sheets stay as they are.
 *
 * Not done here, unlike with Excel: links on the item numbers, and the date format on date columns
 * (the client's own formats stay).
 */
export async function fillCopy(source: Uint8Array, fill: ExcelFill): Promise<Uint8Array> {
  const patch = await WorkbookPatch.open(source);
  const sheet = patch.sheetNames().find((n) => n.toLowerCase() === fill.sheet.toLowerCase()) ?? fill.sheet;
  const first = fill.firstRow;
  const count = fill.count;
  // Room for the comments above whatever the file has under its table (a sign-off block). The table's
  // blank rows are those formatted like its first one: a spacer row above the block is not one of them.
  if (fill.below > 0) {
    let room = fill.below - first;
    if (room > 1) {
      const look = await patch.cellStyle(sheet, first, fill.firstCol);
      while (room > 1 && (await patch.cellStyle(sheet, first + room - 1, fill.firstCol)) !== look) room--;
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
  for (const c of fill.columns) c.cells.forEach((v, i) => put(first + i, c.col, v));
  put(fill.headerRow, fill.key.col, fill.key.label);
  fill.key.cells.forEach((v, i) => put(first + i, fill.key.col, v));
  for (const c of fill.cells) {
    const at = await patch.mergedOrigin(sheet, c.row, c.col);
    put(at.row, at.col, c.value);
  }
  // A formula in the table's blank rows (a row number, say) is the client's: it is written over like any value.
  await patch.setCells(sheet, cells, { replaceFormulas: true });
  await patch.hideColumn(sheet, fill.key.col);
  await patch.replaceSheet(fill.hidden.name, fill.hidden.table, 'veryHidden');
  if (count > 0) {
    for (const v of fill.validations) {
      // The client's own dropdown on a column stays.
      if (await patch.hasValidation(sheet, first, v.col)) continue;
      await patch.addValidation(sheet, v.col, first, first + count - 1, v.type as 'list' | 'date' | 'number', v.formula);
    }
  }
  return patch.bytes();
}
