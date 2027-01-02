import type { GroupVersion, Issue } from '@nb/ops';
import { sql, type Kysely, type Transaction } from 'kysely';
import type { Database } from './db.ts';

/*
 * What another side has released to a reader's side stays on their screen as it was released. A
 * stored row is readable only at its current revision, so once its own side changes it again the row
 * is hidden from the receiving side until that change is released too. Until then the receiving side
 * reads the released version from `item_versions` instead.
 *
 * It takes two steps. `findReceived` says where the released items are and which version of each was
 * released: it reads rows the reader may not see, so it runs before the switch to the reader role and
 * takes no content from them. `lastReleased` then reads the content as the reader, under row-level
 * security.
 *
 * A tick is not wording: it is one mark on an issue that every side holding the issue has in common.
 * So a tick made by a side the issue was sent to is laid over the released version, for every side,
 * until a later release says what the issue's own side then has. Only the tick is taken from the
 * later version. Such a version is stored with the side that made it (`edited_in_lane_id`).
 *
 * The version a further tick is based on is counted the same way: that of the released version and
 * one for each such tick since. The record's own count also moves with what its own side has not
 * sent, so it is never given out; a write based on the count shown is taken onto the record
 * (`onRecord` in `pipeline.ts`).
 */

export interface ReceivedRef {
  id: string;
  /** The version released to the reader's side. */
  rev: number;
  originLaneId: string;
  streamId: string | null;
  markupId: string | null;
  issueId: string | null;
  revisionId: string | null;
  /** On an issue: what has been ticked since `rev`, and the version a further tick is based on. */
  shared?: Shown;
}

export interface SharedTick {
  /** The version of the issue the tick was made on. */
  rev: number;
  checked: boolean;
  /** The operation that made it. */
  op: string;
}

/**
 * The ticks each of these issues was given by the sides it was sent to, oldest first. Takes nothing
 * else from any version.
 *
 * A tick stored before the side was stored with it is known by who was let read it: another side than
 * the issue's own, with no release of that version to it, which only that side's own write does. Where
 * the version was released to that side afterwards, this cannot be told, and it is not taken as one.
 */
export async function sharedTicks(db: Kysely<Database>, issueIds: readonly string[]): Promise<Map<string, SharedTick[]>> {
  const ticks = new Map<string, SharedTick[]>();
  if (!issueIds.length) return ticks;
  const { rows } = await sql<{ id: string } & SharedTick>`
    SELECT item_id AS id, version_rev AS rev, (record_json ->> 'checked')::boolean AS checked, op_id AS op
      FROM item_versions v
      WHERE item_kind = 'issue' AND item_id = ANY(${[...issueIds]}::text[])
        AND record_json #>> '{versions,checked,op}' = op_id
        AND (edited_in_lane_id IS NOT NULL OR EXISTS (
          SELECT 1 FROM item_access a
            WHERE a.item_kind = 'issue' AND a.item_id = v.item_id AND a.version_rev = v.version_rev
              AND a.kind = 'released' AND a.lane_id <> v.origin_lane_id
              AND NOT EXISTS (SELECT 1 FROM releases r
                WHERE r.item_kind = 'issue' AND r.item_id = a.item_id AND r.version_rev = a.version_rev AND r.to_lane_id = a.lane_id)))
      ORDER BY item_id, version_rev
  `.execute(db);
  for (const { id, ...tick } of rows) ticks.set(id, [...(ticks.get(id) ?? []), tick]);
  return ticks;
}

export interface Shown {
  /** Set where it has been ticked since the released version. */
  checked?: boolean;
  checkedVersion: GroupVersion;
}

/** What a side sent these versions of issues is shown of their ticks. */
export async function shownTicks(db: Kysely<Database>, released: readonly { id: string; rev: number }[]): Promise<Map<string, Shown>> {
  const shown = new Map<string, Shown>();
  if (!released.length) return shown;
  const ids = released.map((ref) => ref.id);
  const ticks = await sharedTicks(db, ids);
  const { rows } = await sql<{ id: string; checked: GroupVersion | null; created: string }>`
    SELECT v.item_id AS id, v.record_json -> 'versions' -> 'checked' AS checked, v.record_json ->> 'createdBy' AS created
      FROM item_versions v
      JOIN unnest(${ids}::text[], ${released.map((ref) => ref.rev)}::int[]) AS r(id, rev) ON v.item_id = r.id AND v.version_rev = r.rev
      WHERE v.item_kind = 'issue'
  `.execute(db);
  const revs = new Map(released.map((ref) => [ref.id, ref.rev]));
  for (const row of rows) {
    const base = row.checked ?? { v: 0, op: row.created };
    const since = (ticks.get(row.id) ?? []).filter((tick) => tick.rev > revs.get(row.id)!);
    const last = since.at(-1);
    shown.set(row.id, last ? { checked: last.checked, checkedVersion: { v: base.v + since.length, op: last.op } } : { checkedVersion: base });
  }
  return shown;
}

/**
 * The records among `ids` that another side has released to `laneId`, as that side is shown them:
 * whether deleted, and their latest version, counting the ticks made since.
 */
export async function shownRecords(
  db: Kysely<Database>,
  projectId: string,
  laneId: string,
  ids: readonly string[],
): Promise<Map<string, { deleted: boolean; rev: number }>> {
  const shown = new Map<string, { deleted: boolean; rev: number }>();
  if (!ids.length) return shown;
  const { rows } = await sql<{ id: string; rev: number; deleted: boolean }>`
    SELECT v.item_id AS id, v.version_rev AS rev, (v.record_json ->> 'deleted')::boolean AS deleted
      FROM (SELECT item_kind, item_id, max(version_rev) AS rev FROM releases
              WHERE project_id = ${projectId} AND to_lane_id = ${laneId} AND from_lane_id <> ${laneId}
                AND withdrawn_at IS NULL AND item_id = ANY(${[...ids]}::text[])
              GROUP BY item_kind, item_id) s
      JOIN item_versions v ON v.item_kind = s.item_kind AND v.item_id = s.item_id AND v.version_rev = s.rev
      WHERE v.origin_lane_id <> ${laneId}
  `.execute(db);
  const ticks = await sharedTicks(db, rows.map((row) => row.id));
  for (const { id, rev, deleted } of rows) {
    const since = (ticks.get(id) ?? []).filter((tick) => tick.rev > rev).length;
    shown.set(id, { deleted, rev: rev + since });
  }
  return shown;
}

export interface Received {
  markup: ReceivedRef[];
  placement: ReceivedRef[];
  issue: ReceivedRef[];
  response: ReceivedRef[];
}

export type ReceivedKind = keyof Received;

/** What has been released to `laneId` from other sides, on these documents. */
export async function findReceived(
  trx: Transaction<Database>,
  projectId: string,
  laneId: string,
  documentIds: readonly string[],
): Promise<Received> {
  const found: Received = { markup: [], placement: [], issue: [], response: [] };
  if (!documentIds.length) return found;
  const docs = [...documentIds];
  // A position removed since it was released stays until its comment is released again, which then
  // brings whatever took its place.
  const { rows } = await sql<{
    kind: ReceivedKind;
    id: string;
    rev: number;
    origin_lane_id: string;
    stream_id: string | null;
    markup_id: string | null;
    issue_id: string | null;
    revision_id: string | null;
  }>`
    WITH sent AS (
      SELECT item_kind, item_id, max(version_rev) AS rev
      FROM releases
      WHERE project_id = ${projectId} AND to_lane_id = ${laneId} AND from_lane_id <> ${laneId} AND withdrawn_at IS NULL
      GROUP BY item_kind, item_id
    ), here AS (
      SELECT id FROM markups WHERE stream_id = ANY(${docs}::text[])
    ), raised AS (
      SELECT DISTINCT issue_id AS id FROM issue_links WHERE markup_id IN (SELECT id FROM here)
    )
    SELECT 'markup' AS kind, m.id, s.rev, m.origin_lane_id, m.stream_id, NULL AS markup_id, NULL AS issue_id, NULL AS revision_id
      FROM sent s JOIN markups m ON m.id = s.item_id
      WHERE s.item_kind = 'markup' AND m.stream_id = ANY(${docs}::text[])
    UNION ALL
    SELECT 'placement', p.id, s.rev, p.origin_lane_id, p.stream_id, p.markup_id, NULL, p.revision_id
      FROM sent s JOIN placements p ON p.id = s.item_id
      WHERE s.item_kind = 'placement' AND p.stream_id = ANY(${docs}::text[])
        AND NOT (p.deleted AND EXISTS (
          SELECT 1 FROM releases r JOIN item_versions v
            ON v.item_kind = 'placement' AND v.item_id = p.id AND v.version_rev = p.rev
          WHERE r.item_kind = 'markup' AND r.item_id = p.markup_id AND r.to_lane_id = ${laneId}
            AND r.withdrawn_at IS NULL AND r.released_at > v.received_at))
    UNION ALL
    SELECT 'issue', i.id, s.rev, i.origin_lane_id, NULL, NULL, NULL, NULL
      FROM sent s JOIN issues i ON i.id = s.item_id
      WHERE s.item_kind = 'issue' AND i.id IN (SELECT id FROM raised)
    UNION ALL
    SELECT 'response', a.id, s.rev, a.origin_lane_id, NULL, a.markup_id, a.issue_id, NULL
      FROM sent s JOIN responses a ON a.id = s.item_id
      WHERE s.item_kind = 'response' AND (a.issue_id IN (SELECT id FROM raised) OR a.markup_id IN (SELECT id FROM here))
  `.execute(trx);
  const shown = await shownTicks(trx, rows.filter((row) => row.kind === 'issue'));
  for (const row of rows) {
    const shared = row.kind === 'issue' ? shown.get(row.id) : undefined;
    found[row.kind].push({
      ...(shared ? { shared } : {}),
      id: row.id,
      rev: row.rev,
      originLaneId: row.origin_lane_id,
      streamId: row.stream_id,
      markupId: row.markup_id,
      issueId: row.issue_id,
      revisionId: row.revision_id,
    });
  }
  return found;
}

const withShared = (record: Issue, shared: NonNullable<ReceivedRef['shared']>): Issue => ({
  ...record,
  checked: shared.checked ?? record.checked,
  // Never ticked is how the released version already stands.
  versions: shared.checkedVersion.v ? { ...record.versions, checked: shared.checkedVersion } : record.versions,
});

/**
 * The released versions of those of `refs` whose current row the reader was not given (`shown` holds
 * the ids of the rows they were). `trx` reads as the reader.
 */
export async function lastReleased(
  trx: Transaction<Database>,
  kind: ReceivedKind,
  refs: readonly ReceivedRef[],
  shown: readonly { id: string }[],
): Promise<(ReceivedRef & { record: unknown })[]> {
  const present = new Set(shown.map((row) => row.id));
  const hidden = refs.filter((ref) => !present.has(ref.id));
  if (!hidden.length) return [];
  const rows = await trx
    .selectFrom('item_versions')
    .select(['item_id', 'version_rev', 'record_json'])
    .where('item_kind', '=', kind)
    .where(sql<boolean>`item_id = ANY(${hidden.map((ref) => ref.id)}::text[])`)
    .execute();
  const byVersion = new Map(rows.map((row) => [`${row.item_id}:${row.version_rev}`, row.record_json]));
  return hidden.flatMap((ref) => {
    const record = byVersion.get(`${ref.id}:${ref.rev}`);
    return record ? [{ ...ref, record: ref.shared ? withShared(record as Issue, ref.shared) : record }] : [];
  });
}
