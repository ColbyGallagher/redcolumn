import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, describe, it } from 'node:test';
import { PROTOCOL_VERSION } from '@nb/ops';
import WebSocket from 'ws';
import { buildServer, type ServerInstance } from './app.ts';
import { createLocalUser } from './auth.ts';
import { loadConfig, type ServerConfig } from './config.ts';
import { createDb, type DbHandle } from './db.ts';
import { runMigrations } from './migrate.ts';
import { InMemoryNotificationSink, type NotificationMessage, type NotificationSink } from './notifications.ts';
import type { EmailTransport } from './smtpMailer.ts';
import { ensureReaderRole, READER_ROLE } from './syncFeed.ts';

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
    await ensureReaderRole(dbHandle.pool);
    sink = new InMemoryNotificationSink();
    server = buildServer({
      config: makeConfig(),
      db: dbHandle.db,
      pool: dbHandle.pool,
      notifications: sink,
      readerRole: READER_ROLE,
    });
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
      'TRUNCATE user_notifications, item_access, item_versions, issues, markups, placements, pages, revisions, documents, group_members, groups, parties, events, streams, invites, lane_members, lanes, scopes, statuses, project_members, projects, workspace_members, workspaces, sessions, users CASCADE',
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

  it('clears stale party, group and lane rows for a previously removed member on a two-sided project, while keeping an active member on their side', async () => {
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
    const removedFirmMember = await createLocalUser(dbHandle.db, {
      email: 'ben@northbridge.example',
      name: 'Ben Removed',
      password: 'fictional-password-3',
    });
    const activeClientMember = await createLocalUser(dbHandle.db, {
      email: 'cleo@northbridge.example',
      name: 'Cleo Client',
      password: 'fictional-password-4',
    });

    const serverAdminCookie = await login(baseUrl, serverAdmin.email, 'fictional-password-1');
    const formerAdminCookie = await login(baseUrl, formerAdmin.email, 'fictional-password-2');
    const removedCookie = await login(baseUrl, removedFirmMember.email, 'fictional-password-3');
    const clientCookie = await login(baseUrl, activeClientMember.email, 'fictional-password-4');

    const project = await createProjectViaApi(baseUrl, formerAdminCookie, 'Two-Sided Tower');
    const scope = await dbHandle.db
      .selectFrom('scopes')
      .select('id')
      .where('project_id', '=', project.id)
      .executeTakeFirstOrThrow();
    const laneA = await dbHandle.db
      .selectFrom('lanes')
      .select('id')
      .where('project_id', '=', project.id)
      .executeTakeFirstOrThrow();
    const laneBId = randomUUID();
    await dbHandle.db
      .insertInto('lanes')
      .values({
        id: laneBId,
        project_id: project.id,
        scope_id: scope.id,
        name: 'Client',
        position: 1,
        default_draft_visibility: 'lane',
        party_visibility_mode: 'open',
        lead_party_id: null,
      })
      .execute();

    const partyAId = randomUUID();
    const partyBId = randomUUID();
    await dbHandle.db
      .insertInto('parties')
      .values([
        { id: partyAId, project_id: project.id, company_id: null, name: 'Firm A', contract_role: 'architect' },
        { id: partyBId, project_id: project.id, company_id: null, name: 'Client B', contract_role: 'client' },
      ])
      .execute();

    const groupAId = randomUUID();
    const groupBId = randomUUID();
    await dbHandle.db
      .insertInto('groups')
      .values([
        { id: groupAId, workspace_id: null, project_id: project.id, party_id: partyAId, linked_group_id: null, name: 'Firm Team' },
        { id: groupBId, workspace_id: null, project_id: project.id, party_id: partyBId, linked_group_id: null, name: 'Client Team' },
      ])
      .execute();

    // Removed member still carries stale party_id, group_members, direct lane_members, and a Lane-A notification.
    await dbHandle.db
      .insertInto('project_members')
      .values([
        { project_id: project.id, user_id: removedFirmMember.id, party_id: partyAId, role: 'reviewer', state: 'removed' },
        { project_id: project.id, user_id: activeClientMember.id, party_id: partyBId, role: 'reviewer', state: 'active' },
      ])
      .execute();
    await dbHandle.db
      .insertInto('group_members')
      .values([
        { group_id: groupAId, user_id: removedFirmMember.id },
        { group_id: groupBId, user_id: activeClientMember.id },
      ])
      .execute();
    await dbHandle.db
      .insertInto('lane_members')
      .values([
        { lane_id: laneA.id, subject_kind: 'user', subject_id: removedFirmMember.id },
        { lane_id: laneA.id, subject_kind: 'party', subject_id: partyAId },
        { lane_id: laneA.id, subject_kind: 'group', subject_id: groupAId },
        { lane_id: laneBId, subject_kind: 'user', subject_id: activeClientMember.id },
      ])
      .execute();

    // Seed a private Lane-A issue with RLS access row and a private Lane-A notification for removedFirmMember.
    const docId = randomUUID();
    const revId = randomUUID();
    const streamId = randomUUID();
    const issueId = randomUUID();
    await dbHandle.db
      .insertInto('documents')
      .values({ id: docId, project_id: project.id, number: 'A-101', title: 'Secret Plan', discipline: null })
      .execute();
    await dbHandle.db
      .insertInto('revisions')
      .values({
        id: revId,
        document_id: docId,
        label: 'Rev 1',
        file_sha256: 'a'.repeat(64),
        file_size: '100',
        page_count: 1,
        processing_status: 'ready',
      })
      .execute();
    await dbHandle.db.insertInto('streams').values({ id: streamId, kind: 'document', seq: '1', project_id: project.id }).execute();
    await dbHandle.db
      .insertInto('issues')
      .values({
        id: issueId,
        project_id: project.id,
        scope_id: scope.id,
        origin_lane_id: laneA.id,
        owner_user_id: formerAdmin.id,
        owner_party_id: partyAId,
        owner_group_id: null,
        title: 'CANARY-FIRM-PRIVATE-ISSUE',
        number: 1,
        rev: 1,
        deleted: false,
        record_json: JSON.stringify({ id: issueId, title: 'CANARY-FIRM-PRIVATE-ISSUE' }),
      })
      .execute();
    await dbHandle.db
      .insertInto('item_access')
      .values({
        item_kind: 'issue',
        item_id: issueId,
        version_rev: 1,
        lane_id: laneA.id,
        kind: 'internal',
        owner_party_id: partyAId,
      })
      .execute();
    await dbHandle.db
      .insertInto('user_notifications')
      .values({
        id: randomUUID(),
        recipient_user_id: removedFirmMember.id,
        project_id: project.id,
        scope_id: scope.id,
        lane_id: laneA.id,
        kind: 'item_submitted',
        item_kind: 'issue',
        item_id: issueId,
        title: 'CANARY-FIRM-PRIVATE-NOTIF',
        body: 'Private lane A detail',
        read_at: null,
      })
      .execute();

    // Deactivate formerAdmin so the project has no active admin.
    await dbHandle.db.updateTable('users').set({ disabled_at: new Date() }).where('id', '=', formerAdmin.id).execute();

    // Rescue-assign removedFirmMember.
    const rescueRes = await fetch(`${baseUrl}/api/projects/${project.id}/assign-admin`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: serverAdminCookie, origin: baseUrl },
      body: JSON.stringify({ userId: removedFirmMember.id }),
    });
    assert.equal(rescueRes.status, 200);

    // 1. Stale party_id, group_members, and lane_members must all be cleared.
    const memberRow = await dbHandle.db
      .selectFrom('project_members')
      .select(['party_id', 'role', 'state'])
      .where('project_id', '=', project.id)
      .where('user_id', '=', removedFirmMember.id)
      .executeTakeFirstOrThrow();
    assert.equal(memberRow.party_id, null);
    assert.equal(memberRow.role, 'project_admin');
    assert.equal(memberRow.state, 'active');

    const staleGroups = await dbHandle.db
      .selectFrom('group_members')
      .select('group_id')
      .where('user_id', '=', removedFirmMember.id)
      .where('group_id', 'in', [groupAId, groupBId])
      .execute();
    assert.equal(staleGroups.length, 0);

    const staleLanes = await dbHandle.db
      .selectFrom('lane_members')
      .select('lane_id')
      .where('subject_kind', '=', 'user')
      .where('subject_id', '=', removedFirmMember.id)
      .where('lane_id', 'in', [laneA.id, laneBId])
      .execute();
    assert.equal(staleLanes.length, 0);

    // 2. RLS (ReviewStore) and register must not expose Lane A's private issue.
    const visibleItems = await server.reviewStore!.listItems(scope.id, removedFirmMember.id);
    assert.equal(visibleItems.length, 0);

    const regRes = await fetch(`${baseUrl}/api/projects/${project.id}/register`, {
      headers: { cookie: removedCookie },
    });
    if (regRes.status === 200) {
      assert.doesNotMatch(await regRes.text(), /CANARY-FIRM-PRIVATE-ISSUE/);
    } else {
      assert.equal(regRes.status, 404);
    }

    // 3. Notifications list must NOT reveal the old Lane A notification, only the admin rescue one.
    const notifRes = await fetch(`${baseUrl}/api/notifications`, { headers: { cookie: removedCookie } });
    assert.equal(notifRes.status, 200);
    const notifBody = (await notifRes.json()) as { notifications: { kind: string; title: string }[] };
    assert.equal(
      notifBody.notifications.some((n) => n.title.includes('CANARY-FIRM-PRIVATE-NOTIF')),
      false,
    );
    assert.equal(
      notifBody.notifications.some((n) => n.kind === 'project_admin_assigned'),
      true,
    );

    // 4. GET /api/sessions marks needsSide: true for the newly-assigned admin on a multi-sided project.
    const benSess = (await (await fetch(`${baseUrl}/api/sessions`, { headers: { cookie: removedCookie } })).json()) as {
      projects: { id: string; needsSide?: boolean }[];
    };
    assert.equal(benSess.projects.find((p) => p.id === project.id)?.needsSide, true);
    assert.equal((benSess.projects.find((p) => p.id === project.id) as { oneSide?: boolean }).oneSide, undefined);

    // 5. Now remove Ben and promote activeClientMember (already active on Lane B): they MUST keep party, group, and lane.
    await dbHandle.db
      .updateTable('project_members')
      .set({ state: 'removed' })
      .where('project_id', '=', project.id)
      .where('user_id', '=', removedFirmMember.id)
      .execute();

    const promoteActiveRes = await fetch(`${baseUrl}/api/projects/${project.id}/assign-admin`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: serverAdminCookie, origin: baseUrl },
      body: JSON.stringify({ userId: activeClientMember.id }),
    });
    assert.equal(promoteActiveRes.status, 200);

    const cleoMember = await dbHandle.db
      .selectFrom('project_members')
      .select(['party_id', 'role', 'state'])
      .where('project_id', '=', project.id)
      .where('user_id', '=', activeClientMember.id)
      .executeTakeFirstOrThrow();
    assert.equal(cleoMember.party_id, partyBId);
    assert.equal(cleoMember.role, 'project_admin');

    const cleoGroups = await dbHandle.db
      .selectFrom('group_members')
      .select('group_id')
      .where('user_id', '=', activeClientMember.id)
      .where('group_id', '=', groupBId)
      .execute();
    assert.equal(cleoGroups.length, 1);

    const cleoLanes = await dbHandle.db
      .selectFrom('lane_members')
      .select('lane_id')
      .where('subject_kind', '=', 'user')
      .where('subject_id', '=', activeClientMember.id)
      .where('lane_id', '=', laneBId)
      .execute();
    assert.equal(cleoLanes.length, 1);

    const cleoSess = (await (await fetch(`${baseUrl}/api/sessions`, { headers: { cookie: clientCookie } })).json()) as {
      projects: { id: string; needsSide?: boolean }[];
    };
    assert.equal(cleoSess.projects.find((p) => p.id === project.id)?.needsSide, undefined);
  });

  it('adds a new admin to the single unambiguous lane with audit event and lane-join notice, and exposes register', async () => {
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
    const reviewer = await createLocalUser(dbHandle.db, {
      email: 'ben@northbridge.example',
      name: 'Ben Reviewer',
      password: 'fictional-password-3',
    });
    const outsider = await createLocalUser(dbHandle.db, {
      email: 'dev@northbridge.example',
      name: 'Dev Outsider',
      password: 'fictional-password-4',
    });

    const serverAdminCookie = await login(baseUrl, serverAdmin.email, 'fictional-password-1');
    const formerAdminCookie = await login(baseUrl, formerAdmin.email, 'fictional-password-2');
    const outsiderCookie = await login(baseUrl, outsider.email, 'fictional-password-4');

    const project = await createProjectViaApi(baseUrl, formerAdminCookie, 'Single-Lane Bridge');
    const lane = await dbHandle.db
      .selectFrom('lanes')
      .select(['id', 'name', 'scope_id'])
      .where('project_id', '=', project.id)
      .executeTakeFirstOrThrow();

    await dbHandle.db
      .insertInto('project_members')
      .values({ project_id: project.id, user_id: reviewer.id, party_id: null, role: 'reviewer', state: 'active' })
      .execute();
    await dbHandle.db
      .insertInto('lane_members')
      .values({ lane_id: lane.id, subject_kind: 'user', subject_id: reviewer.id })
      .execute();
    await dbHandle.db.updateTable('users').set({ disabled_at: new Date() }).where('id', '=', formerAdmin.id).execute();

    const res = await fetch(`${baseUrl}/api/projects/${project.id}/assign-admin`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: serverAdminCookie, origin: baseUrl },
      body: JSON.stringify({ userId: outsider.id }),
    });
    assert.equal(res.status, 200);

    // Outsider was added to the single lane
    const joinedLane = await dbHandle.db
      .selectFrom('lane_members')
      .select('lane_id')
      .where('lane_id', '=', lane.id)
      .where('subject_kind', '=', 'user')
      .where('subject_id', '=', outsider.id)
      .executeTakeFirst();
    assert.ok(joinedLane);

    // lane.member_joined audit event was recorded
    const joinEvents = await dbHandle.db
      .selectFrom('events')
      .select(['actor_id', 'entity_id', 'lane_id', 'payload_json'])
      .where('stream_id', '=', project.id)
      .where('op_type', '=', 'lane.member_joined')
      .execute();
    assert.equal(joinEvents.length, 1);
    assert.equal(joinEvents[0]!.actor_id, serverAdmin.id);
    assert.equal(joinEvents[0]!.entity_id, outsider.id);
    assert.equal(joinEvents[0]!.lane_id, lane.id);

    // Existing lane member (Ben) received a lane_join notification, while Dev (the joiner) did not
    const laneJoinNotifs = await dbHandle.db
      .selectFrom('user_notifications')
      .select(['recipient_user_id', 'kind', 'lane_id'])
      .where('project_id', '=', project.id)
      .where('kind', '=', 'lane_join')
      .execute();
    assert.deepEqual(
      laneJoinNotifs.map((n) => n.recipient_user_id),
      [reviewer.id],
    );

    // Outsider can immediately read the register (200) and GET /api/sessions has no needsSide
    const regRes = await fetch(`${baseUrl}/api/projects/${project.id}/register`, {
      headers: { cookie: outsiderCookie },
    });
    assert.equal(regRes.status, 200);
    const devSess = (await (await fetch(`${baseUrl}/api/sessions`, { headers: { cookie: outsiderCookie } })).json()) as {
      projects: { id: string; needsSide?: boolean }[];
    };
    assert.equal(devSess.projects.find((p) => p.id === project.id)?.needsSide, undefined);

    // A member left without access to a project with one side is marked as such, so no side is named to them.
    await dbHandle.db.deleteFrom('lane_members').where('lane_id', '=', lane.id).where('subject_id', '=', outsider.id).execute();
    const left = (await (await fetch(`${baseUrl}/api/sessions`, { headers: { cookie: outsiderCookie } })).json()) as {
      projects: { id: string; needsSide?: boolean; oneSide?: boolean }[];
    };
    const shown = left.projects.find((p) => p.id === project.id);
    assert.deepEqual([shown?.needsSide, shown?.oneSide], [true, true]);
  });

  it('pushes the new role to a live WebSocket of a promoted member via onMembershipChanged', async () => {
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
    const reviewer = await createLocalUser(dbHandle.db, {
      email: 'ben@northbridge.example',
      name: 'Ben Reviewer',
      password: 'fictional-password-3',
    });

    const serverAdminCookie = await login(baseUrl, serverAdmin.email, 'fictional-password-1');
    const formerAdminCookie = await login(baseUrl, formerAdmin.email, 'fictional-password-2');
    const reviewerCookie = await login(baseUrl, reviewer.email, 'fictional-password-3');

    const project = await createProjectViaApi(baseUrl, formerAdminCookie, 'Live Socket Project');
    const lane = await dbHandle.db
      .selectFrom('lanes')
      .select('id')
      .where('project_id', '=', project.id)
      .executeTakeFirstOrThrow();
    await dbHandle.db
      .insertInto('project_members')
      .values({ project_id: project.id, user_id: reviewer.id, party_id: null, role: 'reviewer', state: 'active' })
      .execute();
    await dbHandle.db
      .insertInto('lane_members')
      .values({ lane_id: lane.id, subject_kind: 'user', subject_id: reviewer.id })
      .execute();

    const docId = randomUUID();
    const revId = randomUUID();
    const streamId = docId;
    await dbHandle.db
      .insertInto('documents')
      .values({ id: docId, project_id: project.id, number: 'S-101', title: 'Framing Plan', discipline: null })
      .execute();
    await dbHandle.db
      .insertInto('revisions')
      .values({
        id: revId,
        document_id: docId,
        label: 'Rev 1',
        file_sha256: 'b'.repeat(64),
        file_size: '100',
        page_count: 1,
        processing_status: 'ready',
      })
      .execute();
    await dbHandle.db.insertInto('streams').values({ id: streamId, kind: 'document', seq: '0', project_id: project.id }).execute();

    // Open a live WebSocket for Ben, handshake, and open the document stream
    const wsUrl = `${baseUrl.replace(/^http/, 'ws')}/ws`;
    const ws = new WebSocket(wsUrl, { headers: { cookie: reviewerCookie, origin: baseUrl } });
    const frames: Record<string, unknown>[] = [];
    try {
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
      });
      ws.on('message', (data) => {
        frames.push(JSON.parse(data.toString()) as Record<string, unknown>);
      });
      const waitUntil = async (pred: () => boolean, label: string) => {
        const deadline = Date.now() + 5000;
        while (!pred()) {
          if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
          await new Promise((r) => setTimeout(r, 25));
        }
      };

      ws.send(JSON.stringify({ type: 'hello', protocol: { min: PROTOCOL_VERSION, max: PROTOCOL_VERSION } }));
      await waitUntil(() => frames.some((f) => f.type === 'welcome'), 'welcome');
      ws.send(JSON.stringify({ type: 'open', streamId }));
      await waitUntil(
        () => frames.some((f) => f.type === 'access' && f.streamId === streamId && f.role === 'reviewer'),
        'initial reviewer access frame',
      );

      // Deactivate formerAdmin and rescue-promote Ben
      await dbHandle.db.updateTable('users').set({ disabled_at: new Date() }).where('id', '=', formerAdmin.id).execute();
      const res = await fetch(`${baseUrl}/api/projects/${project.id}/assign-admin`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: serverAdminCookie, origin: baseUrl },
        body: JSON.stringify({ userId: reviewer.id }),
      });
      assert.equal(res.status, 200);

      // Live WebSocket must receive the updated role frame
      await waitUntil(
        () => frames.some((f) => f.type === 'access' && f.streamId === streamId && f.role === 'project_admin'),
        'access frame with project_admin',
      );
    } finally {
      ws.close();
    }
  });

  it('rolls back membership, audit event, and notifications together if either insert fails', async () => {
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
    const candidate = await createLocalUser(dbHandle.db, {
      email: 'ben@northbridge.example',
      name: 'Ben Candidate',
      password: 'fictional-password-3',
    });

    const serverAdminCookie = await login(baseUrl, serverAdmin.email, 'fictional-password-1');
    const formerAdminCookie = await login(baseUrl, formerAdmin.email, 'fictional-password-2');
    const project = await createProjectViaApi(baseUrl, formerAdminCookie, 'Atomic Project');
    await dbHandle.db.updateTable('users').set({ disabled_at: new Date() }).where('id', '=', formerAdmin.id).execute();

    for (const table of ['user_notifications', 'events'] as const) {
      await dbHandle.pool.query(`
        CREATE OR REPLACE FUNCTION fail_test_insert() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          RAISE EXCEPTION 'simulated % failure', TG_TABLE_NAME;
        END;
        $$;
        CREATE TRIGGER trg_fail_test_insert BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION fail_test_insert();
      `);
      try {
        const res = await fetch(`${baseUrl}/api/projects/${project.id}/assign-admin`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: serverAdminCookie, origin: baseUrl },
          body: JSON.stringify({ userId: candidate.id }),
        });
        assert.equal(res.status, 500, `expected 500 when ${table} insert fails`);
      } finally {
        await dbHandle.pool.query(`DROP TRIGGER IF EXISTS trg_fail_test_insert ON ${table}; DROP FUNCTION IF EXISTS fail_test_insert();`);
      }

      // Nothing was persisted
      const member = await dbHandle.db
        .selectFrom('project_members')
        .select('user_id')
        .where('project_id', '=', project.id)
        .where('user_id', '=', candidate.id)
        .executeTakeFirst();
      assert.equal(member, undefined, `project_members must roll back when ${table} fails`);
      const events = await dbHandle.db.selectFrom('events').select('op_id').where('stream_id', '=', project.id).execute();
      assert.equal(events.length, 0, `events must roll back when ${table} fails`);
      const notifs = await dbHandle.db
        .selectFrom('user_notifications')
        .select('id')
        .where('project_id', '=', project.id)
        .execute();
      assert.equal(notifs.length, 0, `user_notifications must roll back when ${table} fails`);
    }
  });

  it('returns 200 and still notifies other recipients when sink or email transport throws after commit, and sets Cache-Control: no-store on GET', async () => {
    const sinkDelivered: NotificationMessage[] = [];
    let sinkCalls = 0;
    const flakySink: NotificationSink = {
      send(msg) {
        sinkCalls += 1;
        if (sinkCalls === 1) throw new Error('sink boom');
        sinkDelivered.push(msg);
      },
    };
    const emailsDelivered: Parameters<EmailTransport['send']>[0][] = [];
    let emailCalls = 0;
    const flakyEmail: EmailTransport = {
      async send(msg) {
        emailCalls += 1;
        if (emailCalls === 1) throw new Error('smtp boom');
        emailsDelivered.push(msg);
      },
    };

    const customServer = buildServer({
      config: makeConfig(),
      db: dbHandle.db,
      pool: dbHandle.pool,
      notifications: flakySink,
      emailTransport: flakyEmail,
    });
    await customServer.app.listen({ host: '127.0.0.1', port: 0 });
    const addr = customServer.app.server.address();
    assert.ok(addr && typeof addr === 'object');
    const customUrl = `http://127.0.0.1:${addr.port}`;

    try {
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
      const member1 = await createLocalUser(dbHandle.db, {
        email: 'ben@northbridge.example',
        name: 'Ben Member',
        password: 'fictional-password-3',
      });
      const member2 = await createLocalUser(dbHandle.db, {
        email: 'cleo@northbridge.example',
        name: 'Cleo Member',
        password: 'fictional-password-4',
      });

      const serverAdminCookie = await login(customUrl, serverAdmin.email, 'fictional-password-1');
      const formerAdminCookie = await login(customUrl, formerAdmin.email, 'fictional-password-2');
      const project = await createProjectViaApi(customUrl, formerAdminCookie, 'Resilient Project');
      await dbHandle.db
        .insertInto('project_members')
        .values([
          { project_id: project.id, user_id: member1.id, party_id: null, role: 'reviewer', state: 'active' },
          { project_id: project.id, user_id: member2.id, party_id: null, role: 'viewer', state: 'active' },
        ])
        .execute();
      await dbHandle.db.updateTable('users').set({ disabled_at: new Date() }).where('id', '=', formerAdmin.id).execute();

      // GET must carry Cache-Control: no-store
      const getRes = await fetch(`${customUrl}/api/projects/${project.id}/assign-admin`, {
        headers: { cookie: serverAdminCookie },
      });
      assert.equal(getRes.status, 200);
      assert.equal(getRes.headers.get('cache-control'), 'no-store');

      // POST must still return 200 even though sink & email throw on the first recipient
      const postRes = await fetch(`${customUrl}/api/projects/${project.id}/assign-admin`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: serverAdminCookie, origin: customUrl },
        body: JSON.stringify({ userId: member1.id }),
      });
      assert.equal(postRes.status, 200);

      // Both active members have DB notifications, and the second recipient still received sink & email
      const notifRows = await dbHandle.db
        .selectFrom('user_notifications')
        .select('recipient_user_id')
        .where('project_id', '=', project.id)
        .where('kind', '=', 'project_admin_assigned')
        .execute();
      assert.equal(notifRows.length, 2);
      assert.ok(sinkDelivered.length >= 1, 'remaining recipients still receive sink notification');
      assert.ok(emailsDelivered.length >= 1, 'remaining recipients still receive email notification');
    } finally {
      await customServer.app.close();
    }
  });
});
