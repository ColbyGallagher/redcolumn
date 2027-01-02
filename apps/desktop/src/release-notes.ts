/** One section of release notes (e.g. "Features", "Fixes", or an untitled list). */
export interface UpdateNoteSection {
  title?: string;
  items: string[];
}

/** Release notes as returned by electron-updater or the GitHub Releases API. */
export type RawReleaseNotes = string | ReadonlyArray<{ version?: string; note?: string | null }> | null | undefined;

const MAX_ITEMS = 50;

/** Sections from the GitHub release template that are download instructions, not changes. */
const SKIP_HEADING = /^(?:which file to download|new contributors|downloads?)$/i;

/** Boilerplate lines from the release template or GitHub's generated notes. */
const SKIP_LINE = /^(?:\*{0,2}full changelog\*{0,2}\s*:|you can ignore\b.*\blatest\.yml\b|redcolumn is free and open source\b)/i;

const ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&#x27;': "'",
  '&nbsp;': ' ',
};

function decodeEntities(text: string): string {
  return text.replace(/&(?:amp|lt|gt|quot|#39|#x27|nbsp);/g, (entity) => ENTITIES[entity] ?? entity);
}

function stripTags(html: string, spacer = ''): string {
  let out = '';
  let inTag = false;
  for (let i = 0; i < html.length; i++) {
    const ch = html[i]!;
    if (ch === '<') {
      inTag = true;
      if (spacer) out += spacer;
    } else if (ch === '>') {
      inTag = false;
    } else if (!inTag) {
      out += ch;
    }
  }
  return out;
}

function htmlToMarkdown(html: string): string {
  const structured = html
    .replace(/\r\n?/g, '\n')
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, _lvl, inner: string) => `\n## ${stripTags(inner, ' ').trim()}\n`)
    .replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_m, inner: string) => `\n- ${stripTags(inner, ' ').trim()}\n`)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|ul|ol)>/gi, '\n');
  return decodeEntities(stripTags(structured));
}

function cleanInline(text: string): string {
  return text
    .replace(/\s+by\s+@[A-Za-z0-9-]+(?:\[bot\])?\s+in\s+https?:\/\/\S+\s*$/i, '')
    .replace(/\[([^\]]+)\]\((?:https?:\/\/[^)]+)\)/g, '$1')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/__(.+?)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,;:!?]|$)/g, '$1$2')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Extracts user-facing fixes and features from a GitHub release body (Markdown) or electron-updater
 * releaseNotes (Markdown or HTML), omitting download-file instructions and PR attribution noise.
 */
export function parseReleaseNotes(raw: RawReleaseNotes): UpdateNoteSection[] {
  const joined =
    typeof raw === 'string'
      ? raw
      : Array.isArray(raw)
        ? raw
            .map((entry) => entry?.note ?? '')
            .filter(Boolean)
            .join('\n\n')
        : '';
  if (!joined.trim()) return [];

  const text = /<(?:h[1-6]|li|ul|ol|p|br|div)\b/i.test(joined) ? htmlToMarkdown(joined) : joined;
  const sections: UpdateNoteSection[] = [];
  const fallback: string[] = [];
  let current: UpdateNoteSection | null = null;
  let skipping = false;
  let count = 0;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^[-*_]{3,}$/.test(line)) continue;

    const heading = /^#{1,6}\s+(.+?)\s*#*$/.exec(line);
    if (heading) {
      const title = cleanInline(heading[1]!);
      if (!title || SKIP_HEADING.test(title)) {
        skipping = true;
        current = null;
      } else {
        skipping = false;
        current = { title, items: [] };
        sections.push(current);
      }
      continue;
    }

    if (skipping) continue;

    const bullet = /^(?:[-*+]|\d+\.)\s+(.+)$/.exec(line);
    if (bullet) {
      const item = cleanInline(bullet[1]!);
      if (!item || SKIP_LINE.test(item)) continue;
      if (count >= MAX_ITEMS) break;
      if (!current) {
        current = { items: [] };
        sections.push(current);
      }
      current.items.push(item);
      count++;
      continue;
    }

    const plain = cleanInline(line);
    if (plain && !SKIP_LINE.test(plain) && fallback.length < MAX_ITEMS) {
      fallback.push(plain);
    }
  }

  const nonEmpty = sections.filter((s) => s.items.length > 0);
  if (nonEmpty.length > 0) return nonEmpty;
  if (fallback.length > 0) return [{ items: fallback }];
  return [];
}
