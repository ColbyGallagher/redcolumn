/**
 * Proposing and checking how a new revision's pages continue a document's sheets. Pure: no
 * database, so the rules are tested on their own. The routes in `sheetMatchRoutes.ts` read the
 * inputs and write what a person confirms.
 *
 * The proposal is only a suggestion. Rules, in order:
 *  1. A page whose sheet number (read on the client) matches an earlier sheet's number, compared
 *     by {@link sheetNumberKey}, continues that sheet. High confidence.
 *  2. A page with no sheet number read continues the sheet whose latest earlier page was at the
 *     same position and of the same size. Low confidence: pages are inserted and reordered.
 *  3. A page with a sheet number that no earlier sheet has starts a new sheet with that number.
 *  4. Anything else is left without a sheet, as a first revision's unnumbered pages are.
 * A sheet continues on at most one page; a second page with the same number is left for a person.
 */

export const MAX_SHEET_NUMBER_LENGTH = 64;
export const MAX_SHEET_TITLE_LENGTH = 256;
/** Two page sizes within this many points of each other are the same size. */
export const SAME_SIZE_TOLERANCE = 1;

/**
 * The form two sheet numbers are compared in: case, surrounding space, space inside, dash
 * variants and trailing punctuation do not matter ("a - 101." and "A-101" are the same sheet).
 * Null when nothing is left.
 */
export function sheetNumberKey(text: string): string | null {
  const key = text
    .normalize('NFKC')
    .toUpperCase()
    .replace(/[‐-―−]/g, '-')
    .replace(/\s+/g, '')
    .replace(/[:,;.]+$/, '');
  return key || null;
}

export interface ExistingSheet {
  id: string;
  sheetNumber: string;
  title: string | null;
}

/** An earlier sheet's most recent page: where it was and how big. */
export interface LatestSheetPage {
  sheetId: string;
  position: number;
  width: number;
  height: number;
}

export interface NewPage {
  id: string;
  position: number;
  width: number;
  height: number;
}

export interface DetectedSheet {
  pageIndex: number;
  sheetNumber: string;
  title: string | null;
}

export type SheetChoice =
  | { kind: 'sheet'; sheetId: string }
  | { kind: 'new'; sheetNumber: string; title: string | null }
  | { kind: 'none' };

export type MatchReason =
  /** The page's sheet number is an earlier sheet's. */
  | 'sheet_number'
  /** No number was read; an earlier sheet's latest page was at this position and this size. */
  | 'position_and_size'
  /** The page's sheet number is not an earlier sheet's. */
  | 'new_number'
  /** Another page of this revision already has this sheet number. */
  | 'duplicate_number'
  /** No number was read and no earlier page matches it. */
  | 'no_number';

export interface ProposedRow {
  pageId: string;
  position: number;
  detectedNumber: string | null;
  detectedTitle: string | null;
  choice: SheetChoice;
  /** How sure the proposal is of a match to an earlier sheet; null when it proposes none. */
  confidence: 'high' | 'low' | null;
  reason: MatchReason;
}

export interface SheetMatchProposal {
  rows: ProposedRow[];
  /** Sheets with a page in an earlier revision that no page of the new revision continues, in the order given. */
  missingSheetIds: string[];
}

const sameSize = (a: { width: number; height: number }, b: { width: number; height: number }) =>
  Math.abs(a.width - b.width) <= SAME_SIZE_TOLERANCE && Math.abs(a.height - b.height) <= SAME_SIZE_TOLERANCE;

export function proposeSheetMatches(input: {
  pages: readonly NewPage[];
  detected: readonly DetectedSheet[];
  sheets: readonly ExistingSheet[];
  /**
   * Each sheet's page in the most recent earlier revision that has one, most recent revisions
   * first: where two sheets' latest pages share a position, the more recent one is proposed.
   */
  latestPages: readonly LatestSheetPage[];
}): SheetMatchProposal {
  const pages = [...input.pages].sort((a, b) => a.position - b.position);
  const detectedByPage = new Map<number, DetectedSheet>();
  for (const d of input.detected) detectedByPage.set(d.pageIndex, d);

  const sheetByKey = new Map<string, ExistingSheet>();
  for (const sheet of input.sheets) {
    const key = sheetNumberKey(sheet.sheetNumber);
    if (key && !sheetByKey.has(key)) sheetByKey.set(key, sheet);
  }

  const used = new Set<string>();
  const usedKeys = new Set<string>();
  const rows = new Map<string, ProposedRow>();

  // 1 and 3: by number, in page order, so the first page with a number has it.
  for (const page of pages) {
    const detected = detectedByPage.get(page.position);
    const key = detected ? sheetNumberKey(detected.sheetNumber) : null;
    if (!detected || !key) continue;
    const base = { pageId: page.id, position: page.position, detectedNumber: detected.sheetNumber, detectedTitle: detected.title };
    if (usedKeys.has(key)) {
      rows.set(page.id, { ...base, choice: { kind: 'none' }, confidence: null, reason: 'duplicate_number' });
      continue;
    }
    usedKeys.add(key);
    const sheet = sheetByKey.get(key);
    if (sheet) {
      used.add(sheet.id);
      rows.set(page.id, { ...base, choice: { kind: 'sheet', sheetId: sheet.id }, confidence: 'high', reason: 'sheet_number' });
    } else {
      rows.set(page.id, {
        ...base,
        choice: { kind: 'new', sheetNumber: detected.sheetNumber, title: detected.title },
        confidence: null,
        reason: 'new_number',
      });
    }
  }

  // 2 and 4: pages with no number, against sheets no number claimed.
  const earlierSheets = new Set(input.latestPages.map((p) => p.sheetId));
  const latestByPosition = new Map<number, LatestSheetPage[]>();
  for (const p of input.latestPages) {
    const list = latestByPosition.get(p.position) ?? [];
    list.push(p);
    latestByPosition.set(p.position, list);
  }
  for (const page of pages) {
    if (rows.has(page.id)) continue;
    const base = { pageId: page.id, position: page.position, detectedNumber: null, detectedTitle: null };
    const candidate = (latestByPosition.get(page.position) ?? []).find((p) => !used.has(p.sheetId) && sameSize(p, page));
    if (candidate) {
      used.add(candidate.sheetId);
      rows.set(page.id, { ...base, choice: { kind: 'sheet', sheetId: candidate.sheetId }, confidence: 'low', reason: 'position_and_size' });
    } else {
      rows.set(page.id, { ...base, choice: { kind: 'none' }, confidence: null, reason: 'no_number' });
    }
  }

  return {
    rows: pages.map((p) => rows.get(p.id)!),
    missingSheetIds: input.sheets.filter((s) => earlierSheets.has(s.id) && !used.has(s.id)).map((s) => s.id),
  };
}

export interface ConfirmedRow {
  pageId: string;
  choice: SheetChoice;
}

export type ConfirmationError =
  | 'invalid_rows'
  | 'unknown_page'
  | 'page_repeated'
  | 'page_missing'
  | 'unknown_sheet'
  | 'sheet_chosen_twice'
  | 'invalid_sheet_number'
  | 'invalid_sheet_title'
  | 'sheet_number_exists'
  | 'sheet_number_repeated';

/**
 * Reads and checks a person's confirmation: one choice for every page of the revision, each
 * earlier sheet on at most one page, and new sheet numbers that no sheet of the document has.
 */
export function parseConfirmation(
  raw: unknown,
  pageIds: readonly string[],
  sheets: readonly ExistingSheet[],
): { ok: true; rows: ConfirmedRow[] } | { ok: false; error: ConfirmationError } {
  if (!Array.isArray(raw) || raw.length > pageIds.length) return { ok: false, error: 'invalid_rows' };
  const pageSet = new Set(pageIds);
  const sheetIds = new Set(sheets.map((s) => s.id));
  const existingKeys = new Set(sheets.map((s) => sheetNumberKey(s.sheetNumber)));
  const seenPages = new Set<string>();
  const seenSheets = new Set<string>();
  const newKeys = new Set<string>();
  const rows: ConfirmedRow[] = [];

  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return { ok: false, error: 'invalid_rows' };
    const { pageId, choice } = item as { pageId?: unknown; choice?: unknown };
    if (typeof pageId !== 'string' || !choice || typeof choice !== 'object') return { ok: false, error: 'invalid_rows' };
    if (!pageSet.has(pageId)) return { ok: false, error: 'unknown_page' };
    if (seenPages.has(pageId)) return { ok: false, error: 'page_repeated' };
    seenPages.add(pageId);

    const c = choice as { kind?: unknown; sheetId?: unknown; sheetNumber?: unknown; title?: unknown };
    if (c.kind === 'none') {
      rows.push({ pageId, choice: { kind: 'none' } });
    } else if (c.kind === 'sheet') {
      if (typeof c.sheetId !== 'string' || !sheetIds.has(c.sheetId)) return { ok: false, error: 'unknown_sheet' };
      if (seenSheets.has(c.sheetId)) return { ok: false, error: 'sheet_chosen_twice' };
      seenSheets.add(c.sheetId);
      rows.push({ pageId, choice: { kind: 'sheet', sheetId: c.sheetId } });
    } else if (c.kind === 'new') {
      if (typeof c.sheetNumber !== 'string') return { ok: false, error: 'invalid_sheet_number' };
      const sheetNumber = c.sheetNumber.trim();
      const key = sheetNumberKey(sheetNumber);
      if (!key || sheetNumber.length > MAX_SHEET_NUMBER_LENGTH) return { ok: false, error: 'invalid_sheet_number' };
      let title: string | null = null;
      if (c.title !== undefined && c.title !== null) {
        if (typeof c.title !== 'string' || c.title.trim().length > MAX_SHEET_TITLE_LENGTH) return { ok: false, error: 'invalid_sheet_title' };
        title = c.title.trim() || null;
      }
      if (existingKeys.has(key)) return { ok: false, error: 'sheet_number_exists' };
      if (newKeys.has(key)) return { ok: false, error: 'sheet_number_repeated' };
      newKeys.add(key);
      rows.push({ pageId, choice: { kind: 'new', sheetNumber, title } });
    } else {
      return { ok: false, error: 'invalid_rows' };
    }
  }
  if (seenPages.size !== pageSet.size) return { ok: false, error: 'page_missing' };
  return { ok: true, rows };
}
