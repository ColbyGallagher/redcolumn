import { escapeRegExp } from './escapeRegExp.ts';
import { scoreEvidence, type EvidenceKey } from './confidence.ts';
import { isDrawingNumberShape } from './detect.ts';
import { templateRegex } from './standard.ts';
import type { PageText, Word } from './types.ts';

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * What a reference points at, read from the drawings. Kinds are added as something detects them
 * (chainage: chainage.ts); a saved kind this build does not know imports as
 * a detail or sheet link (see import.ts).
 */
export type LinkKind = 'detail' | 'section' | 'elevation' | 'enlargedPlan' | 'sheet' | 'matchline' | 'chainage';

/** How each kind reads in lists and tool results. */
export const LINK_KINDS: Record<LinkKind, string> = {
  detail: 'Detail',
  section: 'Section',
  elevation: 'Elevation',
  enlargedPlan: 'Enlarged plan',
  sheet: 'Sheet',
  matchline: 'Match line',
  chainage: 'Chainage',
};

export function isLinkKind(value: unknown): value is LinkKind {
  return typeof value === 'string' && Object.hasOwn(LINK_KINDS, value);
}

export interface DetectedLink {
  /** Stable across re-detection (page + label + rounded position), so review decisions stick. */
  id: string;
  pageIndex: number;
  /** Clickable area on the source page, in page space. */
  rect: Rect;
  /** Callout text as it reads, e.g. `3/C-501` or `C-102`. */
  label: string;
  kind: LinkKind;
  /** Detail or section identifier, for detail, section, elevation and enlarged-plan links. */
  detail: string | null;
  targetPage: number;
  /** Where the referenced detail sits on the target page; null means "the whole sheet". */
  targetRect: Rect | null;
  /** 0..1 */
  confidence: number;
  /** What the confidence was worked out from (see confidence.ts); absent on links saved or taught before it was kept. */
  evidence?: EvidenceKey[];
  /** Why it was proposed, in the proposer's words (an AI assistant's reasoning); absent otherwise. */
  note?: string;
}

/** Civil sets letter sections AA, BB, CC: the same letter twice, never two different letters (TO, OF). */
const DOUBLED = 'AA|BB|CC|DD|EE|FF|GG|HH|II|JJ|KK|LL|MM|NN|OO|PP|QQ|RR|SS|TT|UU|VV|WW|XX|YY|ZZ';
/**
 * Detail/section identifiers in callout bubbles and titles: 3, 12, 3A, A, B2, AA; section titles
 * repeat theirs (A-A, 1-1). Shared with taught marks, so both read the same identifiers.
 */
export const DETAIL_ID = new RegExp(`^(?:(\\d{1,3}[A-Z]?|[A-Z]\\d{0,2})(?:[-–—/]\\1)?|${DOUBLED})$`);

/** The identifier a callout or title names: a section title's A-A is the cut mark's A. AA stays AA (the section after Z). */
export function detailId(text: string): string {
  return cleanWord(text).replace(/^(.+?)[-–—/]\1$/, '$1');
}
/** Sheet-number shape (same as sheet detection) for slash references. */
const SHEET_PART = '[A-Z]{1,3}[-.]?\\d{1,4}(?:[.-]\\d{1,3})?[A-Z]?';
/** `3/C-501`, `DETAIL 3/C-501`, `A/S-301`. */
const SLASH_REF = new RegExp(`^(\\d{1,3}[A-Z]?|[A-Z]\\d{0,2}|${DOUBLED})\\/(${SHEET_PART})$`);

function union(a: Rect, b: Rect): Rect {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
}

function wordRect(w: Word, pad = 0): Rect {
  return { x: w.x0 - pad, y: w.y0 - pad, w: w.x1 - w.x0 + pad * 2, h: w.y1 - w.y0 + pad * 2 };
}

function median(values: number[]): number {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
}

const TRAILING = new Set([',', ';', ':', '.', ')']);
/** A word without trailing punctuation or opening brackets (trimmed by hand: a `[...]+$` regex is slow on long runs). */
const cleanWord = (t: string) => {
  const s = t.trim().toUpperCase();
  let end = s.length;
  while (end > 0 && TRAILING.has(s[end - 1]!)) end--;
  let start = 0;
  while (start < end && s[start] === '(') start++;
  return s.slice(start, end);
};

/**
 * Looks up sheet numbers the way people write them. Exact text first; then ignoring separators
 * (C-501 vs C501), but only where that is unambiguous within the set. With `short`, also the
 * last segment of a long document number (`300082` for KST1RDS-ACMEA-0508-BR-DRG-300082), as
 * section and detail bubbles abbreviate it; callers only allow that where the context says callout.
 */
export class SheetLookup {
  private exact = new Map<string, number>();
  private loose = new Map<string, number | null>();
  private tail = new Map<string, number | null>();

  /** `calloutPart`: the part of a drawing number callouts cite, when a drawing standard says which (else the last). */
  constructor(sheetNumbers: readonly (string | null)[], calloutPart: number | null = null) {
    sheetNumbers.forEach((n, pageIndex) => {
      if (!n) return;
      const key = n.trim().toUpperCase();
      if (!this.exact.has(key)) this.exact.set(key, pageIndex);
      const l = key.replace(/[-.\s]/g, '');
      this.loose.set(l, this.loose.has(l) && this.loose.get(l) !== pageIndex ? null : pageIndex);
      const parts = key.split(/[-.\s_/]+/);
      const t = calloutPart === null ? parts[parts.length - 1]! : (parts[calloutPart] ?? '');
      if (parts.length > 1 && t.length >= (calloutPart === null ? 3 : 1) && /\d/.test(t)) this.tail.set(t, this.tail.has(t) && this.tail.get(t) !== pageIndex ? null : pageIndex);
    });
  }

  find(text: string, short = false): number | null {
    const key = cleanWord(text);
    const found = this.exact.get(key) ?? this.loose.get(key.replace(/[-.\s]/g, ''));
    if (found !== undefined && found !== null) return found;
    return (short && !this.exact.has(key) ? this.tail.get(key) : null) ?? null;
  }
}

/**
 * On the target sheet, where the detail titled `detail` is drawn. Detail titles repeat the
 * callout's identifier in a larger bubble, usually with the sheet's own number beneath it and the
 * detail name to its right.
 */
export function findDetailTitle(page: PageText, detail: string, ownNumber: string | null, lookup: SheetLookup, selfPage: number): Word | null {
  const med = median(page.words.map((w) => w.size)) || 1;
  let best: { w: Word; score: number } | null = null;
  for (const w of page.words) {
    if (detailId(w.text) !== detail) continue;
    // Everything in the lower half of a bubble around this identifier; stray labels can sit there too.
    const below = page.words.filter((o) => o !== w && o.y0 >= w.y1 - w.size * 0.3 && o.y0 - w.y1 < w.size * 1.2 && Math.abs((o.x0 + o.x1) / 2 - (w.x0 + w.x1) / 2) < Math.max(w.x1 - w.x0, o.x1 - o.x0));
    // A bubble whose lower half names another sheet is a callout, not this detail's title.
    if (below.some((o) => { const p = lookup.find(o.text, true); return p !== null && p !== selfPage; })) continue;
    let score = w.size / med;
    if (ownNumber && below.some((o) => cleanWord(o.text) === ownNumber.toUpperCase() || lookup.find(o.text, true) === selfPage)) score += 2;
    const titleRight = page.words.some((o) => o.x0 > w.x1 && o.x0 - w.x1 < w.size * 4 && Math.abs(o.y1 - w.y1) < w.size && /^[A-Z][A-Z\s&-]{3,}$/.test(o.text));
    if (titleRight) score += 1;
    // Ties go to the larger bubble: detail titles are drawn bigger than the callouts to them.
    if (!best || score > best.score || (score === best.score && w.size > best.w.size)) best = { w, score };
  }
  return best && best.score >= 1.8 ? best.w : null;
}

/**
 * On the target sheet, a bubble with the same identifier that points back at the source sheet:
 * where a section title names the sheet it is cut on, that sheet carries the matching cut marker.
 */
function findCutMarker(page: PageText, detail: string, lookup: SheetLookup, sourcePage: number): Word | null {
  for (const w of page.words) {
    if (detailId(w.text) !== detail) continue;
    const back = page.words.some(
      (o) => o !== w && o.y0 >= w.y1 - w.size * 0.3 && o.y0 - w.y1 < w.size * 1.2 && Math.abs((o.x0 + o.x1) / 2 - (w.x0 + w.x1) / 2) < Math.max(w.x1 - w.x0, o.x1 - o.x0) && lookup.find(o.text, true) === sourcePage,
    );
    if (back) return w;
  }
  return null;
}

/** Frames the area around a section cut marker. */
function cutFrame(marker: Word): Rect {
  const s = marker.size;
  return { x: marker.x0 - s * 20, y: marker.y0 - s * 12, w: s * 40, h: s * 24 };
}

/** Frames a detail title bubble and the area above it, where the detail itself is drawn. */
export function detailFrame(title: Word): Rect {
  const s = title.size;
  return { x: title.x0 - s * 4, y: title.y0 - s * 20, w: s * 40, h: s * 24 };
}

/** The words on the same row as `w`, in reading order, within `reach` text heights either side. */
function rowText(page: PageText, w: Word, reach: number): string {
  return page.words
    .filter((o) => Math.abs(o.y1 - w.y1) < w.size * 0.5 && o.x1 > w.x0 - w.size * reach && o.x0 < w.x1 + w.size * reach)
    .sort((a, b) => a.x0 - b.x0)
    .map((o) => cleanWord(o.text))
    .join(' ');
}

/**
 * What a drawing standard knows about a client's cross-references: the identifiers its bubbles
 * use, the words its titles and match lines are written with, and the part of a drawing number
 * its callouts cite.
 */
export interface LinkHints {
  /** Identifier forms as drawing-number templates (`#`, `@`, `@@`, `@#`); null: the usual forms (DETAIL_ID). */
  ids: string[] | null;
  /** Title words that say what a titled drawing is. */
  titles: { section: string[]; elevation: string[]; enlargedPlan: string[] };
  /** Words that mark a sheet reference as a match line. */
  matchLine: string[];
  /** Which part of a drawing number callouts cite (`300082` of KST1RDS-...-300082); null: the last part. */
  calloutPart: number | null;
}

export const DEFAULT_LINK_HINTS: LinkHints = {
  ids: null,
  titles: { section: ['SECTION'], elevation: ['ELEVATION'], enlargedPlan: ['ENLARGED'] },
  matchLine: ['MATCH LINE', 'MATCH SHEET'],
  calloutPart: null,
};

/** Whether text is a detail or section identifier: one of the standard's forms, else DETAIL_ID. A title's A-A counts as A. */
export function idTest(hints: LinkHints = DEFAULT_LINK_HINTS): (text: string) => boolean {
  if (!hints.ids?.length) return (t) => DETAIL_ID.test(cleanWord(t));
  const forms = hints.ids.map(templateRegex);
  return (t) => {
    const c = cleanWord(t);
    const id = detailId(c);
    return forms.some((f) => f.test(c) || f.test(id));
  };
}

/** Any of `words` as whole words; a phrase also matches run together (`MATCH LINE`, `MATCHLINE`). */
function wordsPattern(words: readonly string[]): RegExp | null {
  const parts = words
    .map((w) => w.trim().toUpperCase())
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  return parts.length ? new RegExp(`\\b(?:${parts.map((w) => w.split(/\s+/).map(escapeRegExp).join('\\s?')).join('|')})\\b`) : null;
}

/**
 * What a titled drawing is, from the words beside its title bubble: `SECTION A-A`, `ELEVATION`,
 * `ENLARGED PLAN`, or the client's own words for them. Anything else titled is a detail.
 */
function titleKinds(hints: LinkHints): (page: PageText, title: Word) => LinkKind {
  const kinds = (['section', 'elevation', 'enlargedPlan'] as const).map((k) => [k, wordsPattern(hints.titles[k])] as const);
  return (page, title) => {
    const text = rowText(page, title, 12);
    return kinds.find(([, p]) => p?.test(text))?.[0] ?? 'detail';
  };
}

/**
 * The words of the label around `w`, in reading order: words written the same way up (drawings
 * turn labels to run along a match line or a road), within `reach` text heights along the line and
 * `lines` lines either side of it. A two-line label (`MATCH LINE CH 280.000` over `ADJOINS DRG
 * C-102`) reads as one.
 */
export function nearbyText(page: PageText, w: Word, reach: number, lines = 0): string {
  const quarter = (o: Word) => ((Math.round((o.angle || 0) / (Math.PI / 2)) % 4) + 4) % 4;
  const q = quarter(w);
  const a = (q * Math.PI) / 2;
  const cos = Math.round(Math.cos(a));
  const sin = Math.round(Math.sin(a));
  // Along the text and across it, for the word's own direction.
  const along = (o: Word) => ((o.x0 + o.x1) / 2) * cos + ((o.y0 + o.y1) / 2) * sin;
  const across = (o: Word) => -((o.x0 + o.x1) / 2) * sin + ((o.y0 + o.y1) / 2) * cos;
  const half = (o: Word) => (Math.abs(cos) ? o.x1 - o.x0 : o.y1 - o.y0) / 2;
  const u = along(w);
  const v = across(w);
  const lineGap = w.size * 1.5;
  const near = page.words.filter((o) => quarter(o) === q && Math.abs(across(o) - v) <= w.size * 0.5 + lines * lineGap && Math.abs(along(o) - u) <= half(w) + half(o) + w.size * reach);
  // Lines first (across), then along each line.
  return near
    .sort((x, y) => Math.round((across(x) - v) / lineGap) - Math.round((across(y) - v) / lineGap) || along(x) - along(y))
    .map((o) => cleanWord(o.text))
    .join(' ');
}

/**
 * A sheet reference on a match line: `MATCH LINE SEE SHEET C-102`, `MATCHLINE STA 12+00`, `MATCH
 * SHEET C-102`, and labels of two lines with the sheet on the second, turned to any quarter.
 */
function matchLines(hints: LinkHints): (page: PageText, w: Word) => boolean {
  const pattern = wordsPattern(hints.matchLine);
  return (page, w) => !!pattern && (pattern.test(rowText(page, w, 30)) || pattern.test(nearbyText(page, w, 30, 1)));
}

/** Where a page's match-line labels are: the first word of each phrase that says match line, once per label. */
export function matchLineLabels(page: PageText, hints: LinkHints = DEFAULT_LINK_HINTS): Word[] {
  const pattern = wordsPattern(hints.matchLine);
  if (!pattern) return [];
  const firsts = new Set(hints.matchLine.map((p) => p.trim().toUpperCase().split(/\s+/)[0]!).filter(Boolean));
  const out: Word[] = [];
  for (const w of page.words) {
    const t = cleanWord(w.text);
    if (![...firsts].some((f) => t === f || t.startsWith(f))) continue;
    if (!pattern.test(nearbyText(page, w, 4))) continue;
    // One per label: a second phrase word of the same label is close by.
    if (out.some((o) => Math.hypot((o.x0 + o.x1) / 2 - (w.x0 + w.x1) / 2, (o.y0 + o.y1) / 2 - (w.y0 + w.y1) / 2) < w.size * 6)) continue;
    out.push(w);
  }
  return out;
}

/** Words that introduce a reference to another drawing: `SEE SHEET 12`, `DRG No. 680`. */
const REFERENCE_WORD = /^(SEE|REFER|SHEET|SHEETS|SHT|DRG|DRGS|DWG|DWGS|DRAWING|DRAWINGS|NO|NOS|NUMBER)\.?$/;

/** Whether the word just before `w` on its line introduces a drawing reference. */
function introducedAsReference(page: PageText, w: Word): boolean {
  let prev: Word | null = null;
  for (const o of page.words) {
    if (o === w || Math.abs(o.y1 - w.y1) > w.size * 0.4 || o.x1 > w.x0 + w.size * 0.2 || w.x0 - o.x1 > w.size * 3) continue;
    if (!prev || o.x1 > prev.x1) prev = o;
  }
  return !!prev && REFERENCE_WORD.test(cleanWord(prev.text));
}

function stableId(pageIndex: number, label: string, r: Rect): string {
  return `${pageIndex}:${label}:${Math.round(r.x / 4)}:${Math.round(r.y / 4)}`;
}

/**
 * Finds hyperlinks between sheets from the text layer:
 * - detail/section bubbles: an identifier stacked above a sheet number (`3` over `C-501`);
 * - slash references: `3/C-501`;
 * - plain sheet references: `SEE SHEET C-102`, the cover-sheet index;
 * - match lines: `MATCH LINE SEE SHEET C-102`, kept apart as `matchline`.
 * Bubbles are typed by the title they point at: a section, an elevation, an enlarged plan, else a detail.
 * Only sheet numbers that exist in the set are linked, which keeps false positives rare. Sheets
 * numbered with bare numbers or short codes (`680`, `1B`, page labels) are only linked where the
 * text says it means a drawing (`SEE SHEET 680`): elsewhere those are addresses, stages, quantities.
 */
export function detectLinks(pages: PageText[], sheetNumbers: readonly (string | null)[], hints: LinkHints = DEFAULT_LINK_HINTS): DetectedLink[] {
  const lookup = new SheetLookup(sheetNumbers, hints.calloutPart);
  const isId = idTest(hints);
  const titleKind = titleKinds(hints);
  const titleWords = (['section', 'elevation', 'enlargedPlan'] as const).map((k) => [k, wordsPattern(hints.titles[k])] as const);
  const onMatchLine = matchLines(hints);
  const links: DetectedLink[] = [];
  const weak = sheetNumbers.map((n) => !!n && !isDrawingNumberShape(n));

  pages.forEach((page, pageIndex) => {
    const own = sheetNumbers[pageIndex]?.toUpperCase() ?? null;
    const used = new Set<Word>();

    const titleCache = new Map<string, Word | null>();
    const resolveDetail = (detail: string, targetPage: number) => {
      const key = `${targetPage}:${detail}`;
      if (!titleCache.has(key)) titleCache.set(key, findDetailTitle(pages[targetPage]!, detail, sheetNumbers[targetPage] ?? null, lookup, targetPage));
      return titleCache.get(key)!;
    };

    /**
     * What the title beside a bubble says it titles (`SECTION A-A`, `DETAIL 3`), or null when it
     * says nothing. The title is read in a band as high as the bubble's letter and a little more:
     * a bubble's letter sits above its divider, the title beside it is centred on the bubble.
     */
    const rowKind = (on: PageText, w: Word): LinkKind | null => {
      const k = titleKind(on, w);
      if (k !== 'detail') return k;
      const cy = (w.y0 + w.y1) / 2;
      const beside = on.words
        .filter((o) => o !== w && Math.abs((o.y0 + o.y1) / 2 - cy) < w.size * 1.1 && o.x0 >= w.x1 && o.x0 - w.x1 < w.size * 6)
        .sort((a, b) => a.x0 - b.x0)
        .map((o) => cleanWord(o.text))
        .join(' ');
      const text = `${rowText(on, w, 12)} ${beside}`;
      return titleWords.find(([, p]) => p?.test(text))?.[0] ?? (/\bDETAIL\b/.test(text) ? 'detail' : null);
    };
    const add = (label: string, rect: Rect, kind: LinkKind, detail: string | null, targetPage: number, form: EvidenceKey, source?: Word) => {
      const title = detail ? resolveDetail(detail, targetPage) : null;
      const cut = detail && !title && targetPage !== pageIndex ? findCutMarker(pages[targetPage]!, detail, lookup, pageIndex) : null;
      const targetRect = title ? detailFrame(title) : cut ? cutFrame(cut) : null;
      // A detail callout whose detail cannot be found still links to the sheet, less confidently.
      const reasons: EvidenceKey[] = [form];
      if (title) reasons.push('titleFound');
      else if (cut) reasons.push('cutMarker');
      else if (detail) reasons.push('noTarget');
      if (kind === 'matchline') reasons.push('matchLineLabel');
      // What the bubble points at: the title on the target sheet says section, elevation or
      // enlarged plan. A bubble on the target sheet pointing back is a cut mark or a title naming
      // where it is called up: whichever of the two has a title row says what it is (DETAIL 3 is a
      // detail), else it is a section.
      const backKind = cut ? (rowKind(pages[targetPage]!, cut) ?? (source ? rowKind(page, source) : null) ?? 'section') : null;
      const found: LinkKind = kind !== 'detail' ? kind : title ? titleKind(pages[targetPage]!, title) : (backKind ?? 'detail');
      links.push({ id: stableId(pageIndex, label, rect), pageIndex, rect, label, kind: found, detail, targetPage, targetRect, confidence: scoreEvidence(reasons), evidence: reasons });
    };

    // 1. Stacked bubbles.
    for (const bottom of page.words) {
      const target = lookup.find(bottom.text, true);
      if (target === null || weak[target]) continue;
      const cx = (bottom.x0 + bottom.x1) / 2;
      const top = page.words.find(
        (w) =>
          w !== bottom &&
          !used.has(w) &&
          isId(w.text) &&
          w.y1 <= bottom.y0 + bottom.size * 0.3 &&
          bottom.y0 - w.y1 < bottom.size * 1.2 &&
          Math.abs((w.x0 + w.x1) / 2 - cx) < Math.max(bottom.x1 - bottom.x0, w.x1 - w.x0) * 0.6 &&
          w.size / bottom.size > 0.6 &&
          w.size / bottom.size < 1.8,
      );
      if (!top) continue;
      used.add(top);
      used.add(bottom);
      // The bubble that titles a detail on its own sheet is what callouts point at, not a link.
      if (target === pageIndex && resolveDetail(detailId(top.text), pageIndex) === top) continue;
      const detail = detailId(top.text);
      const pad = bottom.size * 0.5;
      add(`${cleanWord(top.text)}/${cleanWord(bottom.text)}`, union(wordRect(top, pad), wordRect(bottom, pad)), 'detail', detail, target, 'bubble', top);
    }

    for (const w of page.words) {
      if (used.has(w)) continue;
      const text = cleanWord(w.text);
      // 2. Slash references.
      const slash = SLASH_REF.exec(text);
      if (slash) {
        const target = lookup.find(slash[2]!);
        if (target !== null) {
          used.add(w);
          add(text, wordRect(w, w.size * 0.3), 'detail', slash[1]!, target, 'slash');
        }
        continue;
      }
      // 3. Plain sheet references. A sheet naming itself (its title block, its own drawing number
      // in notes) is not a link anywhere useful.
      const target = lookup.find(text);
      if (target === null || target === pageIndex) continue;
      if (weak[target] && !introducedAsReference(page, w)) continue;
      used.add(w);
      add(text, wordRect(w, w.size * 0.3), onMatchLine(page, w) ? 'matchline' : 'sheet', null, target, 'reference');
    }
  });
  return links;
}
