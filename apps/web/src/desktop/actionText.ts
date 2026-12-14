import { msg } from '@nb/i18n';
import { TYPE_INFO, type MarkupType } from '@nb/markup';
import { markupName } from '../i18n/names';

/**
 * Plain-language descriptions of what an assistant tool call will do, for the Allow prompt and the
 * Chat panel. A person reads these instead of the call's JSON. Tools without their own wording
 * get their title and a short "key: value" list of the arguments.
 */

export interface ActionText {
  /** One line: what will happen. */
  summary: string;
  /** One line per item, shown under it (at most MAX_DETAILS, then "and N more"). */
  details: string[];
}

/** Detail lines shown in a prompt; the rest are counted. */
export const MAX_DETAILS = 8;

/** Longest text value quoted in a detail line. */
const MAX_VALUE = 60;

export interface DescribeOptions {
  /** A command's menu label from its id (run_command). */
  commandLabel?: (id: string) => string | undefined;
  /** A tool's title from the MCP tool list, for tools without their own wording. */
  toolTitle?: (name: string) => string | undefined;
}

type Args = Record<string, unknown>;

const record = (value: unknown): Args => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Args) : {});

const clip = (text: string, n = MAX_VALUE) => (text.length > n ? `${text.slice(0, n - 1).trimEnd()}…` : text);

const kindName = (type: unknown): string => (typeof type === 'string' && Object.hasOwn(TYPE_INFO, type) ? markupName(type as MarkupType) : typeof type === 'string' ? type : msg('Markup'));

const pageNumber = (value: unknown): number | null => (typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null);

/** "page 2" or "pages 1, 3": where the items go. */
function pagesText(pages: readonly number[]): string {
  const unique = [...new Set(pages)].sort((a, b) => a - b);
  if (!unique.length) return msg('the page on screen');
  return msg('{count, plural, one {page {pages}} other {pages {pages}}}', { count: unique.length, pages: unique.join(', ') });
}

/** A value as a person would read it: text quoted and clipped, lists counted, objects by their keys. */
export function plainValue(value: unknown): string {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'string') return `“${clip(value)}”`;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    if (value.every((v) => typeof v === 'string' || typeof v === 'number') && value.length <= 6) return clip(value.join(', '));
    return msg('{count, plural, one {# item} other {# items}}', { count: value.length });
  }
  const keys = Object.keys(value as object);
  return keys.length ? clip(keys.join(', ')) : '—';
}

/** "key: value" lines for every argument: the fallback for tools without their own wording. */
export function keyValues(args: Args): string[] {
  return Object.entries(args).map(([key, value]) => `${key}: ${plainValue(value)}`);
}

/** Subject, text and comment of an item, as "subject: “Room check”". */
function labels(item: Args): string[] {
  const out: string[] = [];
  if (typeof item.subject === 'string' && item.subject) out.push(msg('subject: {value}', { value: `“${clip(item.subject)}”` }));
  if (typeof item.text === 'string' && item.text) out.push(msg('text: {value}', { value: `“${clip(item.text)}”` }));
  if (typeof item.comment === 'string' && item.comment) out.push(msg('comment: {value}', { value: `“${clip(item.comment)}”` }));
  return out;
}

function describePlace(items: Args[], defaultPage: number | null): ActionText {
  const placed = items.map((item) => ({ item, kind: kindName(item.type), page: pageNumber(item.page) ?? defaultPage }));
  const pages = placed.map((p) => p.page).filter((p): p is number => p !== null);
  const where = pagesText(pages);
  const kinds = [...new Set(placed.map((p) => p.kind))];
  const details = placed.map(({ item, kind, page }) => [page ? msg('{kind} on page {page}', { kind, page }) : kind, ...labels(item)].join(' · '));
  if (placed.length === 1) {
    const extra = labels(placed[0]!.item);
    const summary = extra.length ? msg('Draw 1 {kind} on {where} ({labels})', { kind: kinds[0]!, where, labels: extra.join(', ') }) : msg('Draw 1 {kind} on {where}', { kind: kinds[0]!, where });
    return { summary, details: [] };
  }
  const summary =
    kinds.length === 1
      ? msg('Draw {count} × {kind} on {where}', { count: placed.length, kind: kinds[0]!, where })
      : msg('Draw {count, plural, one {# markup} other {# markups}} on {where}', { count: placed.length, where });
  return { summary, details };
}

/** What set_markup(s) will set, as "status: “Accepted”". */
function setChanges(args: Args): string[] {
  const out: string[] = [];
  if (typeof args.status === 'string') out.push(msg('status: {value}', { value: `“${clip(args.status)}”` }));
  if (typeof args.subject === 'string') out.push(msg('subject: {value}', { value: `“${clip(args.subject)}”` }));
  if (typeof args.comment === 'string') out.push(msg('comment: {value}', { value: `“${clip(args.comment)}”` }));
  if (typeof args.field === 'string') out.push(`${clip(args.field, 30)}: ${plainValue(args.value)}`);
  return out;
}

/** Which parts of a markup update_markup(s) changes. */
function editedParts(item: Args): string {
  const parts = Object.keys(item).filter((k) => k !== 'id' && k !== 'seq' && k !== 'document');
  return parts.join(', ');
}

const markupRef = (item: Args): string => (typeof item.seq === 'number' ? `#${item.seq}` : typeof item.id === 'string' ? clip(item.id, 24) : '?');

export function describeToolCall(name: string, rawArgs: unknown, options: DescribeOptions = {}): ActionText {
  const args = record(rawArgs);
  if (name === 'tool_call' && typeof args.name === 'string') return describeToolCall(args.name, args.arguments, options);
  const page = pageNumber(args.page);
  switch (name) {
    case 'list_open_documents':
      return { summary: msg('List the open drawings'), details: [] };
    case 'list_markups':
      return { summary: page ? msg('List the markups on page {page}', { page }) : msg('List the markups'), details: [] };
    case 'get_page':
      return { summary: page ? msg('Look at page {page}', { page }) : msg('Look at the page on screen'), details: [] };
    case 'get_page_text':
      return { summary: page ? msg('Read the text on page {page}', { page }) : msg('Read the text on the page on screen'), details: [] };
    case 'get_page_image':
      return { summary: page ? msg('Take a picture of page {page}', { page }) : msg('Take a picture of the page on screen'), details: [] };
    case 'list_commands':
      return { summary: msg('List the commands'), details: [] };
    case 'tool_search':
      return { summary: typeof args.query === 'string' && args.query ? msg('Look for tools about {query}', { query: `“${clip(args.query)}”` }) : msg('List the tools'), details: [] };
    case 'place_markup':
      return describePlace([args], page);
    case 'place_markups':
      return describePlace(Array.isArray(args.markups) ? args.markups.map(record) : [], page);
    case 'set_markup':
      return { summary: msg('Change markup {ref}: {changes}', { ref: markupRef(args), changes: setChanges(args).join(', ') || '—' }), details: [] };
    case 'set_markups': {
      const refs = [...(Array.isArray(args.ids) ? args.ids : []), ...(Array.isArray(args.seqs) ? args.seqs.map((s) => `#${s}`) : [])];
      return { summary: msg('Change {count, plural, one {# markup} other {# markups}}: {changes}', { count: refs.length, changes: setChanges(args).join(', ') || '—' }), details: refs.map((r) => clip(String(r), 24)) };
    }
    case 'update_markup':
      return { summary: msg('Edit markup {ref} ({parts})', { ref: markupRef(args), parts: editedParts(args) || '—' }), details: [] };
    case 'update_markups': {
      const items = Array.isArray(args.markups) ? args.markups.map(record) : [];
      return { summary: msg('Edit {count, plural, one {# markup} other {# markups}}', { count: items.length }), details: items.map((item) => `${markupRef(item)}: ${editedParts(item) || '—'}`) };
    }
    case 'delete_markups': {
      const ids = Array.isArray(args.ids) ? args.ids : [];
      return { summary: msg('Delete {count, plural, one {# markup} other {# markups}}', { count: ids.length }), details: ids.map((id) => clip(String(id), 24)) };
    }
    case 'select_markups': {
      const ids = Array.isArray(args.ids) ? args.ids : [];
      return { summary: msg('Select {count, plural, one {# markup} other {# markups}}', { count: ids.length }), details: [] };
    }
    case 'run_command': {
      const id = typeof args.id === 'string' ? args.id : '';
      const label = (id && options.commandLabel?.(id)) || id;
      return { summary: msg('Run the command {command}', { command: `“${label.replace(/…$/, '')}”` }), details: [] };
    }
    default: {
      const title = options.toolTitle?.(name) ?? name;
      return { summary: title, details: keyValues(args) };
    }
  }
}

/** One line per markup about to be deleted, for the delete prompt: "#3 · Rectangle on page 1 · subject: “Door”". */
export function markupLines(markups: readonly { seq?: number; id: string; type: MarkupType; pageIndex: number; subject?: string; text?: string; comment?: string }[]): string[] {
  return markups.map((m) => [m.seq !== undefined ? `#${m.seq}` : clip(m.id, 24), msg('{kind} on page {page}', { kind: kindName(m.type), page: m.pageIndex + 1 }), ...labels(m as unknown as Args)].join(' · '));
}
