/**
 * The Markdown an assistant writes, as a small tree the chat renders with React elements (never as
 * HTML, so a reply cannot inject markup). Covers what chat replies use: paragraphs, headings,
 * bullet and numbered lists, block quotes, fenced code, tables, rules, and inline bold, italic,
 * code, links and bare web addresses.
 */

export type Inline =
  | { t: 'text'; text: string }
  | { t: 'strong'; children: Inline[] }
  | { t: 'em'; children: Inline[] }
  | { t: 'code'; text: string }
  | { t: 'link'; href: string; children: Inline[] }
  | { t: 'br' };

export type Block =
  | { t: 'p'; children: Inline[] }
  | { t: 'h'; level: 1 | 2 | 3; children: Inline[] }
  | { t: 'ul' | 'ol'; start: number; items: Block[][] }
  | { t: 'quote'; children: Block[] }
  | { t: 'code'; lang: string; text: string; start: number }
  | { t: 'table'; head: Inline[][]; rows: Inline[][][] }
  | { t: 'hr' };

/** Web addresses only: a reply's link to anything else (javascript:, file:) stays text. */
export function safeHref(href: string): string | null {
  const h = href.trim();
  return /^https?:\/\//i.test(h) || /^mailto:/i.test(h) ? h : null;
}

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([\w+-]*)[^\n]*$/;
const BULLET = /^(\s*)([-*+])\s+(.*)$/;
const NUMBER = /^(\s*)(\d{1,9})[.)]\s+(.*)$/;
const RULE = /^ {0,3}([-*_])(\s*\1){2,}\s*$/;
/*
 * Replies come from a model that may repeat text from documents, so nothing here may take more than
 * linear time on a long line: no pattern with two repeats that can match the same characters, and
 * no search repeated from every position. The patterns this replaced (`\s*\|?\s*` in the table
 * separator, `(.*?)\s*#*\s*$` in headings) took quadratic and cubic time on lines of spaces.
 */

/** A heading line's level and text (closing #s removed), or null. */
function headingOf(line: string): { level: number; text: string } | null {
  const m = HEADING_START.exec(line);
  if (!m) return null;
  let text = line.slice(m[0].length).trimEnd();
  let end = text.length;
  while (end > 0 && text[end - 1] === '#') end--;
  // Closing #s count only after a space (or when they are the whole text): "# C#" is the heading "C#".
  if (end === 0 || /\s/.test(text[end - 1]!)) text = text.slice(0, end).trimEnd();
  return { level: m[1]!.length, text };
}
const HEADING_START = /^(#{1,6})\s+/;

/** A table's separator row: cells of two or more dashes, each with an optional `:` at either end. */
function isTableSeparator(line: string): boolean {
  let row = line.trim();
  if (row.startsWith('|')) row = row.slice(1);
  if (row.endsWith('|')) row = row.slice(0, -1);
  return row.split('|').every((cell) => SEP_CELL.test(cell.trim()));
}
const SEP_CELL = /^:?-{2,}:?$/;

const cells = (row: string) =>
  row
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split(/(?<!\\)\|/)
    .map((c) => c.trim().replace(/\\\|/g, '|'));

/** Quotes and lists nested deeper than this read as plain text, so a reply cannot nest them until rendering fails. */
const MAX_NESTING = 16;

/** Parses a reply into blocks. `offset` is added to code blocks' `start` (their place in the text). */
export function parseMarkdown(text: string, offset = 0, depth = 0): Block[] {
  // Lines and their places in the original text, whatever the line ends (\n, \r\n or \r) were.
  const lines: string[] = [];
  const starts: number[] = [];
  let pos = offset;
  for (const m of text.matchAll(/([^\r\n]*)(\r\n?|\n|$)/g)) {
    lines.push(m[1]!);
    starts.push(pos);
    pos += m[0].length;
    if (!m[2]) break; // the last line has no line end after it
  }
  const blocks: Block[] = [];
  let i = 0;
  const para: string[] = [];
  const flush = () => {
    if (para.length) blocks.push({ t: 'p', children: parseInline(para.join('\n')) });
    para.length = 0;
  };
  while (i < lines.length) {
    const line = lines[i]!;
    const fence = FENCE.exec(line);
    if (fence) {
      flush();
      const close = new RegExp(`^ {0,3}${fence[1]![0]!}{${fence[1]!.length},}\\s*$`);
      const body: string[] = [];
      let j = i + 1;
      while (j < lines.length && !close.test(lines[j]!)) body.push(lines[j++]!);
      blocks.push({ t: 'code', lang: fence[2]!.toLowerCase(), text: body.join('\n'), start: starts[i + 1] ?? pos });
      i = j + 1;
      continue;
    }
    if (!line.trim()) {
      flush();
      i++;
      continue;
    }
    const heading = headingOf(line);
    if (heading) {
      flush();
      blocks.push({ t: 'h', level: Math.min(3, heading.level) as 1 | 2 | 3, children: parseInline(heading.text) });
      i++;
      continue;
    }
    if (RULE.test(line) && !para.length) {
      blocks.push({ t: 'hr' });
      i++;
      continue;
    }
    if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]!) && lines[i + 1]!.includes('-')) {
      flush();
      const head = cells(line).map((c) => parseInline(c));
      const rows: Inline[][][] = [];
      let j = i + 2;
      while (j < lines.length && lines[j]!.includes('|') && lines[j]!.trim()) rows.push(cells(lines[j++]!).map((c) => parseInline(c)));
      blocks.push({ t: 'table', head, rows });
      i = j;
      continue;
    }
    if (/^\s{0,3}>/.test(line) && depth < MAX_NESTING) {
      flush();
      const body: string[] = [];
      while (i < lines.length && /^\s{0,3}>/.test(lines[i]!)) body.push(lines[i++]!.replace(/^\s{0,3}>\s?/, ''));
      blocks.push({ t: 'quote', children: parseMarkdown(body.join('\n'), 0, depth + 1) });
      continue;
    }
    const bullet = BULLET.exec(line);
    const number = NUMBER.exec(line);
    if ((bullet || number) && depth < MAX_NESTING) {
      flush();
      const ordered = !bullet;
      const indent = (bullet ?? number)![1]!.length;
      const items: string[][] = [];
      let j = i;
      while (j < lines.length) {
        const l = lines[j]!;
        const b = BULLET.exec(l);
        const n = NUMBER.exec(l);
        const m = ordered ? n : b;
        if (m && m[1]!.length <= indent + 1) {
          items.push([m[3]!]);
          j++;
          continue;
        }
        // A deeper line, or a wrapped line under the item, belongs to it.
        if (items.length && l.trim() && (/^\s{2,}/.test(l) || (!b && !n && !headingOf(l) && !FENCE.test(l)))) {
          items[items.length - 1]!.push(l.replace(new RegExp(`^\\s{0,${indent + 4}}`), ''));
          j++;
          continue;
        }
        break;
      }
      blocks.push({ t: ordered ? 'ol' : 'ul', start: ordered ? Number(number![2]) : 1, items: items.map((item) => parseMarkdown(item.join('\n'), 0, depth + 1)) });
      i = j;
      continue;
    }
    para.push(line);
    i++;
  }
  flush();
  return blocks;
}

const URL_RE = /^https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"\]]/i;

/**
 * Searches forward in one text for the first position that passes a test, remembering the last
 * answer for each test. parseInline asks from positions that only move forward, and a position
 * before the remembered answer has that same answer, so each test reads every character at most
 * once: unclosed markers repeated across a long reply stay linear.
 */
function forwardSearch(text: string): (key: string, from: number, hit: (k: number) => boolean) => number {
  const memo = new Map<string, { from: number; at: number }>();
  return (key, from, hit) => {
    const m = memo.get(key);
    if (m && from >= m.from && (m.at < 0 || from <= m.at)) return m.at;
    let at = -1;
    for (let k = from; k < text.length; k++) {
      if (hit(k)) {
        at = k;
        break;
      }
    }
    memo.set(key, { from, at });
    return at;
  };
}

const SPACE = /\s/;

/**
 * Where each length of backtick run starts in a text, found in one pass. A code span closes on a run
 * of exactly the opening length, so the result asks for the first run of a length at or after a
 * place. Asks only move forward, so each length keeps a cursor and the whole scan stays linear.
 */
function backtickRuns(text: string): (length: number, from: number) => number {
  const runs = new Map<number, { at: number[]; cursor: number }>();
  for (let k = 0; k < text.length; ) {
    if (text[k] !== '`') {
      k++;
      continue;
    }
    let e = k;
    while (text[e] === '`') e++;
    const entry = runs.get(e - k) ?? { at: [], cursor: 0 };
    entry.at.push(k);
    runs.set(e - k, entry);
    k = e;
  }
  return (length, from) => {
    const entry = runs.get(length);
    if (!entry) return -1;
    while (entry.cursor < entry.at.length && entry.at[entry.cursor]! < from) entry.cursor++;
    return entry.at[entry.cursor] ?? -1;
  };
}

/** Parses inline Markdown. Unclosed markers stay as text; markers nested deeper than MAX_NESTING stay text too. */
export function parseInline(text: string, depth = 0): Inline[] {
  if (depth >= MAX_NESTING) return text ? [{ t: 'text', text }] : [];
  const out: Inline[] = [];
  const find = forwardSearch(text);
  let nextRun: ReturnType<typeof backtickRuns> | undefined;
  const inner = (from: number, to: number) => parseInline(text.slice(from, to), depth + 1);
  let buf = '';
  const flush = () => {
    if (buf) out.push({ t: 'text', text: buf });
    buf = '';
  };
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '\\' && i + 1 < text.length && /[\\`*_[\]()#|~>-]/.test(text[i + 1]!)) {
      buf += text[i + 1];
      i += 2;
      continue;
    }
    if (ch === '`') {
      let n = i;
      while (text[n] === '`') n++;
      const ticks = text.slice(i, n);
      const end = (nextRun ??= backtickRuns(text))(ticks.length, n);
      // An unclosed run of backticks is text as a whole (as in CommonMark), not tried again from each of its backticks.
      if (end < 0) {
        buf += ticks;
        i = n;
        continue;
      }
      flush();
      out.push({ t: 'code', text: text.slice(n, end).replace(/^ (.+) $/, '$1') });
      i = end + ticks.length;
      continue;
    }
    if (ch === '\n') {
      flush();
      out.push({ t: 'br' });
      i++;
      continue;
    }
    if ((ch === '*' || ch === '_') && text[i + 1] === ch) {
      const end = find(ch + ch, i + 2, (k) => text[k] === ch && text[k + 1] === ch);
      if (end > i + 2) {
        flush();
        out.push({ t: 'strong', children: inner(i + 2, end) });
        i = end + 2;
        continue;
      }
    }
    if ((ch === '*' || ch === '_') && text[i + 1] && !SPACE.test(text[i + 1]!) && (ch === '*' || i === 0 || !/\w/.test(text[i - 1]!))) {
      const end = find(`em${ch}`, i + 2, (k) => text[k] === ch && text[k + 1] !== ch && text[k - 1] !== ch && !SPACE.test(text[k - 1]!));
      if (end > i + 1 && (ch === '*' || !/\w/.test(text[end + 1] ?? ''))) {
        flush();
        out.push({ t: 'em', children: inner(i + 1, end) });
        i = end + 1;
        continue;
      }
    }
    if (ch === '[') {
      const end = linkEnd(text, i, find);
      if (end) {
        const href = safeHref(text.slice(end.label + 2, end.href));
        flush();
        if (href) out.push({ t: 'link', href, children: inner(i + 1, end.label) });
        else out.push(...inner(i + 1, end.label));
        i = end.end;
        continue;
      }
    }
    if ((ch === 'h' || ch === 'H') && (i === 0 || !/\w/.test(text[i - 1]!))) {
      // Linear: a failed match needs the address to be all closing punctuation, so it holds no other "h" to try from.
      const url = URL_RE.exec(text.slice(i, i + MAX_URL));
      if (url) {
        flush();
        out.push({ t: 'link', href: url[0], children: [{ t: 'text', text: url[0] }] });
        i += url[0].length;
        continue;
      }
    }
    buf += ch;
    i++;
  }
  flush();
  return out;
}

/** Longest bare web address read as one link. */
const MAX_URL = 8192;

/**
 * `[label](href)` or `[label](href "title")` starting at `i`: where the label ends (its `]`), where
 * the address ends, and where the whole link ends; null when it is not one.
 */
function linkEnd(text: string, i: number, find: ReturnType<typeof forwardSearch>): { label: number; href: number; end: number } | null {
  const label = find('label', i + 1, (k) => text[k] === ']' || text[k] === '\n');
  if (label <= i + 1 || text[label] !== ']' || text[label + 1] !== '(') return null;
  const href = find('href', label + 2, (k) => text[k] === ')' || SPACE.test(text[k]!));
  if (href <= label + 2) return null;
  if (text[href] === ')') return { label, href, end: href + 1 };
  const quote = find('title', href, (k) => !SPACE.test(text[k]!));
  if (quote < 0 || text[quote] !== '"') return null;
  const close = find('titleEnd', quote + 1, (k) => text[k] === '"');
  return close >= 0 && text[close + 1] === ')' ? { label, href, end: close + 2 } : null;
}
