import { escapeRegExp } from '@nb/i18n';
/**
 * @-mentions in the chat composer: the open documents, their sheets, and the named media in them
 * (pictures, file attachments, 3D models). Typing "@" offers them; a picked one shows as a chip and
 * is sent to the AI as context with the message, so it knows exactly which thing is meant.
 */

export type MentionKind = 'document' | 'sheet' | 'image' | 'attachment' | 'model';

export interface Mentionable {
  kind: MentionKind;
  /** Unique among the offered items (a document id, `markup:<id>`, ...). */
  key: string;
  /** What is typed after "@" and shown on the chip. */
  label: string;
  /** A second line in the list: the document a sheet is in, the page a picture is on. */
  detail?: string;
  documentId?: string;
  pageIndex?: number;
  markupId?: string;
}

/** The "@query" being typed at the caret: where the "@" is and what follows it. */
export interface ActiveMention {
  start: number;
  query: string;
}

/** Longest query still treated as a mention being typed. */
const MAX_QUERY = 48;

/**
 * The mention being typed when the caret is right after "@" and some text with no line break, and
 * the "@" starts a word (so an email address is not one).
 */
export function activeMention(text: string, caret: number): ActiveMention | null {
  const before = text.slice(0, caret);
  const at = before.lastIndexOf('@');
  if (at < 0) return null;
  if (at > 0 && !/[\s(\[{"'“]/.test(before[at - 1]!)) return null;
  const query = before.slice(at + 1);
  if (query.length > MAX_QUERY || /[\n\r]/.test(query) || /\s{2,}$/.test(query)) return null;
  return { start: at, query };
}

/** How well `label` matches `query`: higher is better, 0 is no match. */
export function matchScore(label: string, query: string): number {
  const l = label.toLowerCase();
  const q = query.trim().toLowerCase();
  if (!q) return 1;
  if (l === q) return 100;
  if (l.startsWith(q)) return 80 - Math.min(20, l.length - q.length) / 10;
  // The start of a later word: "plan" in "Site plan.pdf".
  const word = l.search(new RegExp(`(^|[\\s_.\\-(/])${escapeRegExp(q)}`));
  if (word >= 0) return 60 - Math.min(20, word) / 10;
  if (l.includes(q)) return 40;
  // Letters in order: "spl" in "site plan".
  let k = 0;
  for (const ch of l) if (ch === q[k]) k++;
  return k === q.length ? 10 : 0;
}

/** Kinds in the order they are listed when equally good. */
const KIND_ORDER: MentionKind[] = ['document', 'sheet', 'image', 'model', 'attachment'];

/** The items matching the query, best first, at most `limit`. */
export function rankMentions(items: readonly Mentionable[], query: string, limit = 8): Mentionable[] {
  return items
    .map((item, i) => ({ item, i, score: matchScore(item.label, query) }))
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score || KIND_ORDER.indexOf(a.item.kind) - KIND_ORDER.indexOf(b.item.kind) || a.i - b.i)
    .slice(0, limit)
    .map((r) => r.item);
}

/** The text after picking `item` for the mention at `active`, and where the caret goes. */
export function insertMention(text: string, active: ActiveMention, caret: number, item: Mentionable): { text: string; caret: number } {
  const token = `@${item.label}`;
  const after = text.slice(caret);
  const space = after.startsWith(' ') ? '' : ' ';
  return { text: `${text.slice(0, active.start)}${token}${space}${after}`, caret: active.start + token.length + 1 };
}

/** Where each picked mention still appears in the text, in order. A chip deleted from the text is gone. */
export function mentionRanges(text: string, picked: readonly Mentionable[]): { start: number; end: number; item: Mentionable }[] {
  const out: { start: number; end: number; item: Mentionable }[] = [];
  // Longer labels first, so "@Plan rev 2" is not taken as "@Plan".
  const byLength = [...picked].sort((a, b) => b.label.length - a.label.length);
  const taken = (s: number, e: number) => out.some((r) => s < r.end && e > r.start);
  for (const item of byLength) {
    const token = `@${item.label}`;
    let from = 0;
    for (;;) {
      const s = text.indexOf(token, from);
      if (s < 0) break;
      const e = s + token.length;
      const startsWord = s === 0 || /[\s(\[{"'“]/.test(text[s - 1]!);
      if (startsWord && !taken(s, e)) out.push({ start: s, end: e, item });
      from = e;
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

/** The chip the caret is at the end of, for Backspace to delete whole. */
export function chipBefore(text: string, caret: number, picked: readonly Mentionable[]) {
  return mentionRanges(text, picked).find((r) => r.end === caret) ?? null;
}

const KIND_WORD: Record<MentionKind, string> = { document: 'document', sheet: 'sheet', image: 'picture', attachment: 'file attachment', model: '3D model' };

/**
 * What the AI is told about the mentions in a message, put in front of it. English: it is read by
 * the AI. Empty when nothing is mentioned.
 */
export function mentionContext(text: string, picked: readonly Mentionable[]): string {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const { item } of mentionRanges(text, picked)) {
    if (seen.has(item.key)) continue;
    seen.add(item.key);
    const where = [
      item.documentId ? `document id ${item.documentId}` : '',
      item.pageIndex !== undefined ? `page ${item.pageIndex + 1}` : '',
      item.markupId ? `markup id ${item.markupId}` : '',
      item.detail ?? '',
    ].filter(Boolean);
    lines.push(`- @${item.label}: ${KIND_WORD[item.kind]}${where.length ? ` (${where.join(', ')})` : ''}`);
  }
  return lines.length ? `[The person mentioned these. Use the ids with the tools.]\n${lines.join('\n')}` : '';
}
