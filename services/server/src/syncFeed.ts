import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import {
  emptyState,
  type AnyOperation,
  type Issue,
  type LaneStatus,
  type MarkupRecord,
  type OpsState,
  type Placement,
  type Response,
  type StatusEvent,
} from '@nb/ops';
import { sql, type Kysely, type Transaction } from 'kysely';
import type pg from 'pg';
import { resolveDocumentAccess, type DocumentAccess } from './documentAccess.ts';
import type { Database } from './db.ts';
import { findReceived, lastReleased, type Received } from './received.ts';
import { statusEventFromRow } from './issueRows.ts';
import { withoutPlacementApproval } from './placementApproval.ts';

/*
 * What a client may read of an open document: the document's stream, and what the project's stream
 * holds about the document's markups (their issues and status changes). Content is read as a
 * database role that row-level security applies to, with the user set for the transaction, so a row
 * without an access row for this user is not returned whatever the query asks for. Stream positions
 * never leave the server as such: a client holds a sealed cursor.
 */

/** The role content is read as. It can only SELECT the row-level security tables. */
export const READER_ROLE = 'redcolumn_reader';

/**
 * More missed events than this and a reader gets a new snapshot instead. Only events it would be
 * sent count: those it may see, of this document and of this document's issues.
 */
export const MAX_CATCH_UP_EVENTS = 2000;

/**
 * The most events a catch-up looks through, whether or not the reader would be sent them. Row-level
 * security checks each one, at about a millisecond, and the query cannot stop early, so a reader
 * further behind than this gets a snapshot with none of them read. It is above
 * `MAX_CATCH_UP_EVENTS`, so that one full batch of work elsewhere in the project costs no snapshot.
 */
export const MAX_CATCH_UP_SCAN = 3000;

const ROLE_LOCK_KEY = '724918302411892';

/**
 * Creates the reader role if the cluster lacks it, lets the server's role switch to it, and resets
 * its privileges to what the current schema lists. Safe to run at every start; it must run again
 * after any migration (a restore also drops grants).
 */
export async function ensureReaderRole(pool: pg.Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [ROLE_LOCK_KEY]);
    const existing = await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [READER_ROLE]);
    if (!existing.rowCount) await client.query(`CREATE ROLE ${READER_ROLE} NOLOGIN`);
    const canSet = await client.query<{ ok: boolean }>(`SELECT pg_has_role(current_user, $1, 'SET') AS ok`, [READER_ROLE]);
    if (!canSet.rows[0]?.ok) await client.query(`GRANT ${READER_ROLE} TO CURRENT_USER`);
    await client.query('SELECT app_grant_reader($1)', [READER_ROLE]);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/**
 * A digest of what row-level security looks at about a reader: their lanes, the party they act for
 * in each, how each lane separates parties, their groups, and what has been released to or from
 * their lanes, with the ticks of receiving sides on it. A position stands only while this is
 * unchanged, because a change can show a reader events that an earlier read passed over, and a
 * snapshot is what brings those. A release does: it gives access to versions written earlier, to
 * the other side and to colleagues who could not read a private draft.
 *
 * Also names the user for the rest of `trx`.
 */
async function sightOf(trx: Transaction<Database>, userId: string, projectId: string): Promise<string> {
  await sql`SELECT set_config('app.user_id', ${userId}, true)`.execute(trx);
  const result = await sql<{ sight: string }>`
    WITH mine AS (SELECT lane_id, party_id FROM app_user_lanes())
    SELECT md5(jsonb_build_array(
      (SELECT jsonb_agg(jsonb_build_array(m.lane_id, m.party_id, l.party_visibility_mode) ORDER BY m.lane_id)
         FROM mine m JOIN lanes l ON l.id = m.lane_id),
      (SELECT jsonb_agg(g.group_id ORDER BY g.group_id) FROM group_members g WHERE g.user_id = ${userId}),
      (SELECT jsonb_agg(jsonb_build_array(v.lane_id, v.owner_party_id) ORDER BY v.lane_id, v.owner_party_id)
         FROM party_visibility v JOIN mine m ON m.lane_id = v.lane_id AND m.party_id = v.viewer_party_id),
      (SELECT jsonb_build_array(count(*), max(r.released_at), count(r.withdrawn_at), max(r.withdrawn_at))
         FROM releases r JOIN mine m ON m.lane_id IN (r.to_lane_id, r.from_lane_id)
        WHERE r.project_id = ${projectId} AND r.from_lane_id <> r.to_lane_id),
      (SELECT jsonb_build_array(count(*), max(v.received_at))
         FROM item_versions v
        WHERE v.project_id = ${projectId} AND v.item_kind = 'issue' AND v.edited_in_lane_id IS NOT NULL
          AND EXISTS (SELECT 1 FROM releases r JOIN mine m ON m.lane_id IN (r.to_lane_id, r.from_lane_id)
                       WHERE r.item_kind = 'issue' AND r.item_id = v.item_id AND r.from_lane_id <> r.to_lane_id AND r.withdrawn_at IS NULL))
    )::text) AS sight`.execute(trx);
  return result.rows[0]!.sight;
}

/** Everything after this in `trx` is read as the user `sightOf` named, under row-level security. */
async function readAsReader(trx: Transaction<Database>): Promise<void> {
  await sql`SET LOCAL ROLE ${sql.raw(READER_ROLE)}`.execute(trx);
}

/** Names `userId` for the rest of `trx` and reads as the reader role, so row-level security decides what is returned. */
export async function readAsUser(trx: Transaction<Database>, userId: string): Promise<void> {
  await sql`SELECT set_config('app.user_id', ${userId}, true)`.execute(trx);
  await readAsReader(trx);
}

async function headOf(trx: Transaction<Database>, streamId: string): Promise<number> {
  const row = await trx.selectFrom('streams').select('seq').where('id', '=', streamId).executeTakeFirst();
  return row ? Number(row.seq) : 0;
}

/** How far an open document has been read: in its own stream, and in its project's. Server use only. */
export interface FeedPosition {
  document: number;
  project: number;
  /** What decided which events the reader was sent up to here (see `sightOf`). */
  sight: string;
}

const SIGHT_RE = /^[0-9a-f]{32}$/;

/** How many events, of both streams, lie after `from` up to `to`: each stream numbers its own in a row. */
export const eventsBetween = (from: Pick<FeedPosition, 'document' | 'project'>, to: FeedPosition): number =>
  to.document - from.document + (to.project - from.project);

/** Events accepted together: one operation, or one batch. */
export interface FeedUnit {
  /** Where a reader stands once it has this unit and those before it. */
  position: FeedPosition;
  actorId: string;
  serverTime: number;
  ops: AnyOperation[];
}

export type FeedRead =
  | { kind: 'denied' }
  | { kind: 'events'; access: DocumentAccess; head: FeedPosition; units: FeedUnit[] }
  | { kind: 'snapshot'; access: DocumentAccess; head: FeedPosition; state: OpsState; appliedOpIds: string[] };

/**
 * The issues linked to the document's markups, those the reader has as released included, as a
 * subquery. Row-level security filters it.
 */
export function issuesOfDocument(trx: Transaction<Database>, documentId: string, received: Received) {
  const sent = received.markup.filter((ref) => ref.streamId === documentId).map((ref) => ref.id);
  return trx
    .selectFrom('issue_links')
    .select('issue_links.issue_id')
    .where((eb) =>
      eb.or([
        eb('issue_links.markup_id', 'in', eb.selectFrom('markups').select('markups.id').where('markups.stream_id', '=', documentId)),
        sql<boolean>`issue_links.markup_id = ANY(${sent}::text[])`,
      ]),
    );
}

/** The issue an event of a project's stream is about, as an expression over the `events` table. */
const ISSUE_OF_EVENT = sql<string | null>`CASE
    WHEN op_type = 'status.transition' THEN payload_json->'payload'->>'issueId'
    WHEN op_type = 'response.create' THEN payload_json->'payload'->'parent'->>'id'
    WHEN op_type LIKE 'response.%' THEN (SELECT r.issue_id FROM responses r WHERE r.id = events.entity_id)
    ELSE entity_id END`;

/**
 * `ISSUE_OF_EVENT` for a reader who is sent things. A reply amended since it was released cannot be
 * read as it stands, so which issue it answers comes from what was sent to them.
 */
export const issueOfEvent = (received: Received) => {
  const answered = Object.fromEntries(received.response.flatMap((ref) => (ref.issueId ? [[ref.id, ref.issueId]] : [])));
  return sql<string | null>`COALESCE(${ISSUE_OF_EVENT}, ${JSON.stringify(answered)}::jsonb ->> entity_id)`;
};

interface EventRow {
  seq: string;
  actor_id: string;
  payload_json: unknown;
  received_at: Date;
}

function groupUnits(rows: readonly EventRow[], positionAt: (seq: number) => FeedPosition): FeedUnit[] {
  const units: FeedUnit[] = [];
  for (const row of rows) {
    const op = row.payload_json as AnyOperation;
    const previous = units.at(-1);
    const position = positionAt(Number(row.seq));
    if (previous && op.batchId !== undefined && previous.ops[0]!.batchId === op.batchId && previous.actorId === row.actor_id) {
      previous.ops.push(op);
      previous.position = position;
    } else {
      units.push({ position, actorId: row.actor_id, serverTime: row.received_at.getTime(), ops: [op] });
    }
  }
  return units;
}

/**
 * The events after `after`: the document's, then the project's about the document's issues. That
 * order never puts a change before one it was built on. An issue may name a markup made just before
 * it, and nothing on a document names an issue. Both come from one snapshot, so a markup an issue
 * names is never missing. Null when there are more than `limit` of them.
 */
async function visibleUnits(
  trx: Transaction<Database>,
  documentId: string,
  projectId: string,
  after: FeedPosition,
  head: FeedPosition,
  limit: number,
  received: Received,
): Promise<FeedUnit[] | null> {
  const eventsOf = (streamId: string, from: number, to: number) =>
    trx
      .selectFrom('events')
      .select(['seq', 'actor_id', 'payload_json', 'received_at'])
      .where('stream_id', '=', streamId)
      .where('seq', '>', String(from))
      .where('seq', '<=', String(to))
      .orderBy('seq', 'asc');

  // Each read asks for one row more than there is room for, which is how too many shows.
  const ofDocument =
    after.document === head.document
      ? []
      : await eventsOf(documentId, after.document, head.document)
          .limit(limit + 1)
          .execute();
  if (ofDocument.length > limit) return null;
  // A status change names its issue, and so does a new response; another change to a response names
  // it, and its row says which issue it answers. Every other issue operation acts on the issue.
  // Only the events this reader may see are read, and the issues they name are then checked once
  // each against the document's links. Gathering the document's whole set of issues first, as a
  // subquery, made every catch-up pay row-level security for every link of the document.
  // This read has no LIMIT of its own: it is bounded by MAX_CATCH_UP_SCAN, because readFeed only gets
  // here when the stream has moved by no more than that many events. Keep that true before calling
  // visibleUnits from anywhere else.
  const candidates =
    after.project === head.project
      ? []
      : await eventsOf(projectId, after.project, head.project)
          .select(issueOfEvent(received).as('issue_id'))
          .execute();
  const named = [...new Set(candidates.flatMap((row) => (row.issue_id === null ? [] : [row.issue_id])))];
  const linkedHere = new Set<string>();
  if (named.length) {
    const links = await issuesOfDocument(trx, documentId, received)
      // One array parameter: more ids may be named than a query takes parameters.
      .where(sql<boolean>`issue_links.issue_id = ANY(${named}::text[])`)
      .execute();
    for (const link of links) linkedHere.add(link.issue_id);
  }
  const ofProject = candidates
    .filter((row) => row.issue_id !== null && linkedHere.has(row.issue_id))
    .slice(0, limit - ofDocument.length + 1);
  if (ofDocument.length + ofProject.length > limit) return null;
  return [
    ...groupUnits(ofDocument, (seq) => ({ ...head, document: seq, project: after.project })),
    ...groupUnits(ofProject, (seq) => ({ ...head, project: seq })),
  ];
}

function stripCrossSideAttribution<T extends { id: string; rev: number; owner: { userId: string }; wordingModifiedBy?: string | null; wordingModifiedAt?: number | null }>(
  record: T,
  originLaneId: string | null,
  readerLaneId: string,
  visibleRevs?: ReadonlySet<string>,
): T {
  const sameSide = originLaneId === readerLaneId;
  const revVisible = !visibleRevs || !record.wordingModifiedBy || record.wordingModifiedBy === record.owner.userId || visibleRevs.has(`${record.id}:${record.rev}`);
  if (sameSide && revVisible) return record;
  if (record.wordingModifiedBy === undefined && record.wordingModifiedAt === undefined) return record;
  const { wordingModifiedBy: _by, wordingModifiedAt: _at, ...rest } = record;
  return rest as T;
}

async function visibleState(trx: Transaction<Database>, streamId: string, readerLaneId: string, received: Received): Promise<OpsState> {
  const currentMarkups = await trx
    .selectFrom('markups')
    .select(['id', 'origin_lane_id', 'record_json'])
    .where('stream_id', '=', streamId)
    .execute();
  const markupRows = [
    ...currentMarkups,
    ...(await lastReleased(trx, 'markup', received.markup, currentMarkups)).map((r) => ({ id: r.id, origin_lane_id: r.originLaneId, record_json: r.record })),
  ];
  const attributedMarkupIds = markupRows
    .filter((r) => {
      if (r.origin_lane_id !== readerLaneId) return false;
      const rec = r.record_json as MarkupRecord;
      return Boolean(rec.wordingModifiedBy && rec.wordingModifiedBy !== rec.owner.userId);
    })
    .map((r) => r.id);
  const visibleMarkupRevs = new Set<string>();
  if (attributedMarkupIds.length) {
    const verRows = await trx
      .selectFrom('item_versions')
      .select(['item_id', 'version_rev'])
      .where('item_kind', '=', 'markup')
      .where('item_id', 'in', attributedMarkupIds)
      .execute();
    for (const v of verRows) visibleMarkupRevs.add(`${v.item_id}:${v.version_rev}`);
  }
  const currentPlacements = await trx
    .selectFrom('placements')
    .select(['id', 'record_json'])
    .where('stream_id', '=', streamId)
    .execute();
  const placementRows = [
    ...currentPlacements,
    ...(await lastReleased(trx, 'placement', received.placement, currentPlacements)).map((r) => ({ id: r.id, record_json: r.record })),
  ];
  const markups: Record<string, MarkupRecord> = {};
  for (const row of markupRows) {
    markups[row.id] = stripCrossSideAttribution(row.record_json as MarkupRecord, row.origin_lane_id, readerLaneId, visibleMarkupRevs);
  }
  const placements: Record<string, Placement> = {};
  for (const row of placementRows) placements[row.id] = withoutPlacementApproval(row.record_json as Placement);
  return { ...emptyState(), markups, placements, ...(await visibleIssues(trx, Object.keys(markups), readerLaneId, received)) };
}

/**
 * The issues raised for the document's markups, with their status changes and the status the
 * reader's lane sees. Everything is read under row-level security, and an issue names only the
 * markups whose link the reader may see.
 */
async function visibleIssues(
  trx: Transaction<Database>,
  shownMarkupIds: readonly string[],
  readerLaneId: string,
  received: Received,
): Promise<Pick<OpsState, 'issues' | 'statusEvents' | 'laneStatus' | 'responses'>> {
  const links = await trx
    .selectFrom('issue_links')
    .select(['issue_id', 'markup_id'])
    .where(sql<boolean>`markup_id = ANY(${[...shownMarkupIds]}::text[])`)
    .execute();
  const linked = new Map<string, Set<string>>();
  for (const link of links) {
    const markupIds = linked.get(link.issue_id) ?? new Set<string>();
    markupIds.add(link.markup_id);
    linked.set(link.issue_id, markupIds);
  }
  const issues: Record<string, Issue> = {};
  const statusEvents: Record<string, StatusEvent> = {};
  const laneStatus: Record<string, Record<string, LaneStatus>> = {};
  const responses: Record<string, Response> = {};
  const ids = [...linked.keys()];
  if (!ids.length) return { issues, statusEvents, laneStatus, responses };

  const currentIssues = await trx.selectFrom('issues').select(['id', 'record_json']).where('id', 'in', ids).execute();
  const sentIssues = received.issue.filter((ref) => linked.has(ref.id));
  const issueRows = [
    ...currentIssues,
    ...(await lastReleased(trx, 'issue', sentIssues, currentIssues)).map((r) => ({ id: r.id, record_json: r.record })),
  ];
  for (const row of issueRows) {
    const record = row.record_json as Issue;
    issues[row.id] = { ...record, markupIds: record.markupIds.filter((id) => linked.get(row.id)!.has(id)) };
  }
  const eventRows = await trx.selectFrom('status_events').selectAll().where('issue_id', 'in', ids).execute();
  for (const row of eventRows) statusEvents[row.id] = statusEventFromRow(row);
  const laneRows = await trx
    .selectFrom('issue_lane_state')
    .select(['issue_id', 'lane_id', 'status', 'status_event_id'])
    .where('issue_id', 'in', ids)
    .execute();
  for (const row of laneRows) {
    (laneStatus[row.issue_id] ??= {})[row.lane_id] = { status: row.status, eventId: row.status_event_id };
  }
  const currentResponses = await trx
    .selectFrom('responses')
    .select(['id', 'origin_lane_id', 'record_json'])
    .where('issue_id', 'in', ids)
    .execute();
  const sentResponses = received.response.filter((ref) => ref.issueId !== null && linked.has(ref.issueId));
  const responseRows = [
    ...currentResponses,
    ...(await lastReleased(trx, 'response', sentResponses, currentResponses)).map((r) => ({ id: r.id, origin_lane_id: r.originLaneId, record_json: r.record })),
  ];
  for (const row of responseRows) {
    responses[row.id] = stripCrossSideAttribution(row.record_json as Response, row.origin_lane_id, readerLaneId);
  }
  return { issues, statusEvents, laneStatus, responses };
}

/**
 * The operations a client still waits to hear of. A function is asked once the read's snapshot
 * exists, for a caller whose list can grow while the read is starting.
 */
export type PendingOpIds = readonly string[] | (() => Iterable<string>);

/**
 * What `userId` gets from an open document: the events after `after`, or a snapshot when `after`
 * is null, was read while the reader could see something else, is ahead of a stream, is more than
 * `maxScan` events behind, or has more than `maxCatchUp` events to come that the reader would be
 * sent. One consistent view; nothing when they have no access. `pendingOpIds` are operations the
 * client still holds: a snapshot says which of them were already accepted.
 */
export async function readFeed(
  db: Kysely<Database>,
  userId: string,
  streamId: string,
  after: FeedPosition | null,
  pendingOpIds: PendingOpIds = [],
  maxCatchUp = MAX_CATCH_UP_EVENTS,
  maxScan = MAX_CATCH_UP_SCAN,
): Promise<FeedRead> {
  return db
    .transaction()
    .setIsolationLevel('repeatable read')
    .execute(async (trx): Promise<FeedRead> => {
      const access = await resolveDocumentAccess(trx, userId, streamId);
      if (!access) return { kind: 'denied' };
      // A project's stream has the project's id.
      const head: FeedPosition = {
        document: await headOf(trx, streamId),
        project: await headOf(trx, access.projectId),
        sight: await sightOf(trx, userId, access.projectId),
      };
      // Before the switch of role, which hides rows changed since they were released.
      const received = await findReceived(trx, access.projectId, access.laneId, [streamId]);
      await readAsReader(trx);
      const usable =
        after !== null && after.sight === head.sight && after.document <= head.document && after.project <= head.project;
      if (usable && eventsBetween(after, head) <= maxScan) {
        const units = await visibleUnits(trx, streamId, access.projectId, after, head, maxCatchUp, received);
        if (units) return { kind: 'events', access, head, units };
      }
      const state = await visibleState(trx, streamId, access.laneId, received);
      // Asked only now: every write the snapshot holds had been submitted before it was taken.
      const pending = [...(typeof pendingOpIds === 'function' ? pendingOpIds() : pendingOpIds)];
      const applied = pending.length
        ? await trx
            .selectFrom('op_results')
            .select('op_id')
            .where('stream_id', 'in', [streamId, access.projectId])
            .where('accepted', '=', true)
            // One array parameter: more ids may be awaited than a query takes parameters.
            .where(sql<boolean>`op_id = ANY(${pending}::text[])`)
            .execute()
        : [];
      return { kind: 'snapshot', access, head, state, appliedOpIds: applied.map((r) => r.op_id) };
    });
}

/**
 * Seals a reader's position for one user and document, so a client can hand it back but cannot read
 * or make one. A cursor is the same length wherever it points. The key lives as long as the
 * process: after a restart an old cursor does not open and the client gets a snapshot.
 */
export class CursorSealer {
  private readonly key: Buffer;

  constructor(key: Buffer = randomBytes(32)) {
    this.key = key;
  }

  seal(streamId: string, userId: string, position: FeedPosition): string {
    const plain = [...[position.document, position.project].map((seq) => String(seq).padStart(16, '0')), position.sight].join('.');
    return this.sealText([streamId, userId], plain);
  }

  /**
   * Seals any short text so it opens only under the same scope: the strings it is bound to, such as
   * who it was made for and what it is about. The result is the text's length plus a fixed overhead.
   */
  sealText(scope: readonly string[], plain: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(JSON.stringify(scope), 'utf8'));
    const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url');
  }

  /** The text a sealed value holds, or null when this process did not seal it for this scope. */
  openText(sealed: string, scope: readonly string[]): string | null {
    try {
      const raw = Buffer.from(sealed, 'base64url');
      const decipher = createDecipheriv('aes-256-gcm', this.key, raw.subarray(0, 12), { authTagLength: 16 });
      decipher.setAAD(Buffer.from(JSON.stringify(scope), 'utf8'));
      decipher.setAuthTag(raw.subarray(12, 28));
      return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
    } catch {
      return null;
    }
  }

  /** The position a cursor holds, or null when it is not one this process sealed for this user and stream. */
  open(cursor: string, streamId: string, userId: string): FeedPosition | null {
    try {
      const text = this.openText(cursor, [streamId, userId]);
      if (text === null) return null;
      const [document, project, sight, ...rest] = text.split('.');
      const seqs = [Number(document), Number(project)];
      if (rest.length || !sight || !SIGHT_RE.test(sight) || !seqs.every((seq) => Number.isSafeInteger(seq) && seq >= 0)) return null;
      return { document: seqs[0]!, project: seqs[1]!, sight };
    } catch {
      return null;
    }
  }
}
