import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { buildServer, type BuildServerOptions, type ServerInstance } from './app.ts';
import { createLocalUser } from './auth.ts';
import { loadConfig } from './config.ts';
import { createDb, type DbHandle, type ProjectRole } from './db.ts';
import { createLogger } from './logger.ts';
import { runMigrations } from './migrate.ts';
import { createProject } from './projects.ts';

const DATABASE_URL = process.env.DATABASE_URL?.trim();
if (!DATABASE_URL && process.env.REQUIRE_POSTGRES_TESTS === '1') {
  throw new Error('REQUIRE_POSTGRES_TESTS=1 is set but DATABASE_URL is not configured');
}

const PASSWORD = 'fictional-password-1';

interface Listed {
  canCreateProjects?: boolean;
  serverAdminName?: string;
  projects: { name: string; admins?: { name: string; email: string }[] }[];
  hostedBy?: { name: string; email: string };
}

// Who the app may tell a person to ask when the server cannot be reached: kept with their copy of
// the list, so it must hold nobody they are not already shown.
describe('who can help, in GET /api/sessions (Postgres 17)', { skip: !DATABASE_URL ? 'DATABASE_URL is not set' : false }, () => {
  let handle: DbHandle;
  const open: ServerInstance[] = [];

  async function serve(options: Partial<BuildServerOptions> = {}) {
    const config = loadConfig({ DATABASE_URL: DATABASE_URL!, HOST: '127.0.0.1', PORT: '0', LOG_LEVEL: 'silent', COOKIE_SECURE: 'false', AUTO_MIGRATE: 'false' });
    const server = buildServer({ config, db: handle.db, pool: handle.pool, logger: createLogger('silent'), ...options });
    open.push(server);
    await server.app.listen({ host: '127.0.0.1', port: 0 });
    const addr = server.app.server.address();
    assert.ok(addr && typeof addr === 'object');
    return `http://127.0.0.1:${addr.port}`;
  }

  async function list(baseUrl: string, email: string): Promise<Listed> {
    const signedIn = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl },
      body: JSON.stringify({ email, password: PASSWORD }),
    });
    assert.equal(signedIn.status, 200);
    const res = await fetch(`${baseUrl}/api/sessions`, { headers: { cookie: (signedIn.headers.get('set-cookie') ?? '').split(';')[0]! } });
    assert.equal(res.status, 200);
    return (await res.json()) as Listed;
  }

  const person = (who: string, role: 'user' | 'admin' = 'user') =>
    createLocalUser(handle.db, { email: `${who}@example.test`, name: who, password: PASSWORD, role });
  const contact = (who: string) => ({ name: who, email: `${who}@example.test` });

  async function project(name: string, owner: Awaited<ReturnType<typeof person>>) {
    const made = await createProject(handle.db, owner, { name });
    assert.ok(made.ok);
    return made.project.id;
  }

  const join = (projectId: string, userId: string, role: ProjectRole, state: 'active' | 'invited' = 'active') =>
    handle.db.insertInto('project_members').values({ project_id: projectId, user_id: userId, party_id: null, role, state, updated_at: new Date() }).execute();

  before(async () => {
    handle = createDb(DATABASE_URL!);
    await runMigrations(handle.pool);
  });
  after(async () => {
    for (const server of open) await server.app.close();
    await handle?.close();
  });
  beforeEach(async () => {
    await handle.pool.query('TRUNCATE invites, lane_members, lanes, scopes, statuses, project_members, projects, workspace_members, workspaces, sessions, users CASCADE');
  });

  it('names the admins of the person’s own projects, and on an ordinary server nobody else', async () => {
    const host = await person('host', 'admin');
    const lead = await person('lead');
    const other = await person('other');
    const gone = await person('gone');
    const asked = await person('asked');
    const viewer = await person('viewer');
    const mine = await project('Mine', lead);
    await project('Theirs', other);
    await join(mine, gone.id, 'project_admin');
    await join(mine, asked.id, 'project_admin', 'invited');
    await join(mine, viewer.id, 'viewer');
    await join(mine, host.id, 'reviewer');
    await handle.db.updateTable('users').set({ disabled_at: new Date() }).where('id', '=', gone.id).execute();

    const got = await list(await serve(), 'viewer@example.test');
    assert.deepEqual(got.projects.map((p) => [p.name, p.admins]), [['Mine', [contact('lead')]]]);
    assert.equal('hostedBy' in got, false);
  });

  it('names the hosting person on a hosted server, only to someone who already sees them on a project', async () => {
    const host = await person('host', 'admin');
    await person('later', 'admin');
    const lead = await person('lead');
    const viewer = await person('viewer');
    const stranger = await person('stranger');
    const shared = await project('Shared', lead);
    await join(shared, viewer.id, 'viewer');
    const baseUrl = await serve({ hostIdentity: () => null });

    // Not a member of any project of the viewer's: the viewer is not told of them today.
    assert.equal((await list(baseUrl, 'viewer@example.test')).hostedBy, undefined);
    await join(shared, host.id, 'project_admin');
    assert.deepEqual((await list(baseUrl, 'viewer@example.test')).hostedBy, contact('host'));
    assert.deepEqual(await list(baseUrl, 'stranger@example.test'), { projects: [], sessions: [], canCreateProjects: true });
    assert.ok(stranger);
  });

  // Both are "the person to ask", read by different code: a later admin must not be either. Only
  // `hostedBy` needs a shared project: somebody with no project is still told whom to ask.
  it('names the same person as the host and as the admin to ask for a project', async () => {
    const host = await person('host', 'admin');
    await person('later', 'admin');
    const viewer = await person('viewer');
    await person('stranger');
    const shared = await project('Shared', host);
    await join(shared, viewer.id, 'viewer');

    const baseUrl = await serve({ hostIdentity: () => null, projectCreation: 'admins' });
    const got = await list(baseUrl, 'viewer@example.test');
    assert.deepEqual([got.canCreateProjects, got.hostedBy?.name, got.serverAdminName], [false, 'host', 'host']);
    const none = await list(baseUrl, 'stranger@example.test');
    assert.deepEqual([none.projects, none.hostedBy, none.serverAdminName], [[], undefined, 'host']);
  });

  it('tells a server admin nothing of a project they are not on', async () => {
    await person('host', 'admin');
    const lead = await person('lead');
    await project('Theirs', lead);

    const got = await list(await serve({ hostIdentity: () => null }), 'host@example.test');
    assert.deepEqual(got.projects.map((p) => [p.name, p.admins]), [['Theirs', undefined]]);
  });
});
