import { checkQuantityLinks, type QuantityLinkDef } from '@nb/markup/quantityLink';
import type { CellValue } from '../sheetsync/xlsxRead';

/**
 * Quantity Link definitions kept in the workbook itself, so they travel with it: another estimator
 * who links the same workbook to the same drawing set gets the links back. They live on a very
 * hidden sheet, one row per document:
 *
 *   A: `id:` and the document's id (the hash of the PDF as first added; the prefix keeps Excel from
 *   reading an all-digit hash as a number), B: its file name, C: `pdf:` and the PDF's own permanent
 *   /ID (the first string of the trailer's /ID, which ISO 32000-1 14.4 says stays the same when the
 *   file is updated), when it has one; then the links as JSON, split across cells (Excel holds
 *   32,767 characters in one). JSON starts with `[`, so a row without C reads as before.
 *
 * Row 1 names the sheet's purpose and version. A row is found by the PDF's /ID when exactly one row
 * has it (the drawing saved since, with markups), else by the hash (the same bytes), else by the
 * file name when only one row has it: a guess, so the caller is told (`by: 'name'`) and says so.
 */

export const LINKS_SHEET = '_redcolumn_qlinks';
const TITLE = 'redcolumn Quantity Link definitions';
const VERSION = 2;
const CHUNK = 30_000;

/** Which document the links belong to. */
export interface DocIdentity {
  id: string;
  name: string;
  /** The PDF's permanent /ID as hex; absent or '' when the file has none. */
  pdfId?: string;
}

/** How a document's row was found: by its /ID or hash (certain), or only by its file name (a guess). */
export type MatchedBy = 'pdfId' | 'hash' | 'name';

/** The cells after the file name: an optional `pdf:` cell, then the JSON. */
const pdfCell = (r: readonly CellValue[]) => (text(r[2]).startsWith('pdf:') ? text(r[2]).slice(4) : '');
const jsonCells = (r: readonly CellValue[]) => r.slice(text(r[2]).startsWith('pdf:') ? 3 : 2);

const text = (v: CellValue | undefined) => (v === null || v === undefined ? '' : String(v));

/** The row (0-based, in `rows`) holding this document's links and how it was found, or null. */
function rowOf(rows: readonly (readonly CellValue[])[], doc: DocIdentity): { at: number; by: MatchedBy } | null {
  const only = (match: (r: readonly CellValue[]) => boolean) => {
    const found = rows.flatMap((r, i) => (i > 0 && match(r) ? [i] : []));
    return found.length === 1 ? found[0]! : -1;
  };
  const byPdf = doc.pdfId ? only((r) => pdfCell(r) === doc.pdfId) : -1;
  if (byPdf >= 0) return { at: byPdf, by: 'pdfId' };
  const byHash = rows.findIndex((r, i) => i > 0 && text(r[0]) === `id:${doc.id}`);
  if (byHash >= 0) return { at: byHash, by: 'hash' };
  // Even with another /ID: a new revision of a sheet keeps its file name. The caller says the match is by name only.
  const byName = only((r) => text(r[1]).toLowerCase() === doc.name.toLowerCase());
  return byName >= 0 ? { at: byName, by: 'name' } : null;
}

/** The links the workbook keeps for the document and how its row was found, or null when it keeps none (or the sheet is not one of ours). */
export function findStoredLinks(rows: readonly (readonly CellValue[])[] | undefined, doc: DocIdentity): { links: QuantityLinkDef[]; by: MatchedBy } | null {
  if (!rows?.length || text(rows[0]![0]) !== TITLE) return null;
  const found = rowOf(rows, doc);
  if (!found) return null;
  try {
    return { links: checkQuantityLinks(JSON.parse(jsonCells(rows[found.at]!).map(text).join(''))), by: found.by };
  } catch {
    return null;
  }
}

/** The links the workbook keeps for the document, or null when it keeps none. */
export const readStoredLinks = (rows: readonly (readonly CellValue[])[] | undefined, doc: DocIdentity): QuantityLinkDef[] | null => findStoredLinks(rows, doc)?.links ?? null;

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
  const head = [`id:${doc.id}`, doc.name, ...(doc.pdfId ? [`pdf:${doc.pdfId}`] : [])];
  const row = [...head, ...(parts.length ? parts : ['[]'])];
  const at = ours ? (rowOf(rows!, doc)?.at ?? -1) : -1;
  if (at >= 0) {
    const was = table[at]!;
    if (head.every((h, i) => was[i] === h) && (head.length === 3 || !pdfCell(was)) && jsonCells(was).join('') === json) return null;
    // Cells past the new JSON are cleared, so a shorter list does not keep the old one's tail.
    table[at] = [...row, ...Array.from({ length: Math.max(0, was.length - row.length) }, () => '')];
  } else if (links.length) table.push(row);
  // A workbook that never had links for the document gets no sheet just for an empty list.
  else return null;
  return table;
}
