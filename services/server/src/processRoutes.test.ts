import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { buildServer, type ServerInstance } from './app.ts';
import { createLocalUser, type UserProfile } from './auth.ts';
import { loadConfig, type ServerConfig } from './config.ts';
import { createDb, type DbHandle } from './db.ts';
import { runMigrations } from './migrate.ts';
import { ensureReaderRole } from './syncFeed.ts';
import { createDocumentFixture, type DocumentFixture } from './testSupport.ts';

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
    blobDir = await mkdtemp(join(tmpdir(), 'rc-process-blobs-'));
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
    const res = await call(ada, 'PUT', processPath(fixture), { settings: noOne });
    assert.equal(res.status, 400);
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
});
