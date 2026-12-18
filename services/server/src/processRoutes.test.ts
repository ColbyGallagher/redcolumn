import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { buildServer, type ServerInstance } from './app.ts';
import { createLocalUser, type UserProfile } from './auth.ts';
import { loadConfig, type ServerConfig } from './config.ts';
import { createDb, type DbHandle } from './db.ts';
import { runMigrations } from './migrate.ts';
import { ensureReaderRole } from './syncFeed.ts';
import { createDocumentFixture, type DocumentFixture } from './testSupport.ts';
import { makeTempDir } from '../../../scripts/lib/safe-node.mjs';

const DATABASE_URL = process.env.DATABASE_URL?.trim();
if (!DATABASE_URL && process.env.REQUIRE_POSTGRES_TESTS === '1') {
  throw new Error('REQUIRE_POSTGRES_TESTS=1 is set but DATABASE_URL is not configured');
}

const PASSWORD = 'fictional-pass-246810';

interface Person {
  user: UserProfile;
  cookie: string;
}

interface Side {
  id: string;
  name: string;
  members: { kind: string; id: string }[];
}

describe('the review process routes (Postgres 17)', { skip: !DATABASE_URL ? 'DATABASE_URL is not set' : false }, () => {
  let dbHandle: DbHandle;
  let blobDir: string;
  let config: ServerConfig;
  let server: ServerInstance;
  let baseUrl: string;

  before(async () => {
    dbHandle = createDb(DATABASE_URL!);
    await runMigrations(dbHandle.pool);
    await ensureReaderRole(dbHandle.pool);
    blobDir = makeTempDir('rc-process-blobs-');
  });

  after(async () => {
    await dbHandle.close();
    await rm(blobDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await dbHandle.pool.query(
      'TRUNCATE invites, scopes, project_members, projects, workspaces, events, placements, markups, op_results, streams, sessions, users, item_access, item_draft_access, item_versions CASCADE',
    );
    config = loadConfig({
      DATABASE_URL: DATABASE_URL!,
      HOST: '127.0.0.1',
      PORT: '0',
      LOG_LEVEL: 'silent',
      COOKIE_SECURE: 'false',
      AUTO_MIGRATE: 'false',
      BLOB_DIR: blobDir,
    });
    server = buildServer({ config, db: dbHandle.db, pool: dbHandle.pool });
    baseUrl = await server.app.listen({ host: config.host, port: 0 });
  });

  afterEach(async () => {
    await server.app.close();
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

  async function call(who: Person | null, method: string, path: string, body?: unknown): Promise<Response> {
    return fetch(`${baseUrl}${path}`, {
      method,
      headers: { ...(who ? { cookie: who.cookie } : {}), origin: baseUrl, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  const processPath = (f: Pick<DocumentFixture, 'projectId'>) => `/api/projects/${f.projectId}/process`;

  /** A project with an admin (Ada) and a reviewer (Rey) and a viewer (Vic), all on its one side. */
  async function setup() {
    const ada = await person('Ada Admin');
    const rey = await person('Rey Reviewer');
    const vic = await person('Vic Viewer');
    const outsider = await person('Cy Outsider');
    const fixture = await createDocumentFixture(dbHandle.db, ada.user, [
      { userId: rey.user.id, role: 'reviewer' },
      { userId: vic.user.id, role: 'viewer' },
    ]);
    return { ada, rey, vic, outsider, fixture };
  }

  /** The admin's own reading of the process, with the two sides split: Ada and Vic on one, Rey on the other. */
  async function splitTwoSides(ada: Person, rey: Person, fixture: DocumentFixture): Promise<{ status: number; body: any }> {
    const current = await (await call(ada, 'GET', processPath(fixture))).json();
    const preset = await call(ada, 'POST', `${processPath(fixture)}/validate`, { preset: 'two_sides' });
    assert.equal(preset.status, 200);
    const proposed = (await preset.json()) as { settings: { lanes: Side[] } };
    const settings = proposed.settings;
    const firm = settings.lanes.find((l) => l.name === 'Firm')!;
    const client = settings.lanes.find((l) => l.name === 'Client')!;
    firm.members = firm.members.filter((m) => m.id !== rey.user.id);
    client.members = [{ kind: 'user', id: rey.user.id }];
    const res = await call(ada, 'PUT', processPath(fixture), { settings, baseVersion: current.version });
    return { status: res.status, body: await res.json() };
  }

  it('answers 401 without a session, 404 to a stranger and 403 to a member who is not an admin', async () => {
    const { rey, outsider, fixture } = await setup();
    assert.equal((await call(null, 'GET', processPath(fixture))).status, 401);
    assert.equal((await call(null, 'PUT', processPath(fixture), { preset: 'one_side' })).status, 401);

    for (const [method, path, body] of [
      ['GET', processPath(fixture), undefined],
      ['PUT', processPath(fixture), { preset: 'one_side' }],
      ['POST', `${processPath(fixture)}/validate`, { preset: 'one_side' }],
      ['POST', `${processPath(fixture)}/view-as`, { perspective: { userId: rey.user.id } }],
    ] as const) {
      assert.equal((await call(outsider, method, path, body)).status, 404, `${method} ${path} for a stranger`);
    }

    assert.equal((await call(rey, 'PUT', processPath(fixture), { preset: 'one_side' })).status, 403);
    assert.equal((await call(rey, 'POST', `${processPath(fixture)}/validate`, { preset: 'one_side' })).status, 403);
    assert.equal((await call(rey, 'POST', `${processPath(fixture)}/view-as`, { perspective: { userId: rey.user.id } })).status, 403);
  });

  it('lets any member read the process, and tells an admin from a reviewer by canEdit', async () => {
    const { ada, rey, fixture } = await setup();
    const asAdmin = await (await call(ada, 'GET', processPath(fixture))).json();
    assert.equal(asAdmin.canEdit, true);
    assert.equal(asAdmin.preset, 'one_side');
    assert.equal(asAdmin.settings.lanes.length, 1);
    assert.equal(asAdmin.validation.ok, true);

    const res = await call(rey, 'GET', processPath(fixture));
    assert.equal(res.status, 200);
    const asReviewer = await res.json();
    assert.equal(asReviewer.canEdit, false);
    assert.equal(asReviewer.settings.lanes.length, 1);
  });

  it('stores a two-sided process, records it, and reads it back unchanged', async () => {
    const { ada, rey, fixture } = await setup();
    const saved = await splitTwoSides(ada, rey, fixture);
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(saved.body.preset, 'two_sides');
    assert.equal(saved.body.settings.lanes.length, 2);

    const again = await (await call(ada, 'GET', processPath(fixture))).json();
    assert.deepEqual(again.settings, saved.body.settings);
    assert.equal(again.version, saved.body.version);

    const events = await dbHandle.pool.query("SELECT op_type, payload_json FROM events WHERE stream_id = $1 AND op_type = 'process.updated'", [fixture.projectId]);
    assert.equal(events.rowCount, 1);
    assert.equal(events.rows[0].payload_json.sides, 2);
    assert.equal(events.rows[0].payload_json.preset, 'two_sides');

    // The sides are real rows, with the people on the sides they were put on.
    const members = await dbHandle.pool.query(
      'SELECT l.name, lm.subject_id FROM lanes l JOIN lane_members lm ON lm.lane_id = l.id WHERE l.scope_id = $1 ORDER BY l.name, lm.subject_id',
      [fixture.scopeId],
    );
    const byName = (name: string) => members.rows.filter((r) => r.name === name).map((r) => r.subject_id);
    assert.deepEqual(byName('Client'), [rey.user.id]);
    assert.equal(byName('Firm').includes(rey.user.id), false);
  });

  it('refuses settings that would strand work, and stores nothing', async () => {
    const { ada, rey, fixture } = await setup();
    const before = await (await call(ada, 'GET', processPath(fixture))).json();
    const noOne = JSON.parse(JSON.stringify(before.settings));
    noOne.lanes[0].members = [];
    const res = await call(ada, 'PUT', processPath(fixture), { settings: noOne, baseVersion: before.version });
    assert.equal(res.status, 400);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const body = await res.json();
    assert.equal(body.error, 'invalid_process');
    assert.ok(body.issues.some((i: { severity: string }) => i.severity === 'error'));

    const after = await (await call(ada, 'GET', processPath(fixture))).json();
    assert.equal(after.version, before.version);
    const events = await dbHandle.pool.query("SELECT 1 FROM events WHERE op_type = 'process.updated'");
    assert.equal(events.rowCount, 0);
  });

  it('refuses a save made from settings that have changed since they were read', async () => {
    const { ada, rey, fixture } = await setup();
    const read = await (await call(ada, 'GET', processPath(fixture))).json();
    const saved = await splitTwoSides(ada, rey, fixture);
    assert.equal(saved.status, 200);
    const stale = await call(ada, 'PUT', processPath(fixture), { preset: 'one_side', baseVersion: read.version });
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).error, 'stale_settings');
  });

  it('keeps a side that has work on it when a smaller preset would remove it', async () => {
    const { ada, rey, fixture } = await setup();
    const saved = await splitTwoSides(ada, rey, fixture);
    assert.equal(saved.status, 200);
    // One side keeps the first side and removes the others, so the work goes on the last one.
    const firm = (saved.body.settings.lanes as Side[]).find((l) => l.name === 'Firm')!;
    await dbHandle.pool.query(
      "INSERT INTO product_lists (id, project_id, lane_id, name, rev, record_json, created_by) VALUES ('list-1', $1, $2, 'Sample list', 1, '{}'::jsonb, $3)",
      [fixture.projectId, firm.id, rey.user.id],
    );
    const res = await call(ada, 'PUT', processPath(fixture), { preset: 'one_side', baseVersion: saved.body.version });
    assert.equal(res.status, 409);
    const body = await res.json();
    assert.equal(body.error, 'lane_in_use');
    assert.deepEqual(body.laneIds, [firm.id]);
    const after = await (await call(ada, 'GET', processPath(fixture))).json();
    assert.equal(after.settings.lanes.length, 2);
  });

  it('shows another side to a member by name only', async () => {
    const { ada, rey, fixture } = await setup();
    assert.equal((await splitTwoSides(ada, rey, fixture)).status, 200);
    const seen = await (await call(rey, 'GET', processPath(fixture))).json();
    assert.equal(seen.canEdit, false);
    const firm = (seen.settings.lanes as Side[]).find((l) => l.name === 'Firm')!;
    assert.deepEqual(firm.members, []);
    assert.equal(JSON.stringify(seen).includes(ada.user.id), false);
  });

  it('previews a side without leaking a draft, and refuses a side that is not there', async () => {
    const { ada, rey, fixture } = await setup();
    const saved = await splitTwoSides(ada, rey, fixture);
    assert.equal(saved.status, 200);
    const client = (saved.body.settings.lanes as Side[]).find((l) => l.name === 'Client')!;
    const res = await call(ada, 'POST', `${processPath(fixture)}/view-as`, { perspective: { laneId: client.id } });
    assert.equal(res.status, 200);
    const preview = await res.json();
    assert.deepEqual(preview.perspective.laneIds, [client.id]);
    assert.ok(preview.sample.length > 0);
    assert.ok(preview.sample.every((i: { id: string }) => i.id.startsWith('sample-')), 'only made-up items');
    assert.equal(
      preview.sample.some((i: { originLaneId: string; kind: string; visible: boolean }) => i.originLaneId !== client.id && i.kind === 'draft' && i.visible),
      false,
    );

    const missing = await call(ada, 'POST', `${processPath(fixture)}/view-as`, { perspective: { laneId: 'no-such-side' } });
    assert.equal(missing.status, 400);
    assert.equal((await call(ada, 'POST', `${processPath(fixture)}/view-as`, { perspective: {} })).status, 400);
  });

  it('checks settings without storing them', async () => {
    const { ada, fixture } = await setup();
    const before = await (await call(ada, 'GET', processPath(fixture))).json();
    const res = await call(ada, 'POST', `${processPath(fixture)}/validate`, { preset: 'three_sides' });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.preset, 'three_sides');
    assert.equal(typeof body.ok, 'boolean');
    assert.ok(Array.isArray(body.issues));
    const after = await (await call(ada, 'GET', processPath(fixture))).json();
    assert.equal(after.version, before.version);
    assert.equal((await call(ada, 'POST', `${processPath(fixture)}/validate`, {})).status, 400);
    assert.equal((await call(ada, 'POST', `${processPath(fixture)}/validate`, { preset: 'many_sides' })).status, 400);
  });

  it('requires baseVersion on settings saves and returns 409 when two saves race with the same baseVersion', async () => {
    const { ada, rey, fixture } = await setup();
    const saved = await splitTwoSides(ada, rey, fixture);
    assert.equal(saved.status, 200);

    // Omitting baseVersion on a settings save returns 400.
    const missingBase = await call(ada, 'PUT', processPath(fixture), { settings: saved.body.settings });
    assert.equal(missingBase.status, 400);
    assert.equal(missingBase.headers.get('cache-control'), 'no-store');

    // Two concurrent saves with the same baseVersion: one wins (200), the other gets 409 stale_settings.
    const settingsA = { ...saved.body.settings, tickClosesIssue: true };
    const settingsB = { ...saved.body.settings, allowAmendmentWhileOpen: false };
    const [resA, resB] = await Promise.all([
      call(ada, 'PUT', processPath(fixture), { settings: settingsA, baseVersion: saved.body.version }),
      call(ada, 'PUT', processPath(fixture), { settings: settingsB, baseVersion: saved.body.version }),
    ]);
    const statuses = [resA.status, resB.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 409]);
    const loser = resA.status === 409 ? await resA.json() : await resB.json();
    assert.equal(loser.error, 'stale_settings');
  });

  it('refuses lane removal via issues, item_access, releases, and concurrent in-flight inserts', async () => {
    const { ada, rey, fixture } = await setup();
    const saved = await splitTwoSides(ada, rey, fixture);
    assert.equal(saved.status, 200);
    const firm = (saved.body.settings.lanes as Side[]).find((l) => l.name === 'Firm')!;
    const client = (saved.body.settings.lanes as Side[]).find((l) => l.name === 'Client')!;
    const gate = saved.body.settings.gates.find((g: { fromLaneId: string }) => g.fromLaneId === client.id)!;

    // 1. In use via issues
    await dbHandle.pool.query(
      "INSERT INTO issues (id, project_id, scope_id, origin_lane_id, title, owner_user_id, rev, record_json) VALUES ('iss-1', $1, $2, $3, 'Issue 1', $4, 1, '{}'::jsonb)",
      [fixture.projectId, fixture.scopeId, firm.id, ada.user.id],
    );
    let res = await call(ada, 'PUT', processPath(fixture), { preset: 'one_side', baseVersion: saved.body.version });
    assert.equal(res.status, 409);
    assert.deepEqual(await res.json(), { error: 'lane_in_use', laneIds: [firm.id] });
    await dbHandle.pool.query("DELETE FROM issues WHERE id = 'iss-1'");

    // 2. In use via item_access
    await dbHandle.pool.query(
      "INSERT INTO item_access (item_kind, item_id, version_rev, lane_id, kind) VALUES ('issue', 'iss-acc-1', 1, $1, 'internal')",
      [firm.id],
    );
    res = await call(ada, 'PUT', processPath(fixture), { preset: 'one_side', baseVersion: saved.body.version });
    assert.equal(res.status, 409);
    assert.deepEqual(await res.json(), { error: 'lane_in_use', laneIds: [firm.id] });
    await dbHandle.pool.query("DELETE FROM item_access WHERE item_id = 'iss-acc-1'");

    // 3. In use via releases
    await dbHandle.pool.query(
      "INSERT INTO releases (id, project_id, scope_id, gate_id, from_lane_id, to_lane_id, item_kind, item_id, version_rev, released_by) VALUES ('rel-1', $1, $2, $3, $4, $5, 'issue', 'iss-rel-1', 1, $6)",
      [fixture.projectId, fixture.scopeId, gate.id, client.id, firm.id, rey.user.id],
    );
    res = await call(ada, 'PUT', processPath(fixture), { preset: 'one_side', baseVersion: saved.body.version });
    assert.equal(res.status, 409);
    assert.deepEqual(await res.json(), { error: 'lane_in_use', laneIds: [firm.id] });
    await dbHandle.pool.query("DELETE FROM releases WHERE id = 'rel-1'");

    // 4. Concurrent in-flight insert holding FOR KEY SHARE on the lane row:
    // saveProcess must wait on FOR UPDATE and see the committed row, returning 409 lane_in_use.
    const txClient = await dbHandle.pool.connect();
    try {
      await txClient.query('BEGIN');
      await txClient.query(
        "INSERT INTO issues (id, project_id, scope_id, origin_lane_id, title, owner_user_id, rev, record_json) VALUES ('iss-race', $1, $2, $3, 'Race issue', $4, 1, '{}'::jsonb)",
        [fixture.projectId, fixture.scopeId, firm.id, ada.user.id],
      );
      const savePromise = call(ada, 'PUT', processPath(fixture), { preset: 'one_side', baseVersion: saved.body.version });
      await new Promise((resolve) => setTimeout(resolve, 120));
      await txClient.query('COMMIT');
      const raceRes = await savePromise;
      assert.equal(raceRes.status, 409);
      assert.deepEqual(await raceRes.json(), { error: 'lane_in_use', laneIds: [firm.id] });
    } finally {
      await txClient.query('ROLLBACK').catch(() => {});
      txClient.release();
    }
  });

  it('refuses removing a gate that has release history with 409 gate_in_use', async () => {
    const { ada, rey, fixture } = await setup();
    const saved = await splitTwoSides(ada, rey, fixture);
    assert.equal(saved.status, 200);
    const client = (saved.body.settings.lanes as Side[]).find((l) => l.name === 'Client')!;
    const firm = (saved.body.settings.lanes as Side[]).find((l) => l.name === 'Firm')!;
    const clientToFirm = saved.body.settings.gates.find((g: { fromLaneId: string }) => g.fromLaneId === client.id)!;

    await dbHandle.pool.query(
      "INSERT INTO releases (id, project_id, scope_id, gate_id, from_lane_id, to_lane_id, item_kind, item_id, version_rev, released_by) VALUES ('rel-gate-1', $1, $2, $3, $4, $5, 'issue', 'iss-g-1', 1, $6)",
      [fixture.projectId, fixture.scopeId, clientToFirm.id, client.id, firm.id, rey.user.id],
    );

    // Replace the gate with a new id (which removes the old gate id)
    const nextSettings = structuredClone(saved.body.settings);
    nextSettings.gates = nextSettings.gates.map((g: { id: string }) => (g.id === clientToFirm.id ? { ...g, id: 'new-gate-id' } : g));
    const res = await call(ada, 'PUT', processPath(fixture), { settings: nextSettings, baseVersion: saved.body.version });
    assert.equal(res.status, 409);
    assert.deepEqual(await res.json(), { error: 'gate_in_use', gateIds: [clientToFirm.id] });
  });

  it('warns on validate when loosening party visibility or adding members on a lane with internal items', async () => {
    const { ada, rey, fixture } = await setup();
    await dbHandle.pool.query(
      "INSERT INTO parties (id, project_id, name, contract_role) VALUES ('p-lead', $1, 'Lead Firm', 'lead'), ('p-sub', $1, 'Sub Firm', 'sub')",
      [fixture.projectId],
    );
    await dbHandle.pool.query("UPDATE project_members SET party_id = 'p-lead' WHERE project_id = $1 AND user_id = $2", [fixture.projectId, ada.user.id]);
    await dbHandle.pool.query("UPDATE project_members SET party_id = 'p-sub' WHERE project_id = $1 AND user_id = $2", [fixture.projectId, rey.user.id]);

    const current = await (await call(ada, 'GET', processPath(fixture))).json();
    const laneId = current.settings.lanes[0].id as string;

    // First set separated party visibility on the lane.
    const separated = structuredClone(current.settings);
    separated.lanes[0].partyVisibility = { mode: 'separated', leadPartyId: 'p-lead' };
    const savedSep = await call(ada, 'PUT', processPath(fixture), { settings: separated, baseVersion: current.version });
    assert.equal(savedSep.status, 200);

    // Seed an existing internal item in that lane.
    await dbHandle.pool.query(
      "INSERT INTO item_access (item_kind, item_id, version_rev, lane_id, kind, owner_party_id) VALUES ('issue', 'iss-int-1', 1, $1, 'internal', 'p-sub')",
      [laneId],
    );

    // Loosen party visibility back to open -> validate emits widens_existing_shared_items warning.
    const opened = structuredClone(separated);
    delete opened.lanes[0].partyVisibility;
    const valRes = await call(ada, 'POST', `${processPath(fixture)}/validate`, { settings: opened });
    assert.equal(valRes.status, 200);
    const valBody = await valRes.json();
    assert.equal(valBody.ok, true);
    assert.ok(
      valBody.issues.some((i: { severity: string; code: string; targetId?: string }) => i.severity === 'warning' && i.code === 'widens_existing_shared_items' && i.targetId === laneId),
      JSON.stringify(valBody.issues),
    );
  });

  it('records rich audit diff fields in process.updated events including actorAddedSelfToLane', async () => {
    const { ada, rey, fixture } = await setup();
    const cal = await person('Cal FirmReviewer');
    await dbHandle.pool.query(
      "INSERT INTO project_members (project_id, user_id, role, state, updated_at) VALUES ($1, $2, 'reviewer', 'active', now())",
      [fixture.projectId, cal.user.id],
    );
    await dbHandle.pool.query(
      "INSERT INTO lane_members (lane_id, subject_kind, subject_id) VALUES ($1, 'user', $2)",
      [fixture.laneId, cal.user.id],
    );
    const saved = await splitTwoSides(ada, rey, fixture);
    assert.equal(saved.status, 200);
    const client = (saved.body.settings.lanes as Side[]).find((l) => l.name === 'Client')!;

    // Ada (currently only on Firm) moves herself to Client and changes Client's draft visibility.
    const nextSettings = structuredClone(saved.body.settings);
    const firm = (saved.body.settings.lanes as Side[]).find((l) => l.name === 'Firm')!;
    const firmLane = nextSettings.lanes.find((l: Side) => l.id === firm.id)!;
    firmLane.members = firmLane.members.filter((m: { id: string }) => m.id !== ada.user.id);
    const clientLane = nextSettings.lanes.find((l: Side) => l.id === client.id)!;
    clientLane.members.push({ kind: 'user', id: ada.user.id });
    clientLane.defaultDraftVisibility = 'lane';

    const res = await call(ada, 'PUT', processPath(fixture), { settings: nextSettings, baseVersion: saved.body.version });
    assert.equal(res.status, 200, JSON.stringify(await res.clone().json()));

    const events = await dbHandle.pool.query(
      "SELECT payload_json FROM events WHERE stream_id = $1 AND op_type = 'process.updated' ORDER BY seq DESC LIMIT 1",
      [fixture.projectId],
    );
    const payload = events.rows[0].payload_json;
    assert.equal(payload.actorAddedSelfToLane, true);
    assert.deepEqual(payload.draftVisibilityChanged, [client.id]);
    assert.deepEqual(payload.membersChanged, [
      { laneId: client.id, added: [{ kind: 'user', id: ada.user.id }], removed: [] },
      { laneId: firm.id, added: [], removed: [{ kind: 'user', id: ada.user.id }] },
    ]);
    assert.deepEqual(payload.gatesAdded, []);
    assert.deepEqual(payload.gatesRemoved, []);
  });

  it('enforces parent review on session scopes, blocks non-open sessions, and validates child sessions when narrowing a review', async () => {
    const { ada, rey, vic, fixture } = await setup();
    const saved = await splitTwoSides(ada, rey, fixture);
    assert.equal(saved.status, 200);
    const firm = (saved.body.settings.lanes as Side[]).find((l) => l.name === 'Firm')!;
    const parentGates = saved.body.settings.gates;

    // Make the project's primary scope a real review scope.
    await dbHandle.pool.query("UPDATE scopes SET kind = 'review', session_state = NULL WHERE id = $1", [fixture.scopeId]);

    // Create an open child session inside the review.
    await dbHandle.pool.query(
      "INSERT INTO scopes (id, project_id, kind, parent_review_id, name, default_draft_visibility, session_state, closing_json) VALUES ('sess-1', $1, 'session', $2, 'Session 1', 'private', 'open', $3::jsonb)",
      [fixture.projectId, fixture.scopeId, JSON.stringify(saved.body.settings.closing)],
    );
    await dbHandle.pool.query(
      "INSERT INTO lanes (id, project_id, scope_id, name, position) VALUES ('s-client', $1, 'sess-1', 'Client', 0), ('s-firm', $1, 'sess-1', 'Firm', 1)",
      [fixture.projectId],
    );
    await dbHandle.pool.query(
      "INSERT INTO lane_members (lane_id, subject_kind, subject_id) VALUES ('s-client', 'user', $1), ('s-firm', 'user', $2), ('s-firm', 'user', $3)",
      [rey.user.id, ada.user.id, vic.user.id],
    );
    await dbHandle.pool.query(
      "INSERT INTO gates (id, scope_id, from_lane_id, name, item_kinds, requires_check) VALUES ('sg-1', 'sess-1', 's-client', 'Client to Firm', ARRAY['comment', 'status'], false), ('sg-2', 'sess-1', 's-firm', 'Firm to Client', ARRAY['response', 'status'], false)",
    );
    await dbHandle.pool.query(
      "INSERT INTO gate_targets (gate_id, to_lane_id) VALUES ('sg-1', 's-firm'), ('sg-2', 's-client')",
    );

    // Reading the child session works and marks insideReview = true.
    const sessView = await (await call(ada, 'GET', `${processPath(fixture)}?scopeId=sess-1`)).json();
    assert.equal(sessView.insideReview, true);

    // Widening the child session (e.g. switching to 1-side auto-release when parent is 2-sided) is refused.
    const widenRes = await call(ada, 'PUT', processPath(fixture), {
      scopeId: 'sess-1',
      preset: 'one_side',
      baseVersion: sessView.version,
    });
    assert.equal(widenRes.status, 400);
    const widenBody = await widenRes.json();
    assert.equal(widenBody.error, 'invalid_process');
    assert.ok(widenBody.issues.some((i: { code: string }) => i.code === 'session_widens_drafts'));

    // Updating the parent review when a child session is wider than the candidate parent is refused.
    const narrowedParent = structuredClone(saved.body.settings);
    narrowedParent.gates = parentGates.map((g: { fromLaneId: string }) =>
      g.fromLaneId === firm.id ? { ...g, requiresCheck: true, checkers: [{ kind: 'user', id: ada.user.id }] } : g,
    );
    const narrowParentRes = await call(ada, 'PUT', processPath(fixture), {
      settings: narrowedParent,
      baseVersion: saved.body.version,
    });
    assert.equal(narrowParentRes.status, 400);
    const narrowParentBody = await narrowParentRes.json();
    assert.equal(narrowParentBody.error, 'invalid_process');
    assert.ok(narrowParentBody.issues.some((i: { code: string }) => i.code.startsWith('session_')));

    // Locking the session refuses any save with 409 session_not_open.
    await dbHandle.pool.query("UPDATE scopes SET session_state = 'locked' WHERE id = 'sess-1'");
    const lockedRes = await call(ada, 'PUT', processPath(fixture), {
      scopeId: 'sess-1',
      settings: sessView.settings,
      baseVersion: sessView.version,
    });
    assert.equal(lockedRes.status, 409);
    assert.equal((await lockedRes.json()).error, 'session_not_open');

    // A session pointing to a non-review parent (un-loadable parent review) fails with missing_parent_review.
    await dbHandle.pool.query("UPDATE scopes SET session_state = 'open', parent_review_id = 'sess-1' WHERE id = 'sess-1'");
    const orphanVal = await call(ada, 'POST', `${processPath(fixture)}/validate`, {
      scopeId: 'sess-1',
      settings: sessView.settings,
    });
    assert.equal(orphanVal.status, 200);
    const orphanBody = await orphanVal.json();
    assert.equal(orphanBody.ok, false);
    assert.ok(orphanBody.issues.some((i: { code: string }) => i.code === 'missing_parent_review'));

    const orphanSave = await call(ada, 'PUT', processPath(fixture), {
      scopeId: 'sess-1',
      settings: sessView.settings,
      baseVersion: sessView.version,
    });
    assert.equal(orphanSave.status, 400);
    assert.equal((await orphanSave.json()).error, 'invalid_process');
  });

  it('applies defaultDraftVisibility going forward without touching item_access, item_draft_access, or releases', async () => {
    const { ada, rey, fixture } = await setup();
    const saved = await splitTwoSides(ada, rey, fixture);
    assert.equal(saved.status, 200);
    const client = (saved.body.settings.lanes as Side[]).find((l) => l.name === 'Client')!;
    const firm = (saved.body.settings.lanes as Side[]).find((l) => l.name === 'Firm')!;
    const gate = saved.body.settings.gates.find((g: { fromLaneId: string }) => g.fromLaneId === client.id)!;

    await dbHandle.pool.query(
      "INSERT INTO item_access (item_kind, item_id, version_rev, lane_id, kind) VALUES ('issue', 'iss-gf-1', 1, $1, 'internal')",
      [client.id],
    );
    await dbHandle.pool.query(
      "INSERT INTO item_draft_access (item_kind, item_id, version_rev, subject_kind, subject_id) VALUES ('issue', 'iss-gf-2', 1, 'user', $1)",
      [rey.user.id],
    );
    await dbHandle.pool.query(
      "INSERT INTO releases (id, project_id, scope_id, gate_id, from_lane_id, to_lane_id, item_kind, item_id, version_rev, released_by) VALUES ('rel-gf-1', $1, $2, $3, $4, $5, 'issue', 'iss-gf-1', 1, $6)",
      [fixture.projectId, fixture.scopeId, gate.id, client.id, firm.id, rey.user.id],
    );

    const beforeAccess = (await dbHandle.pool.query('SELECT * FROM item_access ORDER BY item_id')).rows;
    const beforeDraftAccess = (await dbHandle.pool.query('SELECT * FROM item_draft_access ORDER BY item_id')).rows;
    const beforeReleases = (await dbHandle.pool.query('SELECT * FROM releases ORDER BY id')).rows;

    const nextSettings = structuredClone(saved.body.settings);
    nextSettings.defaultDraftVisibility = 'lane';
    const res = await call(ada, 'PUT', processPath(fixture), { settings: nextSettings, baseVersion: saved.body.version });
    assert.equal(res.status, 200);

    assert.deepEqual((await dbHandle.pool.query('SELECT * FROM item_access ORDER BY item_id')).rows, beforeAccess);
    assert.deepEqual((await dbHandle.pool.query('SELECT * FROM item_draft_access ORDER BY item_id')).rows, beforeDraftAccess);
    assert.deepEqual((await dbHandle.pool.query('SELECT * FROM releases ORDER BY id')).rows, beforeReleases);
  });

  it('never leaks a real private draft canary string or id through view-as', async () => {
    const { ada, rey, fixture } = await setup();
    const saved = await splitTwoSides(ada, rey, fixture);
    assert.equal(saved.status, 200);
    const client = (saved.body.settings.lanes as Side[]).find((l) => l.name === 'Client')!;
    const firm = (saved.body.settings.lanes as Side[]).find((l) => l.name === 'Firm')!;

    const canaryId = 'iss-canary-98765';
    const canarySecret = 'CANARY-SECRET-PRIVATE-DRAFT-42';
    await dbHandle.pool.query(
      "INSERT INTO issues (id, project_id, scope_id, origin_lane_id, title, owner_user_id, rev, record_json) VALUES ($1, $2, $3, $4, $5, $6, 1, $7::jsonb)",
      [canaryId, fixture.projectId, fixture.scopeId, client.id, canarySecret, rey.user.id, JSON.stringify({ note: canarySecret })],
    );
    await dbHandle.pool.query(
      "INSERT INTO item_draft_access (item_kind, item_id, version_rev, subject_kind, subject_id) VALUES ('issue', $1, 1, 'user', $2)",
      [canaryId, rey.user.id],
    );

    const res = await call(ada, 'POST', `${processPath(fixture)}/view-as`, { perspective: { laneId: firm.id } });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.equal(text.includes(canarySecret), false);
    assert.equal(text.includes(canaryId), false);
  });

  it('blocks cross-project IDOR for users, parties, lanes, and scopeIds', async () => {
    const { ada, fixture: proj1 } = await setup();
    const bob = await person('Bob OtherAdmin');
    const proj2 = await createDocumentFixture(dbHandle.db, bob.user);
    await dbHandle.pool.query(
      "INSERT INTO parties (id, project_id, name, contract_role) VALUES ('p-other', $1, 'Other Firm', 'lead')",
      [proj2.projectId],
    );

    // Admin of project 2 gets 404 on all endpoints of project 1.
    for (const [method, path, body] of [
      ['GET', processPath(proj1), undefined],
      ['PUT', processPath(proj1), { preset: 'one_side' }],
      ['POST', `${processPath(proj1)}/validate`, { preset: 'one_side' }],
      ['POST', `${processPath(proj1)}/view-as`, { perspective: { userId: ada.user.id } }],
    ] as const) {
      assert.equal((await call(bob, method, path, body)).status, 404, `${method} ${path} for other project admin`);
    }

    const p1 = await (await call(ada, 'GET', processPath(proj1))).json();
    const p2 = await (await call(bob, 'GET', processPath(proj2))).json();
    const p2LaneId = p2.settings.lanes[0].id as string;

    // Project 2 scopeId on project 1 returns 404.
    assert.equal((await call(ada, 'GET', `${processPath(proj1)}?scopeId=${proj2.scopeId}`)).status, 404);
    assert.equal((await call(ada, 'POST', `${processPath(proj1)}/validate`, { scopeId: proj2.scopeId, preset: 'one_side' })).status, 404);
    assert.equal((await call(ada, 'PUT', processPath(proj1), { scopeId: proj2.scopeId, preset: 'one_side' })).status, 404);
    assert.equal((await call(ada, 'POST', `${processPath(proj1)}/view-as`, { scopeId: proj2.scopeId, perspective: { userId: ada.user.id } })).status, 404);

    // Project 2 user, party, or lane in view-as returns 400.
    assert.equal((await call(ada, 'POST', `${processPath(proj1)}/view-as`, { perspective: { userId: bob.user.id } })).status, 400);
    assert.equal((await call(ada, 'POST', `${processPath(proj1)}/view-as`, { perspective: { partyId: 'p-other' } })).status, 400);
    assert.equal((await call(ada, 'POST', `${processPath(proj1)}/view-as`, { perspective: { laneId: p2LaneId } })).status, 400);

    // Project 2 user or party in validate / PUT returns invalid_process (400 on PUT, ok:false on validate).
    const crossUser = structuredClone(p1.settings);
    crossUser.lanes[0].members.push({ kind: 'user', id: bob.user.id });
    crossUser.lanes[0].members.push({ kind: 'party', id: 'p-other' });
    const valCross = await (await call(ada, 'POST', `${processPath(proj1)}/validate`, { settings: crossUser })).json();
    assert.equal(valCross.ok, false);
    assert.ok(valCross.issues.some((i: { code: string }) => i.code === 'unknown_member'));
    assert.ok(valCross.issues.some((i: { code: string }) => i.code === 'unknown_party'));
    assert.equal((await call(ada, 'PUT', processPath(proj1), { settings: crossUser, baseVersion: p1.version })).status, 400);
  });

  it('enforces authz for viewers, disabled users, archived projects, and security nits', async () => {
    const { ada, rey, vic, fixture } = await setup();
    const saved = await splitTwoSides(ada, rey, fixture);
    assert.equal(saved.status, 200);

    // Viewer can read redacted process, cannot mutate, and their version hashes redacted settings.
    const vicBefore = await (await call(vic, 'GET', processPath(fixture))).json();
    assert.equal(vicBefore.canEdit, false);
    assert.equal((await call(vic, 'PUT', processPath(fixture), { preset: 'one_side' })).status, 403);
    assert.equal((await call(vic, 'POST', `${processPath(fixture)}/validate`, { preset: 'one_side' })).status, 403);
    assert.equal((await call(vic, 'POST', `${processPath(fixture)}/view-as`, { perspective: { userId: vic.user.id } })).status, 403);

    // Repeated ?scopeId= returns 400.
    assert.equal((await call(ada, 'GET', `${processPath(fixture)}?scopeId=a&scopeId=b`)).status, 400);

    // view-as rejects invalid candidate settings with 400 instead of crashing.
    const invalidCandidate = structuredClone(saved.body.settings);
    invalidCandidate.lanes[0].members = [];
    const badViewAs = await call(ada, 'POST', `${processPath(fixture)}/view-as`, {
      settings: invalidCandidate,
      perspective: { laneId: invalidCandidate.lanes[0].id },
    });
    assert.equal(badViewAs.status, 400);

    // Non-admin version does not leak hidden changes to another lane's members.
    const reyBefore = await (await call(rey, 'GET', processPath(fixture))).json();
    const firmOnlyChange = structuredClone(saved.body.settings);
    const firmLane = firmOnlyChange.lanes.find((l: Side) => l.name === 'Firm')!;
    firmLane.members = firmLane.members.filter((m: { id: string }) => m.id !== vic.user.id);
    const saveFirm = await call(ada, 'PUT', processPath(fixture), { settings: firmOnlyChange, baseVersion: saved.body.version });
    assert.equal(saveFirm.status, 200);
    const reyAfter = await (await call(rey, 'GET', processPath(fixture))).json();
    assert.equal(reyAfter.version, reyBefore.version);

    // Disabled user is rejected (401/404).
    await dbHandle.pool.query('UPDATE users SET disabled_at = now() WHERE id = $1', [rey.user.id]);
    const disabledStatus = (await call(rey, 'GET', processPath(fixture))).status;
    assert.ok(disabledStatus === 401 || disabledStatus === 404, `expected 401 or 404, got ${disabledStatus}`);

    // Archived project returns 404 on all endpoints.
    await dbHandle.pool.query('UPDATE projects SET archived_at = now() WHERE id = $1', [fixture.projectId]);
    for (const [method, path, body] of [
      ['GET', processPath(fixture), undefined],
      ['PUT', processPath(fixture), { preset: 'one_side' }],
      ['POST', `${processPath(fixture)}/validate`, { preset: 'one_side' }],
      ['POST', `${processPath(fixture)}/view-as`, { perspective: { userId: ada.user.id } }],
    ] as const) {
      assert.equal((await call(ada, method, path, body)).status, 404, `${method} ${path} on archived project`);
    }
  });
});
