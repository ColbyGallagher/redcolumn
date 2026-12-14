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
const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const RULE = /^ {0,3}([-*_])(\s*\1){2,}\s*$/;
const TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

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
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const starts: number[] = [];
  let pos = offset;
  for (const l of lines) {
    starts.push(pos);
    pos += l.length + 1;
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
      const close = new RegExp(`^ {0,3}${fence[1]![0] === '`' ? '`' : '~'}{${fence[1]!.length},}\\s*$`);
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
    const heading = HEADING.exec(line);
    if (heading) {
      flush();
      blocks.push({ t: 'h', level: Math.min(3, heading[1]!.length) as 1 | 2 | 3, children: parseInline(heading[2]!) });
      i++;
      continue;
    }
    if (RULE.test(line) && !para.length) {
      blocks.push({ t: 'hr' });
      i++;
      continue;
    }
    if (line.includes('|') && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1]!) && lines[i + 1]!.includes('-')) {
      flush();
      const head = cells(line).map(parseInline);
      const rows: Inline[][][] = [];
      let j = i + 2;
      while (j < lines.length && lines[j]!.includes('|') && lines[j]!.trim()) rows.push(cells(lines[j++]!).map(parseInline));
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
        if (items.length && l.trim() && (/^\s{2,}/.test(l) || (!b && !n && !HEADING.test(l) && !FENCE.test(l)))) {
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

const URL_RE = /^https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"\]]/;

/** Parses inline Markdown. Unclosed markers stay as text. */
export function parseInline(text: string): Inline[] {
  const out: Inline[] = [];
  let buf = '';
  const flush = () => {
    if (buf) out.push({ t: 'text', text: buf });
    buf = '';
  };
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    const rest = text.slice(i);
    if (ch === '\\' && i + 1 < text.length && /[\\`*_[\]()#|~>-]/.test(text[i + 1]!)) {
      buf += text[i + 1];
      i += 2;
      continue;
    }
    if (ch === '`') {
      const ticks = /^`+/.exec(rest)![0];
      const end = text.indexOf(ticks, i + ticks.length);
      if (end > 0) {
        flush();
        out.push({ t: 'code', text: text.slice(i + ticks.length, end).replace(/^ (.+) $/, '$1') });
        i = end + ticks.length;
        continue;
      }
    }
    if (ch === '\n') {
      flush();
      out.push({ t: 'br' });
      i++;
      continue;
    }
    if ((ch === '*' || ch === '_') && text[i + 1] === ch) {
      const end = text.indexOf(ch + ch, i + 2);
      if (end > i + 2) {
        flush();
        out.push({ t: 'strong', children: parseInline(text.slice(i + 2, end)) });
        i = end + 2;
        continue;
      }
    }
    if ((ch === '*' || ch === '_') && text[i + 1] && !/\s/.test(text[i + 1]!) && (ch === '*' || i === 0 || !/\w/.test(text[i - 1]!))) {
      let end = -1;
      for (let k = i + 2; k < text.length; k++) {
        if (text[k] === ch && text[k + 1] !== ch && text[k - 1] !== ch && !/\s/.test(text[k - 1]!)) {
          end = k;
          break;
        }
      }
      if (end > i + 1 && (ch === '*' || !/\w/.test(text[end + 1] ?? ''))) {
        flush();
        out.push({ t: 'em', children: parseInline(text.slice(i + 1, end)) });
        i = end + 1;
        continue;
      }
    }
    if (ch === '[') {
      const link = /^\[([^\]\n]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/.exec(rest);
      if (link) {
        const href = safeHref(link[2]!);
        flush();
        if (href) out.push({ t: 'link', href, children: parseInline(link[1]!) });
        else out.push(...parseInline(link[1]!));
        i += link[0].length;
        continue;
      }
    }
    if ((ch === 'h' || ch === 'H') && (i === 0 || !/\w/.test(text[i - 1]!))) {
      const url = URL_RE.exec(rest);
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
