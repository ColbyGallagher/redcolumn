import type { AnyOperation } from '@nb/ops';
import { sql, type Kysely } from 'kysely';
import type { Database } from './db.ts';
import { resolveDocumentAccess } from './documentAccess.ts';
import { findReceived, lastReleased, sharedTicks } from './received.ts';
import { issueOfEvent, issuesOfDocument, readAsUser, type CursorSealer } from './syncFeed.ts';

/*
 * What happened to a document and its issues, as the people who did it, for the history panel. It
 * is read from the accepted events, as a reader with row-level security applied: an event is
 * returned only for an item version the reader may see, so history never shows what the document
 * does not. Stream positions are not returned, because gaps in them would show hidden activity.
 */

/** The most entries one read returns, newest first. Older ones are read with the cursor a read hands back. */
export const HISTORY_PAGE = 200;

/** Where a stream has no lower bound yet. */
const UNBOUNDED = Number.MAX_SAFE_INTEGER;

/** One change, in words a client can show. `detail` holds only what the change itself said. */
export interface HistoryEntry {
  /** The operation that made the change. */
  id: string;
  /** The server's clock, ms since the epoch. */
  at: number;
  /** The author's clock when they made it offline, or null. */
  clientTime: number | null;
  actor: { userId: string; name: string | null };
  type: AnyOperation['type'];
  /** The markup it is about, when it is about one. */
  markupId: string | null;
  /** The issue it is about, when it is about one. */
  issueId: string | null;
  detail: Record<string, unknown>;
}

export type HistoryRead =
  | { kind: 'denied' }
  | { kind: 'history'; entries: HistoryEntry[]; /** Asks for the page of older changes, or null when these are the oldest. */ next: string | null };

interface Row {
  stream: 'document' | 'project';
  seq: number;
  actorId: string;
  receivedAt: Date;
  clientTime: Date | null;
  versionRev: number | null;
  op: AnyOperation;
}

/**
 * The part of an operation worth showing: what it set, said or moved, never the whole record. What
 * a reply said is left out, not just hidden, when the reply is now deleted: a person deletes a
 * reply to take it back, and its wording (and every earlier wording) must not stay readable.
 */
function wordingOfContent(content: { comment?: unknown; text?: unknown } | undefined): string | null {
  if (!content) return null;
  const c = typeof content.comment === 'string' && content.comment.trim() ? content.comment.trim() : null;
  const t = typeof content.text === 'string' && content.text.trim() ? content.text.trim() : null;
  return c ?? t;
}

function detailOf(
  op: AnyOperation,
  replyDeleted: boolean,
  wording?: { before?: string | null; after?: string | null },
): Record<string, unknown> {
  switch (op.type) {
    case 'markup.create':
      return { markupType: op.payload.type };
    case 'markup.patch':
      return {
        changed: [...Object.keys(op.payload.set ?? {}), ...(op.payload.fields ? ['fields'] : [])],
        ...(wording?.before ? { before: wording.before } : {}),
        ...(wording?.after ? { after: wording.after } : {}),
      };
    case 'markup.delete':
      return wording?.before ? { before: wording.before } : {};
    case 'placement.patch':
      return { changed: [...Object.keys(op.payload.geometry ?? {}), ...(op.payload.placed ? ['placed'] : [])] };
    case 'issue.create':
      return { status: op.payload.status, title: op.payload.title };
    case 'issue.patch':
      return {
        ...(op.payload.checked === undefined ? {} : { checked: op.payload.checked }),
        ...(op.payload.title === undefined ? {} : { title: op.payload.title }),
      };
    case 'issue.number':
      return { number: op.payload.number };
    case 'issue.link':
    case 'issue.unlink':
      return { markupId: op.payload.markupId };
    case 'status.transition':
      return { from: op.payload.from, to: op.payload.to, note: op.payload.note ?? null };
    case 'response.create':
      return replyDeleted
        ? { inReplyTo: op.payload.inReplyTo ?? null, kind: op.payload.kind, deleted: true }
        : { body: op.payload.body, inReplyTo: op.payload.inReplyTo ?? null, kind: op.payload.kind };
    case 'response.patch':
      return replyDeleted ? { deleted: true } : { body: op.payload.body };
    default:
      return {};
  }
}

/**
 * The history of a document, or of one of its markups: the changes to the markup, its placements
 * and the issue raised for it, with that issue's status changes and responses. Null for a person
 * with no access to the document, who is told no more than for one that does not exist.
 */
export async function readHistory(
  db: Kysely<Database>,
  cursors: CursorSealer,
  userId: string,
  projectId: string,
  documentId: string,
  markupId: string | null,
  /** The cursor of the page before, or null for the newest. */
  before: string | null = null,
): Promise<HistoryRead> {
  // A cursor opens only for the person, project, document and markup it was made for.
  const scope = ['history', userId, projectId, documentId, markupId ?? ''];
  const read = await db
    .transaction()
    .setIsolationLevel('repeatable read')
    .execute(async (trx) => {
      const access = await resolveDocumentAccess(trx, userId, documentId);
      if (!access || access.projectId !== projectId) return null;
      let bounds = { document: UNBOUNDED, project: UNBOUNDED };
      if (before !== null) {
        const text = cursors.openText(before, scope);
        const found = text?.match(/^(\d{16})\.(\d{16})$/);
        // A cursor that does not open is told no more than a document that is not there.
        if (!found) return null;
        bounds = { document: Number(found[1]), project: Number(found[2]) };
        if (!Number.isSafeInteger(bounds.document) || !Number.isSafeInteger(bounds.project)) return null;
      }
      const received = await findReceived(trx, projectId, access.laneId, [documentId]);
      // A receiving side's tick is part of the history of every side the issue is sent to, also where it
      // was made on a version they cannot read. Read before the reader's role is taken on; only the
      // operation is taken, which holds the tick and nothing of that version.
      const sentIssues = received.issue.map((ref) => ref.id);
      const linked =
        markupId === null
          ? sentIssues
          : (await trx.selectFrom('issue_links').select('issue_id').where('markup_id', '=', markupId).where(sql<boolean>`issue_id = ANY(${sentIssues}::text[])`).execute()).map(
              (row) => row.issue_id,
            );
      const tickOps = [...(await sharedTicks(trx, linked)).values()].flat().map((tick) => tick.op);
      const tickRows = tickOps.length
        ? await trx
            .selectFrom('events')
            .select(['seq', 'actor_id', 'payload_json', 'received_at', 'client_time', 'version_rev'])
            .where('stream_id', '=', projectId)
            .where('seq', '<', String(bounds.project))
            .where(sql<boolean>`op_id = ANY(${tickOps}::text[])`)
            .orderBy('seq', 'desc')
            .limit(HISTORY_PAGE + 1)
            .execute()
        : [];
      await readAsUser(trx, userId);
      // A markup of another document, or one this reader's lane hides, is not found here, as one that does not exist is not.
      if (markupId !== null) {
        const placed = await trx
          .selectFrom('placements')
          .select('id')
          .where('markup_id', '=', markupId)
          .where('stream_id', '=', documentId)
          .limit(1)
          .executeTakeFirst();
        if (!placed && !received.placement.some((ref) => ref.markupId === markupId)) return null;
      }

      const columns = ['seq', 'actor_id', 'payload_json', 'received_at', 'client_time', 'version_rev'] as const;
      let ofDocument = trx.selectFrom('events').select(columns).where('stream_id', '=', documentId).where('seq', '<', String(bounds.document));
      if (markupId !== null) {
        const placements = trx.selectFrom('placements').select('id').where('markup_id', '=', markupId);
        const sent = received.placement.filter((ref) => ref.markupId === markupId).map((ref) => ref.id);
        ofDocument = ofDocument.where((eb) =>
          eb.or([eb('entity_id', '=', markupId), eb('entity_id', 'in', placements), sql<boolean>`entity_id = ANY(${sent}::text[])`]),
        );
      }
      const issues =
        markupId === null
          ? issuesOfDocument(trx, documentId, received)
          : trx.selectFrom('issue_links').select('issue_id').where('markup_id', '=', markupId);
      const documentRows = (await ofDocument.orderBy('seq', 'desc').limit(HISTORY_PAGE + 1).execute()).map(toRow);
      const projectRows = await trx
        .selectFrom('events')
        .select(columns)
        .where('stream_id', '=', projectId)
        .where('seq', '<', String(bounds.project))
        .where(sql<boolean>`${issueOfEvent(received)} = ANY (ARRAY${issues})`)
        .orderBy('seq', 'desc')
        .limit(HISTORY_PAGE + 1)
        .execute();
      // Each stream is in its own order, and nothing relates their numbers, so the clock merges them:
      // a merge of the two lists, so that what a page takes from each stream is always its newest run.
      const fromDocument = documentRows;
      const read = new Set(projectRows.map((row) => row.seq));
      const fromProject = [...projectRows, ...tickRows.filter((row) => !read.has(row.seq))]
        .map(toRow)
        .sort((a, b) => b.seq - a.seq)
        .slice(0, HISTORY_PAGE + 1);
      const kept: Row[] = [];
      let d = 0;
      let q = 0;
      while (kept.length < HISTORY_PAGE && (d < fromDocument.length || q < fromProject.length)) {
        const doc = fromDocument[d];
        const proj = fromProject[q];
        if (proj !== undefined && (doc === undefined || proj.receivedAt.getTime() >= doc.receivedAt.getTime())) {
          kept.push({ ...proj, stream: 'project' });
          q++;
        } else {
          kept.push({ ...doc!, stream: 'document' });
          d++;
        }
      }
      const more = d < fromDocument.length || q < fromProject.length;
      // The next page starts below the oldest of each stream taken so far, so it cannot repeat or skip one.
      const lowest = (stream: Row['stream'], was: number) => kept.filter((r) => r.stream === stream).reduce((low, r) => Math.min(low, r.seq), was);
      const next = more
        ? cursors.sealText(scope, [lowest('document', bounds.document), lowest('project', bounds.project)].map((seq) => String(seq).padStart(16, '0')).join('.'))
        : null;

      // What an operation names only by its own record id: the markup a placement is for, and the issue a response answers.
      const placementIds = kept.flatMap((r) => (r.op.type.startsWith('placement.') && r.op.type !== 'placement.create' ? [r.op.entityId] : []));
      const responseIds = kept.flatMap((r) => (r.op.type.startsWith('response.') ? [r.op.entityId] : []));
      // A response counts as live only when it is read as live: one that cannot be read is treated as deleted.
      const liveResponses = new Set<string>();
      const markupOfPlacement = new Map<string, string>();
      if (placementIds.length) {
        const found = await trx.selectFrom('placements').select(['id', 'markup_id']).where('id', 'in', [...new Set(placementIds)]).execute();
        for (const p of found) markupOfPlacement.set(p.id, p.markup_id);
        for (const ref of received.placement) if (ref.markupId) markupOfPlacement.set(ref.id, ref.markupId);
      }
      const issueOfResponse = new Map<string, string>();
      if (responseIds.length) {
        const found = await trx.selectFrom('responses').select(['id', 'issue_id', 'deleted']).where('id', 'in', [...new Set(responseIds)]).execute();
        for (const r of found) {
          if (r.issue_id) issueOfResponse.set(r.id, r.issue_id);
          if (!r.deleted) liveResponses.add(r.id);
        }
        for (const ref of received.response) if (ref.issueId) issueOfResponse.set(ref.id, ref.issueId);
        // A reply amended since it was released is still there as it was, unless what was released is its removal.
        const asked = new Set(responseIds);
        const sent = await lastReleased(trx, 'response', received.response.filter((ref) => asked.has(ref.id)), found);
        for (const { id, record } of sent) if (!(record as { deleted?: boolean }).deleted) liveResponses.add(id);
      }
      const wordingByOp = new Map<string, { before?: string | null; after?: string | null }>();
      const wordingMarkupIds = [
        ...new Set(kept.filter((r) => r.op.type === 'markup.patch' || r.op.type === 'markup.delete').map((r) => r.op.entityId)),
      ];
      if (wordingMarkupIds.length) {
        // Read item_versions under the reader's RLS session: only versions the reader actually
        // has access to are returned, so wording from hidden drafts, other sides, separated firms,
        // or hidden checker edits can never leak into `before` or `after`.
        const visibleVersions = await trx
          .selectFrom('item_versions')
          .select(['item_id', 'version_rev', 'record_json'])
          .where('project_id', '=', projectId)
          .where('item_kind', '=', 'markup')
          .where('item_id', 'in', wordingMarkupIds)
          .execute();
        const byMarkupRev = new Map<string, Map<number, { comment?: unknown; text?: unknown }>>();
        for (const v of visibleVersions) {
          let revs = byMarkupRev.get(v.item_id);
          if (!revs) {
            revs = new Map();
            byMarkupRev.set(v.item_id, revs);
          }
          const rec = v.record_json as { content?: { comment?: unknown; text?: unknown } } | null;
          revs.set(v.version_rev, rec?.content ?? {});
        }
        for (const row of kept) {
          if (row.versionRev === null) continue;
          const revs = byMarkupRev.get(row.op.entityId);
          if (!revs) continue;
          if (row.op.type === 'markup.patch') {
            const prevContent = revs.get(row.versionRev - 1);
            const nextContent = revs.get(row.versionRev);
            if (!prevContent || !nextContent) continue;
            const before = wordingOfContent(prevContent);
            const after = wordingOfContent(nextContent);
            if (before !== after) wordingByOp.set(row.op.opId, { before, after });
          } else if (row.op.type === 'markup.delete') {
            const prevContent = revs.get(row.versionRev - 1);
            if (!prevContent) continue;
            const before = wordingOfContent(prevContent);
            if (before) wordingByOp.set(row.op.opId, { before });
          }
        }
      }
      return { kept, next, markupOfPlacement, issueOfResponse, liveResponses, wordingByOp };
    });
  if (!read) return { kind: 'denied' };

  // Names are the project's to show, and are read as the server: they are not under the policies above.
  const actorIds = [...new Set(read.kept.map((r) => r.actorId))];
  const names = new Map<string, string>();
  if (actorIds.length) {
    const people = await db
      .selectFrom('project_members')
      .innerJoin('users', 'users.id', 'project_members.user_id')
      .select(['users.id as id', 'users.name as name'])
      .where('project_members.project_id', '=', projectId)
      .where('users.id', 'in', actorIds)
      .execute();
    for (const person of people) names.set(person.id, person.name);
  }

  const entries = read.kept.map((row): HistoryEntry => {
    const { op } = row;
    const kind = op.type.slice(0, op.type.indexOf('.'));
    const markup =
      kind === 'markup'
        ? op.entityId
        : op.type === 'placement.create'
          ? op.payload.markupId
          : kind === 'placement'
            ? (read.markupOfPlacement.get(op.entityId) ?? null)
            : null;
    const issue =
      kind === 'issue'
        ? op.entityId
        : op.type === 'status.transition'
          ? op.payload.issueId
          : op.type === 'response.create'
            ? op.payload.parent.id
            : kind === 'response'
              ? (read.issueOfResponse.get(op.entityId) ?? null)
              : null;
    return {
      id: op.opId,
      at: row.receivedAt.getTime(),
      clientTime: row.clientTime?.getTime() ?? null,
      actor: { userId: row.actorId, name: names.get(row.actorId) ?? null },
      type: op.type,
      markupId: markup,
      issueId: issue,
      detail: detailOf(op, op.type.startsWith('response.') && !read.liveResponses.has(op.entityId), read.wordingByOp.get(op.opId)),
    };
  });
  return { kind: 'history', entries, next: read.next };
}

function toRow(r: {
  seq: string;
  actor_id: string;
  payload_json: unknown;
  received_at: Date;
  client_time: Date | null;
  version_rev: number | null;
}): Omit<Row, 'stream'> {
  return {
    seq: Number(r.seq),
    actorId: r.actor_id,
    receivedAt: r.received_at,
    clientTime: r.client_time,
    versionRev: r.version_rev,
    op: r.payload_json as AnyOperation,
  };
}
