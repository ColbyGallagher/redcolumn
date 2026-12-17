import type { ItemMeta } from '@nb/policy';
import type { Kysely, Transaction } from 'kysely';
import type { Database } from './db.ts';

/*
 * What a checker did to an item before it was released: a wording edit or a soft delete. The
 * record is an event on the item's own stream, but it is written with no `item_kind` and no
 * `version_rev`, so the row-level-security policy on `events` (which needs both) hides it from
 * every reader but the server. The only way to read it is `readCheckerHistory`, which lets in the
 * item's author and the people of its originating lane, and nobody on the other side of a wall.
 */

export const CHECK_EDIT_EVENT = 'check.edit';
export const CHECK_DELETE_EVENT = 'check.delete';
export type CheckerEventType = typeof CHECK_EDIT_EVENT | typeof CHECK_DELETE_EVENT;

/** The fields of an item a checker may reword, by what the field is called in the request. */
export type CheckerEditField = 'title' | 'text' | 'body';
export type CheckerContent = Partial<Record<CheckerEditField, string>>;

export interface CheckerHistoryEntry {
  /** The id of the operation that made the change. */
  id: string;
  type: CheckerEventType;
  /** ISO time on the server's clock. */
  at: string;
  actor: { id: string; name: string };
  prevRev: number;
  newRev?: number;
  /** What the item said before an edit, or what it said when it was deleted. */
  before?: CheckerContent;
  /** What the item said after an edit. */
  after?: CheckerContent;
  note?: string;
}

/** A person's wording, as a checker's edit sees it. Never longer than this many characters. */
export const MAX_CHECKER_TEXT_LENGTH = 5000;

/** The states in which a checker may still reword or delete an item. */
const CHECKER_EDITABLE_STATES: ReadonlySet<string> = new Set(['draft', 'submitted', 'approved', 'returned']);

export const isCheckerEditableState = (state: string): boolean => CHECKER_EDITABLE_STATES.has(state);

/** Whether any version of the item was released to a lane other than its own. */
export function isReleasedAcrossWall(meta: Pick<ItemMeta, 'originLaneId' | 'releasesByLane'>): boolean {
  for (const [laneId, releases] of Object.entries(meta.releasesByLane)) {
    if (laneId !== meta.originLaneId && releases.length > 0) return true;
  }
  return false;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function contentOf(raw: unknown): CheckerContent {
  if (!isRecord(raw)) return {};
  const out: CheckerContent = {};
  for (const field of ['title', 'text', 'body'] as const) {
    const value = raw[field];
    if (typeof value === 'string') out[field] = value;
  }
  return out;
}

/** Reads the stored event payloads back into entries; anything that is not one is dropped. */
export function toHistoryEntry(row: {
  op_id: string;
  op_type: string;
  actor_id: string;
  payload_json: unknown;
  received_at: Date;
}): { itemKind: string; itemId: string; entry: CheckerHistoryEntry } | null {
  if (row.op_type !== CHECK_EDIT_EVENT && row.op_type !== CHECK_DELETE_EVENT) return null;
  const p = row.payload_json;
  if (!isRecord(p) || typeof p.itemKind !== 'string' || typeof p.itemId !== 'string') return null;
  if (typeof p.prevRev !== 'number') return null;
  const by = isRecord(p.editedBy) ? p.editedBy : isRecord(p.deletedBy) ? p.deletedBy : {};
  const entry: CheckerHistoryEntry = {
    id: row.op_id,
    type: row.op_type,
    at: row.received_at.toISOString(),
    actor: {
      id: typeof by.id === 'string' ? by.id : row.actor_id,
      name: typeof by.name === 'string' ? by.name : '',
    },
    prevRev: p.prevRev,
  };
  if (row.op_type === CHECK_EDIT_EVENT) {
    if (typeof p.newRev === 'number') entry.newRev = p.newRev;
    entry.before = contentOf(p.before);
    entry.after = contentOf(p.after);
  } else {
    entry.before = contentOf(p.original);
  }
  if (typeof p.note === 'string' && p.note.length > 0) entry.note = p.note;
  return { itemKind: p.itemKind, itemId: p.itemId, entry };
}

/**
 * Every checker edit and delete recorded for the given items, oldest first, keyed `kind:id`. Read
 * as the server: the caller decides who may see which item's entries before it calls this.
 */
export async function loadCheckerEvents(
  db: Kysely<Database> | Transaction<Database>,
  input: { streamIds: readonly string[]; itemIds: readonly string[] },
): Promise<Map<string, CheckerHistoryEntry[]>> {
  const out = new Map<string, CheckerHistoryEntry[]>();
  if (input.streamIds.length === 0 || input.itemIds.length === 0) return out;
  const rows = await db
    .selectFrom('events')
    .select(['op_id', 'op_type', 'actor_id', 'payload_json', 'received_at', 'seq'])
    .where('stream_id', 'in', [...input.streamIds])
    .where('op_type', 'in', [CHECK_EDIT_EVENT, CHECK_DELETE_EVENT])
    .where('entity_id', 'in', [...input.itemIds])
    .orderBy('received_at', 'asc')
    .orderBy('seq', 'asc')
    .execute();
  for (const row of rows) {
    const parsed = toHistoryEntry(row);
    if (!parsed) continue;
    const key = `${parsed.itemKind}:${parsed.itemId}`;
    const list = out.get(key) ?? [];
    list.push(parsed.entry);
    out.set(key, list);
  }
  return out;
}

/** What the author of an item is told about it, from its checker history. */
export interface CheckerSummary {
  checkerEditCount: number;
  deletedAt: string | null;
  deletedByCheckerName: string | null;
  checkerNote: string | null;
}

export const NO_CHECKER_SUMMARY: CheckerSummary = Object.freeze({
  checkerEditCount: 0,
  deletedAt: null,
  deletedByCheckerName: null,
  checkerNote: null,
});

export function summarizeCheckerHistory(entries: readonly CheckerHistoryEntry[] | undefined): CheckerSummary {
  if (!entries || entries.length === 0) return NO_CHECKER_SUMMARY;
  const deleted = [...entries].reverse().find((e) => e.type === CHECK_DELETE_EVENT);
  const noted = [...entries].reverse().find((e) => e.note !== undefined);
  return {
    checkerEditCount: entries.filter((e) => e.type === CHECK_EDIT_EVENT).length,
    deletedAt: deleted?.at ?? null,
    deletedByCheckerName: deleted ? deleted.actor.name : null,
    checkerNote: noted?.note ?? null,
  };
}
