/*
 * Pure Markdown parser for rendering the app's help pages (`public/help/pages/*.md`) as safe
 * React elements inside the project Help tab — using the same single-source Markdown files and
 * heading slug rules as `public/help/help.js`, with no innerHTML or external dependencies.
 */

export type HelpInline =
  | { kind: 'text'; text: string }
  | { kind: 'code'; text: string }
  | { kind: 'strong'; children: HelpInline[] }
  | { kind: 'em'; children: HelpInline[] }
  | { kind: 'kbd'; keys: string[] }
  | { kind: 'menu'; parts: string[] }
  | { kind: 'link'; label: string; target: string };

export type HelpBlock =
  | { kind: 'heading'; level: 1 | 2 | 3 | 4; id: string; text: string }
  | { kind: 'hr' }
  | { kind: 'callout'; tone: 'note' | 'tip' | 'warning'; blocks: HelpBlock[] }
  | { kind: 'table'; headers: string[]; rows: string[][] }
  | { kind: 'list'; ordered: boolean; items: HelpBlock[][] }
  | { kind: 'paragraph'; text: string };

export interface HelpTocEntry {
  id: string;
  level: 2 | 3;
  label: string;
}

/** Matches `slug()` in `apps/web/public/help/help.js` so all anchors stay identical. */
export function helpSlug(text: string): string {
  // Repeated until nothing changes, so that it is plain that no tag is left.
  let plain = text.toLowerCase();
  for (let before = ''; before !== plain; ) {
    before = plain;
    plain = plain.replace(/<[^>]+>|[`*[\]{}]/g, '');
  }
  return plain
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

/** Strips inline Markdown markers for plain labels (such as TOC items). */
export function plainInlineText(text: string): string {
  return text
    .replace(/\\([*_`[\]{}#\\])/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[\[([^\]]+)\]\]/g, '$1')
    .replace(/\{\{([^}]+)\}\}/g, (_, path: string) => path.split(/\s*>\s*/).join(' › '))
    .replace(/\[([^\]]+)\]\([^)\s]+\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/(^|[^*\w])\*([^*\s][^*]*)\*(?!\w)/g, '$1$2');
}

/** Parses inline Markdown constructs (escapes, code, [[keys]], {{Menu > Path}}, links, bold, italic). */
export function parseHelpInline(input: string): HelpInline[] {
  const out: HelpInline[] = [];
  let i = 0;
  let buf = '';

  const flush = () => {
    if (buf) {
      out.push({ kind: 'text', text: buf });
      buf = '';
    }
  };

  while (i < input.length) {
    const ch = input[i]!;

    // Backslash escape
    if (ch === '\\' && i + 1 < input.length && /[*_`[\]{}#\\]/.test(input[i + 1]!)) {
      buf += input[i + 1]!;
      i += 2;
      continue;
    }

    // Inline code
    if (ch === '`') {
      const end = input.indexOf('`', i + 1);
      if (end !== -1) {
        flush();
        out.push({ kind: 'code', text: input.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
    }

    // [[Ctrl+S]] keys
    if (ch === '[' && input[i + 1] === '[') {
      const end = input.indexOf(']]', i + 2);
      if (end !== -1) {
        flush();
        const keys = input
          .slice(i + 2, end)
          .split(/\s*\+\s*(?=.)/)
          .map((k) => (k === 'Plus' ? '+' : k === 'BracketRight' ? ']' : k === 'BracketLeft' ? '[' : k));
        out.push({ kind: 'kbd', keys });
        i = end + 2;
        continue;
      }
    }

    // {{File > Save As}} menu path
    if (ch === '{' && input[i + 1] === '{') {
      const end = input.indexOf('}}', i + 2);
      if (end !== -1) {
        flush();
        const parts = input
          .slice(i + 2, end)
          .split(/\s*>\s*/)
          .filter(Boolean);
        out.push({ kind: 'menu', parts });
        i = end + 2;
        continue;
      }
    }

    // [label](target) link
    if (ch === '[') {
      const closeBracket = input.indexOf(']', i + 1);
      if (closeBracket !== -1 && input[closeBracket + 1] === '(') {
        const closeParen = input.indexOf(')', closeBracket + 2);
        if (closeParen !== -1) {
          flush();
          const label = input.slice(i + 1, closeBracket);
          const target = input.slice(closeBracket + 2, closeParen).trim();
          out.push({ kind: 'link', label, target });
          i = closeParen + 1;
          continue;
        }
      }
    }

    // **bold**
    if (ch === '*' && input[i + 1] === '*') {
      const end = input.indexOf('**', i + 2);
      if (end !== -1 && end > i + 2) {
        flush();
        out.push({ kind: 'strong', children: parseHelpInline(input.slice(i + 2, end)) });
        i = end + 2;
        continue;
      }
    }

    // *italic*
    if (ch === '*' && input[i + 1] !== ' ' && input[i + 1] !== '*') {
      const prev = i > 0 ? input[i - 1]! : '';
      if (!/\w/.test(prev)) {
        const end = input.indexOf('*', i + 1);
        if (end !== -1 && end > i + 1 && input[end - 1] !== ' ' && !/\w/.test(input[end + 1] ?? '')) {
          flush();
          out.push({ kind: 'em', children: parseHelpInline(input.slice(i + 1, end)) });
          i = end + 1;
          continue;
        }
      }
    }

    buf += ch;
    i += 1;
  }

  flush();
  return out;
}

/** Parses a help Markdown document into block AST nodes. */
export function parseHelpMarkdown(markdown: string): HelpBlock[] {
  return parseBlocks(markdown.replace(/\r/g, '').split('\n'));
}

function parseBlocks(lines: readonly string[]): HelpBlock[] {
  const out: HelpBlock[] = [];
  let i = 0;
  const indent = (l: string) => /^ */.exec(l)?.[0].length ?? 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i += 1;
      continue;
    }

    const heading = /^(#{1,4})\s+(.*)$/.exec(line);
    if (heading) {
      const level = heading[1]!.length as 1 | 2 | 3 | 4;
      const text = heading[2]!.trim();
      out.push({ kind: 'heading', level, id: level > 1 ? helpSlug(text) : '', text });
      i += 1;
      continue;
    }

    if (/^---+\s*$/.test(line)) {
      out.push({ kind: 'hr' });
      i += 1;
      continue;
    }

    if (/^>/.test(line)) {
      const body: string[] = [];
      while (i < lines.length && /^>/.test(lines[i]!)) {
        body.push(lines[i]!.replace(/^>\s?/, ''));
        i += 1;
      }
      const first = body[0] ?? '';
      const tone: 'note' | 'tip' | 'warning' = /^\*\*Tip/i.test(first)
        ? 'tip'
        : /^\*\*(Warning|Careful|Important)/i.test(first)
          ? 'warning'
          : 'note';
      out.push({ kind: 'callout', tone, blocks: parseBlocks(body) });
      continue;
    }

    if (/^\|/.test(line)) {
      const rawRows: string[] = [];
      while (i < lines.length && /^\|/.test(lines[i]!)) {
        rawRows.push(lines[i]!);
        i += 1;
      }
      const splitCells = (r: string) =>
        r
          .trim()
          .replace(/^\||\|$/g, '')
          .split('|')
          .map((c) => c.trim());
      const hasHead = rawRows.length > 1 && /^\|?\s*:?-{2,}/.test(rawRows[1]!);
      const headers = hasHead ? splitCells(rawRows[0]!) : [];
      const rows = rawRows.slice(hasHead ? 2 : 0).map(splitCells);
      out.push({ kind: 'table', headers, rows });
      continue;
    }

    const listStart = /^(\s*)(\d+\.|[-*])\s+/.exec(line);
    if (listStart) {
      const ordered = /\d/.test(listStart[2]!);
      const base = listStart[1]!.length;
      const items: string[][] = [];
      while (i < lines.length) {
        const l = lines[i]!;
        const im = /^(\s*)(\d+\.|[-*])\s+(.*)$/.exec(l);
        if (im && im[1]!.length === base && /\d/.test(im[2]!) === ordered) {
          items.push([im[3]!]);
          i += 1;
          continue;
        }
        if (!l.trim()) {
          if (i + 1 < lines.length && indent(lines[i + 1]!) > base && lines[i + 1]!.trim()) {
            items[items.length - 1]!.push('');
            i += 1;
            continue;
          }
          break;
        }
        if (indent(l) > base && items.length > 0) {
          items[items.length - 1]!.push(l.slice(Math.min(indent(l), base + (ordered ? 3 : 2))));
          i += 1;
          continue;
        }
        break;
      }
      out.push({ kind: 'list', ordered, items: items.map((it) => parseBlocks(it)) });
      continue;
    }

    const para: string[] = [];
    while (i < lines.length && lines[i]!.trim() && !/^(#{1,4}\s|>|\||\s*(\d+\.|[-*])\s|---+\s*$)/.test(lines[i]!)) {
      para.push(lines[i]!.trim());
      i += 1;
    }
    if (para.length > 0) {
      out.push({ kind: 'paragraph', text: para.join(' ') });
    } else {
      i += 1;
    }
  }

  return out;
}

/** Extracts top-level (h2) and sub-section (h3) entries for the in-tab contents list. */
export function extractHelpToc(blocks: readonly HelpBlock[]): HelpTocEntry[] {
  const toc: HelpTocEntry[] = [];
  for (const b of blocks) {
    if (b.kind === 'heading' && (b.level === 2 || b.level === 3) && b.id) {
      toc.push({ id: b.id, level: b.level, label: plainInlineText(b.text) });
    }
  }
  return toc;
}
