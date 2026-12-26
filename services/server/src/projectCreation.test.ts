/**
 * Who may create projects (`PROJECT_CREATION`): everyone with an account, or only server admins.
 * The server refuses, says with the project list what this person may do, and takes a new value
 * while it runs.
 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { buildServer, type ServerInstance } from './app.ts';
import { createLocalUser } from './auth.ts';
import { ConfigError, loadConfig } from './config.ts';
import { createDb, type DbHandle } from './db.ts';
import { createInvite } from './invites.ts';
import { runMigrations } from './migrate.ts';
import { startServer } from './serve.ts';

const DATABASE_URL = process.env.DATABASE_URL?.trim();
if (!DATABASE_URL && process.env.REQUIRE_POSTGRES_TESTS === '1') {
  throw new Error('REQUIRE_POSTGRES_TESTS=1 is set but DATABASE_URL is not configured');
}

const PASSWORD = 'fictional-pass-246810';

const env = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  DATABASE_URL: DATABASE_URL ?? 'postgres://localhost/unused',
  HOST: '127.0.0.1',
  PORT: '0',
  LOG_LEVEL: 'silent',
  COOKIE_SECURE: 'false',
  AUTO_MIGRATE: 'false',
  LOGIN_RATE_LIMIT_MAX: '1000',
  ...extra,
});

describe('the PROJECT_CREATION setting', () => {
  it('lets everyone create projects unless it says otherwise', () => {
    assert.equal(loadConfig(env()).projectCreation, 'everyone');
    assert.equal(loadConfig(env({ PROJECT_CREATION: '  ' })).projectCreation, 'everyone');
    assert.equal(loadConfig(env({ PROJECT_CREATION: 'Admins' })).projectCreation, 'admins');
    assert.equal(loadConfig(env({ PROJECT_CREATION: 'everyone' })).projectCreation, 'everyone');
  });

  it('refuses to start on any other value, rather than guess', () => {
    for (const value of ['admin', 'nobody', 'true']) {
      assert.throws(() => loadConfig(env({ PROJECT_CREATION: value })), ConfigError, value);
    }
  });
});

describe('who may create projects (Postgres 17)', { skip: !DATABASE_URL ? 'DATABASE_URL is not set' : false }, () => {
  let dbHandle: DbHandle;
  let server: ServerInstance;
  let baseUrl: string;

  const listen = async (instance: ServerInstance) => {
    await instance.app.listen({ host: '127.0.0.1', port: 0 });
    const address = instance.app.server.address();
    assert.ok(address && typeof address === 'object');
    return `http://127.0.0.1:${address.port}`;
  };

  before(async () => {
    dbHandle = createDb(DATABASE_URL!);
    await runMigrations(dbHandle.pool);
    server = buildServer({ config: loadConfig(env()), db: dbHandle.db, pool: dbHandle.pool });
    baseUrl = await listen(server);
  });

  after(async () => {
    await server?.app.close();
    await dbHandle?.close();
  });

  beforeEach(async () => {
    server.setProjectCreation('everyone');
    await dbHandle.pool.query(
      'TRUNCATE invites, lane_members, lanes, scopes, statuses, project_members, projects, workspace_members, workspaces, sessions, users CASCADE',
    );
  });

  async function person(name: string, role: 'admin' | 'user', url = baseUrl) {
    const email = `${name.split(' ')[0]!.toLowerCase()}@example.test`;
    const user = await createLocalUser(dbHandle.db, { email, name, password: PASSWORD, role });
    const res = await fetch(`${url}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: url },
      body: JSON.stringify({ email, password: PASSWORD }),
    });
    assert.equal(res.status, 200);
    return { id: user.id, cookie: (res.headers.get('set-cookie') ?? '').split(';')[0]! };
  }

  const post = (url: string, path: string, cookie: string, body: unknown) =>
    fetch(`${url}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: url, cookie },
      body: JSON.stringify(body),
    });
  const create = (cookie: string, url = baseUrl) => post(url, '/api/projects', cookie, { name: 'Harbour Library' });
  const list = async (cookie: string, url = baseUrl) =>
    (await (await fetch(`${url}/api/sessions`, { headers: { cookie } })).json()) as {
      canCreateProjects: boolean;
      serverAdminName?: string;
      projects: unknown[];
    };
  const count = async (table: 'projects' | 'workspaces') =>
    Number((await dbHandle.pool.query(`SELECT count(*) AS n FROM ${table === 'projects' ? 'projects' : 'workspaces'}`)).rows[0].n);

  it('lets everyone create them by default, and says so', async () => {
    const ada = await person('Ada Admin', 'admin');
    const rita = await person('Rita Reviewer', 'user');
    for (const who of [ada, rita]) {
      assert.equal((await list(who.cookie)).canCreateProjects, true);
      assert.equal((await create(who.cookie)).status, 201);
    }
    // Nobody is named to somebody who has no need to ask.
    assert.equal((await list(rita.cookie)).serverAdminName, undefined);
  });

  it('refuses everyone but a server admin when only admins may, and names one to ask', async () => {
    const ada = await person('Ada Admin', 'admin');
    const rita = await person('Rita Reviewer', 'user');
    server.setProjectCreation('admins');

    const refused = await create(rita.cookie);
    assert.equal(refused.status, 403);
    assert.deepEqual(await refused.json(), { error: 'project_creation_forbidden' });
    assert.equal(await count('projects'), 0);
    assert.equal(await count('workspaces'), 0);
    const theirs = await list(rita.cookie);
    assert.equal(theirs.canCreateProjects, false);
    assert.equal(theirs.serverAdminName, 'Ada Admin');

    assert.equal((await list(ada.cookie)).canCreateProjects, true);
    assert.equal((await create(ada.cookie)).status, 201);
  });

  it('takes a change while it runs, for a person already signed in', async () => {
    const rita = await person('Rita Reviewer', 'user');
    assert.equal((await create(rita.cookie)).status, 201);
    server.setProjectCreation('admins');
    assert.equal((await create(rita.cookie)).status, 403);
    assert.equal((await list(rita.cookie)).canCreateProjects, false);
    // No server admin to name.
    assert.equal((await list(rita.cookie)).serverAdminName, undefined);
    server.setProjectCreation('everyone');
    assert.equal((await create(rita.cookie)).status, 201);
  });

  it("leaves a project admin in charge of their own project's members, and makes no project for an invitation", async () => {
    const rita = await person('Rita Reviewer', 'user');
    const { project } = (await (await create(rita.cookie)).json()) as { project: { id: string } };
    server.setProjectCreation('admins');

    const invited = await post(baseUrl, `/api/projects/${project.id}/invites`, rita.cookie, { role: 'viewer' });
    assert.equal(invited.status, 201);
    const { inviteUrl } = (await invited.json()) as { inviteUrl: string };
    const accepted = await post(baseUrl, `/api/invites/${inviteUrl.split('/').pop()}/accept`, '', {
      email: 'vic@example.test',
      name: 'Vic Viewer',
      password: PASSWORD,
    });
    assert.equal(accepted.status, 200);
    const vic = (accepted.headers.get('set-cookie') ?? '').split(';')[0]!;
    assert.equal((await create(vic)).status, 403);

    // An account invited to no project at all brings none with it either.
    const { token } = await createInvite(dbHandle.db, { email: 'sam@example.test', role: 'user' });
    const sam = await post(baseUrl, `/api/invites/${token}/accept`, '', { name: 'Sam Newcomer', password: PASSWORD });
    assert.equal(sam.status, 200);
    assert.equal(await count('projects'), 1);
    assert.equal(await count('workspaces'), 1);
  });

  it('can be given to startServer over the environment, and changed afterwards', async () => {
    const started = await startServer(env({ PROJECT_CREATION: 'everyone' }), { projectCreation: 'admins' });
    try {
      const rita = await person('Rita Reviewer', 'user', started.address);
      assert.equal((await create(rita.cookie, started.address)).status, 403);
      started.setProjectCreation('everyone');
      assert.equal((await create(rita.cookie, started.address)).status, 201);
    } finally {
      await started.stop();
    }
  });
});
