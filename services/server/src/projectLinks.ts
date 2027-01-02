import type { DraftAccessRef, ItemMeta, PolicyState, ProcessConfig } from '@nb/policy';
import { CompiledQuery, type Transaction } from 'kysely';
import type { Database } from './db.ts';

// Open review sessions drop members who leave or lose commenting rights; closed sessions keep their record.
export const REMOVE_OPEN_REVIEW_SESSION_REVIEWER_SQL = `DELETE FROM review_session_reviewers
  WHERE user_id = $2 AND session_id IN (
    SELECT id FROM review_sessions WHERE project_id = $1 AND state = 'open'
  )`;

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
  REMOVE_OPEN_REVIEW_SESSION_REVIEWER_SQL,
  `DELETE FROM document_set_members
    WHERE subject_kind = 'user' AND subject_id = $2 AND document_set_id IN (SELECT id FROM document_sets WHERE project_id = $1)`,
  // Whose item it is: whoever made its first version.
  `DELETE FROM item_draft_access AS access
    WHERE access.subject_kind = 'user' AND access.subject_id = $2 AND EXISTS (
      SELECT 1 FROM item_versions AS v
      WHERE v.project_id = $1 AND v.item_kind = access.item_kind AND v.item_id = access.item_id
        AND v.version_rev = 1 AND v.author_user_id <> $2)`,
];

type StoredScope = { processConfig?: ProcessConfig; state?: PolicyState };

/**
 * A project seeded through the review store keeps a copy of each session's process and items in its
 * settings, which that store reads (see syncStoredProcessConfig). The person comes off the steps
 * there too, and off other people's items that name them as a checker. History is not touched.
 */
async function clearStoredCheckers(trx: Transaction<Database>, projectId: string, userId: string): Promise<void> {
  const row = await trx.selectFrom('projects').select('settings_json').where('id', '=', projectId).executeTakeFirst();
  const stored = row?.settings_json as { scopes?: Record<string, StoredScope> } | null | undefined;
  if (!stored?.scopes) return;
  const closed = await trx.selectFrom('scopes').select('id').where('project_id', '=', projectId).where('session_state', '=', 'closed').execute();
  const closedIds = new Set(closed.map((scope) => scope.id));

  let changed = false;
  const without = (refs: readonly DraftAccessRef[]) => {
    const kept = refs.filter((ref) => ref.kind !== 'user' || ref.id !== userId);
    if (kept.length === refs.length) return refs;
    changed = true;
    return kept;
  };
  const clearItem = (meta: ItemMeta): ItemMeta =>
    meta.owner.userId === userId || meta.authorUserId === userId || !meta.assignedCheckers
      ? meta
      : { ...meta, assignedCheckers: without(meta.assignedCheckers) };
  const scopes = Object.entries(stored.scopes).map(([scopeId, entry]): [string, StoredScope] => {
    if (closedIds.has(scopeId)) return [scopeId, entry];
    const { processConfig, state } = entry;
    return [scopeId, {
      ...entry,
      ...(processConfig?.gates && {
        processConfig: {
          ...processConfig,
          gates: processConfig.gates.map((gate) => (gate.checkers ? { ...gate, checkers: without(gate.checkers) } : gate)),
        },
      }),
      ...(state?.meta && {
        state: { ...state, meta: Object.fromEntries(Object.entries(state.meta).map(([key, meta]) => [key, clearItem(meta)])) },
      }),
    }];
  });
  if (!changed) return;
  await trx
    .updateTable('projects')
    .set({ settings_json: JSON.stringify({ ...stored, scopes: Object.fromEntries(scopes) }) })
    .where('id', '=', projectId)
    .execute();
}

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
  await clearStoredCheckers(trx, projectId, userId);
  return { checkerGateIds };
}
