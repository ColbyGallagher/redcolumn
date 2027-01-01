import { sql, type Kysely } from 'kysely';
import type { Database } from './db.ts';
import { loadProjectStatuses, resolveProjectAccess } from './documentAccess.ts';
import { findReceived, lastReleased } from './received.ts';
import { readAsUser } from './syncFeed.ts';

/** How many comments a document holds, as one person may see them. */
export interface CommentCounts {
  /** Those whose issue is not closed or void, and those with no issue. */
  open: number;
  total: number;
}

/**
 * The comments on each of a project's documents that `userId` may see, by document id. A comment is
 * what the register and the carried comments call one: a markup that is not deleted, on any
 * revision. It is open unless its issue's status in the person's lane is closed or void.
 *
 * Markups, issues, links and statuses are all read under row-level security, so what is hidden from
 * the person, drafts included, is in neither number. One query for every document. Null when the
 * person has no lane in the project.
 */
export async function readCommentCounts(
  db: Kysely<Database>,
  userId: string,
  projectId: string,
  documentIds: readonly string[],
): Promise<Map<string, CommentCounts> | null> {
  return db
    .transaction()
    .setIsolationLevel('repeatable read')
    .execute(async (trx) => {
      const access = await resolveProjectAccess(trx, userId, projectId);
      if (!access) return null;
      const counts = new Map<string, CommentCounts>(documentIds.map((id) => [id, { open: 0, total: 0 }]));
      if (!documentIds.length) return counts;
      const done = (await loadProjectStatuses(trx, projectId))
        .filter((s) => s.category === 'closed' || s.category === 'void')
        .map((s) => s.id);

      const received = await findReceived(trx, projectId, access.laneId, documentIds);
      await readAsUser(trx, userId);
      const current = await trx
        .selectFrom('markups')
        .select('id')
        .where(sql<boolean>`stream_id = ANY(${[...documentIds]}::text[])`)
        .execute();
      // What has been released to this side and amended since counts as it did.
      // Not what was sent as removed, which stays so here until a later release says otherwise.
      const still = <T extends { record: unknown }>(sent: T[]) => sent.filter((item) => !(item.record as { deleted?: boolean }).deleted);
      const sentMarkups = still(await lastReleased(trx, 'markup', received.markup, current));
      const linked = [...received.markup.map((ref) => ref.id), ...current.map((row) => row.id)];
      const currentIssues = await trx
        .selectFrom('issues')
        .select('issues.id')
        .innerJoin('issue_links', 'issue_links.issue_id', 'issues.id')
        .where(sql<boolean>`issue_links.markup_id = ANY(${linked}::text[])`)
        .execute();
      const sentIssues = still(await lastReleased(trx, 'issue', received.issue, currentIssues));
      // A markup linked to several issues goes by the first, as the register does.
      const { rows } = await sql<{ document_id: string; open: number; total: number }>`
        WITH shown AS (
          SELECT id, stream_id FROM markups WHERE stream_id = ANY(${documentIds}::text[]) AND NOT deleted
          UNION ALL
          SELECT * FROM unnest(${sentMarkups.map((m) => m.id)}::text[], ${sentMarkups.map((m) => m.streamId)}::text[]) AS sent(id, stream_id)
        ), there AS (
          SELECT id FROM issues WHERE NOT deleted
          UNION
          SELECT unnest(${sentIssues.map((i) => i.id)}::text[])
        ), raised AS (
          SELECT DISTINCT ON (l.markup_id) l.markup_id, i.id AS issue_id
          FROM issue_links l
          JOIN there i ON i.id = l.issue_id
          WHERE l.markup_id IN (SELECT id FROM shown)
          ORDER BY l.markup_id, l.created_at, l.issue_id
        )
        SELECT shown.stream_id AS document_id,
          count(*)::int AS total,
          (count(*) FILTER (WHERE s.status IS NULL OR NOT (s.status = ANY(${done}::text[]))))::int AS open
        FROM shown
        LEFT JOIN raised ON raised.markup_id = shown.id
        LEFT JOIN issue_lane_state s ON s.issue_id = raised.issue_id AND s.lane_id = ${access.laneId}
        GROUP BY shown.stream_id`.execute(trx);
      for (const row of rows) counts.set(row.document_id, { open: row.open, total: row.total });
      return counts;
    });
}
