import { CompiledQuery, type Transaction } from 'kysely';
import type { Database } from './db.ts';

/**
 * What ties a person to a side or a group inside one project: their firm, their places in the
 * project's groups and their own places on its sides. $1 is the project and $2 the person. Kept as
 * SQL so that the fixture seeder, which has no Kysely handle, runs the same statements.
 */
export const CLEAR_PROJECT_LINKS_SQL: readonly string[] = [
  `UPDATE project_members SET party_id = NULL WHERE project_id = $1 AND user_id = $2`,
  `DELETE FROM group_members WHERE user_id = $2 AND group_id IN (SELECT id FROM groups WHERE project_id = $1)`,
  `DELETE FROM lane_members
    WHERE subject_kind = 'user' AND subject_id = $2 AND lane_id IN (SELECT id FROM lanes WHERE project_id = $1)`,
];

/**
 * Run when a person leaves a project, and again when they come back, so that coming back starts with
 * what the invitation gives. Their work and its history are not touched, nor are other projects.
 * Call it under the project lock (see lockProject).
 */
export async function clearProjectLinks(trx: Transaction<Database>, projectId: string, userId: string): Promise<void> {
  for (const statement of CLEAR_PROJECT_LINKS_SQL) {
    await trx.executeQuery(CompiledQuery.raw(statement, [projectId, userId]));
  }
}
