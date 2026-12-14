import { pageTurn, regionOnPage, textInRegion, type Region, type Word } from '@nb/sheets';

type Page = { width: number; height: number; words: readonly Word[] } | null | undefined;

const tokens = (s: string) => s.toUpperCase().split(/\s+/).filter(Boolean);

/** Where a sheet's title is printed on its page: the box around the words that spell it, or null. */
export function titleRegionOf(words: readonly Word[], title: string): Region | null {
  const want = new Set(tokens(title));
  if (!want.size) return null;
  const parts = words.filter((w) => {
    const t = tokens(w.text);
    return t.length > 0 && t.every((x) => want.has(x));
  });
  const found = new Set(parts.flatMap((w) => tokens(w.text)));
  if ([...want].some((t) => !found.has(t))) return null;
  const x0 = Math.min(...parts.map((w) => w.x0));
  const y0 = Math.min(...parts.map((w) => w.y0));
  const x1 = Math.max(...parts.map((w) => w.x1));
  const y1 = Math.max(...parts.map((w) => w.y1));
  // A little room around it, for a title one or two words longer on another sheet.
  const pad = Math.max(2, (y1 - y0) * 0.5);
  return { x: x0 - pad, y: y0 - pad, w: x1 - x0 + pad * 2, h: y1 - y0 + pad * 2 };
}

/**
 * Titles for sheets that have none (a scanned sheet read by OCR after its sheets were found): the
 * text in the place the other sheets print their title, relative to each page's box. Pages whose
 * title is known, or whose box holds no text, are left out.
 */
export function titlesFromRegion(texts: readonly Page[], titles: readonly (string | null | undefined)[]): Map<number, string> {
  // The first sheet whose title can be found on it shows where titles go.
  let source: { page: NonNullable<Page>; region: Region } | null = null;
  for (let i = 0; i < texts.length && !source; i++) {
    const page = texts[i];
    const title = titles[i];
    const region = page && title ? titleRegionOf(page.words, title) : null;
    if (page && region) source = { page, region };
  }
  const out = new Map<number, string>();
  if (!source) return out;
  const { page: shown, region } = source;
  const from = { width: shown.width, height: shown.height, turn: pageTurn(shown.words) };
  texts.forEach((page, i) => {
    if (!page || titles[i]) return;
    const r = regionOnPage(region, from, { width: page.width, height: page.height, turn: pageTurn(page.words) });
    const text = textInRegion(page.words, r);
    if (text) out.set(i, text);
  });
  return out;
}
