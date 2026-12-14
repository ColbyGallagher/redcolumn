import { checkQuantityLinks, type QuantityLinkDef } from '@nb/markup/quantityLink';
import type { CellValue } from '../sheetsync/xlsxRead';

/**
 * Quantity Link definitions kept in the workbook itself, so they travel with it: another estimator
 * who links the same workbook to the same drawing set gets the links back. They live on a very
 * hidden sheet, one row per document:
 *
 *   A: `id:` and the document's id (the hash of the PDF as first added; the prefix keeps Excel from
 *   reading an all-digit hash as a number), B: its file name,
 *   C onwards: the links as JSON, split across cells (Excel holds 32,767 characters in one).
 *
 * Row 1 names the sheet's purpose and version. A row is found by the id, else by the file name when
 * only one row has it (the same drawings added on another computer after they were saved).
 */

export const LINKS_SHEET = '_redcolumn_qlinks';
const TITLE = 'redcolumn Quantity Link definitions';
const VERSION = 1;
const CHUNK = 30_000;

/** Which document the links belong to. */
export interface DocIdentity {
  id: string;
  name: string;
}

const text = (v: CellValue | undefined) => (v === null || v === undefined ? '' : String(v));

/** The row (0-based, in `rows`) holding this document's links, or -1. */
function rowOf(rows: readonly (readonly CellValue[])[], doc: DocIdentity): number {
  const at = rows.findIndex((r, i) => i > 0 && text(r[0]) === `id:${doc.id}`);
  if (at >= 0) return at;
  const named = rows.flatMap((r, i) => (i > 0 && text(r[1]).toLowerCase() === doc.name.toLowerCase() ? [i] : []));
  return named.length === 1 ? named[0]! : -1;
}

/** The links the workbook keeps for the document, or null when it keeps none (or the sheet is not one of ours). */
export function readStoredLinks(rows: readonly (readonly CellValue[])[] | undefined, doc: DocIdentity): QuantityLinkDef[] | null {
  if (!rows?.length || text(rows[0]![0]) !== TITLE) return null;
  const at = rowOf(rows, doc);
  if (at < 0) return null;
  try {
    return checkQuantityLinks(JSON.parse(rows[at]!.slice(2).map(text).join('')));
  } catch {
    return null;
  }
}

/**
 * The sheet with the document's row set to `links` (other documents' rows kept), or null when it
 * already holds exactly these links, so an unchanged workbook is not written again.
 */
export function storedLinksTable(rows: readonly (readonly CellValue[])[] | undefined, doc: DocIdentity, links: readonly QuantityLinkDef[]): string[][] | null {
  const ours = rows?.length && text(rows[0]![0]) === TITLE;
  const table: string[][] = ours ? rows!.map((r) => r.map(text)) : [[TITLE, String(VERSION)]];
  const json = JSON.stringify(links);
  const parts: string[] = [];
  for (let i = 0; i < json.length; i += CHUNK) parts.push(json.slice(i, i + CHUNK));
  const row = [`id:${doc.id}`, doc.name, ...(parts.length ? parts : ['[]'])];
  const at = ours ? rowOf(rows!, doc) : -1;
  if (at >= 0) {
    const was = table[at]!;
    if (was[0] === row[0] && was[1] === row[1] && was.slice(2).join('') === json) return null;
    // Cells past the new JSON are cleared, so a shorter list does not keep the old one's tail.
    table[at] = [...row, ...Array.from({ length: Math.max(0, was.length - row.length) }, () => '')];
  } else if (links.length) table.push(row);
  // A workbook that never had links for the document gets no sheet just for an empty list.
  else return null;
  return table;
}
