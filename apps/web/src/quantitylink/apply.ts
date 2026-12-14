import { msg } from '@nb/i18n';
import { quantityTotal, targetText, type QuantityLinkDef, type QuantityRecord } from '@nb/markup/quantityLink';
import { colLetters, WorkbookPatch, XlsxPatchError } from '../sheetsync/xlsxPatch';
import { findSheet, readWorkbook } from '../sheetsync/xlsxRead';
import { findStoredLinks, LINKS_SHEET, storedLinksTable, type DocIdentity, type MatchedBy } from './workbookStore';

/** What became of one link at an update: the value written and where, or why its cell was left as it was. */
export type LinkOutcome = { ok: true; value: number; unit: string; matched: number; where: string } | { ok: false; problem: string };

/** The cells an update writes, the workbook with them written in, and each link's outcome. */
export interface LinkPlan {
  /** Cells to write; `hidden`: on the very hidden sheet of link definitions, made when missing. */
  cells: { sheet: string; cell: string; value: number | string; hidden?: boolean }[];
  /** The workbook with every written cell in it (for a closed workbook). */
  bytes: Uint8Array;
  outcomes: Map<string, LinkOutcome>;
}

/** Why a total could not be worked out, in words. */
export function totalProblem(error: 'mixedUnits' | 'badPages', units?: readonly string[]): string {
  if (error === 'badPages') return msg('The page range cannot be read: write pages as 1-3, 5, 8-.');
  return msg('The matching markups are measured in different units ({units}), which are not added together.', { units: (units ?? []).join(', ') });
}

/**
 * Works out every link's total and writes it into the workbook's bytes. A link whose total cannot be
 * worked out, whose cell or name the workbook does not have, or whose cell holds a formula, is left
 * out: its cell keeps what it had, and its outcome says why.
 */
export async function planLinks(bytes: Uint8Array, links: readonly QuantityLinkDef[], records: readonly QuantityRecord[], doc?: DocIdentity): Promise<LinkPlan> {
  const patch = await WorkbookPatch.open(bytes);
  const sheets = patch.sheetNames();
  const outcomes = new Map<string, LinkOutcome>();
  const cells: LinkPlan['cells'] = [];
  const taken = new Map<string, string>();
  for (const link of links) {
    const total = quantityTotal(records, link.filter, link.total);
    if (!total.ok) {
      outcomes.set(link.id, { ok: false, problem: totalProblem(total.error, total.units) });
      continue;
    }
    let target: { sheet: string; cell: string };
    try {
      if ('name' in link.target) {
        const found = await patch.resolveName(link.target.name);
        if (!found) {
          outcomes.set(link.id, { ok: false, problem: msg('The workbook has no name “{name}”.', { name: link.target.name }) });
          continue;
        }
        target = found;
      } else target = link.target;
    } catch (err) {
      outcomes.set(link.id, { ok: false, problem: err instanceof Error ? err.message : String(err) });
      continue;
    }
    // Excel's own spelling of the sheet name, for writing through Excel.
    const sheet = sheets.find((s) => s.toLowerCase() === target.sheet.toLowerCase());
    if (!sheet) {
      outcomes.set(link.id, { ok: false, problem: msg('The workbook has no sheet named “{name}”.', { name: target.sheet }) });
      continue;
    }
    const key = `${sheet.toLowerCase()}!${target.cell}`;
    if (taken.has(key)) {
      outcomes.set(link.id, { ok: false, problem: msg('Another link already writes {cell}.', { cell: targetText({ sheet, cell: target.cell }) }) });
      continue;
    }
    try {
      await patch.setCells(sheet, [{ cell: target.cell, value: total.value }]);
    } catch (err) {
      if (!(err instanceof XlsxPatchError)) throw err;
      outcomes.set(link.id, { ok: false, problem: err.message });
      continue;
    }
    taken.set(key, link.id);
    cells.push({ sheet, cell: target.cell, value: total.value });
    outcomes.set(link.id, { ok: true, value: total.value, unit: total.unit, matched: total.matched, where: targetText({ sheet, cell: target.cell }) });
  }
  // The definitions go into the workbook too, so they travel with it; written only when they changed.
  if (doc) {
    const table = storedLinksTable(findSheet(await readWorkbook(bytes), LINKS_SHEET)?.rows, doc, links);
    if (table) {
      await patch.replaceSheet(LINKS_SHEET, table, 'veryHidden');
      table.forEach((row, r) => row.forEach((value, c) => cells.push({ sheet: LINKS_SHEET, cell: `${colLetters(c + 1)}${r + 1}`, value, hidden: true })));
    }
  }
  return { cells, bytes: cells.length ? patch.bytes() : bytes, outcomes };
}

/** The links a workbook keeps for the document and how its row was found, or null when it keeps none. */
export async function findStoredLinksIn(bytes: Uint8Array, doc: DocIdentity): Promise<{ links: QuantityLinkDef[]; by: MatchedBy } | null> {
  return findStoredLinks(findSheet(await readWorkbook(bytes), LINKS_SHEET)?.rows, doc);
}

/** The links a workbook keeps for the document, or null when it keeps none. */
export async function storedLinksIn(bytes: Uint8Array, doc: DocIdentity): Promise<QuantityLinkDef[] | null> {
  return (await findStoredLinksIn(bytes, doc))?.links ?? null;
}

/** The SHA-256 of bytes, as hex: tells the desktop app which file the update was made from. */
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as BufferSource);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
