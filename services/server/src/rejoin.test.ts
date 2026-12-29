// Coming back to a project starts with what the invitation gives, against a real PostgreSQL:
// whatever side, firm or groups a person had before are not part of it.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { PROTOCOL_VERSION, type Operation } from '@nb/ops';
import { buildServer, type ServerInstance } from './app.ts';
import { createLocalUser, type UserProfile } from './auth.ts';
import { loadConfig, type ServerConfig } from './config.ts';
import { deriveCursorKey } from './cursor.ts';
import { createDb, type DbHandle } from './db.ts';
import { ensureReaderRole, READER_ROLE } from './syncFeed.ts';
import { acceptInvite } from './invites.ts';
import { runMigrations } from './migrate.ts';
import { createProjectInvite, removeProjectMember } from './projects.ts';
import { ReviewStore, type SeedProjectFixture } from './reviewStore.ts';
import { blockedOrDone, createDocumentFixture, createPausableDb, type DocumentFixture, type PausableDb } from './testSupport.ts';
import { makeTempDir } from '../../../scripts/lib/safe-node.mjs';

const DATABASE_URL = process.env.DATABASE_URL?.trim();
if (!DATABASE_URL && process.env.REQUIRE_POSTGRES_TESTS === '1') {
  throw new Error('REQUIRE_POSTGRES_TESTS=1 is set but DATABASE_URL is not configured');
}

const PASSWORD = 'fictional-password-123';

interface Person {
  user: UserProfile;
  cookie: string;
}

describe('coming back to a project (Postgres 17)', { skip: !DATABASE_URL ? 'DATABASE_URL is not set' : false }, () => {
  let dbHandle: DbHandle;
  let paused: PausableDb;
  let blobDir: string;
  let config: ServerConfig;
  let server: ServerInstance;
  let baseUrl: string;

  before(async () => {
    dbHandle = createDb(DATABASE_URL!);
    paused = createPausableDb(DATABASE_URL!);
    await runMigrations(dbHandle.pool);
    await ensureReaderRole(dbHandle.pool);
    blobDir = makeTempDir('rc-rejoin-blobs-');
    config = loadConfig({
      DATABASE_URL: DATABASE_URL!,
      HOST: '127.0.0.1',
      PORT: '0',
      LOG_LEVEL: 'silent',
      COOKIE_SECURE: 'false',
      AUTO_MIGRATE: 'false',
      BLOB_DIR: blobDir,
      LOGIN_RATE_LIMIT_MAX: '1000',
    });
    server = buildServer({ config, db: dbHandle.db, pool: dbHandle.pool });
    baseUrl = await server.app.listen({ host: config.host, port: 0 });
  });

  after(async () => {
    await server?.app.close();
    await paused?.close();
    await dbHandle?.close();
    await rm(blobDir, { recursive: true, force: true });
  });

  afterEach(() => paused.releaseAll());

  beforeEach(async () => {
    await dbHandle.pool.query(
      'TRUNCATE invites, scopes, project_members, projects, workspaces, events, placements, markups, op_results, streams, sessions, users, item_access, item_draft_access, item_versions, user_notifications CASCADE',
    );
  });

  async function person(name: string): Promise<Person> {
    const email = `${name.toLowerCase().replace(/\W+/g, '.')}@example.test`;
    const user = await createLocalUser(dbHandle.db, { email, name, password: PASSWORD });
    const res = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl },
      body: JSON.stringify({ email, password: PASSWORD }),
    });
    assert.equal(res.status, 200);
    return { user, cookie: (res.headers.get('set-cookie') ?? '').split(';')[0]! };
  }

  async function call(who: Person, method: string, path: string, body?: unknown) {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { cookie: who.cookie, origin: baseUrl, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return { status: res.status, json: (text ? JSON.parse(text) : {}) as Record<string, any> };
  }

  /** A second session of the fixture's project, with one side of its own. */
  async function otherSide(fixture: DocumentFixture): Promise<{ scopeId: string; laneId: string }> {
    const { db } = dbHandle;
    const [scopeId, laneId] = [randomUUID(), randomUUID()];
    const first = await db.selectFrom('scopes').selectAll().where('id', '=', fixture.scopeId).executeTakeFirstOrThrow();
    await db
      .insertInto('scopes')
      .values({ ...first, id: scopeId, name: 'Services review', closing_json: JSON.stringify(first.closing_json), created_at: new Date(first.created_at.getTime() + 1000) })
      .execute();
    await db
      .insertInto('lanes')
      .values({ id: laneId, project_id: fixture.projectId, scope_id: scopeId, name: 'Subcontractor', position: 0, default_draft_visibility: 'lane', party_visibility_mode: 'open', lead_party_id: null })
      .execute();
    return { scopeId, laneId };
  }

  /** A firm and a group of one project. */
  async function firmAndGroup(projectId: string) {
    const [partyId, groupId] = [randomUUID(), randomUUID()];
    await dbHandle.db.insertInto('parties').values({ id: partyId, project_id: projectId, company_id: null, name: 'Northgate Civil', contract_role: 'lead_consultant' }).execute();
    await dbHandle.db.insertInto('groups').values({ id: groupId, workspace_id: null, project_id: projectId, party_id: partyId, linked_group_id: null, name: 'Structures' }).execute();
    return { partyId, groupId };
  }

  /** Puts somebody in a firm and a group, as the process settings of a project with sides would. */
  async function giveLinks(projectId: string, userId: string, links: { partyId: string; groupId: string }) {
    await dbHandle.db.updateTable('project_members').set({ party_id: links.partyId }).where('project_id', '=', projectId).where('user_id', '=', userId).execute();
    await dbHandle.db.insertInto('group_members').values({ group_id: links.groupId, user_id: userId }).execute();
  }

  async function linksOf(projectId: string, userId: string) {
    const member = await dbHandle.db.selectFrom('project_members').select(['party_id', 'state']).where('project_id', '=', projectId).where('user_id', '=', userId).executeTakeFirstOrThrow();
    const groups = await dbHandle.db
      .selectFrom('group_members')
      .innerJoin('groups', 'groups.id', 'group_members.group_id')
      .select('group_members.group_id as id')
      .where('groups.project_id', '=', projectId)
      .where('group_members.user_id', '=', userId)
      .execute();
    const lanes = await dbHandle.db
      .selectFrom('lane_members')
      .innerJoin('lanes', 'lanes.id', 'lane_members.lane_id')
      .select('lanes.id as id')
      .where('lanes.project_id', '=', projectId)
      .where('lane_members.subject_kind', '=', 'user')
      .where('lane_members.subject_id', '=', userId)
      .execute();
    return { state: member.state, partyId: member.party_id, groupIds: groups.map((g) => g.id), laneIds: lanes.map((l) => l.id) };
  }

  async function invite(admin: Person, projectId: string, email: string | null, scopeId?: string): Promise<string> {
    const created = await createProjectInvite(dbHandle.db, projectId, admin.user.id, { email, ...(scopeId ? { scopeId } : {}) });
    assert.ok(created.ok);
    return created.token;
  }

  async function accept(who: Person, token: string) {
    const res = await call(who, 'POST', `/api/invites/${token}/accept`, {});
    assert.equal(res.status, 200, JSON.stringify(res.json));
  }

  async function remove(admin: Person, projectId: string, userId: string) {
    const res = await call(admin, 'DELETE', `/api/projects/${projectId}/members/${userId}`);
    assert.equal(res.status, 200, JSON.stringify(res.json));
  }

  /** An issue with a comment on its markup and a reply, raised by the admin on the first side. */
  async function raiseIssue(admin: Person, fixture: DocumentFixture, partyId: string | null) {
    const [markupId, issueId, responseId] = [randomUUID(), randomUUID(), randomUUID()];
    const op = (type: string, entityId: string, payload: unknown) =>
      ({ opId: randomUUID(), schemaVersion: PROTOCOL_VERSION, streamId: type.startsWith('markup.') ? fixture.documentId : fixture.projectId, type, entityId, payload }) as Operation;
    const actor = { userId: admin.user.id, partyId, groupId: null };
    for (const next of [
      op('markup.create', markupId, { scopeId: fixture.scopeId, type: 'rect', content: { style: { stroke: '#000000', fill: null, width: 1, opacity: 1 }, comment: 'Check the splice' } }),
      op('issue.create', issueId, { scopeId: fixture.scopeId, title: 'Splice length', status: 'open', markupIds: [markupId] }),
      op('response.create', responseId, { parent: { kind: 'issue', id: issueId }, kind: 'reply', body: 'See the schedule' }),
    ]) {
      const ack = await server.pipeline.submitOperation(next, actor, undefined, { clientWrite: true });
      assert.ok(ack.ok, `${next.type}: ${JSON.stringify(!ack.ok && ack.rejection)}`);
    }
    // Shared with the side, as drafts of a side that shows drafts to each other are.
    for (const table of ['issues', 'responses'] as const) await dbHandle.db.updateTable(table).set({ draft_visibility: 'lane' }).execute();
    return { markupId, issueId, responseId };
  }

  /** What a person is shown of the first side's work, route by route. */
  async function seen(who: Person, fixture: DocumentFixture, ids: { markupId: string; issueId: string; responseId: string }) {
    const project = `/api/projects/${fixture.projectId}`;
    const revision = `${project}/documents/${fixture.documentId}/revisions/${fixture.revisionId}`;
    const open = await call(who, 'GET', `${revision}/open`);
    const snapshot = await call(who, 'GET', `${revision}/snapshot`);
    const history = await call(who, 'GET', `${project}/documents/${fixture.documentId}/history`);
    const workflow = await call(who, 'GET', `${project}/workflow/items?scopeId=${fixture.scopeId}`);
    const notices = await call(who, 'GET', '/api/notifications');
    const has = (body: unknown, id: string) => JSON.stringify(body).includes(id);
    return {
      laneId: open.json.laneId as string | undefined,
      snapshotMarkup: has(snapshot.json.state ?? {}, ids.markupId),
      snapshotIssue: has(snapshot.json.state ?? {}, ids.issueId),
      snapshotComment: has(snapshot.json.state ?? {}, ids.responseId),
      historyIssue: has(history.json.entries ?? [], ids.issueId),
      workflowIssue: has(workflow.json.items ?? [], ids.issueId),
      workflowComment: has(workflow.json.items ?? [], ids.responseId),
      notifications: (notices.json.notifications as unknown[]).length,
    };
  }

  async function notify(userId: string, fixture: DocumentFixture, issueId: string) {
    await dbHandle.db
      .insertInto('user_notifications')
      .values({ id: randomUUID(), recipient_user_id: userId, project_id: fixture.projectId, scope_id: fixture.scopeId, lane_id: fixture.laneId, kind: 'item_released', item_kind: 'issue', item_id: issueId, title: 'Splice length', body: 'Released to your side', read_at: null })
      .execute();
  }

  const everything = { snapshotMarkup: true, snapshotIssue: true, snapshotComment: true, historyIssue: true, workflowIssue: true, workflowComment: true, notifications: 1 };
  const nothing = { snapshotMarkup: false, snapshotIssue: false, snapshotComment: false, historyIssue: false, workflowIssue: false, workflowComment: false, notifications: 0 };

  /** Cy, on the project with the given links, and the first side's work, which they can see. */
  async function setUp(via: 'group' | 'party') {
    const ada = await person('Ada Admin');
    const cy = await person('Cy Reviewer');
    const fixture = await createDocumentFixture(dbHandle.db, ada.user);
    await dbHandle.db.updateTable('scopes').set({ auto_release_on_create: false }).where('id', '=', fixture.scopeId).execute();
    const other = await otherSide(fixture);
    const links = await firmAndGroup(fixture.projectId);
    await accept(cy, await invite(ada, fixture.projectId, cy.user.email, other.scopeId));
    await dbHandle.db.deleteFrom('lane_members').where('subject_id', '=', cy.user.id).execute();
    await giveLinks(fixture.projectId, cy.user.id, links);
    await dbHandle.db
      .insertInto('lane_members')
      .values({ lane_id: fixture.laneId, subject_kind: via, subject_id: via === 'group' ? links.groupId : links.partyId })
      .execute();
    const ids = await raiseIssue(ada, fixture, null);
    await notify(cy.user.id, fixture, ids.issueId);
    assert.deepEqual(await seen(cy, fixture, ids), { laneId: fixture.laneId, ...everything });
    return { ada, cy, fixture, other, links, ids };
  }

  for (const via of ['group', 'party'] as const) {
    it(`gives somebody invited to another side nothing of the side their ${via} had`, async () => {
      const { ada, cy, fixture, other, ids } = await setUp(via);
      await remove(ada, fixture.projectId, cy.user.id);
      assert.deepEqual(await linksOf(fixture.projectId, cy.user.id), { state: 'removed', partyId: null, groupIds: [], laneIds: [] });

      await accept(cy, await invite(ada, fixture.projectId, cy.user.email, other.scopeId));
      assert.deepEqual(await linksOf(fixture.projectId, cy.user.id), { state: 'active', partyId: null, groupIds: [], laneIds: [other.laneId] });
      assert.deepEqual(await seen(cy, fixture, ids), { laneId: other.laneId, ...nothing });
    });
  }

  it("does not give back a firm's drafts to somebody invited to the same side without the firm", async () => {
    const ada = await person('Ada Admin');
    const cy = await person('Cy Reviewer');
    const fixture = await createDocumentFixture(dbHandle.db, ada.user);
    await dbHandle.db.updateTable('scopes').set({ auto_release_on_create: false }).where('id', '=', fixture.scopeId).execute();
    const links = await firmAndGroup(fixture.projectId);
    await dbHandle.db.updateTable('project_members').set({ party_id: links.partyId }).where('user_id', '=', ada.user.id).execute();
    await dbHandle.db.updateTable('lanes').set({ party_visibility_mode: 'separated' }).where('id', '=', fixture.laneId).execute();
    await accept(cy, await invite(ada, fixture.projectId, cy.user.email));
    await giveLinks(fixture.projectId, cy.user.id, links);
    const ids = await raiseIssue(ada, fixture, links.partyId);
    const before = await seen(cy, fixture, ids);
    assert.equal(before.snapshotMarkup && before.snapshotIssue && before.workflowIssue, true, JSON.stringify(before));

    await remove(ada, fixture.projectId, cy.user.id);
    await accept(cy, await invite(ada, fixture.projectId, cy.user.email));
    assert.deepEqual(await seen(cy, fixture, ids), { laneId: fixture.laneId, ...nothing });
  });

  it('clears what somebody removed earlier still has when they accept an invitation', async () => {
    const { ada, cy, fixture, other, links, ids } = await setUp('group');
    // As removal used to leave it: the state changed, the firm and the group still there.
    await dbHandle.db.updateTable('project_members').set({ state: 'removed' }).where('user_id', '=', cy.user.id).execute();
    await dbHandle.db.insertInto('lane_members').values({ lane_id: fixture.laneId, subject_kind: 'user', subject_id: cy.user.id }).execute();
    assert.deepEqual((await linksOf(fixture.projectId, cy.user.id)).groupIds, [links.groupId]);

    await accept(cy, await invite(ada, fixture.projectId, cy.user.email, other.scopeId));
    assert.deepEqual(await linksOf(fixture.projectId, cy.user.id), { state: 'active', partyId: null, groupIds: [], laneIds: [other.laneId] });
    assert.deepEqual(await seen(cy, fixture, ids), { laneId: other.laneId, ...nothing });
  });

  it('leaves an active member who accepts another invitation on their side and in their groups', async () => {
    const { ada, cy, fixture, other, links, ids } = await setUp('group');
    const before = await linksOf(fixture.projectId, cy.user.id);
    const token = await invite(ada, fixture.projectId, cy.user.email, other.scopeId);
    const res = await call(cy, 'POST', `/api/invites/${token}/accept`, {});
    assert.equal(res.status, 409);
    assert.equal(res.json.error, 'already_member');
    assert.deepEqual(await linksOf(fixture.projectId, cy.user.id), before);
    assert.deepEqual(before.groupIds, [links.groupId]);
    assert.equal((await seen(cy, fixture, ids)).laneId, fixture.laneId);
  });

  it('touches nothing of the other projects the person is on', async () => {
    const { ada, cy, fixture, other } = await setUp('group');
    const elsewhere = await createDocumentFixture(dbHandle.db, ada.user, [{ userId: cy.user.id, role: 'reviewer' }]);
    const links = await firmAndGroup(elsewhere.projectId);
    await giveLinks(elsewhere.projectId, cy.user.id, links);
    const kept = { state: 'active', partyId: links.partyId, groupIds: [links.groupId], laneIds: [elsewhere.laneId] };

    await remove(ada, fixture.projectId, cy.user.id);
    assert.deepEqual(await linksOf(elsewhere.projectId, cy.user.id), kept);
    assert.deepEqual((await linksOf(fixture.projectId, cy.user.id)).groupIds, []);
    await accept(cy, await invite(ada, fixture.projectId, cy.user.email, other.scopeId));
    assert.deepEqual(await linksOf(elsewhere.projectId, cy.user.id), kept);
  });

  it('leaves no old links when somebody accepts while they are being removed', async () => {
    const { ada, cy, fixture, other } = await setUp('group');
    // A link without an address, which removing somebody does not withdraw.
    const token = await invite(ada, fixture.projectId, null, other.scopeId);
    const held = paused.pause(/update "project_members" set "state"/);
    const removal = removeProjectMember(paused.db, fixture.projectId, ada.user.id, cy.user.id);
    const holder = await held.reached;
    const accepted = acceptInvite(dbHandle.db, token, { signedInUser: cy.user, sessionTtlMs: 60_000 });
    assert.equal(await blockedOrDone(dbHandle.pool, holder, accepted), 'blocked');
    held.release();
    assert.ok((await removal).ok);
    assert.ok((await accepted).ok);
    assert.deepEqual(await linksOf(fixture.projectId, cy.user.id), { state: 'active', partyId: null, groupIds: [], laneIds: [other.laneId] });
  });

  it('gives somebody a seeded fixture brings back only what the fixture says', async () => {
    const { cy, fixture } = await setUp('group');
    await dbHandle.db.updateTable('project_members').set({ state: 'removed' }).where('user_id', '=', cy.user.id).execute();
    const project = await dbHandle.db.selectFrom('projects').select(['workspace_id', 'name']).where('id', '=', fixture.projectId).executeTakeFirstOrThrow();
    const store = new ReviewStore({ pool: dbHandle.pool, readerRole: READER_ROLE, cursorKey: deriveCursorKey('fictional-rejoin-secret') });
    await store.seedFixture({
      workspace: { id: project.workspace_id, name: 'Fictional Workspace' },
      project: { id: fixture.projectId, name: project.name, parties: [], groups: [], members: [{ userId: cy.user.id, partyId: null, groupIds: [], state: 'active' }], statuses: [], defaultClosing: { allowedClosers: [] }, grants: [] },
      process: { id: randomUUID(), name: 'Seeded review', kind: 'review', lanes: [], gates: [], defaultDraftVisibility: 'lane', autoReleaseOnCreate: false, numberingMode: 'on_create', tickClosesIssue: false, allowAmendmentWhileOpen: true, closing: { allowedClosers: [] } },
      documents: [],
      documentStreamId: randomUUID(),
      projectStreamId: randomUUID(),
    } as unknown as SeedProjectFixture);
    assert.deepEqual(await linksOf(fixture.projectId, cy.user.id), { state: 'active', partyId: null, groupIds: [], laneIds: [] });
  });
});
