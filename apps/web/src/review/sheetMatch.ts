import type { SheetInfo } from '@nb/sheets';
import { ServerClientError } from '../connect/client.ts';
import { defaultFetch, getJson, responseError, revisionPath, type FetchLike, type RevisionTarget } from './documentsApi.ts';
import type { SheetSuggestion } from './upload.ts';

/**
 * A new revision's pages and the sheets they continue: what the server proposes, and what a
 * person with document control confirms. Pure apart from the two calls at the end.
 */

/** The server's limits on a sheet number and title (services/server/src/sheetMatch.ts). */
const MAX_SHEET_NUMBER_LENGTH = 64;
const MAX_SHEET_TITLE_LENGTH = 256;
/** The most suggestions the server takes with one upload. */
const MAX_SUGGESTIONS = 5_000;
/**
 * The most bytes of JSON the suggestions may take: the server refuses a request over 1 MiB
 * (1,048,576 bytes), and this leaves room for the rest of the upload's fields.
 */
const MAX_SUGGESTIONS_BYTES = 800_000;

export type SheetChoice =
  | { kind: 'sheet'; sheetId: string }
  | { kind: 'new'; sheetNumber: string; title: string | null }
  | { kind: 'none' };

export type MatchReason = 'sheet_number' | 'position_and_size' | 'new_number' | 'duplicate_number' | 'no_number';

export interface SheetMatchRow {
  pageId: string;
  position: number;
  detectedNumber: string | null;
  detectedTitle: string | null;
  choice: SheetChoice;
  confidence: 'high' | 'low' | null;
  /** Null once confirmed. */
  reason: MatchReason | null;
}

export interface SheetMatchView {
  revisionId: string;
  state: 'proposed' | 'confirmed';
  confirmedAt: string | null;
  canConfirm: boolean;
  sheets: { id: string; sheetNumber: string; title: string | null }[];
  rows: SheetMatchRow[];
  /** Earlier sheets that no page of this revision continues. */
  missingSheetIds: string[];
}

/**
 * The label a new revision most likely takes after `labels` (oldest first): one more than the
 * highest when all are whole numbers, the next letter after a single letter, or the trailing
 * number of the latest one counted on with its zero padding ("P01" to "P02"). Empty when none of
 * these fit, for the person to type.
 */
export function nextRevisionLabel(labels: readonly string[]): string {
  const trimmed = labels.map((l) => l.trim()).filter(Boolean);
  if (trimmed.length === 0) return '1';
  if (trimmed.every((l) => /^\d+$/.test(l))) return String(Math.max(...trimmed.map(Number)) + 1);
  const last = trimmed[trimmed.length - 1]!;
  if (/^[A-Ya-y]$/.test(last)) return String.fromCharCode(last.charCodeAt(0) + 1);
  const numbered = /^(.*?)(\d+)$/.exec(last);
  if (numbered) {
    const next = String(Number(numbered[2]) + 1);
    return numbered[1] + next.padStart(numbered[2]!.length, '0');
  }
  return '';
}

/** The sheet numbers read from a file's pages, in the form the upload sends them. */
export function suggestionsFromSheets(sheets: readonly (Pick<SheetInfo, 'number' | 'title'> | null | undefined)[]): SheetSuggestion[] {
  const out: SheetSuggestion[] = [];
  sheets.forEach((sheet, pageIndex) => {
    const sheetNumber = sheet?.number?.trim();
    if (!sheetNumber || sheetNumber.length > MAX_SHEET_NUMBER_LENGTH) return;
    const title = sheet?.title?.trim() || null;
    out.push({ pageIndex, sheetNumber, title: title && title.length <= MAX_SHEET_TITLE_LENGTH ? title : null });
  });
  const kept = out.slice(0, MAX_SUGGESTIONS);
  return fitSuggestions(kept);
}

const jsonBytes = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).length;

/** A very large set drops its titles, then its last pages, rather than have the server refuse the upload. */
function fitSuggestions(suggestions: SheetSuggestion[]): SheetSuggestion[] {
  if (jsonBytes(suggestions) <= MAX_SUGGESTIONS_BYTES) return suggestions;
  const untitled = suggestions.map((s) => ({ ...s, title: null }));
  // The opening bracket; each entry is then followed by a comma or the closing bracket.
  let size = 1;
  let count = 0;
  for (const suggestion of untitled) {
    size += jsonBytes(suggestion) + 1;
    if (size > MAX_SUGGESTIONS_BYTES) break;
    count += 1;
  }
  return untitled.slice(0, count);
}

/** A choice as the value of a `<select>` option. */
export function choiceValue(choice: SheetChoice): string {
  return choice.kind === 'sheet' ? `sheet:${choice.sheetId}` : choice.kind;
}

/** The choice a `<select>` value stands for on this row; a new sheet takes the number read on the page. */
export function choiceFromValue(value: string, row: Pick<SheetMatchRow, 'detectedNumber' | 'detectedTitle' | 'choice'>): SheetChoice {
  if (value.startsWith('sheet:')) return { kind: 'sheet', sheetId: value.slice('sheet:'.length) };
  if (value === 'new') {
    if (row.choice.kind === 'new') return row.choice;
    return { kind: 'new', sheetNumber: row.detectedNumber ?? '', title: row.detectedTitle };
  }
  return { kind: 'none' };
}

/**
 * The form two sheet numbers are compared in. The same rules as `sheetNumberKey` in
 * services/server/src/sheetMatch.ts, which the web app may not import; both are tested with the
 * same cases.
 */
export function sheetNumberKey(text: string): string | null {
  const key = text
    .normalize('NFKC')
    .toUpperCase()
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/\s+/g, '')
    .replace(/[:,;.]+$/, '');
  return key || null;
}

/**
 * The pages whose choice cannot be confirmed as it stands: a sheet chosen for more than one page,
 * a new sheet with no number, or a new number that another page or an earlier sheet already has.
 * The server checks again; this is so the person sees it before sending.
 */
export function choiceProblems(
  choices: ReadonlyMap<string, SheetChoice>,
  sheets: readonly { sheetNumber: string }[],
): Set<string> {
  const problems = new Set<string>();
  const bySheet = new Map<string, string[]>();
  const byNumber = new Map<string, string[]>();
  const existing = new Set(sheets.map((s) => sheetNumberKey(s.sheetNumber)));
  for (const [pageId, choice] of choices) {
    if (choice.kind === 'sheet') bySheet.set(choice.sheetId, [...(bySheet.get(choice.sheetId) ?? []), pageId]);
    if (choice.kind === 'new') {
      const key = sheetNumberKey(choice.sheetNumber);
      if (!key || choice.sheetNumber.trim().length > MAX_SHEET_NUMBER_LENGTH || existing.has(key)) problems.add(pageId);
      else byNumber.set(key, [...(byNumber.get(key) ?? []), pageId]);
    }
  }
  for (const pages of [...bySheet.values(), ...byNumber.values()]) if (pages.length > 1) for (const p of pages) problems.add(p);
  return problems;
}

/** Refusals that mean the view is out of date: it is read again. */
const STALE_CODES: ReadonlySet<string> = new Set(['already_confirmed', 'sheet_number_exists', 'unknown_sheet']);

export const isStaleMatchError = (err: unknown): boolean => err instanceof ServerClientError && STALE_CODES.has(err.code);

/**
 * The choices to show on a view read again after a refusal: the person's own where they can still
 * be made, otherwise the view's. A confirmed view shows only what was confirmed.
 */
export function reconcileChoices(view: SheetMatchView, mine: ReadonlyMap<string, SheetChoice>): Map<string, SheetChoice> {
  const ids = new Set(view.sheets.map((s) => s.id));
  const numbers = new Set(view.sheets.map((s) => sheetNumberKey(s.sheetNumber)));
  return new Map(
    view.rows.map((row) => {
      const own = view.state === 'proposed' ? mine.get(row.pageId) : undefined;
      const valid =
        !!own &&
        (own.kind === 'sheet' ? ids.has(own.sheetId) : own.kind === 'new' ? !numbers.has(sheetNumberKey(own.sheetNumber)) : true);
      return [row.pageId, valid ? own : row.choice];
    }),
  );
}

const matchPath = (target: RevisionTarget) => `${revisionPath(target)}/sheet-match`;

export function getSheetMatch(target: RevisionTarget, fetchImpl?: FetchLike): Promise<SheetMatchView> {
  return getJson<SheetMatchView>(matchPath(target), fetchImpl);
}

export async function confirmSheetMatch(
  target: RevisionTarget,
  rows: readonly { pageId: string; choice: SheetChoice }[],
  fetchImpl: FetchLike = defaultFetch,
): Promise<SheetMatchView> {
  const res = await fetchImpl(matchPath(target), {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ rows }),
  });
  if (!res.ok) throw await responseError(res);
  return (await res.json()) as SheetMatchView;
}
