import type { ColumnSet, CustomColumn, MarkupStatusDef } from './columns';
import type { Markup } from './model';
import { spacePath } from './spaces';

/**
 * Punch lists and RFIs: numbered items placed on the drawing (P-001, RFI-001), tracked through
 * statuses with the document's punch columns (trade, who it is assigned to, when it is due,
 * where it is), and reported with a snapshot of the drawing and the item's photos.
 *
 * Everything here is ordinary markup data (subject, text, status, custom column values), so
 * Bluebeam Revu sees the same items in its Markups list.
 */

export type PunchKind = 'punch' | 'rfi';

export const PUNCH_KINDS: Record<PunchKind, { subject: string; prefix: string }> = {
  punch: { subject: 'Punch Item', prefix: 'P-' },
  rfi: { subject: 'RFI', prefix: 'RFI-' },
};

/** The punch statuses, in the order an item goes through them. */
export const PUNCH_STATUSES: readonly MarkupStatusDef[] = [
  { id: 'open', name: 'Open', color: '#dc2626' },
  { id: 'inProgress', name: 'In Progress', color: '#2563eb' },
  { id: 'readyForReview', name: 'Ready for Review', color: '#d97706' },
  { id: 'closed', name: 'Closed', color: '#16a34a' },
];

/** The trades a punch item can be for, as the Trade column's choices. */
export const PUNCH_TRADES: readonly string[] = ['General', 'Electrical', 'Mechanical', 'Plumbing', 'Fire', 'Finishes', 'Structural'];

/** The punch columns, by role, and the names they are found by (the first is the one added). */
export const PUNCH_COLUMNS = {
  location: { names: ['Location'], column: { name: 'Location', type: 'text' } },
  trade: { names: ['Trade'], column: { name: 'Trade', type: 'choice', options: [...PUNCH_TRADES] } },
  assignee: { names: ['Assigned To', 'Assignee'], column: { name: 'Assigned To', type: 'text' } },
  due: { names: ['Due', 'Due Date'], column: { name: 'Due', type: 'date' } },
} as const satisfies Record<string, { names: readonly string[]; column: Omit<CustomColumn, 'id'> }>;

export type PunchRole = keyof typeof PUNCH_COLUMNS;
const ROLES = Object.keys(PUNCH_COLUMNS) as PunchRole[];

/** The id of the document's column for each punch role, found by name (any case); missing ones are absent. */
export function punchColumnIds(columns: readonly CustomColumn[]): Partial<Record<PunchRole, string>> {
  const out: Partial<Record<PunchRole, string>> = {};
  for (const role of ROLES) {
    const names: readonly string[] = PUNCH_COLUMNS[role].names;
    const c = columns.find((x) => names.some((n) => n.toLowerCase() === x.name.trim().toLowerCase()));
    if (c) out[role] = c.id;
  }
  return out;
}

/**
 * The column set with the punch columns and statuses added where it lacks them (matched by name,
 * and statuses also by id), and how many columns and statuses were added. The rest is untouched.
 */
export function withPunchColumns(set: ColumnSet, newId: () => string): { set: ColumnSet; added: { columns: number; statuses: number } } {
  const have = punchColumnIds(set.columns);
  const columns = [...set.columns];
  for (const role of ROLES) if (!have[role]) columns.push({ id: newId(), ...structuredClone(PUNCH_COLUMNS[role].column) } as CustomColumn);
  const names = new Set(set.statuses.map((s) => s.name.trim().toLowerCase()));
  const ids = new Set(set.statuses.map((s) => s.id));
  const add = PUNCH_STATUSES.filter((s) => !names.has(s.name.toLowerCase()) && !ids.has(s.id));
  const statuses = [...set.statuses, ...add.map((s) => ({ ...s }))];
  return { set: { columns, statuses }, added: { columns: columns.length - set.columns.length, statuses: add.length } };
}

/** The status id the document uses for a punch status name (any case), or null. */
export function punchStatusId(statuses: readonly MarkupStatusDef[], name: string): string | null {
  return statuses.find((s) => s.name.trim().toLowerCase() === name.toLowerCase())?.id ?? null;
}

/** Which kind of punch item a markup is, by its subject, or null for any other markup. */
export function punchKindOf(m: Pick<Markup, 'subject'>): PunchKind | null {
  const subject = m.subject?.trim().toLowerCase();
  for (const kind of Object.keys(PUNCH_KINDS) as PunchKind[]) if (subject === PUNCH_KINDS[kind].subject.toLowerCase()) return kind;
  return null;
}

/** An item's number as written on it ("P-007" is 7), or null when its text is not one of that kind's numbers. */
export function itemNumber(m: Pick<Markup, 'text' | 'comment' | 'subject'>, kind: PunchKind): number | null {
  const prefix = PUNCH_KINDS[kind].prefix.toLowerCase();
  const text = (m.text ?? '').trim().toLowerCase();
  if (!text.startsWith(prefix)) return null;
  const digits = text.slice(prefix.length);
  return /^\d+$/.test(digits) ? Number(digits) : null;
}

/** An item number as written on it: the prefix and at least three digits ("P-007", "RFI-1024"). */
export const formatItemNumber = (kind: PunchKind, n: number): string => `${PUNCH_KINDS[kind].prefix}${String(n).padStart(3, '0')}`;

/** The number the next item of a kind gets: one more than the highest in the document, starting at 1. */
export function nextItemNumber(markups: readonly Markup[], kind: PunchKind): string {
  let last = 0;
  for (const m of markups) {
    if (punchKindOf(m) !== kind) continue;
    const n = itemNumber(m, kind);
    if (n !== null && n > last) last = n;
  }
  return formatItemNumber(kind, last + 1);
}

/**
 * The status one step on (`by` 1) or back (-1) from `current` in the document's statuses, skipping
 * None. From None (or a status no longer defined) it goes to the first status, or the last going back.
 * Null when the document has no statuses but None.
 */
export function stepStatus(statuses: readonly MarkupStatusDef[], current: string, by: 1 | -1): string | null {
  const list = statuses.filter((s) => s.id !== 'none');
  if (!list.length) return null;
  const i = list.findIndex((s) => s.id === current);
  if (i < 0) return (by > 0 ? list[0] : list[list.length - 1])!.id;
  return list[Math.min(list.length - 1, Math.max(0, i + by))]!.id;
}

/** What a newly placed punch item starts with: its number, status Open and its location from the Spaces it is in. */
export function newPunchItem(
  kind: PunchKind,
  placed: Markup,
  doc: { markups: readonly Markup[]; columns: readonly CustomColumn[]; statuses: readonly MarkupStatusDef[] },
): Pick<Markup, 'subject' | 'text' | 'status' | 'fields'> {
  const ids = punchColumnIds(doc.columns);
  const spaces = doc.markups.filter((m) => m.type === 'space');
  const location = ids.location && spaces.length ? spacePath(placed, spaces) : '';
  const fields = { ...placed.fields, ...(location && ids.location ? { [ids.location]: location } : {}) };
  return {
    subject: PUNCH_KINDS[kind].subject,
    text: nextItemNumber(doc.markups, kind),
    status: punchStatusId(doc.statuses, 'Open') ?? placed.status,
    ...(Object.keys(fields).length ? { fields } : {}),
  };
}

/** One punch item as reported. */
export interface PunchRow {
  id: string;
  kind: PunchKind;
  number: string;
  /** Status name ("" for none). */
  status: string;
  trade: string;
  assignee: string;
  due: string;
  location: string;
  /** The item's comment: what is wrong, or the RFI's question. */
  comment: string;
  /** 1-based page. */
  page: number;
  /** The sheet's label (A-101) where the page has one, else "". */
  sheet: string;
  photos: number;
  /** The conversation under the item: who said what, oldest first. */
  replies: { author: string; text: string }[];
}

export interface PunchFilter {
  kinds?: readonly PunchKind[];
  /** Only items not Closed. */
  openOnly?: boolean;
  /** Only items for this trade (exact, any case); empty or unset for every trade. */
  trade?: string;
}

/** Statuses that mean the item needs nothing more: Closed, and the review set's Completed and Cancelled. */
const CLOSED_NAMES = new Set(['closed', 'completed', 'cancelled', 'canceled']);

/** Whether a status name counts as closed. */
export const isClosedStatus = (name: string): boolean => CLOSED_NAMES.has(name.trim().toLowerCase());

/**
 * The statuses a punch item can be set to: None and the punch set (Open, In Progress, Ready for
 * Review, Closed), not the review set (Accepted, Rejected...) that sits beside it in the document.
 * A document without the punch statuses offers all of its own.
 */
export function punchStatusChoices(statuses: readonly MarkupStatusDef[]): MarkupStatusDef[] {
  const punch = new Set(PUNCH_STATUSES.flatMap((s) => [s.id, s.name.toLowerCase()]));
  const mine = statuses.filter((s) => punch.has(s.id) || punch.has(s.name.trim().toLowerCase()));
  if (!mine.length) return [...statuses];
  return [...statuses.filter((s) => s.id === 'none'), ...mine];
}

/** The document's punch items (and RFIs), filtered, ordered by kind then number. */
export function punchRows(
  markups: readonly Markup[],
  doc: { columns: readonly CustomColumn[]; statuses: readonly MarkupStatusDef[]; sheetLabel?: (pageIndex: number) => string | null | undefined },
  filter: PunchFilter = {},
): PunchRow[] {
  const ids = punchColumnIds(doc.columns);
  const statusName = (id: string) => (id === 'none' ? '' : (doc.statuses.find((s) => s.id === id)?.name ?? ''));
  const field = (m: Markup, role: PunchRole) => (ids[role] ? (m.fields?.[ids[role]!] ?? '') : '');
  const kinds = Object.keys(PUNCH_KINDS) as PunchKind[];
  const rows: PunchRow[] = [];
  for (const m of markups) {
    const kind = punchKindOf(m);
    if (!kind || (filter.kinds && !filter.kinds.includes(kind))) continue;
    const row: PunchRow = {
      id: m.id,
      kind,
      number: (m.text ?? '').trim(),
      status: statusName(m.status),
      trade: field(m, 'trade'),
      assignee: field(m, 'assignee'),
      due: field(m, 'due'),
      location: field(m, 'location'),
      comment: m.comment ?? '',
      page: m.pageIndex + 1,
      sheet: doc.sheetLabel?.(m.pageIndex)?.trim() ?? '',
      photos: m.photos?.length ?? 0,
      replies: (m.replies ?? []).filter((r) => r.text?.trim()).map((r) => ({ author: r.author ?? '', text: r.text })),
    };
    if (filter.openOnly && isClosedStatus(row.status)) continue;
    if (filter.trade && row.trade.trim().toLowerCase() !== filter.trade.trim().toLowerCase()) continue;
    rows.push(row);
  }
  const num = (r: PunchRow) => itemNumber({ text: r.number }, r.kind) ?? Number.MAX_SAFE_INTEGER;
  return rows.sort((a, b) => kinds.indexOf(a.kind) - kinds.indexOf(b.kind) || num(a) - num(b) || a.number.localeCompare(b.number));
}

/** The trades items are for (the Trade column's choices first, then any others typed), for a filter. */
export function punchTrades(markups: readonly Markup[], columns: readonly CustomColumn[]): string[] {
  const id = punchColumnIds(columns).trade;
  const choices = columns.find((c) => c.id === id)?.options ?? [];
  const used = new Set<string>();
  if (id) for (const m of markups) if (punchKindOf(m) && m.fields?.[id]?.trim()) used.add(m.fields[id]!.trim());
  return [...choices, ...[...used].filter((t) => !choices.some((c) => c.toLowerCase() === t.toLowerCase())).sort()];
}

const csvCell = (v: string) => (/[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

/** A replies cell: one "author: text" line per reply. */
export const repliesText = (r: Pick<PunchRow, 'replies'>): string => r.replies.map((x) => (x.author ? `${x.author}: ${x.text}` : x.text)).join('\n');

/**
 * The punch list as CSV: one row per item, with a header row. `formatDate` writes the Due date
 * (stored as yyyy-mm-dd) the way the reader's locale does; without it the stored text is kept.
 */
export function punchCsv(rows: readonly PunchRow[], formatDate: (iso: string) => string = (d) => d): string {
  const head = ['Number', 'Type', 'Status', 'Trade', 'Assigned To', 'Due', 'Location', 'Sheet', 'Page', 'Comment', 'Replies', 'Photos'];
  const lines = [head.join(',')];
  for (const r of rows) lines.push([r.number, PUNCH_KINDS[r.kind].subject, r.status, r.trade, r.assignee, r.due ? formatDate(r.due) : '', r.location, r.sheet, String(r.page), r.comment, repliesText(r), String(r.photos)].map(csvCell).join(','));
  return lines.join('\r\n');
}
