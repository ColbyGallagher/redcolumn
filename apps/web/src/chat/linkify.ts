/**
 * Finds the places in chat text that point into the open document: "page 12", "p. 12", "pages
 * 3–5", "sheet A-201" (or a bare sheet number the document has), and "markup #7". Each becomes a
 * link the person clicks to go there. Page words are resolved against the document's own page
 * labels first (a PDF whose page "3" is its fifth page), then as plain page numbers; a number the
 * document does not have is left as text.
 */

export interface LinkContext {
  pageCount: number;
  /** The PDF's page labels by page index (null where a page has none). */
  pageLabels?: readonly (string | null)[];
  /** Sheet numbers by page index (null where a page has none). */
  sheets?: readonly (string | null)[];
  /** Markups that can be named: their id and their number in the Markups list. */
  markups?: readonly { id: string; seq?: number }[];
}

export type LinkTarget = { kind: 'page'; pageIndex: number } | { kind: 'pages'; from: number; to: number } | { kind: 'markup'; id: string };

export type Segment = { text: string; target?: LinkTarget };

/** Sheet numbers compared without case, spaces, dashes or dots: "A-201" = "a201" = "A.201". */
export const normalizeSheet = (text: string) => text.toUpperCase().replace(/[\s.\-_–]/g, '');

/** The page index a page word names, or null when the document has no such page. */
export function resolvePage(word: string, ctx: LinkContext): number | null {
  const want = word.trim().toLowerCase();
  if (!want) return null;
  const labels = ctx.pageLabels ?? [];
  const byLabel = labels.findIndex((l) => l !== null && l.trim().toLowerCase() === want);
  if (byLabel >= 0) return byLabel;
  if (!/^\d+$/.test(want)) return null;
  const n = Number(want);
  return n >= 1 && n <= ctx.pageCount ? n - 1 : null;
}

/** The page index of a sheet number, or null. */
export function resolveSheet(word: string, ctx: LinkContext): number | null {
  const want = normalizeSheet(word);
  if (!want) return null;
  const i = (ctx.sheets ?? []).findIndex((s) => s !== null && normalizeSheet(s) === want);
  return i >= 0 ? i : null;
}

// A page word: a number, or a short label such as "iv" or "A3".
const PAGE_WORD = String.raw`[0-9]+|[ivxlcdm]{1,6}\b|[A-Z]{1,3}[0-9]{1,4}\b`;
// "pages 3-5", "pp. 3–5", "pages 3 to 5"
const RANGE = new RegExp(String.raw`\b(pages|pp\.?)\s+(\d+)\s*(?:[-–—]|to|through)\s*(\d+)\b`, 'giy');
// "page 12", "p. 12", "pg 12", "p12"
const PAGE = new RegExp(String.raw`\b(pages?|pg\.?|p\.)\s*(${PAGE_WORD})`, 'giy');
// "pages 3, 5 and 7": the list after the word, each linked on its own.
const PAGE_LIST = new RegExp(String.raw`\b(pages|pp\.?)\s+((?:\d+)(?:\s*(?:,|and|&)\s*\d+)+)\b`, 'giy');
// "sheet A-201", "sheets A-201 and A-202"
const SHEET = new RegExp(String.raw`\b(sheets?|dwg\.?|drawing)\s+([A-Z]{0,3}[-.]?\d[\w.\-]*)`, 'giy');
// "markup #12", "markups 3 and 4", "#12" right after "markup"
const MARKUP = new RegExp(String.raw`\b(markups?)\s+#?(\d+)((?:\s*(?:,|and|&)\s*#?\d+)*)`, 'giy');
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/iy;
// A bare token that might be a sheet number: letters then digits, with an optional separator.
const BARE_SHEET = /[A-Z]{1,3}[-.]?\d{1,4}(?:\.\d{1,3})?/iy;

/** Splits text into plain runs and links. Adjacent plain runs are merged. */
export function linkify(text: string, ctx: LinkContext): Segment[] {
  const out: Segment[] = [];
  const push = (seg: Segment) => {
    const last = out[out.length - 1];
    if (!seg.target && last && !last.target) last.text += seg.text;
    else if (seg.text) out.push(seg);
  };
  const bySeq = new Map((ctx.markups ?? []).filter((m) => m.seq !== undefined).map((m) => [m.seq!, m.id]));
  const ids = new Set((ctx.markups ?? []).map((m) => m.id.toLowerCase()));
  let i = 0;
  const wordStart = (at: number) => at === 0 || !/[\w#]/.test(text[at - 1]!);
  const at = (re: RegExp) => {
    re.lastIndex = i;
    return re.exec(text);
  };
  while (i < text.length) {
    if (!wordStart(i)) {
      push({ text: text[i]! });
      i++;
      continue;
    }
    let m: RegExpExecArray | null;
    if ((m = at(RANGE))) {
      const from = resolvePage(m[2]!, ctx);
      const to = resolvePage(m[3]!, ctx);
      if (from !== null && to !== null && to >= from) {
        push({ text: m[0], target: { kind: 'pages', from, to } });
      } else push({ text: m[0] });
      // A range the document does not have stays text, rather than linking its first page alone.
      i += m[0].length;
      continue;
    }
    if ((m = at(PAGE_LIST))) {
      // The word, then each number linked to its page.
      push({ text: m[1]! + text.slice(i + m[1]!.length, i + m[0].length - m[2]!.length) });
      let at2 = i + m[0].length - m[2]!.length;
      for (const part of m[2]!.split(/(\d+)/)) {
        const page = /^\d+$/.test(part) ? resolvePage(part, ctx) : null;
        push(page !== null ? { text: part, target: { kind: 'page', pageIndex: page } } : { text: part });
        at2 += part.length;
      }
      i = at2;
      continue;
    }
    if ((m = at(PAGE))) {
      const page = resolvePage(m[2]!, ctx);
      if (page !== null) {
        push({ text: m[0], target: { kind: 'page', pageIndex: page } });
        i += m[0].length;
        continue;
      }
    }
    if ((m = at(SHEET))) {
      // Trailing punctuation ends a sentence, not the sheet number.
      const word = m[2]!.replace(/[.\-]+$/, '');
      const page = resolveSheet(word, ctx);
      if (page !== null) {
        const len = m[0].length - (m[2]!.length - word.length);
        push({ text: text.slice(i, i + len), target: { kind: 'page', pageIndex: page } });
        i += len;
        continue;
      }
    }
    if ((m = at(MARKUP))) {
      const first = bySeq.get(Number(m[2]));
      if (first) {
        const head = m[0].length - m[3]!.length;
        push({ text: text.slice(i, i + head), target: { kind: 'markup', id: first } });
        let k = i + head;
        for (const part of m[3]!.split(/(#?\d+)/)) {
          const id = /^#?\d+$/.test(part) ? bySeq.get(Number(part.replace('#', ''))) : undefined;
          push(id ? { text: part, target: { kind: 'markup', id } } : { text: part });
          k += part.length;
        }
        i = k;
        continue;
      }
    }
    if ((m = at(UUID)) && ids.has(m[0].toLowerCase()) && !/\w/.test(text[i + m[0].length] ?? '')) {
      push({ text: m[0], target: { kind: 'markup', id: (ctx.markups ?? []).find((x) => x.id.toLowerCase() === m![0].toLowerCase())!.id } });
      i += m[0].length;
      continue;
    }
    if ((m = at(BARE_SHEET)) && /\d/.test(m[0]) && /[a-z]/i.test(m[0]) && !/[\w-]/.test(text[i + m[0].length] ?? '')) {
      const page = resolveSheet(m[0], ctx);
      if (page !== null) {
        push({ text: m[0], target: { kind: 'page', pageIndex: page } });
        i += m[0].length;
        continue;
      }
    }
    // Not a link: move past this word so its middle is never matched.
    const word = /[\w#]+|./y;
    word.lastIndex = i;
    const w = word.exec(text)![0];
    push({ text: w });
    i += w.length;
  }
  return out;
}
