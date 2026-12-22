import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { PROTOCOL_VERSION, type Operation } from '@nb/ops';
import { buildServer, type ServerInstance } from './app.ts';
import { createLocalUser, createSession } from './auth.ts';
import { loadConfig } from './config.ts';
import { createDb, createPool, type DbHandle } from './db.ts';
import { issueTempLabel } from './issueRows.ts';
import { createLogger } from './logger.ts';
import { runMigrations } from './migrate.ts';
import type { HistoryEntry } from './history.ts';
import type { ProjectRegisterData } from './register.ts';
import {
  runReleaseBatchJob,
  type ReleaseBatchItemResult,
  type ReleaseBatchView,
  type ReleasePreviewResult,
  type WorkflowOverview,
} from './releaseStore.ts';
import { ensureReaderRole } from './syncFeed.ts';
import { createDocumentFixture, type DocumentFixture } from './testSupport.ts';

const DATABASE_URL = process.env.DATABASE_URL?.trim();
if (!DATABASE_URL && process.env.REQUIRE_POSTGRES_TESTS === '1') {
  throw new Error('REQUIRE_POSTGRES_TESTS=1 is set but DATABASE_URL is not configured');
}

describe('issue temporary labels', () => {
  it('works out the label from the id alone, so it is the same each time and takes no number', () => {
    const id = '3f9a1c2e-0000-4000-8000-000000000000';
    assert.equal(issueTempLabel(id), 'Draft-3F9A');
    assert.equal(issueTempLabel(id), issueTempLabel(id));
    assert.notEqual(issueTempLabel(id), issueTempLabel('b2c4d6e8-0000-4000-8000-000000000000'));
  });
});

interface Fixture {
  projectId: string;
  scopeId: string;
  laneA: string;
  laneB: string;
  laneC: string;
  gateAB: string;
  gateBC: string;
}

describe('numbering when an issue first crosses a wall (Postgres 17)', { skip: !DATABASE_URL ? 'DATABASE_URL is not set' : false }, () => {
  const dbName = `rc_w24_${randomBytes(4).toString('hex')}`;
  let adminPool: ReturnType<typeof createPool>;
  let handle: DbHandle;
  let server: ServerInstance;
  let baseUrl: string;
  let origin: string;

  let workspaceId: string;
  let authorId: string;
  let checkerId: string;
  let contractorId: string;
  let subId: string;
  let authorCookie: string;
  let checkerCookie: string;
  let contractorCookie: string;
  let subCookie: string;
  let cookieName: string;
  let sessionTtlMs: number;

  async function api(cookie: string, method: string, path: string, body?: unknown) {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        cookie,
        origin,
        accept: 'application/json',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const json = (await res.json()) as Record<string, unknown>;
    return { status: res.status, json };
  }

  /** A fresh three-sided project, so each test numbers from 1. A (authors) -> B -> C. */
  async function makeProject(): Promise<Fixture> {
    const f: Fixture = {
      projectId: randomUUID(),
      scopeId: randomUUID(),
      laneA: randomUUID(),
      laneB: randomUUID(),
      laneC: randomUUID(),
      gateAB: randomUUID(),
      gateBC: randomUUID(),
    };
    const q = (text: string, values: unknown[]) => handle.pool.query(text, values);
    await q(`INSERT INTO projects (id, workspace_id, name) VALUES ($1, $2, 'Quay Review')`, [f.projectId, workspaceId]);
    await q(
      `INSERT INTO project_members (project_id, user_id, role, state) VALUES
         ($1, $2, 'reviewer', 'active'), ($1, $3, 'project_admin', 'active'),
         ($1, $4, 'reviewer', 'active'), ($1, $5, 'reviewer', 'active')`,
      [f.projectId, authorId, checkerId, contractorId, subId],
    );
    await q(
      `INSERT INTO scopes (id, project_id, kind, name, default_draft_visibility, auto_release_on_create, numbering_mode)
       VALUES ($1, $2, 'review', 'Main Review', 'private', FALSE, 'on_first_crossing')`,
      [f.scopeId, f.projectId],
    );
    await q(
      `INSERT INTO lanes (id, project_id, scope_id, name, position) VALUES
         ($1, $4, $5, 'Review Team', 0), ($2, $4, $5, 'Contractor', 1), ($3, $4, $5, 'Subcontractor', 2)`,
      [f.laneA, f.laneB, f.laneC, f.projectId, f.scopeId],
    );
    await q(
      `INSERT INTO lane_members (lane_id, subject_kind, subject_id) VALUES
         ($1, 'user', $4), ($1, 'user', $5), ($2, 'user', $6), ($3, 'user', $7)`,
      [f.laneA, f.laneB, f.laneC, authorId, checkerId, contractorId, subId],
    );
    await q(
      `INSERT INTO gates (id, scope_id, from_lane_id, name, item_kinds, requires_check) VALUES
         ($1, $3, $4, 'Issue to Contractor', ARRAY['comment', 'response', 'status']::text[], TRUE),
         ($2, $3, $5, 'Forward to Subcontractor', ARRAY['comment', 'response', 'status']::text[], FALSE)`,
      [f.gateAB, f.gateBC, f.scopeId, f.laneA, f.laneB],
    );
    await q(`INSERT INTO gate_targets (gate_id, to_lane_id) VALUES ($1, $2), ($3, $4)`, [f.gateAB, f.laneB, f.gateBC, f.laneC]);
    await q(`INSERT INTO gate_checkers (gate_id, subject_kind, subject_id) VALUES ($1, 'user', $2)`, [f.gateAB, checkerId]);
    return f;
  }

  /** An unnumbered draft in side A, as the server leaves one made in a multi-sided scope. */
  async function seedDraft(f: Fixture, opts: { id: string; title: string; createdAt: Date }): Promise<void> {
    const record = {
      id: opts.id,
      scopeId: f.scopeId,
      number: null,
      title: opts.title,
      markupIds: [],
      checked: false,
      owner: { userId: authorId, partyId: null, groupId: null },
      raisedBy: { userId: authorId, partyId: null, groupId: null },
      createdAt: opts.createdAt.getTime(),
      modifiedAt: opts.createdAt.getTime(),
      rev: 1,
      deleted: false,
      versions: {},
    };
    await handle.pool.query(
      `INSERT INTO issues (id, project_id, scope_id, origin_lane_id, title, owner_user_id, rev,
                           draft_visibility, checking_state, record_json, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, 1, 'private', 'draft', $7::jsonb, $8)`,
      [opts.id, f.projectId, f.scopeId, f.laneA, opts.title, authorId, JSON.stringify(record), opts.createdAt],
    );
    await handle.pool.query(
      `INSERT INTO item_versions (item_kind, item_id, version_rev, project_id, scope_id, origin_lane_id, author_user_id, record_json)
       VALUES ('issue', $1, 1, $2, $3, $4, $5, $6::jsonb)`,
      [opts.id, f.projectId, f.scopeId, f.laneA, authorId, JSON.stringify(record)],
    );
    await handle.pool.query(
      `INSERT INTO item_draft_access (item_kind, item_id, version_rev, subject_kind, subject_id)
       VALUES ('issue', $1, 1, 'user', $2)`,
      [opts.id, authorId],
    );
  }

  async function approve(f: Fixture, ids: readonly string[]): Promise<void> {
    const items = ids.map((id) => ({ kind: 'issue', id }));
    const submitted = await api(authorCookie, 'POST', `/api/projects/${f.projectId}/checking/submit`, { items });
    assert.equal(submitted.status, 200);
    const approved = await api(checkerCookie, 'POST', `/api/projects/${f.projectId}/checking/approve`, { items });
    assert.equal(approved.status, 200);
  }

  async function releaseBatch(
    f: Fixture,
    cookie: string,
    gateId: string,
    laneId: string,
    ids: readonly string[],
  ): Promise<ReleaseBatchView> {
    const batchId = `batch_${randomUUID().replace(/-/g, '')}`;
    const started = await api(cookie, 'POST', `/api/projects/${f.projectId}/releases`, {
      batchId,
      gateId,
      targetLaneIds: [laneId],
      items: ids.map((id) => ({ kind: 'issue', id })),
    });
    assert.equal(started.status, 202);
    await server.jobRunner.drain();
    const done = await api(cookie, 'GET', `/api/projects/${f.projectId}/releases/batches/${batchId}`);
    assert.equal(done.status, 200);
    return done.json as unknown as ReleaseBatchView;
  }

  async function numbersOf(ids: readonly string[]): Promise<(number | null)[]> {
    const res = await handle.pool.query<{ id: string; number: number | null }>(
      `SELECT id, number FROM issues WHERE id = ANY($1::text[])`,
      [ids],
    );
    const byId = new Map(res.rows.map((r) => [r.id, r.number]));
    return ids.map((id) => byId.get(id) ?? null);
  }

  /** Makes an issue the way a client does: a markup placed on a page, then an issue raised for it. */
  async function raiseIssue(cookie: string, fixture: DocumentFixture, id: string, title: string): Promise<{ markupId: string }> {
    const markupId = randomUUID();
    const batchId = randomUUID();
    const docOps: Operation[] = [
      {
        opId: randomUUID(),
        schemaVersion: PROTOCOL_VERSION,
        streamId: fixture.documentId,
        type: 'markup.create',
        entityId: markupId,
        batchId,
        batchSize: 2,
        payload: {
          scopeId: fixture.scopeId,
          type: 'cloud',
          content: { subject: title, comment: title, style: { stroke: '#dc2626', fill: null, width: 2, opacity: 1 } },
        },
      },
      {
        opId: randomUUID(),
        schemaVersion: PROTOCOL_VERSION,
        streamId: fixture.documentId,
        type: 'placement.create',
        entityId: randomUUID(),
        batchId,
        batchSize: 2,
        payload: {
          markupId,
          revisionId: fixture.revisionId,
          pageId: fixture.pageIds[0]!,
          geometry: {
            points: [
              [80, 80],
              [180, 80],
              [180, 140],
              [80, 140],
            ],
          },
          method: 'original',
          confidence: null,
          state: 'confirmed',
        },
      },
    ];
    const docRes = await api(cookie, 'POST', `/api/projects/${fixture.projectId}/streams/${fixture.documentId}/ops`, { ops: docOps });
    assert.equal(docRes.status, 200, JSON.stringify(docRes.json));
    const issueOp: Operation = {
      opId: randomUUID(),
      schemaVersion: PROTOCOL_VERSION,
      streamId: fixture.projectId,
      type: 'issue.create',
      entityId: id,
      payload: { scopeId: fixture.scopeId, title, status: 'open', markupIds: [markupId] },
    };
    const issueRes = await api(cookie, 'POST', `/api/projects/${fixture.projectId}/streams/${fixture.projectId}/ops`, { ops: [issueOp] });
    assert.equal(issueRes.status, 200, JSON.stringify(issueRes.json));
    return { markupId };
  }

  before(async () => {
    adminPool = createPool(DATABASE_URL!);
    await adminPool.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(DATABASE_URL!);
    url.pathname = `/${dbName}`;
    const dbUrl = url.toString();
    handle = createDb(dbUrl);
    await runMigrations(handle.pool);
    await ensureReaderRole(handle.pool);

    const config = loadConfig({ DATABASE_URL: dbUrl, NODE_ENV: 'test', LOG_LEVEL: 'silent' });
    server = buildServer({ config, db: handle.db, pool: handle.pool, logger: createLogger('silent') });
    baseUrl = await server.app.listen({ host: '127.0.0.1', port: 0 });
    origin = baseUrl;

    const mk = async (email: string, name: string) =>
      createLocalUser(handle.db, { email, name, password: 'Password123456!', role: 'user' });
    const author = await mk('author@northbridge.example', 'Alice Author');
    const checker = await mk('checker@northbridge.example', 'Bob Checker');
    const contractor = await mk('contractor@northbridge.example', 'Cara Contractor');
    const sub = await mk('sub@northbridge.example', 'Dan Subcontractor');
    authorId = author.id;
    checkerId = checker.id;
    contractorId = contractor.id;
    subId = sub.id;
    cookieName = config.sessionCookieName;
    sessionTtlMs = config.sessionTtlMs;
    const cookieFor = async (userId: string) =>
      `${config.sessionCookieName}=${(await createSession(handle.db, userId, config.sessionTtlMs)).token}`;
    authorCookie = await cookieFor(authorId);
    checkerCookie = await cookieFor(checkerId);
    contractorCookie = await cookieFor(contractorId);
    subCookie = await cookieFor(subId);

    workspaceId = randomUUID();
    await handle.pool.query(`INSERT INTO workspaces (id, name) VALUES ($1, 'Northbridge')`, [workspaceId]);
  });

  after(async () => {
    await server?.app.close().catch(() => undefined);
    await handle?.close().catch(() => undefined);
    if (adminPool) {
      await adminPool.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [dbName],
      );
      await adminPool.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await adminPool.end();
    }
  });

  it('numbers issues 1, 2, 3 as they are made in a one-sided project', async () => {
    const owner = await createLocalUser(handle.db, {
      email: 'solo@northbridge.example',
      name: 'Sam Solo',
      password: 'Password123456!',
      role: 'user',
    });
    const fixture = await createDocumentFixture(handle.db, owner);
    const cookie = `${cookieName}=${(await createSession(handle.db, owner.id, sessionTtlMs)).token}`;
    const ids = [randomUUID(), randomUUID(), randomUUID()];
    for (const [i, id] of ids.entries()) await raiseIssue(cookie, fixture, id, `Item ${i + 1}`);
    assert.deepEqual(await numbersOf(ids), [1, 2, 3]);
  });

  it('leaves an issue made in a multi-sided project without a number, and takes none from the run', async () => {
    const owner = await createLocalUser(handle.db, {
      email: 'duo@northbridge.example',
      name: 'Dot Duo',
      password: 'Password123456!',
      role: 'user',
    });
    const f = await createDocumentFixture(handle.db, owner);
    // A second side makes the scope multi-sided, as the process settings do when a side is added.
    await handle.pool.query(
      `INSERT INTO lanes (id, project_id, scope_id, name, position) VALUES ($1, $2, $3, 'Contractor', 1)`,
      [randomUUID(), f.projectId, f.scopeId],
    );
    await handle.pool.query(`UPDATE scopes SET numbering_mode = 'on_first_crossing', auto_release_on_create = FALSE WHERE id = $1`, [f.scopeId]);
    const cookie = `${cookieName}=${(await createSession(handle.db, owner.id, sessionTtlMs)).token}`;
    const ids = [randomUUID(), randomUUID()];
    for (const [i, id] of ids.entries()) await raiseIssue(cookie, f, id, `Draft ${i + 1}`);
    assert.deepEqual(await numbersOf(ids), [null, null]);
    const max = await handle.pool.query<{ last: number | null }>(`SELECT max(number) AS last FROM issues WHERE project_id = $1`, [f.projectId]);
    assert.equal(max.rows[0]?.last, null);

    const overview = await api(cookie, 'GET', `/api/projects/${f.projectId}/workflow/items`);
    assert.equal(overview.status, 200);
    const items = (overview.json as unknown as WorkflowOverview).items.filter((i) => i.kind === 'issue');
    assert.deepEqual(items.map((i) => i.id).sort(), [...ids].sort());
    for (const item of items) {
      assert.equal(item.issueNumber, null);
      assert.equal(item.tempLabel, issueTempLabel(item.id));
    }
  });

  it('numbers the issues of one bulk release by creation time, whatever order the request lists them in', async () => {
    const f = await makeProject();
    // Ids sort the other way round from creation time, so an id-ordered job would number c3 first.
    const c1 = 'zzzz0001-0000-4000-8000-000000000001';
    const c2 = 'mmmm0002-0000-4000-8000-000000000002';
    const c3 = 'aaaa0003-0000-4000-8000-000000000003';
    await seedDraft(f, { id: c1, title: 'First raised', createdAt: new Date('2026-03-01T10:00:00.000Z') });
    await seedDraft(f, { id: c2, title: 'Second raised', createdAt: new Date('2026-03-01T10:00:01.000Z') });
    await seedDraft(f, { id: c3, title: 'Third raised', createdAt: new Date('2026-03-01T10:00:02.000Z') });
    await approve(f, [c1, c2, c3]);

    const preview = await api(authorCookie, 'POST', `/api/projects/${f.projectId}/releases/preview`, {
      gateId: f.gateAB,
      items: [c3, c1, c2].map((id) => ({ kind: 'issue', id })),
    });
    const previewItems = (preview.json as unknown as ReleasePreviewResult).items;
    assert.equal(previewItems.length, 3);
    for (const item of previewItems) {
      assert.equal(item.issueNumber, null);
      assert.equal(item.tempLabel, issueTempLabel(item.id));
      assert.equal(item.willBeNumbered, true);
    }

    const batch = await releaseBatch(f, authorCookie, f.gateAB, f.laneB, [c3, c1, c2]);
    assert.equal(batch.status, 'completed');
    assert.deepEqual(batch.results.map((r) => r.id), [c3, c1, c2]);
    assert.ok(batch.results.every((r) => r.ok));
    const byId = new Map(batch.results.map((r) => [r.id, r]));
    assert.equal(byId.get(c1)?.number, 1);
    assert.equal(byId.get(c2)?.number, 2);
    assert.equal(byId.get(c3)?.number, 3);
    assert.equal(byId.get(c1)?.tempLabel, null);
    assert.deepEqual(await numbersOf([c1, c2, c3]), [1, 2, 3]);

    // The issue's record and what the receiving side reads carry the number.
    const records = await handle.pool.query<{ id: string; n: number | null }>(
      `SELECT id, (record_json->>'number')::int AS n FROM issues WHERE id = ANY($1::text[])`,
      [[c1, c2, c3]],
    );
    assert.deepEqual(Object.fromEntries(records.rows.map((r) => [r.id, r.n])), { [c1]: 1, [c2]: 2, [c3]: 3 });
    const recipient = await api(contractorCookie, 'GET', `/api/projects/${f.projectId}/workflow/items`);
    const seen = (recipient.json as unknown as WorkflowOverview).items;
    assert.deepEqual(
      seen.map((i) => [i.id, i.issueNumber, i.tempLabel]),
      [
        [c1, 1, null],
        [c2, 2, null],
        [c3, 3, null],
      ],
    );
  });

  it('gives no number to an issue that is blocked, so a later one takes the next free number', async () => {
    const f = await makeProject();
    const c1 = randomUUID();
    const c2 = randomUUID();
    const c3 = randomUUID();
    await seedDraft(f, { id: c1, title: 'Approved first', createdAt: new Date('2026-03-02T09:00:00.000Z') });
    await seedDraft(f, { id: c2, title: 'Not approved', createdAt: new Date('2026-03-02T09:00:01.000Z') });
    await seedDraft(f, { id: c3, title: 'Approved third', createdAt: new Date('2026-03-02T09:00:02.000Z') });
    await approve(f, [c1, c3]);

    const batch = await releaseBatch(f, authorCookie, f.gateAB, f.laneB, [c1, c2, c3]);
    assert.equal(batch.status, 'completed');
    const byId = new Map(batch.results.map((r) => [r.id, r]));
    assert.equal(byId.get(c1)?.ok, true);
    assert.equal(byId.get(c2)?.ok, false);
    assert.equal(byId.get(c3)?.ok, true);
    assert.equal(byId.get(c1)?.number, 1);
    assert.equal(byId.get(c3)?.number, 2);
    assert.equal(byId.get(c2)?.number, undefined);
    assert.deepEqual(await numbersOf([c1, c2, c3]), [1, null, 2]);

    // The blocked issue stays a draft with a temporary label, and the run has no hole in it.
    const mine = await api(authorCookie, 'GET', `/api/projects/${f.projectId}/workflow/items`);
    const draft = (mine.json as unknown as WorkflowOverview).items.find((i) => i.id === c2);
    assert.equal(draft?.issueNumber, null);
    assert.equal(draft?.tempLabel, issueTempLabel(c2));
  });

  it('never renumbers an issue forwarded or released again, and never reuses a number', async () => {
    const f = await makeProject();
    const i1 = randomUUID();
    const i2 = randomUUID();
    const i3 = randomUUID();
    await seedDraft(f, { id: i1, title: 'One', createdAt: new Date('2026-03-03T08:00:00.000Z') });
    await seedDraft(f, { id: i2, title: 'CANARY-ISSUE-TWO-NOT-FORWARDED', createdAt: new Date('2026-03-03T08:00:01.000Z') });
    await seedDraft(f, { id: i3, title: 'Three', createdAt: new Date('2026-03-03T08:00:02.000Z') });
    await approve(f, [i1, i2, i3]);
    const first = await releaseBatch(f, authorCookie, f.gateAB, f.laneB, [i1, i2, i3]);
    assert.ok(first.results.every((r) => r.ok));
    assert.deepEqual(await numbersOf([i1, i2, i3]), [1, 2, 3]);

    // Releasing the same issues again changes nothing.
    const again = await releaseBatch(f, authorCookie, f.gateAB, f.laneB, [i3, i1]);
    assert.ok(again.results.every((r) => r.ok));
    assert.deepEqual(await numbersOf([i1, i2, i3]), [1, 2, 3]);
    assert.deepEqual(again.results.map((r) => r.number), [3, 1]);

    // Side B forwards 1 and 3 to side C. They keep their numbers; C sees the gap and nothing of 2.
    const forwarded = await releaseBatch(f, contractorCookie, f.gateBC, f.laneC, [i3, i1]);
    assert.equal(forwarded.status, 'completed');
    assert.ok(forwarded.results.every((r) => r.ok));
    assert.deepEqual(forwarded.results.map((r) => r.number), [3, 1]);
    assert.deepEqual(await numbersOf([i1, i2, i3]), [1, 2, 3]);

    const sub = await api(subCookie, 'GET', `/api/projects/${f.projectId}/workflow/items`);
    const subItems = (sub.json as unknown as WorkflowOverview).items;
    assert.deepEqual(subItems.map((i) => i.issueNumber), [1, 3]);
    assert.ok(subItems.every((i) => i.tempLabel === null));
    const text = JSON.stringify(sub.json);
    assert.equal(text.includes(i2), false);
    assert.equal(text.includes('CANARY-ISSUE-TWO-NOT-FORWARDED'), false);

    // A number given up by deleting the issue is not handed out again.
    await handle.pool.query(`UPDATE issues SET deleted = TRUE WHERE id = $1`, [i3]);
    const i4 = randomUUID();
    await seedDraft(f, { id: i4, title: 'Four', createdAt: new Date('2026-03-03T09:00:00.000Z') });
    await approve(f, [i4]);
    const later = await releaseBatch(f, authorCookie, f.gateAB, f.laneB, [i4]);
    assert.equal(later.results[0]?.number, 4);
  });

  it('gives two bulk releases running at once different numbers', async () => {
    const f = await makeProject();
    const ids = Array.from({ length: 6 }, () => randomUUID());
    for (const [i, id] of ids.entries()) {
      await seedDraft(f, { id, title: `Item ${i + 1}`, createdAt: new Date(Date.UTC(2026, 2, 4, 8, 0, i)) });
    }
    await approve(f, ids);

    const payloadFor = async (items: string[]) => {
      const batchId = `batch_${randomUUID().replace(/-/g, '')}`;
      await handle.pool.query(
        `INSERT INTO release_batches (id, project_id, scope_id, gate_id, actor_user_id, target_lane_ids, status, request_hash)
         VALUES ($1, $2, $3, $4, $5, $6::text[], 'queued', $7)`,
        [batchId, f.projectId, f.scopeId, f.gateAB, authorId, [f.laneB], randomBytes(8).toString('hex')],
      );
      return {
        batchId,
        projectId: f.projectId,
        scopeId: f.scopeId,
        gateId: f.gateAB,
        actorUserId: authorId,
        targetLaneIds: [f.laneB],
        items: items.map((id) => ({ kind: 'issue' as const, id })),
      };
    };
    // Both batches also list the shared issue ids[2], so they contend for it as well as for the run.
    const first = await payloadFor([ids[0]!, ids[1]!, ids[2]!, ids[3]!]);
    const second = await payloadFor([ids[2]!, ids[3]!, ids[4]!, ids[5]!]);
    await Promise.all([
      runReleaseBatchJob({ db: handle.db }, first),
      runReleaseBatchJob({ db: handle.db }, second),
    ]);

    for (const batch of [first, second]) {
      const row = await handle.pool.query<{ status: string; results_json: ReleaseBatchItemResult[] }>(
        `SELECT status, results_json FROM release_batches WHERE id = $1`,
        [batch.batchId],
      );
      assert.equal(row.rows[0]?.status, 'completed');
      assert.ok(row.rows[0]!.results_json.every((r) => r.ok));
    }
    const numbers = (await numbersOf(ids)) as number[];
    assert.equal(numbers.every((n) => typeof n === 'number'), true);
    assert.equal(new Set(numbers).size, ids.length);
    assert.deepEqual([...numbers].sort((a, b) => a - b), [1, 2, 3, 4, 5, 6]);
  });

  /** A three-sided project with a real document (for history, register, and pipeline tests). */
  async function makeDocumentProject(numberingMode: 'on_first_crossing' | 'on_create' = 'on_first_crossing') {
    const owner = await createLocalUser(handle.db, {
      email: `owner_${randomBytes(4).toString('hex')}@northbridge.example`,
      name: 'Olivia Owner',
      password: 'Password123456!',
      role: 'user',
    });
    const docFix = await createDocumentFixture(handle.db, owner);
    const laneA = docFix.laneId;
    const laneB = randomUUID();
    const laneC = randomUUID();
    const gateAB = randomUUID();
    const gateBC = randomUUID();
    const q = (text: string, values: unknown[]) => handle.pool.query(text, values);

    await q(
      `UPDATE scopes SET default_draft_visibility = 'private', auto_release_on_create = FALSE, numbering_mode = $2 WHERE id = $1`,
      [docFix.scopeId, numberingMode],
    );
    await q(
      `INSERT INTO project_members (project_id, user_id, role, state) VALUES
         ($1, $2, 'reviewer', 'active'), ($1, $3, 'project_admin', 'active'),
         ($1, $4, 'reviewer', 'active'), ($1, $5, 'reviewer', 'active')`,
      [docFix.projectId, authorId, checkerId, contractorId, subId],
    );
    await q(
      `INSERT INTO lanes (id, project_id, scope_id, name, position) VALUES
         ($1, $3, $4, 'Contractor', 1), ($2, $3, $4, 'Subcontractor', 2)`,
      [laneB, laneC, docFix.projectId, docFix.scopeId],
    );
    await q(
      `INSERT INTO lane_members (lane_id, subject_kind, subject_id) VALUES
         ($1, 'user', $4), ($1, 'user', $5), ($2, 'user', $6), ($3, 'user', $7)`,
      [laneA, laneB, laneC, authorId, checkerId, contractorId, subId],
    );
    await q(
      `INSERT INTO gates (id, scope_id, from_lane_id, name, item_kinds, requires_check) VALUES
         ($1, $3, $4, 'Issue to Contractor', ARRAY['comment', 'response', 'status']::text[], TRUE),
         ($2, $3, $5, 'Forward to Subcontractor', ARRAY['comment', 'response', 'status']::text[], FALSE)`,
      [gateAB, gateBC, docFix.scopeId, laneA, laneB],
    );
    await q(
      `INSERT INTO gate_targets (gate_id, to_lane_id) VALUES ($1, $2), ($1, $4), ($3, $4)`,
      [gateAB, laneB, gateBC, laneC],
    );
    await q(`INSERT INTO gate_checkers (gate_id, subject_kind, subject_id) VALUES ($1, 'user', $2)`, [gateAB, checkerId]);

    const fixture: Fixture = {
      projectId: docFix.projectId,
      scopeId: docFix.scopeId,
      laneA,
      laneB,
      laneC,
      gateAB,
      gateBC,
    };
    return { docFix, fixture };
  }

  it('emits issue.number events to history on first wall crossing without leaking hidden issues, and keeps register in sync', async () => {
    const { docFix, fixture: f } = await makeDocumentProject('on_first_crossing');
    const i1 = randomUUID();
    const i2 = randomUUID();
    const i3 = randomUUID();
    await raiseIssue(authorCookie, docFix, i1, 'Issue One');
    await raiseIssue(authorCookie, docFix, i2, 'CANARY-HIDDEN-ISSUE-TWO');
    await raiseIssue(authorCookie, docFix, i3, 'Issue Three');
    await approve(f, [i1, i2, i3]);

    // Release only i1 to Lane B first.
    const first = await releaseBatch(f, authorCookie, f.gateAB, f.laneB, [i1]);
    assert.equal(first.results[0]?.ok, true);
    assert.equal(first.results[0]?.number, 1);
    assert.equal(first.results[0]?.rev, 2);

    // Server issues.rev and record_json.rev match reduceIssue (1 -> 2).
    const i1Row = await handle.pool.query<{ rev: number; number: number | null; record_json: { rev: number; number: number | null } }>(
      `SELECT rev, number, record_json FROM issues WHERE id = $1`,
      [i1],
    );
    assert.equal(i1Row.rows[0]?.rev, 2);
    assert.equal(i1Row.rows[0]?.number, 1);
    assert.equal(i1Row.rows[0]?.record_json.rev, 2);
    assert.equal(i1Row.rows[0]?.record_json.number, 1);

    // Lane B register shows #1 only, with zero leak of i2 or i3.
    const regB1 = await api(contractorCookie, 'GET', `/api/projects/${f.projectId}/register`);
    assert.equal(regB1.status, 200);
    const regB1Data = regB1.json as unknown as ProjectRegisterData;
    assert.deepEqual(
      regB1Data.entries.map((e) => [e.issueId, e.issueNumber, e.issueTempLabel]),
      [[i1, 1, null]],
    );
    assert.equal(JSON.stringify(regB1.json).includes('CANARY-HIDDEN-ISSUE-TWO'), false);

    // Lane B history contains issue.number for #1 and nothing for unreleased i2/i3.
    const histB1 = await api(contractorCookie, 'GET', `/api/projects/${f.projectId}/documents/${docFix.documentId}/history`);
    assert.equal(histB1.status, 200);
    const histB1Entries = (histB1.json as { entries: HistoryEntry[] }).entries;
    const numEventsB1 = histB1Entries.filter((e) => e.type === 'issue.number');
    assert.deepEqual(
      numEventsB1.map((e) => [e.issueId, e.detail.number]),
      [[i1, 1]],
    );
    assert.equal(JSON.stringify(histB1.json).includes(i2), false);

    // Now release i2 and i3 to Lane B, and release only i1 and i3 to Lane C (withholding i2).
    const rest = await releaseBatch(f, authorCookie, f.gateAB, f.laneB, [i2, i3]);
    assert.ok(rest.results.every((r) => r.ok));
    const toC = await releaseBatch(f, authorCookie, f.gateAB, f.laneC, [i1, i3]);
    assert.ok(toC.results.every((r) => r.ok));
    assert.deepEqual(
      toC.results.map((r) => r.number),
      [1, 3],
    );

    // Lane C register shows #1 and #3 with zero leak of #2.
    const regC = await api(subCookie, 'GET', `/api/projects/${f.projectId}/register`);
    assert.equal(regC.status, 200);
    const regCData = regC.json as unknown as ProjectRegisterData;
    assert.deepEqual(
      regCData.entries.map((e) => e.issueNumber).sort((a, b) => (a ?? 0) - (b ?? 0)),
      [1, 3],
    );
    assert.equal(JSON.stringify(regC.json).includes(i2), false);
    assert.equal(JSON.stringify(regC.json).includes('CANARY-HIDDEN-ISSUE-TWO'), false);

    // Lane C history shows issue.number for #1 and #3, never #2.
    const histC = await api(subCookie, 'GET', `/api/projects/${f.projectId}/documents/${docFix.documentId}/history`);
    assert.equal(histC.status, 200);
    const histCEntries = (histC.json as { entries: HistoryEntry[] }).entries;
    const numEventsC = histCEntries.filter((e) => e.type === 'issue.number');
    assert.deepEqual(
      numEventsC.map((e) => [e.issueId, e.detail.number]).sort((a, b) => Number(a[1]) - Number(b[1])),
      [
        [i1, 1],
        [i3, 3],
      ],
    );
    assert.equal(JSON.stringify(histC.json).includes(i2), false);

    // Lane A history sees all three numbering events (1, 2, 3).
    const histA = await api(authorCookie, 'GET', `/api/projects/${f.projectId}/documents/${docFix.documentId}/history`);
    assert.equal(histA.status, 200);
    const numEventsA = (histA.json as { entries: HistoryEntry[] }).entries.filter((e) => e.type === 'issue.number');
    assert.deepEqual(
      numEventsA.map((e) => e.detail.number).sort((a, b) => Number(a) - Number(b)),
      [1, 2, 3],
    );
  });

  it('prevents preview leaks on hidden issues and sets willBeNumbered=false for blocked items', async () => {
    const f = await makeProject();
    const i1 = randomUUID();
    const i2 = randomUUID();
    const blocked = randomUUID();
    await seedDraft(f, { id: i1, title: 'Public One', createdAt: new Date('2026-03-05T08:00:00.000Z') });
    await seedDraft(f, { id: i2, title: 'HIDDEN-CANARY-PREVIEW-TWO', createdAt: new Date('2026-03-05T08:00:01.000Z') });
    await seedDraft(f, { id: blocked, title: 'Unapproved Draft', createdAt: new Date('2026-03-05T08:00:02.000Z') });
    await approve(f, [i1, i2]);
    await releaseBatch(f, authorCookie, f.gateAB, f.laneB, [i1, i2]);
    await releaseBatch(f, contractorCookie, f.gateBC, f.laneC, [i1]);

    // Lane C previews hidden issue i2 -> not_found with no issueNumber, tempLabel, or willBeNumbered.
    const previewC = await api(subCookie, 'POST', `/api/projects/${f.projectId}/releases/preview`, {
      gateId: f.gateBC,
      items: [{ kind: 'issue', id: i2 }],
    });
    assert.equal(previewC.status, 200);
    const hiddenItem = (previewC.json as unknown as ReleasePreviewResult).items[0]!;
    assert.equal(hiddenItem.canRelease, false);
    assert.equal(hiddenItem.reason, 'not_found');
    assert.equal(hiddenItem.issueNumber, undefined);
    assert.equal(hiddenItem.tempLabel, undefined);
    assert.equal(hiddenItem.willBeNumbered, undefined);
    assert.equal(JSON.stringify(previewC.json).includes('HIDDEN-CANARY-PREVIEW-TWO'), false);

    // Lane A previews blocked (unapproved) issue -> canRelease=false AND willBeNumbered=false.
    const previewA = await api(authorCookie, 'POST', `/api/projects/${f.projectId}/releases/preview`, {
      gateId: f.gateAB,
      items: [{ kind: 'issue', id: blocked }],
    });
    assert.equal(previewA.status, 200);
    const blockedItem = (previewA.json as unknown as ReleasePreviewResult).items[0]!;
    assert.equal(blockedItem.canRelease, false);
    assert.equal(blockedItem.willBeNumbered, false);
  });

  it('leaves the number unconsumed when a release transaction rolls back after numbering', async () => {
    const f = await makeProject();
    const failId = randomUUID();
    const okId = randomUUID();
    await seedDraft(f, { id: failId, title: 'Will Roll Back', createdAt: new Date('2026-03-06T08:00:00.000Z') });
    await seedDraft(f, { id: okId, title: 'Will Succeed', createdAt: new Date('2026-03-06T08:00:01.000Z') });
    await approve(f, [failId, okId]);

    // Inject a failure inside the transaction AFTER assignIssueNumber runs (on INSERT INTO releases).
    const fnName = `fail_rel_${randomBytes(4).toString('hex')}`;
    const trgName = `trg_${fnName}`;
    await handle.pool.query(`
      CREATE FUNCTION ${fnName}() RETURNS trigger AS $$
      BEGIN
        IF NEW.item_id = '${failId}' THEN
          RAISE EXCEPTION 'simulated_release_failure';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER ${trgName} BEFORE INSERT ON releases FOR EACH ROW EXECUTE FUNCTION ${fnName}();
    `);
    try {
      const failedBatch = await releaseBatch(f, authorCookie, f.gateAB, f.laneB, [failId]);
      assert.equal(failedBatch.status, 'failed');
    } finally {
      await handle.pool.query(`DROP TRIGGER IF EXISTS ${trgName} ON releases; DROP FUNCTION IF EXISTS ${fnName}();`);
    }

    // Numbering rolled back completely: issue still unnumbered at rev 1, and no issue.number event exists.
    assert.deepEqual(await numbersOf([failId, okId]), [null, null]);
    const revRow = await handle.pool.query<{ rev: number }>(`SELECT rev FROM issues WHERE id = $1`, [failId]);
    assert.equal(revRow.rows[0]?.rev, 1);
    const numEvents = await handle.pool.query(
      `SELECT 1 FROM events WHERE stream_id = $1 AND op_type = 'issue.number' AND entity_id = $2`,
      [f.projectId, failId],
    );
    assert.equal(numEvents.rows.length, 0);

    // Next release takes #1 (unconsumed).
    const okBatch = await releaseBatch(f, authorCookie, f.gateAB, f.laneB, [okId]);
    assert.equal(okBatch.status, 'completed');
    assert.equal(okBatch.results[0]?.ok, true);
    assert.equal(okBatch.results[0]?.number, 1);
    assert.deepEqual(await numbersOf([failId, okId]), [null, 1]);
  });

  it('does not renumber an issue on release in an on_create project', async () => {
    const { docFix, fixture: f } = await makeDocumentProject('on_create');
    const i1 = randomUUID();
    const i2 = randomUUID();
    await raiseIssue(authorCookie, docFix, i1, 'On Create One');
    await raiseIssue(authorCookie, docFix, i2, 'On Create Two');
    assert.deepEqual(await numbersOf([i1, i2]), [1, 2]);
    await approve(f, [i1, i2]);

    const preview = await api(authorCookie, 'POST', `/api/projects/${f.projectId}/releases/preview`, {
      gateId: f.gateAB,
      items: [i1, i2].map((id) => ({ kind: 'issue', id })),
    });
    assert.equal(preview.status, 200);
    for (const item of (preview.json as unknown as ReleasePreviewResult).items) {
      assert.equal(item.willBeNumbered, false);
      assert.equal(item.tempLabel, null);
    }

    const beforeCount = await handle.pool.query<{ c: string }>(
      `SELECT count(*)::text AS c FROM events WHERE stream_id = $1 AND op_type = 'issue.number'`,
      [f.projectId],
    );
    const batch = await releaseBatch(f, authorCookie, f.gateAB, f.laneB, [i1, i2]);
    assert.equal(batch.status, 'completed');
    assert.deepEqual(
      batch.results.map((r) => r.number),
      [1, 2],
    );
    assert.deepEqual(await numbersOf([i1, i2]), [1, 2]);

    const afterCount = await handle.pool.query<{ c: string }>(
      `SELECT count(*)::text AS c FROM events WHERE stream_id = $1 AND op_type = 'issue.number'`,
      [f.projectId],
    );
    assert.equal(afterCount.rows[0]?.c, beforeCount.rows[0]?.c);
  });

  it('interleaves release.batch with concurrent pipeline issue.create and issue.patch without deadlocks', async () => {
    const { docFix, fixture: f } = await makeDocumentProject('on_first_crossing');
    const releaseIds = Array.from({ length: 4 }, () => randomUUID());
    const patchTargetId = randomUUID();
    for (const [i, id] of [...releaseIds, patchTargetId].entries()) {
      await raiseIssue(authorCookie, docFix, id, `Concurrent ${i + 1}`);
    }
    await approve(f, releaseIds);

    const payloadFor = async (items: string[]) => {
      const batchId = `batch_${randomUUID().replace(/-/g, '')}`;
      await handle.pool.query(
        `INSERT INTO release_batches (id, project_id, scope_id, gate_id, actor_user_id, target_lane_ids, status, request_hash)
         VALUES ($1, $2, $3, $4, $5, $6::text[], 'queued', $7)`,
        [batchId, f.projectId, f.scopeId, f.gateAB, authorId, [f.laneB], randomBytes(8).toString('hex')],
      );
      return {
        batchId,
        projectId: f.projectId,
        scopeId: f.scopeId,
        gateId: f.gateAB,
        actorUserId: authorId,
        targetLaneIds: [f.laneB],
        items: items.map((id) => ({ kind: 'issue' as const, id })),
      };
    };

    const batchPayload = await payloadFor(releaseIds);
    const newIssueIds = Array.from({ length: 3 }, () => randomUUID());

    // Run release.batch concurrently with pipeline issue.create and issue.patch writes on the same project.
    const [, ...opResults] = await Promise.all([
      runReleaseBatchJob({ db: handle.db }, batchPayload),
      ...newIssueIds.map((id, i) => raiseIssue(authorCookie, docFix, id, `Created During Release ${i + 1}`)),
      api(authorCookie, 'POST', `/api/projects/${f.projectId}/streams/${f.projectId}/ops`, {
        ops: [
          {
            opId: randomUUID(),
            schemaVersion: PROTOCOL_VERSION,
            streamId: f.projectId,
            type: 'issue.patch',
            entityId: patchTargetId,
            basedOn: { title: 0 },
            payload: { title: 'Patched During Release' },
          },
        ],
      }),
    ]);

    const patchRes = opResults.at(-1) as { status: number; json: Record<string, unknown> };
    assert.equal(patchRes.status, 200, JSON.stringify(patchRes.json));

    const batchRow = await handle.pool.query<{ status: string; results_json: ReleaseBatchItemResult[] }>(
      `SELECT status, results_json FROM release_batches WHERE id = $1`,
      [batchPayload.batchId],
    );
    assert.equal(batchRow.rows[0]?.status, 'completed');
    assert.ok(batchRow.rows[0]!.results_json.every((r) => r.ok));

    const releasedNums = (await numbersOf(releaseIds)) as number[];
    assert.deepEqual([...releasedNums].sort((a, b) => a - b), [1, 2, 3, 4]);
    // Unreleased issues created/patched during the release remain unnumbered.
    assert.deepEqual(await numbersOf([...newIssueIds, patchTargetId]), [null, null, null, null]);
  });
});
