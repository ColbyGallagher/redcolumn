import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { parseOperation, PROTOCOL_VERSION, type Operation } from '@nb/ops';
import { buildServer, type ServerInstance } from './app.ts';
import { createLocalUser, createSession } from './auth.ts';
import { loadConfig } from './config.ts';
import { createDb, createPool, type DbHandle } from './db.ts';
import { createLogger } from './logger.ts';
import { runMigrations } from './migrate.ts';
import { previewAudienceExport } from './audienceExport.ts';
import WebSocket from 'ws';
import { loadReleasedOnStream, resolveDocumentAccess } from './documentAccess.ts';
import type { CarryList } from './carry.ts';

import type { JobRunner } from './pdfJob.ts';
import {
  getReleaseBatch,
  isValidBatchId,
  normalizeReleaseRequestHash,
  resolveCheckingLaneId,
  runReleaseBatchJob,
  startReleaseBatch,
  type CheckingItemResult,
  type ReleaseBatchJobPayload,
  type ReleaseBatchView,
  type ReleasePreviewResult,
  type WorkflowItemSummary,
  type WorkflowOverview,
} from './releaseStore.ts';
import { ensureReaderRole, readAsUser, readFeed } from './syncFeed.ts';
import { retryTransient } from './txRetry.ts';

const DATABASE_URL = process.env.DATABASE_URL?.trim();
const REQUIRE_POSTGRES = process.env.REQUIRE_POSTGRES_TESTS === '1';

if (!DATABASE_URL && REQUIRE_POSTGRES) {
  throw new Error('REQUIRE_POSTGRES_TESTS=1 is set but DATABASE_URL is not configured');
}

describe('releaseStore pure helpers', () => {
  it('validates batch ids and normalizes release request hashes deterministically', () => {
    assert.equal(isValidBatchId('batch_123-abc'), true);
    assert.equal(isValidBatchId(''), false);
    assert.equal(isValidBatchId('bad/id'), false);
    assert.equal(isValidBatchId('a'.repeat(129)), false);

    const h1 = normalizeReleaseRequestHash({
      scopeId: 'scope-1',
      gateId: 'gate-1',
      targetLaneIds: ['lane-b', 'lane-a'],
      items: [{ kind: 'issue', id: 'iss-1', expectedRev: 1 }],
    });
    const h2 = normalizeReleaseRequestHash({
      scopeId: 'scope-1',
      gateId: 'gate-1',
      targetLaneIds: ['lane-a', 'lane-b', 'lane-a'],
      items: [{ kind: 'issue', id: 'iss-1', expectedRev: 1 }],
    });
    const h3 = normalizeReleaseRequestHash({
      scopeId: 'scope-1',
      gateId: 'gate-1',
      targetLaneIds: ['lane-a', 'lane-b'],
      items: [{ kind: 'issue', id: 'iss-2', expectedRev: 1 }],
    });
    assert.equal(h1, h2);
    assert.notEqual(h1, h3);
  });

  it('derives cross-lane checking_lane_id from crossGate rather than actorLaneIds[0]', () => {
    const meta = {
      releasesByLane: {
        'lane-b': [
          {
            releaseId: 'rel-1',
            rev: 1,
            fromLaneId: 'lane-a',
            gateId: 'gate-ab',
            at: 1000,
            by: { userId: 'u1', partyId: null, groupId: null },
          },
        ],
      },
    };
    const derived = resolveCheckingLaneId({
      isInternal: false,
      originLaneId: 'lane-a',
      crossGate: { id: 'gate-ab', toLaneIds: ['lane-b'] },
      actorLaneIds: ['lane-unrelated', 'lane-b'],
      meta,
    });
    assert.equal(derived, 'lane-b');

    const withdrawnMeta = {
      releasesByLane: {
        'lane-b': [
          {
            releaseId: 'rel-1',
            rev: 1,
            fromLaneId: 'lane-a',
            gateId: 'gate-ab',
            at: 1000,
            by: { userId: 'u1', partyId: null, groupId: null },
            withdrawn: true,
          },
        ],
      },
    };
    assert.equal(
      resolveCheckingLaneId({
        isInternal: false,
        originLaneId: 'lane-a',
        crossGate: { id: 'gate-ab', toLaneIds: ['lane-b'] },
        actorLaneIds: ['lane-unrelated', 'lane-b'],
        meta: withdrawnMeta,
      }),
      null,
    );

    assert.equal(
      resolveCheckingLaneId({
        isInternal: true,
        originLaneId: 'lane-a',
        crossGate: undefined,
        actorLaneIds: ['lane-unrelated', 'lane-a'],
        meta,
      }),
      'lane-a',
    );
  });

  it('tries a transaction again after a deadlock or serialization failure, twice at most', async () => {
    for (const code of ['40P01', '40001']) {
      let calls = 0;
      const waits: number[] = [];
      const result = await retryTransient(
        async () => {
          calls += 1;
          if (calls < 3) throw Object.assign(new Error('lost the race'), { code });
          return 'committed';
        },
        async (ms) => void waits.push(ms),
      );
      assert.equal(result, 'committed', code);
      assert.equal(calls, 3, code);
      assert.equal(waits.length, 2, code);
      assert.ok(waits[1]! > waits[0]!, 'it backs off further the second time');
    }

    let calls = 0;
    const deadlock = Object.assign(new Error('deadlock every time'), { code: '40P01' });
    await assert.rejects(
      retryTransient(async () => {
        calls += 1;
        throw deadlock;
      }, async () => undefined),
      deadlock,
    );
    assert.equal(calls, 3, 'the first try and two more');
  });

  it('throws any other error at once', async () => {
    for (const error of [Object.assign(new Error('duplicate key'), { code: '23505' }), new Error('no code at all')]) {
      let calls = 0;
      await assert.rejects(
        retryTransient(async () => {
          calls += 1;
          throw error;
        }, async () => undefined),
        error,
      );
      assert.equal(calls, 1, error.message);
    }
  });
});

describe('checking & release workflow (Postgres 17)', { skip: !DATABASE_URL ? 'DATABASE_URL is not set' : false }, () => {
  const suffix = randomBytes(4).toString('hex');
  const dbName = `rc_w22_${suffix}`;
  let adminPool: ReturnType<typeof createPool>;
  let handle: DbHandle;
  let server: ServerInstance;
  let baseUrl: string;

  let projectId: string;
  let scopeId: string;
  let laneA: string;
  let laneB: string;
  let gateAB: string;

  let authorId: string;
  let checkerId: string;
  let recipientId: string;
  let outsiderId: string;

  let authorCookie: string;
  let checkerCookie: string;
  let recipientCookie: string;
  let outsiderCookie: string;
  let sessionCookieName: string;

  async function api(cookie: string, method: string, path: string, body?: unknown) {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        cookie,
        accept: 'application/json',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const json = (await res.json()) as Record<string, unknown>;
    return { status: res.status, json };
  }

  async function seedIssue(opts: {
    id: string;
    title: string;
    originLaneId: string;
    ownerUserId: string;
    draftVisibility?: 'private' | 'lane';
    rev?: number;
  }) {
    const rev = opts.rev ?? 1;
    const vis = opts.draftVisibility ?? 'private';
    const record = {
      id: opts.id,
      scopeId,
      number: null,
      title: opts.title,
      markupIds: [],
      checked: false,
      owner: { userId: opts.ownerUserId, partyId: null, groupId: null },
      raisedBy: { userId: opts.ownerUserId, partyId: null, groupId: null },
      createdAt: Date.now(),
      modifiedAt: Date.now(),
      rev,
      deleted: false,
      versions: {},
    };
    await handle.pool.query(
      `INSERT INTO issues (
         id, project_id, scope_id, origin_lane_id, title, owner_user_id, rev,
         draft_visibility, checking_state, record_json
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'draft', $9::jsonb)`,
      [opts.id, projectId, scopeId, opts.originLaneId, opts.title, opts.ownerUserId, rev, vis, JSON.stringify(record)],
    );
    await handle.pool.query(
      `INSERT INTO item_versions (
         item_kind, item_id, version_rev, project_id, scope_id, origin_lane_id,
         author_user_id, record_json
       ) VALUES ('issue', $1, $2, $3, $4, $5, $6, $7::jsonb)`,
      [opts.id, rev, projectId, scopeId, opts.originLaneId, opts.ownerUserId, JSON.stringify(record)],
    );
    if (vis === 'lane') {
      await handle.pool.query(
        `INSERT INTO item_access (item_kind, item_id, version_rev, lane_id, kind, owner_party_id)
         VALUES ('issue', $1, $2, $3, 'internal', NULL)`,
        [opts.id, rev, opts.originLaneId],
      );
    } else {
      await handle.pool.query(
        `INSERT INTO item_draft_access (item_kind, item_id, version_rev, subject_kind, subject_id)
         VALUES ('issue', $1, $2, 'user', $3)`,
        [opts.id, rev, opts.ownerUserId],
      );
    }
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

    const config = loadConfig({
      DATABASE_URL: dbUrl,
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
    });
    server = buildServer({
      config,
      db: handle.db,
      pool: handle.pool,
      logger: createLogger('silent'),
    });
    baseUrl = await server.app.listen({ host: '127.0.0.1', port: 0 });

    const author = await createLocalUser(handle.db, {
      email: 'author@northbridge.example',
      name: 'Alice Author',
      password: 'Password123456!',
      role: 'user',
    });
    const checker = await createLocalUser(handle.db, {
      email: 'checker@northbridge.example',
      name: 'Bob Checker',
      password: 'Password123456!',
      role: 'user',
    });
    const recipient = await createLocalUser(handle.db, {
      email: 'recipient@northbridge.example',
      name: 'Cara Contractor',
      password: 'Password123456!',
      role: 'user',
    });
    const outsider = await createLocalUser(handle.db, {
      email: 'outsider@northbridge.example',
      name: 'Dan Outsider',
      password: 'Password123456!',
      role: 'user',
    });

    authorId = author.id;
    checkerId = checker.id;
    recipientId = recipient.id;
    outsiderId = outsider.id;

    const sAuthor = await createSession(handle.db, authorId, config.sessionTtlMs);
    const sChecker = await createSession(handle.db, checkerId, config.sessionTtlMs);
    const sRecipient = await createSession(handle.db, recipientId, config.sessionTtlMs);
    const sOutsider = await createSession(handle.db, outsiderId, config.sessionTtlMs);
    sessionCookieName = config.sessionCookieName;
    authorCookie = `${sessionCookieName}=${sAuthor.token}`;
    checkerCookie = `${sessionCookieName}=${sChecker.token}`;
    recipientCookie = `${sessionCookieName}=${sRecipient.token}`;
    outsiderCookie = `${sessionCookieName}=${sOutsider.token}`;

    const wsId = randomUUID();
    projectId = randomUUID();
    scopeId = randomUUID();
    laneA = randomUUID();
    laneB = randomUUID();
    gateAB = randomUUID();

    await handle.pool.query(`INSERT INTO workspaces (id, name) VALUES ($1, 'Northbridge')`, [wsId]);
    await handle.pool.query(`INSERT INTO projects (id, workspace_id, name) VALUES ($1, $2, 'Bridge Review')`, [projectId, wsId]);
    await handle.pool.query(
      `INSERT INTO project_members (project_id, user_id, role, state) VALUES
         ($1, $2, 'reviewer', 'active'),
         ($1, $3, 'project_admin', 'active'),
         ($1, $4, 'reviewer', 'active')`,
      [projectId, authorId, checkerId, recipientId],
    );
    await handle.pool.query(
      `INSERT INTO scopes (id, project_id, kind, name, default_draft_visibility, auto_release_on_create, numbering_mode)
       VALUES ($1, $2, 'review', 'Main Review', 'private', FALSE, 'on_first_crossing')`,
      [scopeId, projectId],
    );
    await handle.pool.query(
      `INSERT INTO lanes (id, project_id, scope_id, name, position) VALUES
         ($1, $3, $4, 'Review Team', 0),
         ($2, $3, $4, 'Contractor', 1)`,
      [laneA, laneB, projectId, scopeId],
    );
    await handle.pool.query(
      `INSERT INTO lane_members (lane_id, subject_kind, subject_id) VALUES
         ($1, 'user', $3),
         ($1, 'user', $4),
         ($2, 'user', $5)`,
      [laneA, laneB, authorId, checkerId, recipientId],
    );
    await handle.pool.query(
      `INSERT INTO gates (id, scope_id, from_lane_id, name, item_kinds, requires_check)
       VALUES ($1, $2, $3, 'Issue to Contractor', ARRAY['comment', 'response', 'status']::text[], TRUE)`,
      [gateAB, scopeId, laneA],
    );
    await handle.pool.query(`INSERT INTO gate_targets (gate_id, to_lane_id) VALUES ($1, $2)`, [gateAB, laneB]);
    await handle.pool.query(
      `INSERT INTO gate_checkers (gate_id, subject_kind, subject_id) VALUES ($1, 'user', $2)`,
      [gateAB, checkerId],
    );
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

  it('runs submit -> approve -> release across a 2-lane project and enforces exact version semantics', async () => {
    const issueId = randomUUID();
    await seedIssue({
      id: issueId,
      title: 'Check rebar cover at pier 2',
      originLaneId: laneA,
      ownerUserId: authorId,
      draftVisibility: 'private',
    });

    // Recipient cannot see private draft before release.
    const beforeRecipient = await api(recipientCookie, 'GET', `/api/projects/${projectId}/workflow/items`);
    assert.equal(beforeRecipient.status, 200);
    assert.equal((beforeRecipient.json as unknown as WorkflowOverview).items.length, 0);

    // Author previews before approval -> blocked because gate requires check.
    const previewBlocked = await api(authorCookie, 'POST', `/api/projects/${projectId}/releases/preview`, {
      gateId: gateAB,
      items: [{ kind: 'issue', id: issueId }],
    });
    assert.equal(previewBlocked.status, 200);
    const pBlocked = previewBlocked.json as unknown as ReleasePreviewResult;
    assert.equal(pBlocked.summary.releasableCount, 0);
    assert.equal(pBlocked.summary.blockedCount, 1);
    assert.equal(pBlocked.items[0]?.reason, 'invalid_state');

    // Author submits for check.
    const submitRes = await api(authorCookie, 'POST', `/api/projects/${projectId}/checking/submit`, {
      items: [{ kind: 'issue', id: issueId }],
    });
    assert.equal(submitRes.status, 200);
    const submitResults = submitRes.json.results as CheckingItemResult[];
    assert.equal(submitResults[0]?.ok, true);
    assert.equal(submitResults[0]?.checkingState, 'submitted');

    // Checker approves.
    const approveRes = await api(checkerCookie, 'POST', `/api/projects/${projectId}/checking/approve`, {
      items: [{ kind: 'issue', id: issueId }],
    });
    assert.equal(approveRes.status, 200);
    const approveResults = approveRes.json.results as CheckingItemResult[];
    assert.equal(approveResults[0]?.ok, true);
    assert.equal(approveResults[0]?.checkingState, 'approved');
    assert.equal(approveResults[0]?.approvedRev, 1);

    // Preview now reports releasable.
    const previewReady = await api(authorCookie, 'POST', `/api/projects/${projectId}/releases/preview`, {
      gateId: gateAB,
      items: [{ kind: 'issue', id: issueId }],
    });
    assert.equal(previewReady.status, 200);
    assert.equal((previewReady.json as unknown as ReleasePreviewResult).summary.releasableCount, 1);

    // Author starts release batch.
    const batchId = `batch_${randomUUID().replace(/-/g, '')}`;
    const startRes = await api(authorCookie, 'POST', `/api/projects/${projectId}/releases`, {
      batchId,
      gateId: gateAB,
      targetLaneIds: [laneB],
      items: [{ kind: 'issue', id: issueId, expectedRev: 1 }],
    });
    assert.equal(startRes.status, 202);
    await server.jobRunner.drain();

    const batchRes = await api(authorCookie, 'GET', `/api/projects/${projectId}/releases/batches/${batchId}`);
    assert.equal(batchRes.status, 200);
    const batch = batchRes.json as unknown as ReleaseBatchView;
    assert.equal(batch.status, 'completed');
    assert.equal(batch.results.length, 1);
    assert.equal(batch.results[0]?.ok, true);
    // First wall crossing assigns the issue number and advances the released revision from 1 -> 2.
    assert.equal(batch.results[0]?.rev, 2);

    // Recipient now sees exact released v2 (v1 wording + assigned number).
    const afterRecipient = await api(recipientCookie, 'GET', `/api/projects/${projectId}/workflow/items`);
    assert.equal(afterRecipient.status, 200);
    const recItems = (afterRecipient.json as unknown as WorkflowOverview).items;
    assert.equal(recItems.length, 1);
    assert.equal(recItems[0]?.id, issueId);
    assert.equal(recItems[0]?.rev, 2);
    assert.equal(recItems[0]?.title, 'Check rebar cover at pier 2');

    // Exact version semantics: editing issue to v3 in laneA MUST NOT expose v3 to laneB!
    const v3Record = {
      id: issueId,
      scopeId,
      number: batch.results[0]?.number ?? null,
      title: 'DRAFT-CANARY-V2-UNRELEASED',
      markupIds: [],
      checked: false,
      owner: { userId: authorId, partyId: null, groupId: null },
      raisedBy: { userId: authorId, partyId: null, groupId: null },
      createdAt: Date.now(),
      modifiedAt: Date.now(),
      rev: 3,
      deleted: false,
      versions: {},
    };
    await handle.pool.query(
      `UPDATE issues SET rev = 3, title = $2, record_json = $3::jsonb, checking_state = 'draft' WHERE id = $1`,
      [issueId, 'DRAFT-CANARY-V2-UNRELEASED', JSON.stringify(v3Record)],
    );
    await handle.pool.query(
      `INSERT INTO item_versions (
         item_kind, item_id, version_rev, project_id, scope_id, origin_lane_id,
         author_user_id, record_json
       ) VALUES ('issue', $1, 3, $2, $3, $4, $5, $6::jsonb)`,
      [issueId, projectId, scopeId, laneA, authorId, JSON.stringify(v3Record)],
    );
    await handle.pool.query(
      `INSERT INTO item_draft_access (item_kind, item_id, version_rev, subject_kind, subject_id)
       VALUES ('issue', $1, 3, 'user', $2)`,
      [issueId, authorId],
    );

    const recipientAfterEdit = await api(recipientCookie, 'GET', `/api/projects/${projectId}/workflow/items`);
    assert.equal(recipientAfterEdit.status, 200);
    const recAfterEditText = JSON.stringify(recipientAfterEdit.json);
    assert.equal(recAfterEditText.includes('DRAFT-CANARY-V2-UNRELEASED'), false);
    const recItem = (recipientAfterEdit.json as unknown as WorkflowOverview).items.find((i) => i.id === issueId);
    assert.equal(recItem?.rev, 2);
    assert.equal(recItem?.title, 'Check rebar cover at pier 2');

    // Also verify via RLS reader role directly on item_versions.
    const rlsRevs = await handle.db.transaction().execute(async (trx) => {
      await readAsUser(trx, recipientId);
      return trx
        .selectFrom('item_versions')
        .select('version_rev')
        .where('item_kind', '=', 'issue')
        .where('item_id', '=', issueId)
        .execute();
    });
    assert.deepEqual(
      rlsRevs.map((r) => r.version_rev),
      [2],
    );
  });

  it('keeps return notes strictly inside the originating lane with zero leak to other lanes', async () => {
    const issueId = randomUUID();
    const canaryNote = 'CANARY-RETURN-NOTE-INTERNAL-ONLY-8842';
    await seedIssue({
      id: issueId,
      title: 'Clarify footing depth',
      originLaneId: laneA,
      ownerUserId: authorId,
      draftVisibility: 'private',
    });

    await api(authorCookie, 'POST', `/api/projects/${projectId}/checking/submit`, {
      items: [{ kind: 'issue', id: issueId }],
    });

    const retRes = await api(checkerCookie, 'POST', `/api/projects/${projectId}/checking/return`, {
      items: [{ kind: 'issue', id: issueId }],
      note: canaryNote,
    });
    assert.equal(retRes.status, 200);
    assert.equal((retRes.json.results as CheckingItemResult[])[0]?.checkingState, 'returned');

    // Author sees the return note.
    const authorView = await api(authorCookie, 'GET', `/api/projects/${projectId}/workflow/items`);
    const authorItem = (authorView.json as unknown as WorkflowOverview).items.find((i) => i.id === issueId);
    assert.equal(authorItem?.checkingState, 'returned');
    assert.equal(authorItem?.returnNote, canaryNote);

    // Recipient in laneB sees NOTHING of this issue or its return note.
    const recipientView = await api(recipientCookie, 'GET', `/api/projects/${projectId}/workflow/items`);
    assert.equal(JSON.stringify(recipientView.json).includes(canaryNote), false);
    assert.equal(JSON.stringify(recipientView.json).includes(issueId), false);
  });

  it('handles partial bulk release, idempotent retry without duplicate releases, and 409 batch_conflict', async () => {
    const ok1 = randomUUID();
    const ok2 = randomUUID();
    const returnedOne = randomUUID();
    await seedIssue({ id: ok1, title: 'Approved item 1', originLaneId: laneA, ownerUserId: authorId });
    await seedIssue({ id: ok2, title: 'Approved item 2', originLaneId: laneA, ownerUserId: authorId });
    await seedIssue({ id: returnedOne, title: 'Returned item 3', originLaneId: laneA, ownerUserId: authorId });

    await api(authorCookie, 'POST', `/api/projects/${projectId}/checking/submit`, {
      items: [
        { kind: 'issue', id: ok1 },
        { kind: 'issue', id: ok2 },
        { kind: 'issue', id: returnedOne },
      ],
    });
    await api(checkerCookie, 'POST', `/api/projects/${projectId}/checking/approve`, {
      items: [
        { kind: 'issue', id: ok1 },
        { kind: 'issue', id: ok2 },
      ],
    });
    await api(checkerCookie, 'POST', `/api/projects/${projectId}/checking/return`, {
      items: [{ kind: 'issue', id: returnedOne }],
      note: 'Needs dimension callout',
    });

    const batchId = `batch_partial_${randomUUID().replace(/-/g, '')}`;
    const payload = {
      batchId,
      gateId: gateAB,
      targetLaneIds: [laneB],
      items: [
        { kind: 'issue', id: ok1, expectedRev: 1 },
        { kind: 'issue', id: returnedOne, expectedRev: 1 },
        { kind: 'issue', id: ok2, expectedRev: 1 },
      ],
    };

    const startRes = await api(authorCookie, 'POST', `/api/projects/${projectId}/releases`, payload);
    assert.equal(startRes.status, 202);
    await server.jobRunner.drain();

    const batchRes = await api(authorCookie, 'GET', `/api/projects/${projectId}/releases/batches/${batchId}`);
    assert.equal(batchRes.status, 200);
    const batch = batchRes.json as unknown as ReleaseBatchView;
    assert.equal(batch.status, 'completed');
    assert.equal(batch.results.length, 3);
    assert.equal(batch.results[0]?.ok, true);
    assert.equal(batch.results[1]?.ok, false);
    assert.equal(batch.results[1]?.error, 'invalid_state');
    assert.equal(batch.results[2]?.ok, true);

    // Idempotent retry: same batchId + same payload returns 200 with original results and no duplicate releases.
    const replayRes = await api(authorCookie, 'POST', `/api/projects/${projectId}/releases`, payload);
    assert.equal(replayRes.status, 200);
    assert.deepEqual((replayRes.json as unknown as ReleaseBatchView).results, batch.results);

    // Same batchId + different payload -> 409 batch_conflict.
    const conflictRes = await api(authorCookie, 'POST', `/api/projects/${projectId}/releases`, {
      ...payload,
      items: [{ kind: 'issue', id: ok1, expectedRev: 1 }],
    });
    assert.equal(conflictRes.status, 409);
    assert.equal(conflictRes.json.error, 'batch_conflict');

    // Now re-submit + approve returnedOne and retryFailed with the same batchId -> only returnedOne is released!
    await api(authorCookie, 'POST', `/api/projects/${projectId}/checking/submit`, {
      items: [{ kind: 'issue', id: returnedOne }],
    });
    await api(checkerCookie, 'POST', `/api/projects/${projectId}/checking/approve`, {
      items: [{ kind: 'issue', id: returnedOne }],
    });

    const retryRes = await api(authorCookie, 'POST', `/api/projects/${projectId}/releases`, {
      ...payload,
      retryFailed: true,
    });
    assert.equal(retryRes.status, 202);
    await server.jobRunner.drain();

    const afterRetry = await api(authorCookie, 'GET', `/api/projects/${projectId}/releases/batches/${batchId}`);
    const retriedBatch = afterRetry.json as unknown as ReleaseBatchView;
    assert.equal(retriedBatch.status, 'completed');
    assert.equal(retriedBatch.results.every((r) => r.ok), true);

    // Verify zero duplicate release rows for ok1, ok2, returnedOne.
    const relCounts = await handle.pool.query<{ item_id: string; cnt: string }>(
      `SELECT item_id, COUNT(*)::text AS cnt
       FROM releases
       WHERE batch_id = $1
       GROUP BY item_id`,
      [batchId],
    );
    const byId = new Map(relCounts.rows.map((r) => [r.item_id, Number(r.cnt)]));
    assert.equal(byId.get(ok1), 1);
    assert.equal(byId.get(ok2), 1);
    assert.equal(byId.get(returnedOne), 1);
  });

  it('enforces anti-leak and authorization for non-members and cross-lane hidden drafts', async () => {
    const secretDraftId = randomUUID();
    const secretTitle = 'SECRET-LANE-A-CANARY-7731';
    await seedIssue({
      id: secretDraftId,
      title: secretTitle,
      originLaneId: laneA,
      ownerUserId: authorId,
      draftVisibility: 'private',
    });

    // Non-member receives uniform 404 across all endpoints.
    assert.equal((await api(outsiderCookie, 'GET', `/api/projects/${projectId}/workflow/items`)).status, 404);
    assert.equal(
      (
        await api(outsiderCookie, 'POST', `/api/projects/${projectId}/checking/submit`, {
          items: [{ kind: 'issue', id: secretDraftId }],
        })
      ).status,
      404,
    );
    assert.equal(
      (
        await api(outsiderCookie, 'POST', `/api/projects/${projectId}/releases/preview`, {
          gateId: gateAB,
          items: [{ kind: 'issue', id: secretDraftId }],
        })
      ).status,
      404,
    );

    // Recipient in laneB attempting to preview or submit laneA's hidden draft gets uniform not_found with zero canary leak.
    const previewRes = await api(recipientCookie, 'POST', `/api/projects/${projectId}/releases/preview`, {
      gateId: gateAB,
      items: [{ kind: 'issue', id: secretDraftId }],
    });
    assert.equal(previewRes.status, 200);
    assert.equal(JSON.stringify(previewRes.json).includes(secretTitle), false);
    assert.equal((previewRes.json as unknown as ReleasePreviewResult).items[0]?.reason, 'not_found');

    const submitRes = await api(recipientCookie, 'POST', `/api/projects/${projectId}/checking/submit`, {
      items: [{ kind: 'issue', id: secretDraftId }],
    });
    assert.equal(submitRes.status, 200);
    assert.equal((submitRes.json.results as CheckingItemResult[])[0]?.error, 'not_found');
  });

  it('never leaks newer draft title in /releases/preview and writes valid AnyOperation events', async () => {
    const issueId = randomUUID();
    const v1Title = 'Pier 4 bearing seat';
    const canaryV2Title = 'CANARY-PREVIEW-V2-SECRET-9102';
    await seedIssue({
      id: issueId,
      title: v1Title,
      originLaneId: laneA,
      ownerUserId: authorId,
      draftVisibility: 'private',
    });

    await api(authorCookie, 'POST', `/api/projects/${projectId}/checking/submit`, {
      items: [{ kind: 'issue', id: issueId }],
    });
    await api(checkerCookie, 'POST', `/api/projects/${projectId}/checking/approve`, {
      items: [{ kind: 'issue', id: issueId }],
    });

    const batchId = `batch_canary_${randomUUID().replace(/-/g, '')}`;
    const startRes = await api(authorCookie, 'POST', `/api/projects/${projectId}/releases`, {
      batchId,
      gateId: gateAB,
      targetLaneIds: [laneB],
      items: [{ kind: 'issue', id: issueId, expectedRev: 1 }],
    });
    assert.equal(startRes.status, 202);
    await server.jobRunner.drain();

    // Verify the emitted release.create event is a valid AnyOperation envelope (first crossing numbers -> rev 2).
    const evRows = await handle.pool.query<{ payload_json: unknown }>(
      `SELECT payload_json FROM events WHERE stream_id = $1 AND op_type = 'release.create' AND item_kind = 'issue' AND version_rev = 2 ORDER BY seq DESC LIMIT 1`,
      [projectId],
    );
    assert.equal(evRows.rows.length, 1);
    const parsed = parseOperation(evRows.rows[0]!.payload_json);
    assert.equal(parsed.ok, true);
    if (parsed.ok) {
      assert.equal(parsed.op.type, 'release.create');
      assert.equal(parsed.op.payload.gateId, gateAB);
      assert.deepEqual(parsed.op.payload.toLaneIds, [laneB]);
      assert.deepEqual(parsed.op.payload.items, [{ kind: 'issue', id: issueId, rev: 2 }]);
    }

    // Lane A edits issue to rev 3 with a canary title.
    const v3Record = {
      id: issueId,
      scopeId,
      number: null,
      title: canaryV2Title,
      markupIds: [],
      checked: false,
      owner: { userId: authorId, partyId: null, groupId: null },
      raisedBy: { userId: authorId, partyId: null, groupId: null },
      createdAt: Date.now(),
      modifiedAt: Date.now(),
      rev: 3,
      deleted: false,
      versions: {},
    };
    await handle.pool.query(
      `UPDATE issues SET rev = 3, title = $2, record_json = $3::jsonb, checking_state = 'draft' WHERE id = $1`,
      [issueId, canaryV2Title, JSON.stringify(v3Record)],
    );

    // Lane B previews the item -> must see released v2 title and ZERO trace of rev 3 canary title.
    const previewRes = await api(recipientCookie, 'POST', `/api/projects/${projectId}/releases/preview`, {
      gateId: gateAB,
      items: [{ kind: 'issue', id: issueId }],
    });
    assert.equal(previewRes.status, 200);
    assert.equal(JSON.stringify(previewRes.json).includes(canaryV2Title), false);
    const preview = previewRes.json as unknown as ReleasePreviewResult;
    assert.equal(preview.items[0]?.currentRev, 2);
    assert.equal(preview.items[0]?.title, v1Title);
  });

  it('hides other receiving lanes in 3-lane workflow/preview and protects origin state on older-rev forward', async () => {
    const laneC = randomUUID();
    const gateABC = randomUUID();
    const gateBC = randomUUID();
    await handle.pool.query(
      `INSERT INTO lanes (id, project_id, scope_id, name, position) VALUES ($1, $2, $3, 'Certifier', 2)`,
      [laneC, projectId, scopeId],
    );
    await handle.pool.query(
      `INSERT INTO gates (id, scope_id, from_lane_id, name, item_kinds, requires_check)
       VALUES
         ($1, $3, $4, 'Issue to B and C', ARRAY['comment', 'response', 'status']::text[], FALSE),
         ($2, $3, $5, 'Forward B to C', ARRAY['comment', 'response', 'status']::text[], FALSE)`,
      [gateABC, gateBC, scopeId, laneA, laneB],
    );
    await handle.pool.query(
      `INSERT INTO gate_targets (gate_id, to_lane_id) VALUES ($1, $2), ($1, $3), ($4, $3)`,
      [gateABC, laneB, laneC, gateBC],
    );

    const issueId = randomUUID();
    const v1Title = 'Bridge abutment joint';
    const v2Title = 'V2-INTERNAL-REWORK';
    await seedIssue({ id: issueId, title: v1Title, originLaneId: laneA, ownerUserId: authorId });

    // Release v1 from Lane A to BOTH Lane B and Lane C.
    const b1 = `batch_3lane_${randomUUID().replace(/-/g, '')}`;
    const r1 = await api(authorCookie, 'POST', `/api/projects/${projectId}/releases`, {
      batchId: b1,
      gateId: gateABC,
      targetLaneIds: [laneB, laneC],
      items: [{ kind: 'issue', id: issueId, expectedRev: 1 }],
    });
    assert.equal(r1.status, 202);
    await server.jobRunner.drain();

    // Lane B must NEVER see that Lane A also released to Lane C.
    const bItems = await api(recipientCookie, 'GET', `/api/projects/${projectId}/workflow/items`);
    assert.equal(bItems.status, 200);
    const bItem = (bItems.json as unknown as WorkflowOverview).items.find((i) => i.id === issueId);
    assert.ok(bItem);
    assert.deepEqual(bItem.releasedToLaneIds, [laneB]);

    const bPreviewA = await api(recipientCookie, 'POST', `/api/projects/${projectId}/releases/preview`, {
      gateId: gateABC,
      targetLaneIds: [laneB, laneC],
      items: [{ kind: 'issue', id: issueId }],
    });
    assert.equal(bPreviewA.status, 200);
    assert.deepEqual((bPreviewA.json as unknown as ReleasePreviewResult).items[0]?.alreadyReleasedTo, [laneB]);

    const bPreviewBC = await api(recipientCookie, 'POST', `/api/projects/${projectId}/releases/preview`, {
      gateId: gateBC,
      targetLaneIds: [laneC],
      items: [{ kind: 'issue', id: issueId }],
    });
    assert.equal(bPreviewBC.status, 200);
    assert.deepEqual((bPreviewBC.json as unknown as ReleasePreviewResult).items[0]?.alreadyReleasedTo, []);

    // Edit issue to rev 3 (draft) in Lane A, then have Lane B forward released v2 to Lane C.
    const v3Record = {
      id: issueId,
      scopeId,
      number: null,
      title: v2Title,
      markupIds: [],
      checked: false,
      owner: { userId: authorId, partyId: null, groupId: null },
      raisedBy: { userId: authorId, partyId: null, groupId: null },
      createdAt: Date.now(),
      modifiedAt: Date.now(),
      rev: 3,
      deleted: false,
      versions: {},
    };
    await handle.pool.query(
      `UPDATE issues SET rev = 3, title = $2, record_json = $3::jsonb, checking_state = 'draft' WHERE id = $1`,
      [issueId, v2Title, JSON.stringify(v3Record)],
    );

    const bForward = `batch_fwd_${randomUUID().replace(/-/g, '')}`;
    const fwdRes = await api(recipientCookie, 'POST', `/api/projects/${projectId}/releases`, {
      batchId: bForward,
      gateId: gateBC,
      targetLaneIds: [laneC],
      items: [{ kind: 'issue', id: issueId, expectedRev: 2 }],
    });
    assert.equal(fwdRes.status, 202);
    await server.jobRunner.drain();

    // Origin checking_state must remain 'draft' and item_versions rev 2 must retain v1 title.
    const issueRow = await handle.pool.query<{ checking_state: string }>(
      `SELECT checking_state FROM issues WHERE id = $1`,
      [issueId],
    );
    assert.equal(issueRow.rows[0]?.checking_state, 'draft');

    const verRow = await handle.pool.query<{ record_json: { title: string } }>(
      `SELECT record_json FROM item_versions WHERE item_kind = 'issue' AND item_id = $1 AND version_rev = 2`,
      [issueId],
    );
    assert.equal(verRow.rows[0]?.record_json.title, v1Title);
  });

  it('isolates batchId per user, handles concurrent POST /releases, rejects statusEvent checks, and validates gateId checker authority', async () => {
    const issue1 = randomUUID();
    const issue2 = randomUUID();
    await seedIssue({ id: issue1, title: 'Concurrent release item', originLaneId: laneA, ownerUserId: authorId });
    await seedIssue({ id: issue2, title: 'Checker batch item', originLaneId: laneA, ownerUserId: checkerId });

    // Submit & approve both.
    await api(authorCookie, 'POST', `/api/projects/${projectId}/checking/submit`, {
      items: [{ kind: 'issue', id: issue1 }],
    });
    await api(checkerCookie, 'POST', `/api/projects/${projectId}/checking/submit`, {
      items: [{ kind: 'issue', id: issue2 }],
    });
    await api(checkerCookie, 'POST', `/api/projects/${projectId}/checking/approve`, {
      items: [
        { kind: 'issue', id: issue1 },
        { kind: 'issue', id: issue2 },
      ],
    });

    // Reject statusEvent checking transitions explicitly with invalid_state.
    const seId = randomUUID();
    for (const ep of ['/checking/submit', '/checking/approve', '/checking/return']) {
      const res = await api(authorCookie, 'POST', `/api/projects/${projectId}${ep}`, {
        items: [{ kind: 'statusEvent', id: seId }],
      });
      assert.equal(res.status, 200);
      assert.equal((res.json.results as CheckingItemResult[])[0]?.ok, false);
      assert.equal((res.json.results as CheckingItemResult[])[0]?.error, 'invalid_state');
    }

    // Cross-user batchId isolation: author and checker use the EXACT same batchId.
    const sharedBatchId = `batch_shared_${randomUUID().replace(/-/g, '')}`;
    const [c1, c2] = await Promise.all([
      api(authorCookie, 'POST', `/api/projects/${projectId}/releases`, {
        batchId: sharedBatchId,
        gateId: gateAB,
        targetLaneIds: [laneB],
        items: [{ kind: 'issue', id: issue1, expectedRev: 1 }],
      }),
      api(authorCookie, 'POST', `/api/projects/${projectId}/releases`, {
        batchId: sharedBatchId,
        gateId: gateAB,
        targetLaneIds: [laneB],
        items: [{ kind: 'issue', id: issue1, expectedRev: 1 }],
      }),
    ]);
    assert.ok(c1.status === 200 || c1.status === 202);
    assert.ok(c2.status === 200 || c2.status === 202);

    const checkerSameBatch = await api(checkerCookie, 'POST', `/api/projects/${projectId}/releases`, {
      batchId: sharedBatchId,
      gateId: gateAB,
      targetLaneIds: [laneB],
      items: [{ kind: 'issue', id: issue2, expectedRev: 1 }],
    });
    assert.equal(checkerSameBatch.status, 202);
    await server.jobRunner.drain();

    // Non-admin recipient gets 404 for sharedBatchId; author gets own batch; checker gets own batch.
    const recGet = await api(recipientCookie, 'GET', `/api/projects/${projectId}/releases/batches/${sharedBatchId}`);
    assert.equal(recGet.status, 404);
    const authorGet = await api(authorCookie, 'GET', `/api/projects/${projectId}/releases/batches/${sharedBatchId}`);
    assert.equal(authorGet.status, 200);
    assert.equal((authorGet.json as unknown as ReleaseBatchView).results[0]?.id, issue1);
    const checkerGet = await api(checkerCookie, 'GET', `/api/projects/${projectId}/releases/batches/${sharedBatchId}`);
    assert.equal(checkerGet.status, 200);
    assert.equal((checkerGet.json as unknown as ReleaseBatchView).results[0]?.id, issue2);

    // Gate-specific checker authority on approveCheckedItems.
    const checkerOnly1 = await createLocalUser(handle.db, {
      email: 'checker1@northbridge.example',
      name: 'Eve Checker1',
      password: 'Password123456!',
      role: 'user',
    });
    const sChecker1 = await createSession(handle.db, checkerOnly1.id, 3_600_000);
    const checker1Cookie = `${sessionCookieName}=${sChecker1.token}`;
    await handle.pool.query(
      `INSERT INTO project_members (project_id, user_id, role, state) VALUES ($1, $2, 'reviewer', 'active')`,
      [projectId, checkerOnly1.id],
    );
    await handle.pool.query(
      `INSERT INTO lane_members (lane_id, subject_kind, subject_id) VALUES ($1, 'user', $2)`,
      [laneA, checkerOnly1.id],
    );
    const gateOther = randomUUID();
    await handle.pool.query(
      `INSERT INTO gates (id, scope_id, from_lane_id, name, item_kinds, requires_check)
       VALUES ($1, $2, $3, 'Other Gate', ARRAY['comment']::text[], TRUE)`,
      [gateOther, scopeId, laneA],
    );
    await handle.pool.query(`INSERT INTO gate_targets (gate_id, to_lane_id) VALUES ($1, $2)`, [gateOther, laneB]);
    await handle.pool.query(
      `INSERT INTO gate_checkers (gate_id, subject_kind, subject_id) VALUES ($1, 'user', $2)`,
      [gateOther, checkerOnly1.id],
    );

    const gatedIssue = randomUUID();
    await seedIssue({ id: gatedIssue, title: 'Gate-specific check', originLaneId: laneA, ownerUserId: authorId });
    await api(authorCookie, 'POST', `/api/projects/${projectId}/checking/submit`, {
      items: [{ kind: 'issue', id: gatedIssue }],
    });

    // checkerOnly1 is checker on gateOther, NOT on gateAB.
    const wrongGateApprove = await api(checker1Cookie, 'POST', `/api/projects/${projectId}/checking/approve`, {
      gateId: gateAB,
      items: [{ kind: 'issue', id: gatedIssue }],
    });
    assert.equal(wrongGateApprove.status, 200);
    assert.equal((wrongGateApprove.json.results as CheckingItemResult[])[0]?.ok, false);
    assert.equal((wrongGateApprove.json.results as CheckingItemResult[])[0]?.error, 'forbidden');

    const rightGateApprove = await api(checker1Cookie, 'POST', `/api/projects/${projectId}/checking/approve`, {
      gateId: gateOther,
      items: [{ kind: 'issue', id: gatedIssue }],
    });
    assert.equal(rightGateApprove.status, 200);
    assert.equal((rightGateApprove.json.results as CheckingItemResult[])[0]?.ok, true);
  });

  const base = () => `/api/projects/${projectId}`;

  async function submitAndApprove(issueId: string) {
    for (const [cookie, step] of [[authorCookie, 'submit'], [checkerCookie, 'approve']] as const) {
      const res = await api(cookie, 'POST', `${base()}/checking/${step}`, { items: [{ kind: 'issue', id: issueId }] });
      assert.equal((res.json.results as CheckingItemResult[])[0]?.ok, true, JSON.stringify(res.json));
    }
  }

  async function release(batchId: string, items: { kind: 'issue'; id: string; expectedRev?: number }[], retryFailed?: boolean) {
    const res = await api(authorCookie, 'POST', `${base()}/releases`, {
      batchId,
      gateId: gateAB,
      targetLaneIds: [laneB],
      items,
      ...(retryFailed ? { retryFailed } : {}),
    });
    assert.equal(res.status, 202, JSON.stringify(res.json));
    await server.jobRunner.drain();
    return (await api(authorCookie, 'GET', `${base()}/releases/batches/${batchId}`)).json as unknown as ReleaseBatchView;
  }

  const newBatchId = () => `batch_${randomUUID().replace(/-/g, '')}`;

  it('shows a release batch to its creator only, not to a project admin on another side', async () => {
    const issueId = randomUUID();
    await seedIssue({ id: issueId, title: 'Unreleased note about the pier cap', originLaneId: laneA, ownerUserId: authorId });
    // Not approved, so it is refused: the stored results name the draft and say why.
    const batchId = newBatchId();
    const own = await release(batchId, [{ kind: 'issue', id: issueId }]);
    assert.equal(own.results[0]?.id, issueId);
    assert.equal(own.results[0]?.ok, false);

    const admin = await createLocalUser(handle.db, {
      email: 'contractor-admin@northbridge.example',
      name: 'Fay Admin',
      password: 'Password123456!',
      role: 'user',
    });
    await handle.pool.query(`INSERT INTO project_members (project_id, user_id, role, state) VALUES ($1, $2, 'project_admin', 'active')`, [projectId, admin.id]);
    await handle.pool.query(`INSERT INTO lane_members (lane_id, subject_kind, subject_id) VALUES ($1, 'user', $2)`, [laneB, admin.id]);
    const adminCookie = `${sessionCookieName}=${(await createSession(handle.db, admin.id, 3_600_000)).token}`;

    // The other side's admin, and an admin on the creator's own side, are both told there is no such batch.
    for (const cookie of [adminCookie, checkerCookie]) {
      const res = await api(cookie, 'GET', `${base()}/releases/batches/${batchId}`);
      assert.equal(res.status, 404);
      assert.deepEqual(res.json, { error: 'not_found' });
    }
  });

  it('refuses to release a placement moved since its markup was approved, until it is approved again', async () => {
    const issueId = randomUUID();
    const markupId = randomUUID();
    const placementId = randomUUID();
    const documentId = `doc-${randomUUID()}`;
    const owner = { userId: authorId, partyId: null, groupId: null };
    const stamps = { createdBy: 'op-seed', createdAt: Date.now(), modifiedAt: Date.now(), clientTime: null, rev: 1, deleted: false, versions: {} };
    await handle.pool.query(`INSERT INTO streams (id, kind, seq, project_id) VALUES ($1, 'document', 0, $2)`, [documentId, projectId]);
    await handle.pool.query(`INSERT INTO documents (id, project_id, number, title) VALUES ($1, $2, 'M2-3', 'Pier layout sheet')`, [documentId, projectId]);
    await handle.pool.query(
      `INSERT INTO markups (id, stream_id, scope_id, type, rev, owner_user_id, record_json, project_id, origin_lane_id)
       VALUES ($1, $2, $3, 'cloud', 1, $4, $5::jsonb, $6, $7)`,
      [markupId, documentId, scopeId, authorId, JSON.stringify({ id: markupId, scopeId, type: 'cloud', content: { comment: 'Cover at pier 2', style: { color: '#ff0000' } }, owner, ...stamps }), projectId, laneA],
    );
    const geometry = { points: [[10, 10], [60, 40]] };
    await handle.pool.query(
      `INSERT INTO placements (id, stream_id, markup_id, revision_id, page_id, rev, record_json, scope_id, origin_lane_id)
       VALUES ($1, $2, $3, 'rev-a', 'page-1', 1, $4::jsonb, $5, $6)`,
      [placementId, documentId, markupId, JSON.stringify({ id: placementId, markupId, revisionId: 'rev-a', pageId: 'page-1', geometry, method: 'original', confidence: null, state: 'confirmed', ...stamps }), scopeId, laneA],
    );
    for (const [kind, id] of [['markup', markupId], ['placement', placementId]]) {
      await handle.pool.query(`INSERT INTO item_draft_access (item_kind, item_id, version_rev, subject_kind, subject_id) VALUES ($1, $2, 1, 'user', $3)`, [kind, id, authorId]);
    }
    await seedIssue({ id: issueId, title: 'Cover at pier 2', originLaneId: laneA, ownerUserId: authorId });
    await handle.pool.query(`UPDATE issues SET record_json = jsonb_set(record_json, '{markupIds}', $2::jsonb) WHERE id = $1`, [issueId, JSON.stringify([markupId])]);
    await handle.pool.query(`INSERT INTO issue_links (issue_id, markup_id) VALUES ($1, $2)`, [issueId, markupId]);
    await submitAndApprove(issueId);

    const preview = async () =>
      (await api(authorCookie, 'POST', `${base()}/releases/preview`, { gateId: gateAB, items: [{ kind: 'issue', id: issueId }] })).json as unknown as ReleasePreviewResult;
    assert.equal((await preview()).summary.releasableCount, 1, 'approved as it stands');

    // The author's open document says nothing of the server's note of the approval.
    const feed = await readFeed(handle.db, authorId, documentId, null);
    assert.equal(feed.kind, 'snapshot');
    if (feed.kind === 'snapshot') {
      assert.ok(feed.state.placements[placementId], 'the author reads the placement');
      assert.equal('checkApprovedRev' in feed.state.placements[placementId]!, false);
    }

    const moved = await server.pipeline.submitOperation(
      {
        opId: randomUUID(),
        schemaVersion: PROTOCOL_VERSION,
        streamId: documentId,
        type: 'placement.patch',
        entityId: placementId,
        payload: { geometry: { points: [[200, 200], [260, 240]] } },
        basedOn: { geometry: 0 },
      } as Operation,
      owner,
      undefined,
      { clientWrite: true },
    );
    assert.equal(moved.ok, true, JSON.stringify(moved));
    assert.equal((await handle.pool.query(`SELECT rev FROM placements WHERE id = $1`, [placementId])).rows[0].rev, 2);

    assert.equal((await preview()).items[0]?.reason, 'invalid_state');
    const refused = await release(newBatchId(), [{ kind: 'issue', id: issueId }]);
    assert.equal(refused.results[0]?.ok, false, JSON.stringify(refused));
    assert.equal(refused.results[0]?.error, 'invalid_state');
    assert.equal((await handle.pool.query(`SELECT count(*)::int AS n FROM releases WHERE item_id = $1`, [placementId])).rows[0].n, 0);

    const again = await api(checkerCookie, 'POST', `${base()}/checking/approve`, { items: [{ kind: 'issue', id: issueId }] });
    assert.equal((again.json.results as CheckingItemResult[])[0]?.ok, true, JSON.stringify(again.json));
    const released = await release(newBatchId(), [{ kind: 'issue', id: issueId }]);
    assert.equal(released.results[0]?.ok, true, JSON.stringify(released));
    const sent = (await handle.pool.query(`SELECT version_rev FROM releases WHERE item_id = $1`, [placementId])).rows;
    assert.deepEqual(sent.map((r) => r.version_rev), [2], 'the moved placement is what was released');
    const snapshot = (await handle.pool.query(`SELECT record_json FROM item_versions WHERE item_kind = 'placement' AND item_id = $1 AND version_rev = 2`, [placementId])).rows[0];
    assert.equal('checkApprovedRev' in snapshot.record_json, false, 'the note stays out of versions');
  });

  it('keeps a position carried to a new revision behind the wall until it is confirmed and released', async () => {
    const issueId = randomUUID();
    const markupId = randomUUID();
    const originalId = randomUUID();
    const carriedId = randomUUID();
    const documentId = `doc-${randomUUID()}`;
    const [revA, revB, pageA, pageB, sheetId] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const owner = { userId: authorId, partyId: null, groupId: null };
    const stamps = { createdBy: 'op-seed', createdAt: Date.now(), modifiedAt: Date.now(), clientTime: null, rev: 1, deleted: false, versions: {} };
    await handle.pool.query(`INSERT INTO streams (id, kind, seq, project_id) VALUES ($1, 'document', 0, $2)`, [documentId, projectId]);
    await handle.pool.query(`INSERT INTO documents (id, project_id, number, title) VALUES ($1, $2, 'M3-2', 'Deck drainage plan')`, [documentId, projectId]);
    await handle.pool.query(`INSERT INTO sheets (id, document_id, sheet_number) VALUES ($1, $2, 'D-101')`, [sheetId, documentId]);
    for (const [revisionId, pageId, label, day] of [[revA, pageA, 'A', '2026-01-01'], [revB, pageB, 'B', '2026-02-01']]) {
      await handle.pool.query(
        `INSERT INTO revisions (id, document_id, label, file_sha256, file_size, page_count, processing_status, created_at)
         VALUES ($1, $2, $3, $4, 1, 1, 'ready', $5)`,
        [revisionId, documentId, label, 'b'.repeat(64), day],
      );
      await handle.pool.query(`INSERT INTO pages (id, revision_id, sheet_id, position, width, height, rotation) VALUES ($1, $2, $3, 0, 842, 595, 0)`, [pageId, revisionId, sheetId]);
    }
    await handle.pool.query(
      `INSERT INTO markups (id, stream_id, scope_id, type, rev, owner_user_id, record_json, project_id, origin_lane_id, draft_visibility)
       VALUES ($1, $2, $3, 'cloud', 1, $4, $5::jsonb, $6, $7, 'private')`,
      [markupId, documentId, scopeId, authorId, JSON.stringify({ id: markupId, scopeId, type: 'cloud', content: { comment: 'Fall to outlet', style: { color: '#ff0000' } }, owner, ...stamps }), projectId, laneA],
    );
    const original = { id: originalId, markupId, revisionId: revA, pageId: pageA, geometry: { points: [[10, 10], [60, 40]] }, method: 'original', confidence: null, state: 'confirmed', ...stamps };
    await handle.pool.query(
      `INSERT INTO placements (id, stream_id, markup_id, revision_id, page_id, rev, record_json, scope_id, origin_lane_id)
       VALUES ($1, $2, $3, $4, $5, 1, $6::jsonb, $7, $8)`,
      [originalId, documentId, markupId, revA, pageA, JSON.stringify(original), scopeId, laneA],
    );
    for (const [kind, id] of [['markup', markupId], ['placement', originalId]]) {
      await handle.pool.query(`INSERT INTO item_draft_access (item_kind, item_id, version_rev, subject_kind, subject_id) VALUES ($1, $2, 1, 'user', $3)`, [kind, id, authorId]);
    }
    await seedIssue({ id: issueId, title: 'Fall to outlet', originLaneId: laneA, ownerUserId: authorId });
    await handle.pool.query(`UPDATE issues SET record_json = jsonb_set(record_json, '{markupIds}', $2::jsonb) WHERE id = $1`, [issueId, JSON.stringify([markupId])]);
    await handle.pool.query(`INSERT INTO issue_links (issue_id, markup_id) VALUES ($1, $2)`, [issueId, markupId]);
    await submitAndApprove(issueId);
    assert.equal((await release(newBatchId(), [{ kind: 'issue', id: issueId }])).results[0]?.ok, true);

    const carryPath = `${base()}/documents/${documentId}/revisions/${revB}/carry`;
    const read = async (cookie: string) => {
      const res = await api(cookie, 'GET', carryPath);
      assert.equal(res.status, 200, JSON.stringify(res.json));
      return res.json as unknown as CarryList;
    };
    // A PDF for one side counts only the comments that side would have had in it: not a draft it was never sent.
    const draftId = randomUUID();
    await handle.pool.query(
      `INSERT INTO markups (id, stream_id, scope_id, type, rev, owner_user_id, record_json, project_id, origin_lane_id, draft_visibility)
       VALUES ($1, $2, $3, 'cloud', 1, $4, $5::jsonb, $6, $7, 'private')`,
      [draftId, documentId, scopeId, authorId, JSON.stringify({ id: draftId, scopeId, type: 'cloud', content: { comment: 'Private note' }, owner, ...stamps }), projectId, laneA],
    );
    const draftPlacementId = randomUUID();
    await handle.pool.query(
      `INSERT INTO placements (id, stream_id, markup_id, revision_id, page_id, rev, record_json, scope_id, origin_lane_id)
       VALUES ($1, $2, $3, $4, $5, 1, $6::jsonb, $7, $8)`,
      [draftPlacementId, documentId, draftId, revA, pageA, JSON.stringify({ ...original, id: draftPlacementId, markupId: draftId }), scopeId, laneA],
    );
    for (const [kind, id] of [['markup', draftId], ['placement', draftPlacementId]]) {
      await handle.pool.query(`INSERT INTO item_draft_access (item_kind, item_id, version_rev, subject_kind, subject_id) VALUES ($1, $2, 1, 'user', $3)`, [kind, id, authorId]);
    }
    const leftOut = async (audienceLaneId: string | null) => {
      const preview = await previewAudienceExport(handle.db, authorId, projectId, { audienceLaneId, revisionId: revB });
      assert.equal(preview.kind, 'preview');
      return preview.kind === 'preview' ? preview.preview.unconfirmedOpen : null;
    };
    assert.deepEqual([await leftOut(null), await leftOut(laneB)], [2, 1]);
    await handle.pool.query('UPDATE markups SET deleted = true WHERE id = $1', [draftId]);

    // The receiving side has the comment, with nowhere on revision B yet, and may not place it.
    const received = await read(recipientCookie);
    assert.deepEqual(received.items.map((i) => [i.markupId, i.placement, i.canPlace]), [[markupId, null, false]]);

    // Even as a project admin, who may edit anyone's comment, they cannot put a position on one that
    // belongs to the other side: it would be written into that side's lane, and read there as its own.
    const setRole = (role: string) => handle.pool.query('UPDATE project_members SET role = $3 WHERE project_id = $1 AND user_id = $2', [projectId, recipientId, role]);
    await setRole('project_admin');
    try {
      assert.equal((await read(recipientCookie)).items[0]?.canPlace, false);
      const intrusion = await server.pipeline.submitOperation(
        {
          opId: randomUUID(),
          schemaVersion: PROTOCOL_VERSION,
          streamId: documentId,
          type: 'placement.create',
          entityId: randomUUID(),
          payload: { markupId, revisionId: revB, pageId: pageB, geometry: { points: [[1, 1], [9, 9]] }, method: 'manual', confidence: null, state: 'confirmed' },
        },
        { userId: recipientId, partyId: null, groupId: null },
        undefined,
        { clientWrite: true },
      );
      assert.equal(intrusion.ok, false, 'the receiving side cannot place the comment');
      assert.equal((await handle.pool.query('SELECT count(*)::int AS n FROM placements WHERE markup_id = $1', [markupId])).rows[0].n, 1);
    } finally {
      await setRole('reviewer');
    }

    const send = async (op: Record<string, unknown>) => {
      const ack = await server.pipeline.submitOperation({ opId: randomUUID(), schemaVersion: PROTOCOL_VERSION, streamId: documentId, ...op } as Operation, owner, undefined, { clientWrite: true });
      assert.equal(ack.ok, true, JSON.stringify(ack));
    };
    await send({
      type: 'placement.create',
      entityId: carriedId,
      payload: { markupId, revisionId: revB, pageId: pageB, geometry: { points: [[24, 12], [74, 42]] }, method: 'aligned', confidence: 0.9, state: 'suggested' },
    });
    const recipientSees = async () => {
      const feed = await readFeed(handle.db, recipientId, documentId, null);
      assert.equal(feed.kind, 'snapshot');
      return feed.kind === 'snapshot' && !!feed.state.placements[carriedId];
    };
    const releasedAcross = async () =>
      (await handle.pool.query(`SELECT version_rev FROM releases WHERE item_id = $1 AND to_lane_id = $2`, [carriedId, laneB])).rows.map((r) => r.version_rev);
    assert.equal((await read(authorCookie)).items[0]?.placement?.state, 'suggested', 'its own side sees it');
    assert.equal((await read(authorCookie)).items[0]?.placement?.sentAcross, false);

    // Not a byte of what the other side reads changes.
    assert.deepEqual(await read(recipientCookie), received);
    assert.equal(await recipientSees(), false);

    // Releasing the issue again, even by a checker, leaves an unconfirmed position behind.
    const again = await api(checkerCookie, 'POST', `${base()}/releases`, { batchId: newBatchId(), gateId: gateAB, targetLaneIds: [laneB], items: [{ kind: 'issue', id: issueId }] });
    assert.ok(again.status < 300, JSON.stringify(again.json));
    await server.jobRunner.drain();
    assert.deepEqual(await releasedAcross(), []);
    assert.deepEqual(await read(recipientCookie), received);

    await send({ type: 'placement.patch', entityId: carriedId, payload: { placed: { state: 'confirmed' } }, basedOn: { state: 0 } });
    // Confirming releases nothing, and the new position has been approved by nobody.
    assert.deepEqual(await releasedAcross(), []);
    assert.deepEqual(await read(recipientCookie), received);
    assert.equal((await handle.pool.query(`SELECT record_json ? 'checkApprovedRev' AS approved FROM placements WHERE id = $1`, [carriedId])).rows[0].approved, false);

    // So the gate refuses the author, who is not a checker...
    const refused = await release(newBatchId(), [{ kind: 'issue', id: issueId }]);
    assert.equal(refused.results[0]?.ok, false);
    assert.match(JSON.stringify(refused.results[0]), /requires checking before release/);
    assert.deepEqual(await releasedAcross(), []);
    // ...who can submit the issue for check again, although it was already released.
    const check = async (cookie: string, step: 'submit' | 'return') =>
      ((await api(cookie, 'POST', `${base()}/checking/${step}`, { items: [{ kind: 'issue', id: issueId }] })).json.results as CheckingItemResult[])[0];
    assert.equal((await check(authorCookie, 'submit'))?.ok, true);
    // The checker is offered Return, but not a change to what the other side already has.
    const listed = await api(checkerCookie, 'GET', `${base()}/workflow/items`);
    const offered = (listed.json.items as WorkflowItemSummary[]).find((i) => i.id === issueId)!;
    assert.deepEqual([offered.actions.canReturn, offered.canCheckEdit, offered.canCheckDelete], [true, false, false]);
    const returned = await check(checkerCookie, 'return');
    assert.equal(returned?.ok, true, JSON.stringify(returned));
    const checkingState = async () => (await handle.pool.query('SELECT checking_state FROM issues WHERE id = $1', [issueId])).rows[0].checking_state;
    assert.equal(await checkingState(), 'returned');
    assert.deepEqual(await read(recipientCookie), received, 'returning it shows the other side nothing');
    assert.equal((await release(newBatchId(), [{ kind: 'issue', id: issueId }])).results[0]?.ok, false);
    // Sent back, it goes round again.
    await submitAndApprove(issueId);

    assert.deepEqual(await read(recipientCookie), received, 'checking it shows the other side nothing');
    const sent = await release(newBatchId(), [{ kind: 'issue', id: issueId }]);
    assert.equal(sent.results[0]?.ok, true, JSON.stringify(sent.results));
    assert.deepEqual(await releasedAcross(), [2]);
    assert.equal(await recipientSees(), true);
    assert.equal((await read(recipientCookie)).items[0]?.placement?.state, 'confirmed');
    // The sending side is told the other one has it; the receiving side, which cannot change it, is not.
    assert.equal((await read(authorCookie)).items[0]?.placement?.sentAcross, true);
    assert.equal((await read(recipientCookie)).items[0]?.placement?.sentAcross, false);
    // Without amendments its own side is told beforehand that it cannot be moved.
    const movable = async () => {
      const item = (await read(authorCookie)).items[0]!;
      return [item.canPlace, !!item.placement?.held];
    };
    assert.deepEqual(await movable(), [true, false]);
    await handle.pool.query('UPDATE scopes SET allow_amendment_while_open = false WHERE id = $1', [scopeId]);
    try {
      assert.deepEqual(await movable(), [false, true]);
    } finally {
      await handle.pool.query('UPDATE scopes SET allow_amendment_while_open = true WHERE id = $1', [scopeId]);
    }
  });

  it('holds what has been sent to another side to the amendment and withdrawal rules on its own side', async () => {
    const issueId = randomUUID();
    const markupId = randomUUID();
    const placementId = randomUUID();
    const responseId = randomUUID();
    const documentId = `doc-${randomUUID()}`;
    const [revA, revB, pageA, pageB, sheetId] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const owner = { userId: authorId, partyId: null, groupId: null };
    const stamps = { createdBy: 'op-seed', createdAt: Date.now(), modifiedAt: Date.now(), clientTime: null, rev: 1, deleted: false, versions: {} };
    await handle.pool.query(`INSERT INTO streams (id, kind, seq, project_id) VALUES ($1, 'document', 0, $2)`, [documentId, projectId]);
    await handle.pool.query(`INSERT INTO documents (id, project_id, number, title) VALUES ($1, $2, 'M4-1', 'Abutment details')`, [documentId, projectId]);
    await handle.pool.query(`INSERT INTO sheets (id, document_id, sheet_number) VALUES ($1, $2, 'S-401')`, [sheetId, documentId]);
    for (const [revisionId, pageId, label, day] of [[revA, pageA, 'A', '2026-01-01'], [revB, pageB, 'B', '2026-02-01']]) {
      await handle.pool.query(
        `INSERT INTO revisions (id, document_id, label, file_sha256, file_size, page_count, processing_status, created_at)
         VALUES ($1, $2, $3, $4, 1, 1, 'ready', $5)`,
        [revisionId, documentId, label, 'c'.repeat(64), day],
      );
      await handle.pool.query(`INSERT INTO pages (id, revision_id, sheet_id, position, width, height, rotation) VALUES ($1, $2, $3, 0, 842, 595, 0)`, [pageId, revisionId, sheetId]);
    }
    await handle.pool.query(
      `INSERT INTO markups (id, stream_id, scope_id, type, rev, owner_user_id, record_json, project_id, origin_lane_id)
       VALUES ($1, $2, $3, 'cloud', 1, $4, $5::jsonb, $6, $7)`,
      [markupId, documentId, scopeId, authorId, JSON.stringify({ id: markupId, scopeId, type: 'cloud', content: { comment: 'Drain behind abutment', style: { color: '#ff0000' } }, owner, ...stamps }), projectId, laneA],
    );
    await handle.pool.query(
      `INSERT INTO placements (id, stream_id, markup_id, revision_id, page_id, rev, record_json, scope_id, origin_lane_id)
       VALUES ($1, $2, $3, $7, $8, 1, $4::jsonb, $5, $6)`,
      [placementId, documentId, markupId, JSON.stringify({ id: placementId, markupId, revisionId: revA, pageId: pageA, geometry: { points: [[10, 10], [60, 40]] }, method: 'original', confidence: null, state: 'confirmed', ...stamps }), scopeId, laneA, revA, pageA],
    );
    for (const [kind, id] of [['markup', markupId], ['placement', placementId]]) {
      await handle.pool.query(`INSERT INTO item_draft_access (item_kind, item_id, version_rev, subject_kind, subject_id) VALUES ($1, $2, 1, 'user', $3)`, [kind, id, authorId]);
    }
    await seedIssue({ id: issueId, title: 'Drain behind abutment', originLaneId: laneA, ownerUserId: authorId });
    await handle.pool.query(`UPDATE issues SET record_json = jsonb_set(record_json, '{markupIds}', $2::jsonb) WHERE id = $1`, [issueId, JSON.stringify([markupId])]);
    await handle.pool.query(`INSERT INTO issue_links (issue_id, markup_id) VALUES ($1, $2)`, [issueId, markupId]);

    const submit = (streamId: string, type: string, entityId: string, payload: Record<string, unknown>, basedOn?: Record<string, number>) =>
      server.pipeline.submitOperation(
        { opId: randomUUID(), schemaVersion: PROTOCOL_VERSION, streamId, type, entityId, payload, ...(basedOn ? { basedOn } : {}) } as Operation,
        owner,
        undefined,
        { clientWrite: true },
      );
    const accepted = async (...args: Parameters<typeof submit>) => {
      const ack = await submit(...args);
      assert.equal(ack.ok, true, `${args[1]}: ${JSON.stringify(ack)}`);
    };
    const refused = async (expected: RegExp, ...args: Parameters<typeof submit>) => {
      const ack = await submit(...args);
      assert.equal(ack.ok, false, `${args[1]} was accepted`);
      assert.match(JSON.stringify(ack), expected, args[1]);
    };
    await accepted(projectId, 'response.create', responseId, { parent: { kind: 'issue', id: issueId }, inReplyTo: null, kind: 'formal', body: 'Agreed, add a weep hole' });
    await submitAndApprove(issueId);
    for (const step of [[authorCookie, 'submit'], [checkerCookie, 'approve']] as const) {
      await api(step[0], 'POST', `${base()}/checking/${step[1]}`, { items: [{ kind: 'response', id: responseId }] });
    }
    const sent = await release(newBatchId(), [{ kind: 'issue', id: issueId }, { kind: 'response', id: responseId } as never]);
    assert.deepEqual(sent.results.map((r) => r.ok), [true, true], JSON.stringify(sent.results));

    const amendments = (on: boolean) => handle.pool.query('UPDATE scopes SET allow_amendment_while_open = $2 WHERE id = $1', [scopeId, on]);
    const replyPermissions = async () => {
      const res = await api(authorCookie, 'GET', `/api/projects/${projectId}/register`);
      assert.equal(res.status, 200);
      const entry = (res.json.entries as { issueId: string; permissions: Record<string, unknown>; replies: { id: string; canEdit: boolean; canDelete: boolean; editReason?: string; deleteReason?: string }[] }[]).find((e) => e.issueId === issueId)!;
      const reply = entry.replies.find((r) => r.id === responseId)!;
      return { entry: [entry.permissions.editMarkup, entry.permissions.editMarkupReason, entry.permissions.tick], reply: [reply.canEdit, reply.editReason, reply.canDelete, reply.deleteReason] };
    };
    let carried = '';
    try {
      // What the app is told it has sent, on the document it has open; the receiving side is told of nothing.
      const sentOn = async (userId: string) => {
        const access = await resolveDocumentAccess(handle.db, userId, documentId);
        return loadReleasedOnStream(handle.db, access!, documentId);
      };
      assert.deepEqual(await sentOn(authorId), [markupId, issueId, responseId].sort());
      assert.deepEqual(await sentOn(recipientId), []);

      // And it arrives with what the open document may do, to its own side only.
      const toldOnOpen = async (cookie: string) => {
        const socket = new WebSocket(`${baseUrl.replace(/^http/, 'ws')}/ws`, { headers: { cookie, origin: baseUrl } });
        try {
          return await new Promise<{ ids: string[]; amend: boolean } | undefined>((resolve, reject) => {
            socket.on('error', reject);
            socket.on('open', () => {
              socket.send(JSON.stringify({ type: 'hello', protocol: { min: 1, max: PROTOCOL_VERSION } }));
              socket.send(JSON.stringify({ type: 'open', streamId: documentId, cursor: null, pendingOpIds: [] }));
            });
            socket.on('message', (data) => {
              const frame = JSON.parse(String(data)) as { type: string; rules?: { released?: { ids: string[]; amend: boolean } } };
              if (frame.type === 'access') resolve(frame.rules?.released);
            });
          });
        } finally {
          socket.close();
        }
      };
      assert.deepEqual(await toldOnOpen(authorCookie), { ids: [markupId, issueId, responseId].sort(), amend: true });
      assert.equal(await toldOnOpen(recipientCookie), undefined);

      // Amendments allowed: rewording goes through, deleting does not, by any route.
      await accepted(documentId, 'markup.patch', markupId, { set: { comment: 'Drain behind the abutment' } }, { comment: 0 });
      await refused(/Released items/, documentId, 'markup.delete', markupId, {});
      // A position alone may still be taken off, as carrying a comment to a new page does.
      await accepted(documentId, 'placement.delete', placementId, {});
      await accepted(documentId, 'placement.restore', placementId, {});
      await refused(/Released items/, projectId, 'response.delete', responseId, {});
      assert.deepEqual(await replyPermissions(), { entry: [true, undefined, true], reply: [true, undefined, false, 'released_no_delete'] });

      // Amendments not allowed: no rewording or moving either. Ticking is not an amendment.
      await amendments(false);
      await refused(/"code":"forbidden"/, documentId, 'markup.patch', markupId, { set: { comment: 'Changed after sending' } });
      await refused(/"code":"forbidden"/, documentId, 'placement.patch', placementId, { geometry: { points: [[1, 1], [2, 2]] } });
      await refused(/"code":"forbidden"/, projectId, 'issue.patch', issueId, { title: 'Changed after sending' });
      await refused(/"code":"forbidden"/, projectId, 'response.patch', responseId, { body: 'Changed after sending' });
      await accepted(projectId, 'issue.patch', issueId, { checked: true }, { checked: 0 });
      assert.deepEqual(await replyPermissions(), { entry: [false, 'released', true], reply: [false, 'released', false, 'released_no_delete'] });

      // Moving a comment to another place is an amendment too, however it is put together.
      const pageA2 = randomUUID();
      await handle.pool.query(`INSERT INTO pages (id, revision_id, sheet_id, position, width, height, rotation) VALUES ($1, $2, $3, 1, 842, 595, 0)`, [pageA2, revA, sheetId]);
      const batch = async (ops: [string, string, Record<string, unknown>, Record<string, number>?][]) => {
        const batchId = randomUUID();
        return server.pipeline.submitBatch(
          ops.map(([type, entityId, payload, basedOn]) => ({ opId: randomUUID(), schemaVersion: PROTOCOL_VERSION, batchId, batchSize: ops.length, streamId: documentId, type, entityId, payload, ...(basedOn ? { basedOn } : {}) }) as Operation),
          owner,
          undefined,
          { clientWrite: true },
        );
      };
      const elsewhere = (revisionId: string, pageId: string, method: string) => ({ markupId, revisionId, pageId, geometry: { points: [[5, 5], [40, 40]] }, method, confidence: null, state: 'confirmed' });
      for (const [name, ops] of [
        ['off, back and reshaped', [['placement.delete', placementId, {}], ['placement.restore', placementId, {}], ['placement.patch', placementId, { geometry: { points: [[1, 1], [2, 2]] } }, { geometry: 0 }]]],
        ['off and made again on its page', [['placement.delete', placementId, {}], ['placement.create', randomUUID(), elsewhere(revA, pageA, 'original')]]],
        ['off and made again on another page', [['placement.delete', placementId, {}], ['placement.create', randomUUID(), elsewhere(revA, pageA2, 'manual')]]],
        ['the position it was raised with taken off', [['placement.delete', placementId, {}]]],
        ['a second position it was raised with', [['placement.create', randomUUID(), elsewhere(revB, pageB, 'original')]]],
      ] as [string, [string, string, Record<string, unknown>, Record<string, number>?][]][]) {
        const ack = await batch(ops);
        assert.equal(ack.ok, false, `${name} was accepted`);
        assert.match(JSON.stringify(ack), /"code":"(forbidden|invalid)"/, name);
      }

      // A carried position that was never sent is still moved and taken off freely.
      const loose = randomUUID();
      await accepted(documentId, 'placement.create', loose, elsewhere(revB, pageB, 'manual'));
      await accepted(documentId, 'placement.delete', loose, {});
      await accepted(documentId, 'placement.restore', loose, {});
      const moved = await batch([['placement.delete', loose, {}], ['placement.create', randomUUID(), elsewhere(revB, pageB, 'manual')]]);
      assert.equal(moved.ok, true, JSON.stringify(moved));
      await handle.pool.query('DELETE FROM placements WHERE markup_id = $1 AND revision_id = $2', [markupId, revB]);

      // Restoring is no way round: only what was sent comes back.
      const neverSent = randomUUID();
      await handle.pool.query(
        `INSERT INTO placements (id, stream_id, markup_id, revision_id, page_id, rev, record_json, scope_id, origin_lane_id)
         VALUES ($1, $2, $3, $4, $5, 1, $6::jsonb, $7, $8)`,
        [neverSent, documentId, markupId, revA, pageA2, JSON.stringify({ id: neverSent, markupId, revisionId: revA, pageId: pageA2, geometry: { points: [[3, 3], [4, 4]] }, method: 'original', confidence: null, state: 'confirmed', ...stamps, deleted: true }), scopeId, laneA],
      );
      await handle.pool.query(`INSERT INTO item_draft_access (item_kind, item_id, version_rev, subject_kind, subject_id) VALUES ('placement', $1, 1, 'user', $2)`, [neverSent, authorId]);
      await amendments(true);
      await accepted(documentId, 'placement.delete', placementId, {});
      await amendments(false);
      await refused(/"code":"(forbidden|invalid)"/, documentId, 'placement.restore', neverSent, {});
      await refused(/"code":"(forbidden|invalid)"/, documentId, 'placement.create', randomUUID(), elsewhere(revA, pageA2, 'manual'));
      await accepted(documentId, 'placement.restore', placementId, {});

      // With amendments allowed it is moved like any other.
      await amendments(true);
      const amended = await batch([['placement.delete', placementId, {}], ['placement.create', randomUUID(), elsewhere(revA, pageA2, 'original')]]);
      assert.equal(amended.ok, true, JSON.stringify(amended));
      await handle.pool.query('DELETE FROM placements WHERE markup_id = $1 AND id <> $2', [markupId, placementId]);
      await handle.pool.query(`UPDATE placements SET record_json = jsonb_set(record_json, '{deleted}', 'false') WHERE id = $1`, [placementId]);
      await amendments(false);

      // A position added since, and not yet sent, can still be confirmed: carry-over goes on.
      carried = randomUUID();
      await accepted(documentId, 'placement.create', carried, { markupId, revisionId: revB, pageId: pageB, geometry: { points: [[1, 1], [9, 9]] }, method: 'aligned', confidence: 0.9, state: 'suggested' });
      await accepted(documentId, 'placement.patch', carried, { placed: { state: 'confirmed' } }, { state: 0 });

      // Something never sent is the author's to reword and delete.
      const draftReply = randomUUID();
      await accepted(projectId, 'response.create', draftReply, { parent: { kind: 'issue', id: issueId }, inReplyTo: null, kind: 'formal', body: 'Internal note' });
      await accepted(projectId, 'response.patch', draftReply, { body: 'Internal note, reworded' }, { body: 0 });
      await accepted(projectId, 'response.delete', draftReply, {});

      // Once withdrawn from the other side it is no longer sent, and both are open again.
      await handle.pool.query('UPDATE releases SET withdrawn_at = now() WHERE item_id = ANY($1::text[])', [[markupId, placementId, issueId, responseId]]);
      const commentVersion = (await handle.pool.query(`SELECT record_json #>> '{versions,comment,v}' AS v FROM markups WHERE id = $1`, [markupId])).rows[0].v;
      await accepted(documentId, 'markup.patch', markupId, { set: { comment: 'Reworded after withdrawing' } }, { comment: Number(commentVersion) });
      await accepted(projectId, 'response.delete', responseId, {});
      await handle.pool.query('UPDATE releases SET withdrawn_at = NULL WHERE item_id = ANY($1::text[])', [[markupId, placementId, issueId, responseId]]);
      const theirs = await readFeed(handle.db, recipientId, documentId, null);
      assert.equal(theirs.kind, 'snapshot');
      assert.doesNotMatch(JSON.stringify(theirs.kind === 'snapshot' && theirs.state), /Drain behind the abutment|Changed after|Reworded|Internal note/, 'nothing written since sending reaches the other side');
      assert.equal(theirs.kind === 'snapshot' && !!theirs.state.placements[carried], false);
    } finally {
      await amendments(true);
    }
  });

  /** A batch row as a server that stopped part-way through it would leave it. */
  async function seedRunningBatch(batchId: string, items: { kind: 'issue'; id: string; expectedRev: number }[], age: string) {
    const requestHash = normalizeReleaseRequestHash({ scopeId, gateId: gateAB, targetLaneIds: [laneB], items });
    await handle.pool.query(
      `INSERT INTO release_batches (id, project_id, scope_id, gate_id, actor_user_id, target_lane_ids, status, request_hash, results_json, created_at)
       VALUES ($1, $2, $3, $4, $5, ARRAY[$6]::text[], 'running', $7, '[]'::jsonb, now() - $8::interval)`,
      [batchId, projectId, scopeId, gateAB, authorId, laneB, requestHash, age],
    );
  }

  it('recovers a batch left running by a server that stopped, before or after it released', async () => {
    const issueId = randomUUID();
    await seedIssue({ id: issueId, title: 'Bearing level at abutment', originLaneId: laneA, ownerUserId: authorId });
    await submitAndApprove(issueId);
    const items = [{ kind: 'issue' as const, id: issueId, expectedRev: 1 }];

    // Stopped before releasing anything: asking again runs it.
    const batchId = newBatchId();
    await seedRunningBatch(batchId, items, '1 hour');
    const first = await release(batchId, items, true);
    assert.equal(first.status, 'completed');
    assert.equal(first.results[0]?.ok, true, JSON.stringify(first));
    assert.equal(first.results[0]?.rev, 2, 'numbered on first crossing');

    // Stopped after releasing but before storing the results: the issue is now at revision 2, and
    // the retry reports that release instead of refusing the revision or releasing again.
    const releases = async () => (await handle.pool.query(`SELECT id FROM releases WHERE item_id = $1`, [issueId])).rows;
    const before = await releases();
    assert.equal(before.length, 1);
    await handle.pool.query(
      `UPDATE release_batches SET status = 'running', results_json = '[]'::jsonb, completed_at = NULL, created_at = now() - interval '1 hour' WHERE id = $1`,
      [batchId],
    );
    const abandoned = (await api(authorCookie, 'GET', `${base()}/releases/batches/${batchId}`)).json as unknown as ReleaseBatchView;
    assert.equal(abandoned.status, 'failed', 'reading it says it will not finish');
    const second = await release(batchId, items, true);
    assert.equal(second.status, 'completed');
    assert.deepEqual(second.results, first.results);
    assert.deepEqual(await releases(), before);

    // One that only just started is left alone.
    const recent = newBatchId();
    await seedRunningBatch(recent, items, '1 second');
    const still = (await api(authorCookie, 'GET', `${base()}/releases/batches/${recent}`)).json as unknown as ReleaseBatchView;
    assert.equal(still.status, 'running');
  });

  it('never takes a batch still waiting its turn for abandoned, however old', async () => {
    const issueId = randomUUID();
    await seedIssue({ id: issueId, title: 'Waiting behind a long batch', originLaneId: laneA, ownerUserId: authorId });
    await submitAndApprove(issueId);
    const queued: ReleaseBatchJobPayload[] = [];
    const heldRunner = {
      enqueue: async (_name: string, payload: ReleaseBatchJobPayload) => void queued.push(payload),
    } as unknown as JobRunner;
    const batchId = newBatchId();
    const started = await startReleaseBatch(handle.db, heldRunner, {
      batchId,
      projectId,
      actorUserId: authorId,
      gateId: gateAB,
      targetLaneIds: [laneB],
      items: [{ kind: 'issue', id: issueId }],
    });
    assert.equal(started.ok, true);

    const read = () => getReleaseBatch(handle.db, { projectId, batchId, actorUserId: authorId, staleAfterMs: 0 });
    const waiting = await read();
    assert.equal(waiting.ok && waiting.batch.status, 'queued');

    await runReleaseBatchJob({ db: handle.db }, queued[0]!);
    const done = await read();
    assert.equal(done.ok && done.batch.status, 'completed');
  });
});
