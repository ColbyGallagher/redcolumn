import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { buildServer, type ServerInstance } from './app.ts';
import { createLocalUser } from './auth.ts';
import { loadConfig, type ServerConfig } from './config.ts';
import { createDb, type DbHandle } from './db.ts';
import { runMigrations } from './migrate.ts';
import { InMemoryNotificationSink } from './notifications.ts';

const DATABASE_URL = process.env.DATABASE_URL?.trim();
const REQUIRE_POSTGRES = process.env.REQUIRE_POSTGRES_TESTS === '1';

if (!DATABASE_URL && REQUIRE_POSTGRES) {
  throw new Error('REQUIRE_POSTGRES_TESTS=1 is set but DATABASE_URL is not configured');
}

function makeConfig(overrides: Partial<ServerConfig> = {}): ServerConfig {
  const base = loadConfig({
    DATABASE_URL: DATABASE_URL!,
    HOST: '127.0.0.1',
    PORT: '0',
    LOG_LEVEL: 'silent',
    COOKIE_SECURE: 'false',
    AUTO_MIGRATE: 'false',
    LOGIN_RATE_LIMIT_MAX: '1000',
  });
  return { ...base, ...overrides };
}

async function login(baseUrl: string, email: string, password: string): Promise<string> {
  const res = await fetch(`${baseUrl}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: baseUrl },
    body: JSON.stringify({ email, password }),
  });
  assert.equal(res.status, 200);
  return (res.headers.get('set-cookie') ?? '').split(';')[0]!;
}

async function createProjectViaApi(
  baseUrl: string,
  cookie: string,
  name: string,
): Promise<{ id: string; name: string }> {
  const res = await fetch(`${baseUrl}/api/projects`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie, origin: baseUrl },
    body: JSON.stringify({ name }),
  });
  assert.equal(res.status, 201);
  const body = (await res.json()) as { project: { id: string; name: string } };
  return body.project;
}

describe('project admin rescue (Postgres 17)', { skip: !DATABASE_URL ? 'DATABASE_URL is not set' : false }, () => {
  let dbHandle: DbHandle;
  let server: ServerInstance;
  let sink: InMemoryNotificationSink;
  let baseUrl: string;

  before(async () => {
    dbHandle = createDb(DATABASE_URL!);
    await runMigrations(dbHandle.pool);
    sink = new InMemoryNotificationSink();
    server = buildServer({ config: makeConfig(), db: dbHandle.db, pool: dbHandle.pool, notifications: sink });
    await server.app.listen({ host: '127.0.0.1', port: 0 });
    const addr = server.app.server.address();
    assert.ok(addr && typeof addr === 'object');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await server?.app.close();
    await dbHandle?.close();
  });

  beforeEach(async () => {
    sink.clear();
    await dbHandle.pool.query(
      'TRUNCATE user_notifications, events, streams, invites, lane_members, lanes, scopes, statuses, project_members, projects, workspace_members, workspaces, sessions, users CASCADE',
    );
  });

  it('refuses unauthenticated callers, non-server-admins, and projects that already have an active admin', async () => {
    const serverAdmin = await createLocalUser(dbHandle.db, {
      email: 'sasha@northbridge.example',
      name: 'Sasha Server',
      password: 'fictional-password-1',
      role: 'admin',
    });
    const owner = await createLocalUser(dbHandle.db, {
      email: 'ada@northbridge.example',
      name: 'Ada Owner',
      password: 'fictional-password-2',
    });
    const reviewer = await createLocalUser(dbHandle.db, {
      email: 'ben@northbridge.example',
      name: 'Ben Reviewer',
      password: 'fictional-password-3',
    });

    const serverAdminCookie = await login(baseUrl, serverAdmin.email, 'fictional-password-1');
    const ownerCookie = await login(baseUrl, owner.email, 'fictional-password-2');
    const reviewerCookie = await login(baseUrl, reviewer.email, 'fictional-password-3');

    const project = await createProjectViaApi(baseUrl, ownerCookie, 'Harbour Bridge');

    // Unauthenticated refused on both GET and POST
    assert.equal((await fetch(`${baseUrl}/api/projects/${project.id}/assign-admin`)).status, 401);
    assert.equal(
      (
        await fetch(`${baseUrl}/api/projects/${project.id}/assign-admin`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: baseUrl },
          body: JSON.stringify({ userId: reviewer.id }),
        })
      ).status,
      401,
    );

    // Non-server-admin refused on both GET and POST (even if they are project_admin or outsider)
    for (const cookie of [ownerCookie, reviewerCookie]) {
      const getRes = await fetch(`${baseUrl}/api/projects/${project.id}/assign-admin`, {
        headers: { cookie },
      });
      assert.equal(getRes.status, 403);
      assert.deepEqual(await getRes.json(), { error: 'forbidden' });

      const postRes = await fetch(`${baseUrl}/api/projects/${project.id}/assign-admin`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie, origin: baseUrl },
        body: JSON.stringify({ userId: reviewer.id }),
      });
      assert.equal(postRes.status, 403);
      assert.deepEqual(await postRes.json(), { error: 'forbidden' });
    }

    // Server admin refused while the project has an active admin
    const getActive = await fetch(`${baseUrl}/api/projects/${project.id}/assign-admin`, {
      headers: { cookie: serverAdminCookie },
    });
    assert.equal(getActive.status, 409);
    assert.deepEqual(await getActive.json(), { error: 'has_active_admin' });

    const postActive = await fetch(`${baseUrl}/api/projects/${project.id}/assign-admin`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: serverAdminCookie, origin: baseUrl },
      body: JSON.stringify({ userId: reviewer.id }),
    });
    assert.equal(postActive.status, 409);
    assert.deepEqual(await postActive.json(), { error: 'has_active_admin' });

    // GET /api/sessions reports hasActiveAdmin: true and omits canAssignAdmin
    const sessionsRes = await fetch(`${baseUrl}/api/sessions`, { headers: { cookie: serverAdminCookie } });
    assert.equal(sessionsRes.status, 200);
    const sessionsBody = (await sessionsRes.json()) as {
      projects: { id: string; hasActiveAdmin?: boolean; canAssignAdmin?: boolean }[];
    };
    const listed = sessionsBody.projects.find((p) => p.id === project.id);
    assert.equal(listed?.hasActiveAdmin, true);
    assert.equal(listed?.canAssignAdmin, undefined);
  });

  it('refuses unknown project, archived project, unknown account, inactive account, and blank userId', async () => {
    const serverAdmin = await createLocalUser(dbHandle.db, {
      email: 'sasha@northbridge.example',
      name: 'Sasha Server',
      password: 'fictional-password-1',
      role: 'admin',
    });
    const owner = await createLocalUser(dbHandle.db, {
      email: 'ada@northbridge.example',
      name: 'Ada Owner',
      password: 'fictional-password-2',
    });
    const disabledCandidate = await createLocalUser(dbHandle.db, {
      email: 'dana@northbridge.example',
      name: 'Dana Inactive',
      password: 'fictional-password-3',
    });
    await dbHandle.db
      .updateTable('users')
      .set({ disabled_at: new Date() })
      .where('id', '=', disabledCandidate.id)
      .execute();

    const serverAdminCookie = await login(baseUrl, serverAdmin.email, 'fictional-password-1');
    const ownerCookie = await login(baseUrl, owner.email, 'fictional-password-2');

    const project = await createProjectViaApi(baseUrl, ownerCookie, 'Civic Library');
    // Deactivate owner so project has no active admin
    await dbHandle.db.updateTable('users').set({ disabled_at: new Date() }).where('id', '=', owner.id).execute();

    // Unknown project
    assert.equal(
      (await fetch(`${baseUrl}/api/projects/no-such-project/assign-admin`, { headers: { cookie: serverAdminCookie } }))
        .status,
      404,
    );
    const unknownProjPost = await fetch(`${baseUrl}/api/projects/no-such-project/assign-admin`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: serverAdminCookie, origin: baseUrl },
      body: JSON.stringify({ userId: serverAdmin.id }),
    });
    assert.equal(unknownProjPost.status, 404);
    assert.deepEqual(await unknownProjPost.json(), { error: 'not_found' });

    // Blank userId
    const blankRes = await fetch(`${baseUrl}/api/projects/${project.id}/assign-admin`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: serverAdminCookie, origin: baseUrl },
      body: JSON.stringify({ userId: '   ' }),
    });
    assert.equal(blankRes.status, 400);
    assert.deepEqual(await blankRes.json(), { error: 'invalid_request' });

    // Unknown account
    const unknownUserRes = await fetch(`${baseUrl}/api/projects/${project.id}/assign-admin`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: serverAdminCookie, origin: baseUrl },
      body: JSON.stringify({ userId: 'no-such-user' }),
    });
    assert.equal(unknownUserRes.status, 404);
    assert.deepEqual(await unknownUserRes.json(), { error: 'user_not_found' });

    // Inactive account
    const inactiveUserRes = await fetch(`${baseUrl}/api/projects/${project.id}/assign-admin`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: serverAdminCookie, origin: baseUrl },
      body: JSON.stringify({ userId: disabledCandidate.id }),
    });
    assert.equal(inactiveUserRes.status, 409);
    assert.deepEqual(await inactiveUserRes.json(), { error: 'user_inactive' });

    // Candidate list excludes disabled accounts
    const candidatesRes = await fetch(`${baseUrl}/api/projects/${project.id}/assign-admin`, {
      headers: { cookie: serverAdminCookie },
    });
    assert.equal(candidatesRes.status, 200);
    const candidatesBody = (await candidatesRes.json()) as {
      accounts: { id: string; name: string; email: string }[];
    };
    assert.deepEqual(
      candidatesBody.accounts.map((a) => a.id),
      [serverAdmin.id],
    );

    // Archived project refused on both GET and POST
    await dbHandle.db
      .updateTable('projects')
      .set({ archived_at: new Date() })
      .where('id', '=', project.id)
      .execute();

    assert.equal(
      (await fetch(`${baseUrl}/api/projects/${project.id}/assign-admin`, { headers: { cookie: serverAdminCookie } }))
        .status,
      404,
    );
    const archivedPost = await fetch(`${baseUrl}/api/projects/${project.id}/assign-admin`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: serverAdminCookie, origin: baseUrl },
      body: JSON.stringify({ userId: serverAdmin.id }),
    });
    assert.equal(archivedPost.status, 404);
    assert.deepEqual(await archivedPost.json(), { error: 'not_found' });
  });

  it('treats a deactivated or removed admin as inactive, notifies every active member, writes audit record, and opens no other access', async () => {
    const serverAdmin = await createLocalUser(dbHandle.db, {
      email: 'sasha@northbridge.example',
      name: 'Sasha Server',
      password: 'fictional-password-1',
      role: 'admin',
    });
    const formerAdmin = await createLocalUser(dbHandle.db, {
      email: 'ada@northbridge.example',
      name: 'Ada Former',
      password: 'fictional-password-2',
    });
    const activeReviewer = await createLocalUser(dbHandle.db, {
      email: 'ben@northbridge.example',
      name: 'Ben Reviewer',
      password: 'fictional-password-3',
    });
    const removedMember = await createLocalUser(dbHandle.db, {
      email: 'cleo@northbridge.example',
      name: 'Cleo Removed',
      password: 'fictional-password-4',
    });
    const outsider = await createLocalUser(dbHandle.db, {
      email: 'dev@northbridge.example',
      name: 'Dev Outsider',
      password: 'fictional-password-5',
    });

    const serverAdminCookie = await login(baseUrl, serverAdmin.email, 'fictional-password-1');
    const formerAdminCookie = await login(baseUrl, formerAdmin.email, 'fictional-password-2');
    const reviewerCookie = await login(baseUrl, activeReviewer.email, 'fictional-password-3');

    const project = await createProjectViaApi(baseUrl, formerAdminCookie, 'North Pier');
    await dbHandle.db
      .insertInto('project_members')
      .values([
        { project_id: project.id, user_id: activeReviewer.id, party_id: null, role: 'reviewer', state: 'active' },
        { project_id: project.id, user_id: removedMember.id, party_id: null, role: 'viewer', state: 'removed' },
      ])
      .execute();

    // Case 1: Deactivate formerAdmin -> project now has no active admin
    await dbHandle.db
      .updateTable('users')
      .set({ disabled_at: new Date() })
      .where('id', '=', formerAdmin.id)
      .execute();

    // Server admin sees hasActiveAdmin: false, canAssignAdmin: true, role: null
    const adminSess = (await (
      await fetch(`${baseUrl}/api/sessions`, { headers: { cookie: serverAdminCookie } })
    ).json()) as {
      projects: { id: string; role: string | null; hasActiveAdmin?: boolean; canAssignAdmin?: boolean }[];
    };
    assert.deepEqual(
      adminSess.projects.find((p) => p.id === project.id),
      {
        ...adminSess.projects.find((p) => p.id === project.id),
        id: project.id,
        role: null,
        hasActiveAdmin: false,
        canAssignAdmin: true,
      },
    );

    // Active member sees hasActiveAdmin: false, no canAssignAdmin, and serverAdminName so they know whom to ask
    const memberSess = (await (
      await fetch(`${baseUrl}/api/sessions`, { headers: { cookie: reviewerCookie } })
    ).json()) as {
      projects: { id: string; role: string | null; hasActiveAdmin?: boolean; canAssignAdmin?: boolean }[];
      serverAdminName?: string;
    };
    const memberProj = memberSess.projects.find((p) => p.id === project.id);
    assert.equal(memberProj?.hasActiveAdmin, false);
    assert.equal(memberProj?.canAssignAdmin, undefined);
    assert.equal(memberSess.serverAdminName, 'Sasha Server');

    // Candidate list contains only active accounts and reveals no project membership fields
    const candRes = await fetch(`${baseUrl}/api/projects/${project.id}/assign-admin`, {
      headers: { cookie: serverAdminCookie },
    });
    assert.equal(candRes.status, 200);
    const candBody = (await candRes.json()) as { accounts: Record<string, unknown>[] };
    assert.deepEqual(
      candBody.accounts.map((a) => Object.keys(a).sort()),
      candBody.accounts.map(() => ['email', 'id', 'name']),
    );
    assert.equal(
      candBody.accounts.some((a) => a.id === formerAdmin.id),
      false,
    );

    const userCountBefore = (await dbHandle.db.selectFrom('users').select('id').execute()).length;

    // Server admin assigns outsider (not yet on project) as project admin
    const assignRes = await fetch(`${baseUrl}/api/projects/${project.id}/assign-admin`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: serverAdminCookie, origin: baseUrl },
      body: JSON.stringify({ userId: outsider.id }),
    });
    assert.equal(assignRes.status, 200);
    assert.deepEqual(await assignRes.json(), {
      ok: true,
      assigned: { userId: outsider.id, name: 'Dev Outsider' },
    });

    // No new user account was created
    const userCountAfter = (await dbHandle.db.selectFrom('users').select('id').execute()).length;
    assert.equal(userCountAfter, userCountBefore);

    // Notifications persisted for every active member (Ben + newly added Dev), NOT formerAdmin (disabled) or Cleo (removed)
    const expectedBody = 'Sasha Server made Dev Outsider an admin of North Pier, which had no admin';
    const notifRows = await dbHandle.db
      .selectFrom('user_notifications')
      .select(['recipient_user_id', 'kind', 'title', 'body', 'lane_id'])
      .where('project_id', '=', project.id)
      .orderBy('recipient_user_id', 'asc')
      .execute();
    assert.deepEqual(
      notifRows.map((r) => r.recipient_user_id).sort(),
      [activeReviewer.id, outsider.id].sort(),
    );
    for (const row of notifRows) {
      assert.equal(row.kind, 'project_admin_assigned');
      assert.equal(row.body, expectedBody);
      assert.equal(row.lane_id, null);
    }
    assert.deepEqual(
      sink.all().map((m) => ({ userId: m.recipientUserId, kind: m.kind, body: m.body })).sort((a, b) =>
        a.userId.localeCompare(b.userId),
      ),
      [activeReviewer.id, outsider.id].sort().map((userId) => ({
        userId,
        kind: 'project_admin_assigned',
        body: expectedBody,
      })),
    );

    // Audit record written to project stream
    const auditRows = await dbHandle.db
      .selectFrom('events')
      .select(['actor_id', 'op_type', 'entity_id', 'payload_json'])
      .where('stream_id', '=', project.id)
      .where('op_type', '=', 'access.changed')
      .execute();
    assert.equal(auditRows.length, 1);
    assert.equal(auditRows[0]!.actor_id, serverAdmin.id);
    assert.equal(auditRows[0]!.entity_id, outsider.id);
    assert.deepEqual(auditRows[0]!.payload_json, {
      type: 'access.changed',
      action: 'assign_admin',
      userId: outsider.id,
      displayName: 'Dev Outsider',
      previousRole: null,
      nextRole: 'project_admin',
      hadNoActiveAdmin: true,
    });

    // Server admin STILL has no access to project details, members, documents, or register
    assert.equal(
      (await fetch(`${baseUrl}/api/projects/${project.id}`, { headers: { cookie: serverAdminCookie } })).status,
      404,
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/projects/${project.id}/members`, { headers: { cookie: serverAdminCookie } })).status,
      404,
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/projects/${project.id}/documents`, { headers: { cookie: serverAdminCookie } }))
        .status,
      404,
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/projects/${project.id}/register`, { headers: { cookie: serverAdminCookie } }))
        .status,
      404,
    );

    // As soon as the project has an active admin, GET and POST refuse
    assert.equal(
      (await fetch(`${baseUrl}/api/projects/${project.id}/assign-admin`, { headers: { cookie: serverAdminCookie } }))
        .status,
      409,
    );

    // Case 2: Remove Dev's membership -> project has no active admin again -> server admin raises Ben (existing member)
    await dbHandle.db
      .updateTable('project_members')
      .set({ state: 'removed' })
      .where('project_id', '=', project.id)
      .where('user_id', '=', outsider.id)
      .execute();

    const raiseRes = await fetch(`${baseUrl}/api/projects/${project.id}/assign-admin`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: serverAdminCookie, origin: baseUrl },
      body: JSON.stringify({ userId: activeReviewer.id }),
    });
    assert.equal(raiseRes.status, 200);
    const benRow = await dbHandle.db
      .selectFrom('project_members')
      .select(['role', 'state'])
      .where('project_id', '=', project.id)
      .where('user_id', '=', activeReviewer.id)
      .executeTakeFirstOrThrow();
    assert.equal(benRow.role, 'project_admin');
    assert.equal(benRow.state, 'active');
  });

  it('allows a server admin to assign themselves as admin', async () => {
    const serverAdmin = await createLocalUser(dbHandle.db, {
      email: 'sasha@northbridge.example',
      name: 'Sasha Server',
      password: 'fictional-password-1',
      role: 'admin',
    });
    const formerAdmin = await createLocalUser(dbHandle.db, {
      email: 'ada@northbridge.example',
      name: 'Ada Former',
      password: 'fictional-password-2',
    });

    const serverAdminCookie = await login(baseUrl, serverAdmin.email, 'fictional-password-1');
    const formerAdminCookie = await login(baseUrl, formerAdmin.email, 'fictional-password-2');
    const project = await createProjectViaApi(baseUrl, formerAdminCookie, 'South Depot');

    await dbHandle.db
      .updateTable('project_members')
      .set({ state: 'removed' })
      .where('project_id', '=', project.id)
      .where('user_id', '=', formerAdmin.id)
      .execute();

    const res = await fetch(`${baseUrl}/api/projects/${project.id}/assign-admin`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: serverAdminCookie, origin: baseUrl },
      body: JSON.stringify({ userId: serverAdmin.id }),
    });
    assert.equal(res.status, 200);

    // Now the server admin is an active project_admin and can open members
    const membersRes = await fetch(`${baseUrl}/api/projects/${project.id}/members`, {
      headers: { cookie: serverAdminCookie },
    });
    assert.equal(membersRes.status, 200);
  });

  it('serializes two concurrent rescue requests so only one succeeds and the second is refused', async () => {
    const serverAdmin = await createLocalUser(dbHandle.db, {
      email: 'sasha@northbridge.example',
      name: 'Sasha Server',
      password: 'fictional-password-1',
      role: 'admin',
    });
    const formerAdmin = await createLocalUser(dbHandle.db, {
      email: 'ada@northbridge.example',
      name: 'Ada Former',
      password: 'fictional-password-2',
    });
    const candA = await createLocalUser(dbHandle.db, {
      email: 'ben@northbridge.example',
      name: 'Ben Candidate',
      password: 'fictional-password-3',
    });
    const candB = await createLocalUser(dbHandle.db, {
      email: 'cleo@northbridge.example',
      name: 'Cleo Candidate',
      password: 'fictional-password-4',
    });

    const serverAdminCookie = await login(baseUrl, serverAdmin.email, 'fictional-password-1');
    const formerAdminCookie = await login(baseUrl, formerAdmin.email, 'fictional-password-2');
    const project = await createProjectViaApi(baseUrl, formerAdminCookie, 'West Viaduct');

    await dbHandle.db
      .updateTable('users')
      .set({ disabled_at: new Date() })
      .where('id', '=', formerAdmin.id)
      .execute();

    const [resA, resB] = await Promise.all([
      fetch(`${baseUrl}/api/projects/${project.id}/assign-admin`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: serverAdminCookie, origin: baseUrl },
        body: JSON.stringify({ userId: candA.id }),
      }),
      fetch(`${baseUrl}/api/projects/${project.id}/assign-admin`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: serverAdminCookie, origin: baseUrl },
        body: JSON.stringify({ userId: candB.id }),
      }),
    ]);

    const statuses = [resA.status, resB.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 409]);

    const activeAdmins = await dbHandle.db
      .selectFrom('project_members')
      .innerJoin('users', 'users.id', 'project_members.user_id')
      .select('project_members.user_id')
      .where('project_members.project_id', '=', project.id)
      .where('project_members.role', '=', 'project_admin')
      .where('project_members.state', '=', 'active')
      .where('users.disabled_at', 'is', null)
      .execute();
    assert.equal(activeAdmins.length, 1);
  });

  it('refuses when a deactivated project admin is re-enabled concurrently under row lock', async () => {
    const serverAdmin = await createLocalUser(dbHandle.db, {
      email: 'sasha@northbridge.example',
      name: 'Sasha Server',
      password: 'fictional-password-1',
      role: 'admin',
    });
    const returningAdmin = await createLocalUser(dbHandle.db, {
      email: 'ada@northbridge.example',
      name: 'Ada Returning',
      password: 'fictional-password-2',
    });
    const candidate = await createLocalUser(dbHandle.db, {
      email: 'ben@northbridge.example',
      name: 'Ben Candidate',
      password: 'fictional-password-3',
    });

    const serverAdminCookie = await login(baseUrl, serverAdmin.email, 'fictional-password-1');
    const returningCookie = await login(baseUrl, returningAdmin.email, 'fictional-password-2');
    const project = await createProjectViaApi(baseUrl, returningCookie, 'East Quay');

    await dbHandle.db
      .updateTable('users')
      .set({ disabled_at: new Date() })
      .where('id', '=', returningAdmin.id)
      .execute();

    // Hold a row lock on returningAdmin's users row while re-enabling them; start the rescue
    // request while that transaction is open, then commit the re-enable.
    const client = await dbHandle.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('UPDATE users SET disabled_at = NULL WHERE id = $1', [returningAdmin.id]);

      const rescuePromise = fetch(`${baseUrl}/api/projects/${project.id}/assign-admin`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: serverAdminCookie, origin: baseUrl },
        body: JSON.stringify({ userId: candidate.id }),
      });

      // Give the rescue request time to reach the row lock on users
      await new Promise((r) => setTimeout(r, 80));
      await client.query('COMMIT');

      const rescueRes = await rescuePromise;
      assert.equal(rescueRes.status, 409);
      assert.deepEqual(await rescueRes.json(), { error: 'has_active_admin' });
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
  });
});
