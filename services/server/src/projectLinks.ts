import { CompiledQuery, type Transaction } from 'kysely';
import type { Database } from './db.ts';

// Approval steps of a closed session are what it was, so their checkers are left as they are.
const CHECKER_SQL = `DELETE FROM gate_checkers
  WHERE subject_kind = 'user' AND subject_id = $2 AND gate_id IN (
    SELECT gates.id FROM gates JOIN scopes ON scopes.id = gates.scope_id
    WHERE scopes.project_id = $1 AND scopes.session_state IS DISTINCT FROM 'closed')
  RETURNING gate_id`;

/**
 * What ties a person to a side, a group or a job of their own inside one project: their firm, their
 * places in the project's groups and on its sides, the approval steps and document sets that name
 * them, and their access to other people's drafts (which being named as a checker gave them). Their
 * access to their own drafts stays. $1 is the project and $2 the person. Kept as SQL so that the
 * fixture seeder, which has no Kysely handle, runs the same statements.
 */
export const CLEAR_PROJECT_LINKS_SQL: readonly string[] = [
  `UPDATE project_members SET party_id = NULL WHERE project_id = $1 AND user_id = $2`,
  `DELETE FROM group_members WHERE user_id = $2 AND group_id IN (SELECT id FROM groups WHERE project_id = $1)`,
  `DELETE FROM lane_members
    WHERE subject_kind = 'user' AND subject_id = $2 AND lane_id IN (SELECT id FROM lanes WHERE project_id = $1)`,
  CHECKER_SQL,
  `DELETE FROM document_set_members
    WHERE subject_kind = 'user' AND subject_id = $2 AND document_set_id IN (SELECT id FROM document_sets WHERE project_id = $1)`,
  // Whose item it is: whoever made its first version.
  `DELETE FROM item_draft_access AS access
    WHERE access.subject_kind = 'user' AND access.subject_id = $2 AND EXISTS (
      SELECT 1 FROM item_versions AS v
      WHERE v.project_id = $1 AND v.item_kind = access.item_kind AND v.item_id = access.item_id
        AND v.version_rev = 1 AND v.author_user_id <> $2)`,
];

/**
 * Run when a person leaves a project, and again when they come back, so that coming back starts with
 * what the invitation gives. Their work and its history are not touched, nor are other projects.
 * Call it under the project lock (see lockProject). Returns the approval steps they were taken off.
 */
export async function clearProjectLinks(
  trx: Transaction<Database>,
  projectId: string,
  userId: string,
): Promise<{ checkerGateIds: string[] }> {
  let checkerGateIds: string[] = [];
  for (const statement of CLEAR_PROJECT_LINKS_SQL) {
    const result = await trx.executeQuery(CompiledQuery.raw(statement, [projectId, userId]));
    if (statement === CHECKER_SQL) checkerGateIds = result.rows.map((row) => (row as { gate_id: string }).gate_id).sort();
  }
  return { checkerGateIds };
}
