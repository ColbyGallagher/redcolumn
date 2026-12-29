// Somebody removed from a project is no longer a named checker of it, against a real PostgreSQL:
// what waited for them still waits, and whoever removes them is told which checks are affected.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { after, before, beforeEach, describe, it } from 'node:test';
import { PROTOCOL_VERSION, type Operation } from '@nb/ops';
import { buildServer, type ServerInstance } from './app.ts';
import { createLocalUser, type UserProfile } from './auth.ts';
import { loadConfig } from './config.ts';
import { createDb, type DbHandle } from './db.ts';
import { ensureReaderRole } from './syncFeed.ts';
import { runMigrations } from './migrate.ts';
import { createProjectInvite } from './projects.ts';
import { createDocumentFixture, type DocumentFixture } from './testSupport.ts';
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

/** A session with a Design side, whose comments are checked before they go to the Client side. */
interface Checked {
  ada: Person;
  dee: Person;
  cy: Person;
  eve: Person;
  fixture: DocumentFixture;
  design: string;
  gate: string;
}

describe('named checkers who leave a project (Postgres 17)', { skip: !DATABASE_URL ? 'DATABASE_URL is not set' : false }, () => {
  let dbHandle: DbHandle;
  let blobDir: string;
  let server: ServerInstance;
  let baseUrl: string;

  before(async () => {
    dbHandle = createDb(DATABASE_URL!);
    await runMigrations(dbHandle.pool);
    await ensureReaderRole(dbHandle.pool);
    blobDir = makeTempDir('rc-checkers-blobs-');
    const config = loadConfig({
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
    await dbHandle?.close();
    await rm(blobDir, { recursive: true, force: true });
  });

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

  async function ok(who: Person, method: string, path: string, body?: unknown): Promise<Record<string, any>> {
    const res = await call(who, method, path, body);
    assert.equal(res.status, 200, `${method} ${path}: ${JSON.stringify(res.json)}`);
    return res.json;
  }

  /** A second session with one side, which an invitation can name. */
  async function oneSidedSession(fixture: DocumentFixture): Promise<string> {
    const { db } = dbHandle;
    const scopeId = randomUUID();
    const first = await db.selectFrom('scopes').selectAll().where('id', '=', fixture.scopeId).executeTakeFirstOrThrow();
    await db
      .insertInto('scopes')
      .values({ ...first, id: scopeId, name: 'Services review', closing_json: JSON.stringify(first.closing_json), created_at: new Date(first.created_at.getTime() + 1000) })
      .execute();
    await db
      .insertInto('lanes')
      .values({ id: randomUUID(), project_id: fixture.projectId, scope_id: scopeId, name: 'Services', position: 0, default_draft_visibility: 'lane', party_visibility_mode: 'open', lead_party_id: null })
      .execute();
    return scopeId;
  }

  async function invite(admin: Person, projectId: string, who: Person, scopeId: string) {
    const created = await createProjectInvite(dbHandle.db, projectId, admin.user.id, { email: who.user.email, scopeId });
    assert.ok(created.ok);
    await ok(who, 'POST', `/api/invites/${created.token}/accept`, {});
  }

  /** Changes the saved process of the fixture's session, as the settings panel does. */
  async function saveSettings(admin: Person, fixture: DocumentFixture, change: (settings: any) => void) {
    const path = `/api/projects/${fixture.projectId}/process`;
    const view = await ok(admin, 'GET', `${path}?scopeId=${fixture.scopeId}`);
    change(view.settings);
    await ok(admin, 'PUT', path, { scopeId: fixture.scopeId, settings: view.settings, baseVersion: view.version });
  }

  /** Ada is on the Client side only, so the named checkers are all who can check on the Design side. */
  async function checked(checkerNames: readonly ('cy' | 'eve')[] = ['cy', 'eve']): Promise<Checked> {
    const [ada, dee, cy, eve] = [await person('Ada Admin'), await person('Dee Author'), await person('Cy Checker'), await person('Eve Checker')];
    const fixture = await createDocumentFixture(
      dbHandle.db,
      ada.user,
      [dee, cy, eve].map((p) => ({ userId: p.user.id, role: 'reviewer' as const })),
    );
    const { db } = dbHandle;
    const [design, gate] = [randomUUID(), randomUUID()];
    await db.updateTable('scopes').set({ auto_release_on_create: false }).where('id', '=', fixture.scopeId).execute();
    await db.updateTable('lanes').set({ name: 'Client', position: 1 }).where('id', '=', fixture.laneId).execute();
    await db
      .insertInto('lanes')
      .values({ id: design, project_id: fixture.projectId, scope_id: fixture.scopeId, name: 'Design', position: 0, default_draft_visibility: 'private', party_visibility_mode: 'open', lead_party_id: null })
      .execute();
    await db.updateTable('lane_members').set({ lane_id: design }).where('subject_id', 'in', [dee, cy, eve].map((p) => p.user.id)).execute();
    await db.insertInto('gates').values({ id: gate, scope_id: fixture.scopeId, from_lane_id: design, name: 'Design to Client', item_kinds: ['comment', 'response'], requires_check: true, checker_can_approve: false, checker_can_add_notes: false, checker_can_return: false, checker_can_edit_wording: false, checker_can_delete: false, originator_sees_edits: true, originator_may_override_return: false, originator_may_override_edit: false, originator_may_override_delete: false }).execute();
    await db.insertInto('gate_targets').values({ gate_id: gate, to_lane_id: fixture.laneId }).execute();
    // A process has to give the other side a way back to be saved.
    const back = randomUUID();
    const first = await db.selectFrom('gates').selectAll().where('id', '=', gate).executeTakeFirstOrThrow();
    await db.insertInto('gates').values({ ...first, id: back, from_lane_id: fixture.laneId, name: 'Client to Design', requires_check: false }).execute();
    await db.insertInto('gate_targets').values({ gate_id: back, to_lane_id: design }).execute();
    await db.insertInto('gate_checkers').values(checkerNames.map((n) => ({ gate_id: gate, subject_kind: 'user' as const, subject_id: (n === 'cy' ? cy : eve).user.id }))).execute();
    return { ada, dee, cy, eve, fixture, design, gate };
  }

  /** An issue of `who`'s own, on a markup of theirs. */
  async function raise(who: Person, fixture: DocumentFixture): Promise<string> {
    const [markupId, issueId] = [randomUUID(), randomUUID()];
    const op = (type: string, entityId: string, payload: unknown) =>
      ({ opId: randomUUID(), schemaVersion: PROTOCOL_VERSION, streamId: type.startsWith('markup.') ? fixture.documentId : fixture.projectId, type, entityId, payload }) as Operation;
    for (const next of [
      op('markup.create', markupId, { scopeId: fixture.scopeId, type: 'rect', content: { style: { stroke: '#000000', fill: null, width: 1, opacity: 1 } } }),
      op('issue.create', issueId, { scopeId: fixture.scopeId, title: 'Splice length', status: 'open', markupIds: [markupId] }),
    ]) {
      const ack = await server.pipeline.submitOperation(next, { userId: who.user.id, partyId: null, groupId: null }, undefined, { clientWrite: true });
      assert.ok(ack.ok, `${next.type}: ${JSON.stringify(!ack.ok && ack.rejection)}`);
    }
    return issueId;
  }

  async function submit(who: Person, fixture: DocumentFixture, issueId: string) {
    const res = await ok(who, 'POST', `/api/projects/${fixture.projectId}/checking/submit`, { scopeId: fixture.scopeId, items: [{ kind: 'issue', id: issueId }] });
    assert.equal(res.results[0].ok, true, JSON.stringify(res));
  }

  async function approve(who: Person, fixture: DocumentFixture, issueId: string): Promise<boolean> {
    const res = await call(who, 'POST', `/api/projects/${fixture.projectId}/checking/approve`, { scopeId: fixture.scopeId, items: [{ kind: 'issue', id: issueId }] });
    return res.status === 200 && res.json.results[0].ok === true;
  }

  async function checkingState(issueId: string): Promise<string> {
    const row = await dbHandle.db.selectFrom('issues').select('checking_state').where('id', '=', issueId).executeTakeFirstOrThrow();
    return row.checking_state;
  }

  async function shownTo(who: Person, fixture: DocumentFixture, issueId: string): Promise<boolean> {
    const res = await call(who, 'GET', `/api/projects/${fixture.projectId}/workflow/items?scopeId=${fixture.scopeId}`);
    return JSON.stringify(res.json.items ?? []).includes(issueId);
  }

  async function namedOn(gateId: string): Promise<string[]> {
    const rows = await dbHandle.db.selectFrom('gate_checkers').select('subject_id').where('gate_id', '=', gateId).execute();
    return rows.map((r) => r.subject_id).sort();
  }

  async function draftsOpenTo(userId: string, issueId: string): Promise<boolean> {
    const rows = await dbHandle.db.selectFrom('item_draft_access').select('item_id').where('subject_id', '=', userId).where('item_id', '=', issueId).execute();
    return rows.length > 0;
  }

  const removeMember = (c: Checked) => ok(c.ada, 'DELETE', `/api/projects/${c.fixture.projectId}/members/${c.cy.user.id}`);

  /** Invites Cy back and puts them on the side they were on. */
  async function bringBack(c: Checked) {
    await invite(c.ada, c.fixture.projectId, c.cy, await oneSidedSession(c.fixture));
    await saveSettings(c.ada, c.fixture, (s) => s.lanes.find((l: any) => l.id === c.design).members.push({ kind: 'user', id: c.cy.user.id }));
  }

  it('takes a removed checker off the step, and leaves them unable to approve when they are back', async () => {
    const c = await checked();
    const own = await raise(c.cy, c.fixture);
    const waiting = await raise(c.dee, c.fixture);
    await submit(c.dee, c.fixture, waiting);
    assert.equal(await shownTo(c.cy, c.fixture, waiting), true);

    await removeMember(c);
    assert.deepEqual(await namedOn(c.gate), [c.eve.user.id]);
    assert.equal(await checkingState(waiting), 'submitted');
    await bringBack(c);
    assert.equal(await approve(c.cy, c.fixture, waiting), false);
    assert.equal(await shownTo(c.cy, c.fixture, waiting), false);
    assert.equal(await checkingState(waiting), 'submitted');
    // Their own draft is still theirs, and the other checker goes on as before.
    assert.equal(await draftsOpenTo(c.cy.user.id, own), true);
    assert.equal(await shownTo(c.cy, c.fixture, own), true);
    assert.equal(await approve(c.eve, c.fixture, waiting), true);
  });

  it('takes somebody removed earlier off the step when they accept an invitation', async () => {
    const c = await checked();
    const waiting = await raise(c.dee, c.fixture);
    await submit(c.dee, c.fixture, waiting);
    // As removal used to leave it: the state changed, the step and the draft access still there.
    await dbHandle.db.updateTable('project_members').set({ state: 'removed' }).where('user_id', '=', c.cy.user.id).execute();
    await dbHandle.db.deleteFrom('lane_members').where('subject_id', '=', c.cy.user.id).execute();
    assert.equal(await draftsOpenTo(c.cy.user.id, waiting), true);

    await bringBack(c);
    assert.deepEqual(await namedOn(c.gate), [c.eve.user.id]);
    assert.equal(await draftsOpenTo(c.cy.user.id, waiting), false);
    assert.equal(await approve(c.cy, c.fixture, waiting), false);
    assert.equal(await approve(c.eve, c.fixture, waiting), true);
  });

  it('holds what was waiting for the only checker until another is named', async () => {
    const c = await checked(['cy']);
    const waiting = await raise(c.dee, c.fixture);
    await submit(c.dee, c.fixture, waiting);
    await removeMember(c);

    assert.deepEqual(await namedOn(c.gate), []);
    assert.equal(await checkingState(waiting), 'submitted');
    assert.equal(await approve(c.eve, c.fixture, waiting), false);
    assert.equal(await approve(c.dee, c.fixture, waiting), false);
    const release = await call(c.dee, 'POST', `/api/projects/${c.fixture.projectId}/releases/preview`, { scopeId: c.fixture.scopeId, gateId: c.gate, items: [{ kind: 'issue', id: waiting }] });
    assert.equal(release.status, 200, JSON.stringify(release.json));
    assert.equal(release.json.summary.releasableCount, 0);
    const view = await ok(c.ada, 'GET', `/api/projects/${c.fixture.projectId}/process?scopeId=${c.fixture.scopeId}`);
    assert.ok(view.validation.issues.some((i: any) => i.code === 'no_checker_for_gate' && i.targetId === c.gate));

    await saveSettings(c.ada, c.fixture, (s) => (s.gates.find((g: any) => g.id === c.gate).checkers = [{ kind: 'user', id: c.eve.user.id }]));
    assert.equal(await approve(c.eve, c.fixture, waiting), true);
    assert.equal(await checkingState(waiting), 'approved');
  });

  it('warns which steps name the person and which would have no checker', async () => {
    const c = await checked();
    const preview = (who: Person) => ok(c.ada, 'POST', `/api/projects/${c.fixture.projectId}/members/${who.user.id}/access-preview`, { action: 'remove' });
    const step = { scopeId: c.fixture.scopeId, scopeName: 'General review', gateId: c.gate, name: 'Design to Client' };

    let warned = await preview(c.cy);
    assert.deepEqual([warned.checkerSteps, warned.stepsLeftUnchecked], [[step], []]);
    warned = await preview(c.dee);
    assert.deepEqual([warned.checkerSteps, warned.stepsLeftUnchecked], [[], []]);

    await dbHandle.db.deleteFrom('gate_checkers').where('subject_id', '=', c.eve.user.id).execute();
    warned = await preview(c.cy);
    assert.deepEqual([warned.checkerSteps, warned.stepsLeftUnchecked], [[step], [step]]);

    // Looking changes nothing.
    assert.deepEqual(await namedOn(c.gate), [c.cy.user.id]);

    // An admin on the side may check without being named, so the step would not be left with nobody.
    await dbHandle.db.insertInto('lane_members').values({ lane_id: c.design, subject_kind: 'user', subject_id: c.ada.user.id }).execute();
    warned = await preview(c.cy);
    assert.deepEqual([warned.checkerSteps, warned.stepsLeftUnchecked], [[step], []]);
  });

  it('takes them off the copy of the process and its items that a project keeps in its settings', async () => {
    const c = await checked();
    const { db } = dbHandle;
    const closed = await oneSidedSession(c.fixture);
    await db.updateTable('scopes').set({ session_state: 'closed' }).where('id', '=', closed).execute();
    const [cy, dee, eve] = [c.cy, c.dee, c.eve].map((p) => ({ kind: 'user', id: p.user.id }));
    const item = (owner: { id: string }) => ({ owner: { userId: owner.id }, assignedCheckers: [cy, eve], history: [{ by: cy!.id }] });
    const entry = { processConfig: { gates: [{ id: c.gate, checkers: [cy, eve] }] }, state: { meta: { 'issue:waiting': item(dee!), 'issue:own': item(cy!) } } };
    await db
      .updateTable('projects')
      .set({ settings_json: JSON.stringify({ scopes: { [c.fixture.scopeId]: entry, [closed]: entry } }) })
      .where('id', '=', c.fixture.projectId)
      .execute();

    await removeMember(c);

    const row = await db.selectFrom('projects').select('settings_json').where('id', '=', c.fixture.projectId).executeTakeFirstOrThrow();
    const scopes = (row.settings_json as { scopes: Record<string, typeof entry> }).scopes;
    const open = scopes[c.fixture.scopeId]!;
    assert.deepEqual(open.processConfig.gates[0]!.checkers, [eve]);
    assert.deepEqual(open.state.meta['issue:waiting'], { ...item(dee!), assignedCheckers: [eve] });
    assert.deepEqual(open.state.meta['issue:own'], item(cy!));
    assert.deepEqual(scopes[closed], entry);
  });

  it('does not name them again when they are made admin of a project that has none', async () => {
    const c = await checked();
    const { db } = dbHandle;
    const waiting = await raise(c.dee, c.fixture);
    await submit(c.dee, c.fixture, waiting);
    // Removed as removal used to leave it, and the project since left with no admin.
    await db.updateTable('project_members').set({ state: 'removed' }).where('user_id', '=', c.cy.user.id).execute();
    await db.updateTable('project_members').set({ role: 'reviewer' }).where('user_id', '=', c.ada.user.id).execute();
    await db.deleteFrom('lane_members').where('subject_id', '=', c.cy.user.id).execute();
    await db.updateTable('users').set({ role: 'admin', is_admin: true }).where('id', '=', c.ada.user.id).execute();

    await ok(c.ada, 'POST', `/api/projects/${c.fixture.projectId}/assign-admin`, { userId: c.cy.user.id });
    assert.deepEqual(await namedOn(c.gate), [c.eve.user.id]);
    assert.equal(await draftsOpenTo(c.cy.user.id, waiting), false);
    await saveSettings(c.cy, c.fixture, (s) => s.lanes.find((l: any) => l.id === c.design).members.push({ kind: 'user', id: c.cy.user.id }));
    assert.deepEqual(await namedOn(c.gate), [c.eve.user.id]);
  });

  it('records the steps in the audit entry, and leaves closed sessions and other projects as they are', async () => {
    const c = await checked();
    const { db } = dbHandle;
    const elsewhere = await createDocumentFixture(db, c.ada.user, [{ userId: c.cy.user.id, role: 'reviewer' }]);
    const closed = await oneSidedSession(c.fixture);
    const lane = await db.selectFrom('lanes').select('id').where('scope_id', '=', closed).executeTakeFirstOrThrow();
    await db.updateTable('scopes').set({ session_state: 'closed' }).where('id', '=', closed).execute();
    /** A step of one side and a restricted document set, both naming Cy. */
    const nameCy = async (projectId: string, scopeId: string, laneId: string) => {
      const [gate, set] = [randomUUID(), randomUUID()];
      await db.insertInto('gates').values({ id: gate, scope_id: scopeId, from_lane_id: laneId, name: 'Kept', item_kinds: ['comment'], requires_check: true, checker_can_approve: false, checker_can_add_notes: false, checker_can_return: false, checker_can_edit_wording: false, checker_can_delete: false, originator_sees_edits: true, originator_may_override_return: false, originator_may_override_edit: false, originator_may_override_delete: false }).execute();
      await db.insertInto('gate_checkers').values({ gate_id: gate, subject_kind: 'user', subject_id: c.cy.user.id }).execute();
      await db.insertInto('document_sets').values({ id: set, project_id: projectId, name: 'Restricted', members_restricted: true }).execute();
      await db.insertInto('document_set_members').values({ document_set_id: set, subject_kind: 'user', subject_id: c.cy.user.id }).execute();
      return { gate, set };
    };
    const history = await nameCy(c.fixture.projectId, closed, lane.id);
    const other = await nameCy(elsewhere.projectId, elsewhere.scopeId, elsewhere.laneId);
    const inSet = async (set: string) => (await db.selectFrom('document_set_members').select('subject_id').where('document_set_id', '=', set).execute()).length;

    await removeMember(c);

    assert.deepEqual(await namedOn(history.gate), [c.cy.user.id]);
    assert.deepEqual(await namedOn(other.gate), [c.cy.user.id]);
    assert.equal(await inSet(history.set), 0);
    assert.equal(await inSet(other.set), 1);
    const audit = await db.selectFrom('events').select('payload_json').where('stream_id', '=', c.fixture.projectId).where('op_type', '=', 'access.changed').orderBy('seq', 'desc').executeTakeFirstOrThrow();
    assert.deepEqual((audit.payload_json as { removedCheckerGateIds: string[] }).removedCheckerGateIds, [c.gate]);
  });
});
