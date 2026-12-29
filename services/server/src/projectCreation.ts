// Who may create projects on this server. Every way a project comes into being for somebody who is
// not a server admin asks here: today that is `POST /api/projects` alone (`/api/projects/seed` is
// for server admins only, and accepting an invitation creates none).
import type { Kysely } from 'kysely';
import type { Database } from './db.ts';

export const PROJECT_CREATION = ['everyone', 'admins'] as const;
/** `everyone` with an account, or server `admins` only. */
export type ProjectCreation = (typeof PROJECT_CREATION)[number];

/** The setting as it stands, which can change while the server runs. */
export type ReadProjectCreation = () => ProjectCreation;

export function mayCreateProjects(setting: ProjectCreation, user: { isAdmin: boolean }): boolean {
  return user.isAdmin || setting === 'everyone';
}

/** The longest-standing server admin, for somebody who has to ask one. */
export async function serverAdminName(db: Kysely<Database>): Promise<string | undefined> {
  const admin = await db
    .selectFrom('users')
    .select('name')
    .where('is_admin', '=', true)
    .where('disabled_at', 'is', null)
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .limit(1)
    .executeTakeFirst();
  return admin?.name;
}
