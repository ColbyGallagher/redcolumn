import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { applyOp, parseOperation, PROTOCOL_VERSION, type Operation } from '@nb/ops';
import { buildServer, type ServerInstance } from './app.ts';
import { createLocalUser, createSession } from './auth.ts';
import { loadConfig } from './config.ts';
import { createDb, createPool, type DbHandle } from './db.ts';
import { createLogger } from './logger.ts';
import { runMigrations } from './migrate.ts';
import { previewAudienceExport, readAudienceProjectRegister, readAudienceRevisionSnapshot } from './audienceExport.ts';
import WebSocket from 'ws';
import { loadReleasedOnStream, resolveDocumentAccess } from './documentAccess.ts';
import { readCarryList, type CarryList } from './carry.ts';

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
import { ensureReaderRole, readAsUser, readFeed, type FeedRead } from './syncFeed.ts';
import { readCommentCounts } from './commentCounts.ts';
import type { OpsState } from '@nb/ops';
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

  it('shows the receiving side the last released version of what has been amended, until the change is released too', async () => {
    const issueId = randomUUID();
    const markupId = randomUUID();
    const placementId = randomUUID();
    const responseId = randomUUID();
    const documentId = `doc-${randomUUID()}`;
    const [revisionId, pageId, sheetId] = [randomUUID(), randomUUID(), randomUUID()];
    const owner = { userId: authorId, partyId: null, groupId: null };
    const stamps = { createdBy: 'op-seed', createdAt: Date.now(), modifiedAt: Date.now(), clientTime: null, rev: 1, deleted: false, versions: {} };
    await handle.pool.query(`INSERT INTO streams (id, kind, seq, project_id) VALUES ($1, 'document', 0, $2)`, [documentId, projectId]);
    await handle.pool.query(`INSERT INTO documents (id, project_id, number, title) VALUES ($1, $2, 'M4-2', 'Pier details')`, [documentId, projectId]);
    await handle.pool.query(`INSERT INTO sheets (id, document_id, sheet_number) VALUES ($1, $2, 'S-402')`, [sheetId, documentId]);
    await handle.pool.query(
      `INSERT INTO revisions (id, document_id, label, file_sha256, file_size, page_count, processing_status) VALUES ($1, $2, 'A', $3, 1, 1, 'ready')`,
      [revisionId, documentId, 'd'.repeat(64)],
    );
    await handle.pool.query(`INSERT INTO pages (id, revision_id, sheet_id, position, width, height, rotation) VALUES ($1, $2, $3, 0, 842, 595, 0)`, [pageId, revisionId, sheetId]);
    await handle.pool.query(
      `INSERT INTO markups (id, stream_id, scope_id, type, rev, owner_user_id, record_json, project_id, origin_lane_id)
       VALUES ($1, $2, $3, 'cloud', 1, $4, $5::jsonb, $6, $7)`,
      [markupId, documentId, scopeId, authorId, JSON.stringify({ id: markupId, scopeId, type: 'cloud', content: { comment: 'Sent comment', style: { color: '#ff0000' } }, owner, ...stamps }), projectId, laneA],
    );
    // A later revision, onto which the comment has not been carried.
    const nextRevisionId = randomUUID();
    await handle.pool.query(
      `INSERT INTO revisions (id, document_id, label, file_sha256, file_size, page_count, processing_status, created_at) VALUES ($1, $2, 'B', $3, 1, 1, 'ready', now() + interval '1 day')`,
      [nextRevisionId, documentId, 'e'.repeat(64)],
    );
    await handle.pool.query(`INSERT INTO pages (id, revision_id, sheet_id, position, width, height, rotation) VALUES ($1, $2, $3, 0, 842, 595, 0)`, [randomUUID(), nextRevisionId, sheetId]);
    const position = { id: placementId, markupId, revisionId, pageId, geometry: { points: [[10, 10], [60, 40]] }, method: 'original', confidence: null, state: 'confirmed', ...stamps };
    await handle.pool.query(
      `INSERT INTO placements (id, stream_id, markup_id, revision_id, page_id, rev, record_json, scope_id, origin_lane_id)
       VALUES ($1, $2, $3, $4, $5, 1, $6::jsonb, $7, $8)`,
      [placementId, documentId, markupId, revisionId, pageId, JSON.stringify(position), scopeId, laneA],
    );
    for (const [kind, id] of [['markup', markupId], ['placement', placementId]]) {
      await handle.pool.query(`INSERT INTO item_draft_access (item_kind, item_id, version_rev, subject_kind, subject_id) VALUES ($1, $2, 1, 'user', $3)`, [kind, id, authorId]);
    }
    await seedIssue({ id: issueId, title: 'Sent title', originLaneId: laneA, ownerUserId: authorId });
    await handle.pool.query(`UPDATE issues SET record_json = jsonb_set(record_json, '{markupIds}', $2::jsonb) WHERE id = $1`, [issueId, JSON.stringify([markupId])]);
    await handle.pool.query(`INSERT INTO issue_links (issue_id, markup_id) VALUES ($1, $2)`, [issueId, markupId]);

    const submit = async (streamId: string, type: string, entityId: string, payload: Record<string, unknown>, basedOn?: Record<string, number>) => {
      const ack = await server.pipeline.submitOperation(
        { opId: randomUUID(), schemaVersion: PROTOCOL_VERSION, streamId, type, entityId, payload, ...(basedOn ? { basedOn } : {}) } as Operation,
        owner,
        undefined,
        { clientWrite: true },
      );
      assert.equal(ack.ok, true, `${type}: ${JSON.stringify(ack)}`);
    };
    const send = async () => {
      await submitAndApprove(issueId);
      for (const step of [[authorCookie, 'submit'], [checkerCookie, 'approve']] as const) {
        await api(step[0], 'POST', `${base()}/checking/${step[1]}`, { items: [{ kind: 'response', id: responseId }] });
      }
      const sent = await release(newBatchId(), [{ kind: 'issue', id: issueId }, { kind: 'response', id: responseId } as never]);
      assert.deepEqual(sent.results.map((r) => r.ok), [true, true], JSON.stringify(sent.results));
    };
    await submit(projectId, 'response.create', responseId, { parent: { kind: 'issue', id: issueId }, inReplyTo: null, kind: 'formal', body: 'First wording' });
    // A change made before it was sent, which is part of the history that goes with it.
    await submit(projectId, 'response.patch', responseId, { body: 'Sent reply' }, { body: 0 });
    await send();

    type Seen = { comment?: string; points?: number[][]; title?: string; body?: string };
    const seenIn = (state: OpsState): Seen[] =>
      Object.values(state.markups).map((m) => ({
        comment: m.content.comment,
        points: (Object.values(state.placements).filter((p) => p.markupId === m.id && !p.deleted).map((p) => (p.geometry as { points: number[][] }).points[0])) as number[][],
        title: Object.values(state.issues).find((i) => i.markupIds.includes(m.id))?.title,
        body: Object.values(state.responses)[0]?.body,
      }));
    const snapshot = async () => {
      const feed = await readFeed(handle.db, recipientId, documentId, null);
      assert.equal(feed.kind, 'snapshot');
      return feed as Extract<FeedRead, { kind: 'snapshot' }>;
    };
    /** Everything the receiving side can read: the open document, the register, the comment count and the history. */
    const theirs = async () => {
      const register = await api(recipientCookie, 'GET', `/api/projects/${projectId}/register`);
      assert.equal(register.status, 200);
      const entries = (register.json.entries as { documentId: string }[]).filter((e) => e.documentId === documentId);
      const history = await api(recipientCookie, 'GET', `/api/projects/${projectId}/documents/${documentId}/history?markupId=${markupId}`);
      const counts = await readCommentCounts(handle.db, recipientId, projectId, [documentId]);
      const carry = await readCarryList(handle.db, recipientId, { projectId, documentId, revisionId: nextRevisionId });
      const listed = await readAudienceProjectRegister(handle.db, recipientId, projectId, laneB);
      const exported = await readAudienceRevisionSnapshot(handle.db, recipientId, projectId, documentId, laneB);
      assert.equal(listed.kind, 'register', JSON.stringify(listed));
      assert.equal(exported.kind, 'snapshot', JSON.stringify(exported));
      return {
        carry: JSON.stringify(carry),
        audienceRegister: JSON.stringify(listed.kind === 'register' && (listed.register.entries as { documentId: string }[]).filter((e) => e.documentId === documentId)),
        audienceDocument: JSON.stringify(exported),
        open: seenIn((await snapshot()).state),
        register: JSON.stringify(entries),
        total: counts!.get(documentId)!.total,
        history: [history.status, JSON.stringify(history.json)] as const,
      };
    };
    const released = [{ comment: 'Sent comment', points: [[10, 10]], title: 'Sent title', body: 'Sent reply' }];
    const assertReleased = async (when: string) => {
      const now = await theirs();
      assert.deepEqual(now.open, released, `open document, ${when}`);
      assert.ok(now.register.includes('Sent comment'), `register, ${when}: ${now.register}`);
      assert.equal(now.total, 1, `comment count, ${when}`);
      for (const [where, text] of [['carry list', now.carry], ['register export', now.audienceRegister], ['revision export', now.audienceDocument]] as const) {
        assert.ok(text.includes('Sent comment'), `${where}, ${when}: ${text}`);
      }
      assert.equal(now.history[0], 200, `history, ${when}`);
      const replies = (JSON.parse(now.history[1]) as { entries: { type: string }[] }).entries.filter((e) => e.type.startsWith('response.'));
      assert.deepEqual(replies.map((e) => e.type), ['response.patch'], `history of the reply, ${when}`);
      assert.doesNotMatch(JSON.stringify(now), /Amended|\[\[?300,300\]/, `nothing unreleased, ${when}`);
    };
    await assertReleased('as sent');
    const before = (await snapshot()).head;

    await submit(documentId, 'markup.patch', markupId, { set: { comment: 'Amended comment' } }, { comment: 0 });
    await assertReleased('the comment amended');
    await submit(documentId, 'placement.patch', placementId, { geometry: { points: [[300, 300], [360, 340]] } }, { geometry: 0 });
    await assertReleased('the position moved');
    await submit(projectId, 'issue.patch', issueId, { title: 'Amended title' }, { title: 0 });
    await assertReleased('the title amended');
    await submit(projectId, 'response.patch', responseId, { body: 'Amended reply' }, { body: 1 });
    await assertReleased('the reply amended');

    // A change of status on the received issue still reaches a reader who is catching up.
    const caught = await readFeed(handle.db, recipientId, documentId, before);
    assert.equal(caught.kind, 'events');
    assert.doesNotMatch(JSON.stringify(caught), /Amended/);

    await send();
    const later = await readFeed(handle.db, recipientId, documentId, (caught as Extract<FeedRead, { kind: 'events' }>).head);
    // Someone who had read past the changes is brought what has now been sent.
    assert.equal(later.kind, 'snapshot');
    assert.deepEqual(seenIn((later as Extract<FeedRead, { kind: 'snapshot' }>).state), [{ comment: 'Amended comment', points: [[300, 300]], title: 'Amended title', body: 'Amended reply' }]);
    const amended = [{ comment: 'Amended comment', points: [[300, 300]], title: 'Amended title', body: 'Amended reply' }];
    assert.deepEqual((await theirs()).open, amended, 'once released again');

    // A position taken off and put elsewhere, as a comment moved to another page is: the released one
    // stays until the comment is released again.
    const moved = randomUUID();
    await submit(documentId, 'placement.delete', placementId, {});
    await submit(documentId, 'placement.create', moved, { markupId, revisionId, pageId, geometry: { points: [[500, 500], [560, 540]] }, method: 'manual', confidence: null, state: 'confirmed' });
    assert.deepEqual((await theirs()).open, amended, 'the position replaced and not yet released');
    await send();
    assert.deepEqual((await theirs()).open, [{ ...amended[0]!, points: [[500, 500]] }], 'the replacement released');

    // A removal that has been sent is stored here directly: a new version, marked deleted, released.
    const sendRemoval = async (table: 'markups' | 'responses', kind: 'markup' | 'response', id: string) => {
      const { rows } = await handle.pool.query(`UPDATE ${table} SET rev = rev + 1, deleted = true WHERE id = $1 RETURNING rev`, [id]);
      const rev = rows[0].rev as number;
      await handle.pool.query(
        `INSERT INTO item_versions SELECT (jsonb_populate_record(v, jsonb_build_object('version_rev', $3::int, 'record_json', v.record_json || '{"deleted": true}'))).*
         FROM item_versions v WHERE item_kind = $1 AND item_id = $2 AND version_rev = $3::int - 1`,
        [kind, id, rev],
      );
      await handle.pool.query(`INSERT INTO item_access (item_kind, item_id, version_rev, lane_id, kind) VALUES ($1, $2, $3, $4, 'released')`, [kind, id, rev, laneB]);
      await handle.pool.query(
        `INSERT INTO releases SELECT (jsonb_populate_record(r, jsonb_build_object('id', $4::text, 'version_rev', $3::int, 'released_at', now()))).*
         FROM releases r WHERE item_kind = $1 AND item_id = $2 AND to_lane_id = $5 ORDER BY version_rev DESC LIMIT 1`,
        [kind, id, rev, randomUUID(), laneB],
      );
    };
    /** Brought back by its own side, and not sent since. */
    const restore = (table: 'markups' | 'responses', id: string) => handle.pool.query(`UPDATE ${table} SET rev = rev + 1, deleted = false WHERE id = $1`, [id]);
    const historyText = async () => (await theirs()).history[1];

    await sendRemoval('responses', 'response', responseId);
    assert.doesNotMatch(await historyText(), /First wording|Sent reply|Amended reply/, 'history of a removed reply');
    await restore('responses', responseId);
    assert.doesNotMatch(await historyText(), /First wording|Sent reply|Amended reply/, 'and once brought back, until sent');

    await sendRemoval('markups', 'markup', markupId);
    const count = async () => (await readCommentCounts(handle.db, recipientId, projectId, [documentId]))!.get(documentId)!.total;
    assert.equal(await count(), 0, 'a removed comment is not counted');
    await restore('markups', markupId);
    assert.equal(await count(), 0, 'nor once brought back, until sent');
    const gone = await theirs();
    assert.deepEqual([gone.register, gone.audienceRegister, gone.carry.includes('Sent comment')], ['[]', '[]', false]);
  });

  let third: Promise<{ laneC: string; certifier: Person; colleague: Person }> | undefined;
  type Person = { id: string; cookie: string };
  type Op = { streamId: string; type: string; entityId: string; payload: Record<string, unknown>; basedOn?: Record<string, number | string> };
  /** A third side that is sent the same things, and a colleague of the author who is no checker. */
  const thirdSide = () =>
    (third ??= (async () => {
      const laneC = randomUUID();
      const person = async (email: string, name: string, laneId: string): Promise<Person> => {
        const user = await createLocalUser(handle.db, { email, name, password: 'Password123456!', role: 'user' });
        await handle.pool.query(`INSERT INTO project_members (project_id, user_id, role, state) VALUES ($1, $2, 'reviewer', 'active')`, [projectId, user.id]);
        await handle.pool.query(`INSERT INTO lane_members (lane_id, subject_kind, subject_id) VALUES ($1, 'user', $2)`, [laneId, user.id]);
        return { id: user.id, cookie: `${sessionCookieName}=${(await createSession(handle.db, user.id, 3_600_000)).token}` };
      };
      await handle.pool.query(`INSERT INTO lanes (id, project_id, scope_id, name, position) VALUES ($1, $2, $3, 'Certifier', 2)`, [laneC, projectId, scopeId]);
      await handle.pool.query(`INSERT INTO gate_targets (gate_id, to_lane_id) VALUES ($1, $2)`, [gateAB, laneC]);
      return { laneC, certifier: await person('certifier@northbridge.example', 'Gil Certifier', laneC), colleague: await person('colleague@northbridge.example', 'Amy Colleague', laneA) };
    })());

  /** A comment with its issue and a reply, released by one side to the two others. */
  async function sidedIssue() {
    const issueId = randomUUID();
    const markupId = randomUUID();
    const placementId = randomUUID();
    const responseId = randomUUID();
    const documentId = `doc-${randomUUID()}`;
    const [revisionId, pageId, sheetId] = [randomUUID(), randomUUID(), randomUUID()];
    const stamps = { createdBy: 'op-seed', createdAt: Date.now(), modifiedAt: Date.now(), clientTime: null, rev: 1, deleted: false, versions: {} };
    const person = async (email: string, name: string, laneId: string) => {
      const user = await createLocalUser(handle.db, { email, name, password: 'Password123456!', role: 'user' });
      await handle.pool.query(`INSERT INTO project_members (project_id, user_id, role, state) VALUES ($1, $2, 'reviewer', 'active')`, [projectId, user.id]);
      await handle.pool.query(`INSERT INTO lane_members (lane_id, subject_kind, subject_id) VALUES ($1, 'user', $2)`, [laneId, user.id]);
      return { id: user.id, cookie: `${sessionCookieName}=${(await createSession(handle.db, user.id, 3_600_000)).token}` };
    };
    const { laneC, certifier, colleague } = await thirdSide();
    await handle.pool.query(`INSERT INTO streams (id, kind, seq, project_id) VALUES ($1, 'document', 0, $2)`, [documentId, projectId]);
    await handle.pool.query(`INSERT INTO documents (id, project_id, number, title) VALUES ($1, $2, $3, 'Deck details')`, [documentId, projectId, `M4-${documentId.slice(4, 12)}`]);
    await handle.pool.query(`INSERT INTO sheets (id, document_id, sheet_number) VALUES ($1, $2, 'S-403')`, [sheetId, documentId]);
    await handle.pool.query(
      `INSERT INTO revisions (id, document_id, label, file_sha256, file_size, page_count, processing_status) VALUES ($1, $2, 'A', $3, 1, 1, 'ready')`,
      [revisionId, documentId, 'f'.repeat(64)],
    );
    await handle.pool.query(`INSERT INTO pages (id, revision_id, sheet_id, position, width, height, rotation) VALUES ($1, $2, $3, 0, 842, 595, 0)`, [pageId, revisionId, sheetId]);
    const owner = { userId: authorId, partyId: null, groupId: null };
    await handle.pool.query(
      `INSERT INTO markups (id, stream_id, scope_id, type, rev, owner_user_id, record_json, project_id, origin_lane_id)
       VALUES ($1, $2, $3, 'cloud', 1, $4, $5::jsonb, $6, $7)`,
      [markupId, documentId, scopeId, authorId, JSON.stringify({ id: markupId, scopeId, type: 'cloud', content: { comment: 'Sent comment', style: { color: '#ff0000' } }, owner, ...stamps }), projectId, laneA],
    );
    await handle.pool.query(
      `INSERT INTO placements (id, stream_id, markup_id, revision_id, page_id, rev, record_json, scope_id, origin_lane_id)
       VALUES ($1, $2, $3, $4, $5, 1, $6::jsonb, $7, $8)`,
      [placementId, documentId, markupId, revisionId, pageId, JSON.stringify({ id: placementId, markupId, revisionId, pageId, geometry: { points: [[10, 10], [60, 40]] }, method: 'original', confidence: null, state: 'confirmed', ...stamps }), scopeId, laneA],
    );
    for (const [kind, id] of [['markup', markupId], ['placement', placementId]]) {
      await handle.pool.query(`INSERT INTO item_draft_access (item_kind, item_id, version_rev, subject_kind, subject_id) VALUES ($1, $2, 1, 'user', $3)`, [kind, id, authorId]);
    }
    await seedIssue({ id: issueId, title: 'Sent title', originLaneId: laneA, ownerUserId: authorId });
    await handle.pool.query(`UPDATE issues SET record_json = jsonb_set(record_json, '{markupIds}', $2::jsonb) WHERE id = $1`, [issueId, JSON.stringify([markupId])]);
    await handle.pool.query(`INSERT INTO issue_links (issue_id, markup_id) VALUES ($1, $2)`, [issueId, markupId]);

    const submit = (userId: string, op: Op) =>
      server.pipeline.submitOperation({ opId: randomUUID(), schemaVersion: PROTOCOL_VERSION, ...op } as Operation, { userId, partyId: null, groupId: null }, undefined, { clientWrite: true });
    const accepted = async (userId: string, op: Op) => {
      const ack = await submit(userId, op);
      assert.equal(ack.ok, true, `${op.type}: ${JSON.stringify(ack)}`);
    };
    const send = async () => {
      await submitAndApprove(issueId);
      for (const step of [[authorCookie, 'submit'], [checkerCookie, 'approve']] as const) {
        await api(step[0], 'POST', `${base()}/checking/${step[1]}`, { items: [{ kind: 'response', id: responseId }] });
      }
      const batchId = newBatchId();
      const res = await api(authorCookie, 'POST', `${base()}/releases`, { batchId, gateId: gateAB, targetLaneIds: [laneB, laneC], items: [{ kind: 'issue', id: issueId }, { kind: 'response', id: responseId }] });
      assert.equal(res.status, 202, JSON.stringify(res.json));
      await server.jobRunner.drain();
      const sent = (await api(authorCookie, 'GET', `${base()}/releases/batches/${batchId}`)).json as unknown as ReleaseBatchView;
      assert.deepEqual(sent.results.map((r) => r.ok), [true, true], JSON.stringify(sent.results));
    };
    await accepted(authorId, { streamId: projectId, type: 'response.create', entityId: responseId, payload: { parent: { kind: 'issue', id: issueId }, inReplyTo: null, kind: 'formal', body: 'Sent reply' } });
    await send();

    const snapshot = async (userId: string) => {
      const feed = await readFeed(handle.db, userId, documentId, null);
      assert.equal(feed.kind, 'snapshot');
      return feed as Extract<FeedRead, { kind: 'snapshot' }>;
    };
    const ofIssue = <T extends { issueId?: string | null }>(entries: unknown): T => (entries as T[]).find((e) => e.issueId === issueId)!;
    /** What one person is shown: the open document, the register, and for another side its exports. */
    const shown = async (who: { id: string; cookie: string }, lane: string) => {
      const state = (await snapshot(who.id)).state;
      const register = await api(who.cookie, 'GET', `/api/projects/${projectId}/register`);
      assert.equal(register.status, 200);
      const entry = ofIssue<{ issueId: string; checked: boolean }>(register.json.entries);
      const history = await api(who.cookie, 'GET', `/api/projects/${projectId}/documents/${documentId}/history?markupId=${markupId}`);
      const counts = await readCommentCounts(handle.db, who.id, projectId, [documentId]);
      const own = await readAudienceProjectRegister(handle.db, who.id, projectId, lane);
      assert.equal(own.kind, 'register', JSON.stringify(own));
      const forThem = await readAudienceProjectRegister(handle.db, authorId, projectId, lane);
      assert.equal(forThem.kind, 'register', JSON.stringify(forThem));
      const revision = await readAudienceRevisionSnapshot(handle.db, who.id, projectId, documentId, lane);
      assert.equal(revision.kind, 'snapshot', JSON.stringify(revision));
      const exportedTick = (read: typeof own) => (read.kind === 'register' ? ofIssue<{ issueId: string; checked: boolean }>(read.register.entries)?.checked : undefined);
      return {
        title: state.issues[issueId]?.title,
        ticked: [state.issues[issueId]?.checked, entry?.checked, exportedTick(own), exportedTick(forThem)],
        total: counts!.get(documentId)!.total,
        all: JSON.stringify([state, register.json.entries, history.json, own, forThem, revision]),
      };
    };
    const receivers = [
      [{ id: recipientId, cookie: recipientCookie }, laneB],
      [certifier, laneC],
    ] as const;
    const everyone = async (title: string, ticked: boolean, when: string) => {
      for (const [who, lane] of receivers) {
        const now = await shown(who, lane);
        assert.deepEqual([now.title, now.ticked, now.total], [title, [ticked, ticked, ticked, ticked], 1], when);
        if (title === 'Sent title') assert.doesNotMatch(now.all, /Unsent/, when);
      }
      const theirs = await readFeed(handle.db, colleague.id, documentId, null);
      // The author's unsent amendment is a private draft, so a colleague sees no issue until it is sent.
      const amended = (await handle.pool.query(`SELECT record_json ->> 'title' AS title FROM issues WHERE id = $1`, [issueId])).rows[0].title !== title;
      assert.equal(theirs.kind === 'snapshot' && theirs.state.issues[issueId]?.checked, amended ? undefined : ticked, `the author's side, ${when}`);
    };
    const version = async () => (await handle.pool.query(`SELECT coalesce((record_json #>> '{versions,checked,v}')::int, 0) AS v FROM issues WHERE id = $1`, [issueId])).rows[0].v as number;
    /** Ticks as that side's app would, from the version it was shown. */
    const tick = async (userId: string, checked: boolean) => {
      const seen = (await snapshot(userId)).state.issues[issueId]!.versions.checked?.v ?? 0;
      assert.equal(seen, await version());
      await accepted(userId, { streamId: projectId, type: 'issue.patch', entityId: issueId, payload: { checked }, basedOn: { checked: seen } });
    };
    const rowsBeyondSent = async () =>
      (await handle.pool.query(
        `SELECT count(*)::int AS n FROM item_access a JOIN item_versions v USING (item_kind, item_id, version_rev)
          WHERE a.item_id = ANY($1::text[]) AND a.lane_id = ANY($2::text[]) AND v.record_json::text LIKE '%Unsent%'`,
        [[issueId, markupId, responseId], [laneB, laneC]],
      )).rows[0].n as number;
    return { issueId, markupId, placementId, responseId, documentId, revisionId, pageId, stamps, laneC, certifier, colleague, submit, accepted, send, snapshot, ofIssue, shown, everyone, version, tick, rowsBeyondSent };
  }

  it('gives a receiving side its tick on what it was sent, and every side the same one, with nothing unsent alongside', async () => {
    const { issueId, markupId, responseId, documentId, revisionId, laneC, certifier, colleague, submit, accepted, send, snapshot, ofIssue, shown, everyone, version, tick, rowsBeyondSent, placementId, pageId, stamps } = await sidedIssue();
    // The side that certifies may close, so that ticking and closing together is among what it may do.
    await handle.pool.query(`UPDATE scopes SET closing_json = $1 WHERE project_id = $2`, [JSON.stringify({ allowedClosers: [{ kind: 'lane', id: laneB }] }), projectId]);
    await everyone('Sent title', false, 'as sent');
    await tick(recipientId, true);
    await everyone('Sent title', true, 'ticked by a receiving side');

    const commentVersion = 0;
    await accepted(authorId, { streamId: documentId, type: 'markup.patch', entityId: markupId, payload: { set: { comment: 'Unsent comment' } }, basedOn: { comment: commentVersion } });
    // A position moved as well, which is what has the issue checked and sent again.
    await accepted(authorId, { streamId: documentId, type: 'placement.patch', entityId: placementId, payload: { geometry: { points: [[300, 300], [360, 340]] } }, basedOn: { geometry: 0 } });
    await accepted(authorId, { streamId: projectId, type: 'issue.patch', entityId: issueId, payload: { title: 'Unsent title' }, basedOn: { title: 0 } });
    await accepted(authorId, { streamId: projectId, type: 'response.patch', entityId: responseId, payload: { body: 'Unsent reply' }, basedOn: { body: 0 } });
    await everyone('Sent title', true, 'amended after the tick');

    const caught = (await snapshot(recipientId)).head;
    await tick(recipientId, false);
    // Their own app is brought the tick, though they may not read the version it was written on.
    const after = await readFeed(handle.db, recipientId, documentId, caught);
    assert.equal(after.kind, 'snapshot');
    await everyone('Sent title', false, 'unticked while amended');
    await tick(certifier.id, true);
    await everyone('Sent title', true, 'ticked by the third side while amended');
    assert.equal(await rowsBeyondSent(), 0);

    // Everything else a receiving side may try on what it was sent.
    // A markup of its own, to try linking to the issue it was sent.
    const ownMarkup = randomUUID();
    await handle.pool.query(
      `INSERT INTO markups (id, stream_id, scope_id, type, rev, owner_user_id, record_json, project_id, origin_lane_id)
       VALUES ($1, $2, $3, 'cloud', 1, $4, $5::jsonb, $6, $7)`,
      [ownMarkup, documentId, scopeId, recipientId, JSON.stringify({ id: ownMarkup, scopeId, type: 'cloud', content: { comment: 'Own', style: { color: '#ff0000' } }, ...stamps, owner: { userId: recipientId, partyId: null, groupId: null } }), projectId, laneB],
    );
    assert.equal((await submit(recipientId, { streamId: projectId, type: 'issue.link', entityId: issueId, payload: { markupId: ownMarkup } })).ok, false, 'linking');
    await handle.pool.query('DELETE FROM markups WHERE id = $1', [ownMarkup]);
    await accepted(recipientId, { streamId: projectId, type: 'response.create', entityId: randomUUID(), payload: { parent: { kind: 'issue', id: issueId }, inReplyTo: null, kind: 'reply', body: 'Noted' } });
    await accepted(recipientId, { streamId: projectId, type: 'status.transition', entityId: randomUUID(), payload: { issueId, from: 'open', to: 'answered' } });
    const batchId = randomUUID();
    const together = await server.pipeline.submitBatch(
      [
        { type: 'issue.patch', entityId: issueId, payload: { checked: false }, basedOn: { checked: await version() } },
        { type: 'status.transition', entityId: randomUUID(), payload: { issueId, from: 'answered', to: 'closed', revisionSeenId: revisionId } },
      ].map((op) => ({ opId: randomUUID(), schemaVersion: PROTOCOL_VERSION, batchId, batchSize: 2, streamId: projectId, ...op }) as Operation),
      { userId: recipientId, partyId: null, groupId: null },
      undefined,
      { clientWrite: true },
    );
    for (const op of [
      { streamId: projectId, type: 'issue.patch', entityId: issueId, payload: { title: 'Theirs' }, basedOn: { title: 1 } },
      { streamId: projectId, type: 'issue.delete', entityId: issueId, payload: {} },
      { streamId: projectId, type: 'issue.unlink', entityId: issueId, payload: { markupId } },
      { streamId: documentId, type: 'markup.patch', entityId: markupId, payload: { set: { comment: 'Theirs' } }, basedOn: { comment: 1 } },
      { streamId: documentId, type: 'markup.delete', entityId: markupId, payload: {} },
      { streamId: documentId, type: 'placement.patch', entityId: placementId, payload: { geometry: { points: [[1, 1], [2, 2]] } }, basedOn: { geometry: 0 } },
      { streamId: projectId, type: 'response.patch', entityId: responseId, payload: { body: 'Theirs' }, basedOn: { body: 1 } },
      { streamId: projectId, type: 'response.delete', entityId: responseId, payload: {} },
    ] as Op[]) {
      assert.equal((await submit(recipientId, op)).ok, false, op.type);
    }
    for (const step of ['submit', 'approve', 'return']) {
      for (const item of [{ kind: 'issue', id: issueId }, { kind: 'markup', id: markupId }, { kind: 'response', id: responseId }]) {
        const res = await api(recipientCookie, 'POST', `${base()}/checking/${step}`, { items: [item] });
        assert.doesNotMatch(JSON.stringify(res.json), /Unsent/, `${step} ${item.kind}`);
      }
    }
    assert.equal(together.ok, true, JSON.stringify(together));
    await everyone('Sent title', false, 'ticked and closed by a receiving side');
    assert.equal(await rowsBeyondSent(), 0);

    // Sent again, the change arrives, with the tick as it then stands.
    await tick(recipientId, true);
    await send();
    await everyone('Unsent title', true, 'sent again');
  });

  /** A batch row as a server that stopped part-way through it would leave it. */
  it('tells a side nothing more of an issue once it is withdrawn from it', async () => {
    const { issueId, documentId, certifier, snapshot, tick } = await sidedIssue();
    const ids = [issueId];
    await handle.pool.query('UPDATE releases SET withdrawn_at = now() WHERE item_id = ANY($1::text[]) AND to_lane_id = $2', [ids, laneB]);
    const before = (await snapshot(recipientId)).head;
    await tick(certifier.id, true);
    const after = await readFeed(handle.db, recipientId, documentId, before);
    assert.equal(after.kind, 'events');
    assert.equal(after.kind === 'events' && after.units.length, 0);
    const { rows } = await handle.pool.query('SELECT count(*)::int AS n FROM item_access WHERE item_id = $1 AND lane_id = $2 AND version_rev > (SELECT max(version_rev) FROM releases WHERE item_id = $1)', [issueId, laneB]);
    assert.equal(rows[0].n, 0, 'no later version is readable by it');
  });

  it('shows a receiving side nothing of a tick it has not been sent, and accepts its own from what it was shown', async () => {
    const { issueId, documentId, certifier, snapshot, submit, accepted } = await sidedIssue();
    const shownTo = async (userId: string, cookie: string) => {
      const issue = (await snapshot(userId)).state.issues[issueId]!;
      const register = await api(cookie, 'GET', `/api/projects/${projectId}/register`);
      const entry = (register.json.entries as { issueId: string; checked: boolean; versions: { checked?: number } }[]).find((e) => e.issueId === issueId)!;
      return { checked: issue.checked, version: issue.versions.checked, entry: [entry.checked, entry.versions.checked ?? 0] };
    };
    const sent = await shownTo(recipientId, recipientCookie);
    const before = (await snapshot(recipientId)).head;
    const tick = (userId: string, checked: boolean, base: number | string) =>
      submit(userId, { streamId: projectId, type: 'issue.patch', entityId: issueId, payload: { checked }, basedOn: { checked: base } });

    assert.equal((await tick(authorId, true, 0)).ok, true);
    assert.deepEqual(await shownTo(recipientId, recipientCookie), sent);
    const live = await readFeed(handle.db, recipientId, documentId, before);
    assert.equal(live.kind === 'events' && live.units.length, 0, live.kind);

    // What it was shown is what its app bases the tick on, by number or by operation.
    assert.equal((await tick(recipientId, true, 0)).ok, true);
    const ticked = await shownTo(recipientId, recipientCookie);
    assert.deepEqual([ticked.checked, ticked.version?.v, ticked.entry], [true, 1, [true, 1]]);
    assert.equal((await shownTo(certifier.id, certifier.cookie)).version?.v, 1);
    // A side that has not caught up with that is told so, as it can see why.
    const stale = await tick(certifier.id, false, 0);
    assert.equal(!stale.ok && stale.rejection.code, 'conflict');
    await accepted(certifier.id, { streamId: projectId, type: 'issue.patch', entityId: issueId, payload: { checked: false }, basedOn: { checked: ticked.version!.op } });
    assert.deepEqual((await shownTo(recipientId, recipientCookie)).entry, [false, 2]);
    // The author's side is brought the ticks of the others.
    assert.equal((await snapshot(authorId)).state.issues[issueId]!.checked, false);
  });

  it('leaves a sent issue with the colleagues of its author when it is only ticked', async () => {
    const { issueId, certifier, colleague, snapshot, accepted } = await sidedIssue();
    const seenBy = async (userId: string) => (await snapshot(userId)).state.issues[issueId];
    assert.equal((await seenBy(colleague.id))?.checked, false);
    await accepted(authorId, { streamId: projectId, type: 'issue.patch', entityId: issueId, payload: { checked: true }, basedOn: { checked: 0 } });
    assert.equal((await seenBy(colleague.id))?.checked, true);
    // The other sides have it once it is sent.
    assert.equal((await seenBy(recipientId))?.checked, false);
    assert.equal((await seenBy(certifier.id))?.checked, false);
  });

  it('knows the ticks of receiving sides that were stored before the side was', async () => {
    const { issueId, documentId, laneC, certifier, snapshot, accepted, version } = await sidedIssue();
    /** A tick as it was stored before: no side on the version, which only the side that made it may read. */
    const stored = async (userId: string, lane: string | null, checked: boolean) => {
      const op = randomUUID();
      const { rows } = await handle.pool.query(
        `UPDATE issues SET rev = rev + 1, ticked = $3, record_json = record_json || jsonb_build_object('rev', rev + 1, 'checked', $3::boolean,
           'versions', coalesce(record_json -> 'versions', '{}') || jsonb_build_object('checked', jsonb_build_object('v', $4::int, 'op', $2::text)))
         WHERE id = $1 RETURNING rev, record_json`,
        [issueId, op, checked, (await version()) + 1],
      );
      const { rev, record_json: record } = rows[0];
      await handle.pool.query(
        `INSERT INTO item_versions SELECT (jsonb_populate_record(v, jsonb_build_object('version_rev', $2::int, 'record_json', $3::jsonb, 'op_id', $4::text, 'author_user_id', $5::text))).*
         FROM item_versions v WHERE item_kind = 'issue' AND item_id = $1 AND version_rev = $2::int - 1`,
        [issueId, rev, JSON.stringify(record), op, userId],
      );
      // Its author could always read a draft of it.
      await handle.pool.query(`INSERT INTO item_draft_access (item_kind, item_id, version_rev, subject_kind, subject_id) VALUES ('issue', $1, $2, 'user', $3)`, [issueId, rev, authorId]);
      if (lane) await handle.pool.query(`INSERT INTO item_access (item_kind, item_id, version_rev, lane_id, kind) VALUES ('issue', $1, $2, $3, 'released')`, [issueId, rev, lane]);
    };
    const exported = async (lane: string) => {
      const read = await readAudienceProjectRegister(handle.db, authorId, projectId, lane);
      assert.equal(read.kind, 'register');
      return read.kind === 'register' && (read.register.entries as { issueId: string; checked: boolean }[]).find((e) => e.issueId === issueId)!.checked;
    };
    const seenBy = async (userId: string) => (await snapshot(userId)).state.issues[issueId]!.checked;

    await stored(recipientId, laneB, true);
    assert.deepEqual([await exported(laneB), await exported(laneC), await seenBy(certifier.id)], [true, true, true]);
    await accepted(authorId, { streamId: projectId, type: 'issue.patch', entityId: issueId, payload: { title: 'Unsent title' }, basedOn: { title: 0 } });
    assert.deepEqual([await seenBy(recipientId), await seenBy(certifier.id), await exported(laneB)], [true, true, true]);
    // One by the issue's own side looks different, and is not given to anyone.
    await stored(authorId, null, false);
    assert.deepEqual([await seenBy(recipientId), await seenBy(certifier.id), await exported(laneC)], [true, true, true]);
    assert.equal((await readFeed(handle.db, certifier.id, documentId, null)).kind, 'snapshot');
  });

  it('gives every side that holds an issue the history of a receiving side ticking it, amended or not', async () => {
    const { issueId, documentId, markupId, certifier, colleague, accepted, tick, send } = await sidedIssue();
    const history = async (cookie: string, query: string) => {
      const res = await api(cookie, 'GET', `/api/projects/${projectId}/documents/${documentId}/history${query}`);
      assert.equal(res.status, 200);
      return res.json.entries as { type: string; issueId: string | null; detail: Record<string, unknown> }[];
    };
    const ticks = async (cookie: string) => {
      const [all, ofMarkup] = [await history(cookie, ''), await history(cookie, `?markupId=${markupId}`)];
      const of = (entries: typeof all) => entries.filter((e) => e.type === 'issue.patch' && e.issueId === issueId && 'checked' in e.detail).map((e) => e.detail);
      assert.deepEqual(of(ofMarkup), of(all));
      return of(all);
    };
    const holders = [recipientCookie, certifier.cookie, authorCookie];
    const everyHolder = async (expected: boolean[], when: string) => {
      for (const cookie of holders) assert.deepEqual((await ticks(cookie)).map((d) => d.checked), expected, when);
    };

    await tick(recipientId, true);
    await everyHolder([true], 'ticked as sent');
    await accepted(authorId, { streamId: projectId, type: 'issue.patch', entityId: issueId, payload: { title: 'Unsent title' }, basedOn: { title: 0 } });
    const before = await history(recipientCookie, '');
    await accepted(recipientId, { streamId: projectId, type: 'issue.patch', entityId: issueId, payload: { checked: false }, basedOn: { checked: 1 } });
    await everyHolder([false, true], 'unticked while amended');
    // Nothing but the tick is added to what a receiving side had, and the colleague who cannot read the issue gets none of it.
    const after = await history(recipientCookie, '');
    assert.deepEqual(after.slice(1), before);
    assert.doesNotMatch(JSON.stringify(after), /Unsent/);
    assert.deepEqual((await ticks(colleague.cookie)).map((d) => d.checked), [true]);
    await handle.pool.query('UPDATE releases SET withdrawn_at = now() WHERE item_id = $1 AND to_lane_id = $2', [issueId, laneB]);
    assert.deepEqual((await history(recipientCookie, '')).filter((e) => e.issueId === issueId && 'checked' in e.detail && e.detail.checked === false), [], 'not once withdrawn');
    await handle.pool.query('UPDATE releases SET withdrawn_at = NULL WHERE item_id = $1 AND to_lane_id = $2', [issueId, laneB]);
  });

  it('keeps what was approved approved when a receiving side ticks it', async () => {
    const { issueId, documentId, placementId, accepted, tick, snapshot } = await sidedIssue();
    await accepted(authorId, { streamId: documentId, type: 'placement.patch', entityId: placementId, payload: { geometry: { points: [[300, 300], [360, 340]] } }, basedOn: { geometry: 0 } });
    await accepted(authorId, { streamId: projectId, type: 'issue.patch', entityId: issueId, payload: { title: 'Approved title' }, basedOn: { title: 0 } });
    await submitAndApprove(issueId);
    await tick(recipientId, true);
    const sent = await release(newBatchId(), [{ kind: 'issue', id: issueId }]);
    assert.deepEqual(sent.results.map((r) => r.ok), [true], JSON.stringify(sent.results));
    const issue = (await snapshot(recipientId)).state.issues[issueId]!;
    assert.deepEqual([issue.title, issue.checked], ['Approved title', true]);
  });

  it('lets an issue and a reply whose wording alone was amended be checked and sent again', async () => {
    const { issueId, responseId, accepted, send, snapshot } = await sidedIssue();
    await accepted(authorId, { streamId: projectId, type: 'issue.patch', entityId: issueId, payload: { title: 'Reworded title' }, basedOn: { title: 0 } });
    await accepted(authorId, { streamId: projectId, type: 'response.patch', entityId: responseId, payload: { body: 'Reworded reply' }, basedOn: { body: 0 } });
    for (const item of [{ kind: 'issue', id: issueId }, { kind: 'response', id: responseId }]) {
      const res = await api(authorCookie, 'POST', `${base()}/checking/submit`, { items: [item] });
      assert.equal((res.json.results as CheckingItemResult[])[0]?.ok, true, JSON.stringify(res.json));
      const approved = await api(checkerCookie, 'POST', `${base()}/checking/approve`, { items: [item] });
      assert.equal((approved.json.results as CheckingItemResult[])[0]?.ok, true, JSON.stringify(approved.json));
    }
    const sent = await release(newBatchId(), [{ kind: 'issue', id: issueId }, { kind: 'response', id: responseId } as never]);
    assert.deepEqual(sent.results.map((r) => r.ok), [true, true], JSON.stringify(sent.results));
    const state = (await snapshot(recipientId)).state;
    assert.deepEqual([state.issues[issueId]!.title, state.responses[responseId]!.body], ['Reworded title', 'Reworded reply']);
    // Sent as it now is, there is nothing to submit.
    const again = await api(authorCookie, 'POST', `${base()}/checking/submit`, { items: [{ kind: 'issue', id: issueId }] });
    assert.equal((again.json.results as CheckingItemResult[])[0]?.ok, false, JSON.stringify(again.json));
  });

  it('lets a receiving side answer a reply it was sent, and no other', async () => {
    const { issueId, responseId, snapshot, submit } = await sidedIssue();
    const answer = (inReplyTo: string, entityId = randomUUID()) =>
      submit(recipientId, { streamId: projectId, type: 'response.create', entityId, payload: { parent: { kind: 'issue', id: issueId }, inReplyTo, kind: 'reply', body: 'Answered' } });
    const refusal = async (inReplyTo: string) => {
      const ack = await answer(inReplyTo);
      return ack.ok ? 'taken' : ack.rejection.code;
    };
    // Written by the author's side and not sent.
    const unsent = randomUUID();
    assert.equal((await submit(authorId, { streamId: projectId, type: 'response.create', entityId: unsent, payload: { parent: { kind: 'issue', id: issueId }, inReplyTo: null, kind: 'reply', body: 'Unsent reply' } })).ok, true);
    assert.equal(await refusal(unsent), 'not_found');

    const replyId = randomUUID();
    const ack = await answer(responseId, replyId);
    assert.equal(ack.ok, true, JSON.stringify(ack));
    assert.equal((await snapshot(recipientId)).state.responses[replyId]?.inReplyTo, responseId);
    // Answering it does not make it theirs to change.
    for (const type of ['response.patch', 'response.delete']) {
      const refused = await submit(recipientId, { streamId: projectId, type, entityId: responseId, payload: type === 'response.patch' ? { body: 'Theirs' } : {}, basedOn: { body: 0 } });
      assert.equal(refused.ok, false, type);
    }

    await handle.pool.query('UPDATE releases SET withdrawn_at = now() WHERE item_id = $1 AND to_lane_id = $2', [responseId, laneB]);
    assert.equal(await refusal(responseId), 'not_found');
  });

  it('shows each person on three sides the same through the live feed, a reload, the register, exports, history and counts', async () => {
    const { issueId, markupId, placementId, responseId, documentId, laneC, certifier, colleague, accepted, send } = await sidedIssue();
    const people = {
      author: { id: authorId, cookie: authorCookie, lane: laneA },
      colleague: { ...colleague, lane: laneA },
      recipient: { id: recipientId, cookie: recipientCookie, lane: laneB },
      certifier: { ...certifier, lane: laneC },
    };
    type Who = keyof typeof people;
    const laneOf = new Map(Object.values(people).map((p) => [p.id, p.lane]));

    /** What a person's app holds, kept up to date from the live feed as the app does it. */
    const apps = new Map<Who, { head: Extract<FeedRead, { kind: 'snapshot' }>['head']; state: OpsState }>();
    const reload = async (who: Who) => {
      const feed = await readFeed(handle.db, people[who].id, documentId, null);
      assert.equal(feed.kind, 'snapshot');
      return feed as Extract<FeedRead, { kind: 'snapshot' }>;
    };
    const catchUp = async (who: Who) => {
      const app = apps.get(who)!;
      const feed = await readFeed(handle.db, people[who].id, documentId, app.head);
      if (feed.kind === 'snapshot') return { head: feed.head, state: feed.state };
      assert.equal(feed.kind, 'events');
      let state = app.state;
      for (const unit of feed.kind === 'events' ? feed.units : []) {
        const actor = { userId: unit.actorId, partyId: null, groupId: null };
        for (const op of unit.ops) {
          const applied = applyOp(state, op, { actor, laneId: laneOf.get(unit.actorId)!, now: unit.serverTime });
          if (applied.ok) state = applied.state;
        }
      }
      return { head: feed.kind === 'events' ? feed.head : app.head, state };
    };
    const view = (state: OpsState) => {
      const issue = state.issues[issueId];
      return issue ? [issue.title, issue.checked, issue.versions.checked?.v ?? 0, state.markups[markupId]?.content.comment, state.responses[responseId]?.body] : null;
    };
    for (const who of Object.keys(people) as Who[]) {
      const { head, state } = await reload(who);
      apps.set(who, { head, state });
    }

    type Tick = [Who, boolean];
    const names = new Map(Object.entries(people).map(([name, p]) => [p.id, name as Who]));
    /** Each person's view: null where they are shown no issue. `ticks` is what their history holds, oldest first. */
    const check = async (when: string, expected: Record<Who, { view: [string, boolean, number] | null; ticks?: Tick[]; total: number }>) => {
      for (const who of Object.keys(people) as Who[]) {
        const want = expected[who];
        const person = people[who];
        const at = `${who}, ${when}`;
        const full = want.view && [...want.view, ...(want.view[0] === 'Sent title' ? ['Sent comment', 'Sent reply'] : ['Unsent comment', 'Unsent reply'])];
        const app = await catchUp(who);
        apps.set(who, app);
        const fresh = await reload(who);
        assert.deepEqual(view(fresh.state), full, `reload: ${at}`);
        // A colleague who is shown no amended private draft keeps the copy from before until they reload.
        if (full) assert.deepEqual(view(app.state), full, `live feed: ${at}`);
        assert.equal((await readCommentCounts(handle.db, person.id, projectId, [documentId]))!.get(documentId)?.total ?? 0, want.total, `count: ${at}`);

        const register = await api(person.cookie, 'GET', `/api/projects/${projectId}/register`);
        assert.equal(register.status, 200);
        const entry = (register.json.entries as { issueId: string | null; checked: boolean; versions: { checked?: number } }[]).find((e) => e.issueId === issueId);
        assert.deepEqual(entry ? [entry.checked, entry.versions.checked ?? 0] : null, want.view && [want.view[1], want.view[2]], `register: ${at}`);

        const history = await api(person.cookie, 'GET', `/api/projects/${projectId}/documents/${documentId}/history?markupId=${markupId}`);
        const entries = (history.json.entries ?? []) as { issueId: string | null; actor: { userId: string }; detail: { checked?: boolean } }[];
        if (want.ticks) {
          const ticks = entries.filter((e) => e.issueId === issueId && e.detail.checked !== undefined).map((e) => [names.get(e.actor.userId), e.detail.checked]).reverse();
          assert.deepEqual(ticks, want.ticks, `history: ${at}`);
        }

        if (person.lane === laneA) {
          if (!want.view) assert.doesNotMatch(JSON.stringify([app.state.issues, register.json.entries, history.json]), /Unsent title/, at);
          continue;
        }
        const own = await readAudienceProjectRegister(handle.db, person.id, projectId, person.lane);
        const forThem = await readAudienceProjectRegister(handle.db, authorId, projectId, person.lane);
        const revision = await readAudienceRevisionSnapshot(handle.db, person.id, projectId, documentId, person.lane);
        for (const exported of [own, forThem]) {
          assert.equal(exported.kind, 'register', JSON.stringify(exported));
          const row = exported.kind === 'register' ? (exported.register.entries as { issueId: string | null; checked: boolean }[]).find((e) => e.issueId === issueId) : undefined;
          assert.equal(row?.checked, want.view?.[1], `export: ${at}`);
        }
        assert.equal(revision.kind, 'snapshot', JSON.stringify(revision));
        if (!want.view || want.view[0] === 'Sent title') assert.doesNotMatch(JSON.stringify([app.state, entry, history.json, ...[own, forThem].map((read) => read.kind === 'register' && (read.register.entries as { issueId: string | null }[]).filter((e) => e.issueId === issueId)), revision]), /Unsent/, at);
      }
    };
    /** Everyone on the author's side alike, and every receiving side alike. */
    const sides = (ours: { view: [string, boolean, number] | null; ticks?: Tick[] }, theirs: { view: [string, boolean, number]; ticks: Tick[] }) => ({
      author: { ...ours, total: 1 },
      colleague: { ...ours, total: 1 },
      recipient: { ...theirs, total: 1 },
      certifier: { ...theirs, total: 1 },
    });
    /** Ticks as that person's app would, on the version it holds. */
    const tick = async (who: Who, checked: boolean) => {
      const base = apps.get(who)!.state.issues[issueId]!.versions.checked?.v ?? 0;
      await accepted(people[who].id, { streamId: projectId, type: 'issue.patch', entityId: issueId, payload: { checked }, basedOn: { checked: base } });
    };

    await check('as sent', sides({ view: ['Sent title', false, 0], ticks: [] }, { view: ['Sent title', false, 0], ticks: [] }));

    await tick('author', true);
    await check('ticked by the author', sides({ view: ['Sent title', true, 1], ticks: [['author', true]] }, { view: ['Sent title', false, 0], ticks: [] }));

    await tick('recipient', true);
    let theirs: Tick[] = [['recipient', true]];
    let ours: Tick[] = [['author', true], ['recipient', true]];
    await check('ticked by a receiving side', sides({ view: ['Sent title', true, 2], ticks: ours }, { view: ['Sent title', true, 1], ticks: theirs }));

    await accepted(authorId, { streamId: documentId, type: 'markup.patch', entityId: markupId, payload: { set: { comment: 'Unsent comment' } }, basedOn: { comment: 0 } });
    await accepted(authorId, { streamId: documentId, type: 'placement.patch', entityId: placementId, payload: { geometry: { points: [[300, 300], [360, 340]] } }, basedOn: { geometry: 0 } });
    await accepted(authorId, { streamId: projectId, type: 'issue.patch', entityId: issueId, payload: { title: 'Unsent title' }, basedOn: { title: 0 } });
    await accepted(authorId, { streamId: projectId, type: 'response.patch', entityId: responseId, payload: { body: 'Unsent reply' }, basedOn: { body: 0 } });
    // A colleague of the author is shown no amended wording of a private draft until it is sent.
    const amended = (theirView: [string, boolean, number], ourView: [string, boolean, number]) => ({
      ...sides({ view: ourView, ticks: ours }, { view: theirView, ticks: theirs }),
      colleague: { view: null, total: 1 },
    });
    await check('amended', amended(['Sent title', true, 1], ['Unsent title', true, 2]));

    await tick('certifier', false);
    theirs = [...theirs, ['certifier', false]];
    ours = [...ours, ['certifier', false]];
    await check('unticked while amended', amended(['Sent title', false, 2], ['Unsent title', false, 3]));

    await send();
    await check('sent again', sides({ view: ['Unsent title', false, 3], ticks: ours }, { view: ['Unsent title', false, 3], ticks: theirs }));

    // As a withdrawal leaves it: the release marked, and the access it gave taken away.
    const sentItems = [issueId, markupId, placementId, responseId];
    await handle.pool.query('UPDATE releases SET withdrawn_at = now() WHERE item_id = ANY($1::text[]) AND to_lane_id = $2', [sentItems, laneB]);
    await handle.pool.query('DELETE FROM item_access WHERE item_id = ANY($1::text[]) AND lane_id = $2', [sentItems, laneB]);
    await tick('author', true);
    await tick('certifier', true);
    ours = [...ours, ['author', true], ['certifier', true]];
    theirs = [...theirs, ['certifier', true]];
    await check('ticked after it was withdrawn from one side', {
      ...sides({ view: ['Unsent title', true, 5], ticks: ours }, { view: ['Unsent title', true, 4], ticks: theirs }),
      recipient: { view: null, ticks: [], total: 0 },
    });
  });

  for (const removed of ['reply', 'issue', 'markup', 'issue wording'] as const) {
    it(`answers a receiving side by what it was sent, where ${removed === 'issue wording' ? 'the issue has been changed' : `the ${removed} has been removed`} and that not sent`, async () => {
      const attempt = async (remove: boolean) => {
        const { issueId, markupId, responseId, documentId, snapshot, submit, accepted } = await sidedIssue();
        if (remove && removed === 'issue wording') {
          await accepted(authorId, { streamId: projectId, type: 'issue.patch', entityId: issueId, payload: { title: 'Unsent title' }, basedOn: { title: 0 } });
        } else if (remove) {
          const [table, id] = removed === 'reply' ? ['responses', responseId] : removed === 'issue' ? ['issues', issueId] : ['markups', markupId];
          // Removed as stored, with nothing releasing the removal. No route does this to a released
          // item today, so it is written directly, as older or repaired data could hold it.
          await handle.pool.query(
            `UPDATE ${table} SET rev = rev + 1, deleted = TRUE, record_json = record_json || jsonb_build_object('deleted', true, 'rev', rev + 1) WHERE id = $1`,
            [id],
          );
        }
        const rev = (await snapshot(recipientId)).state.issues[issueId]!.rev;
        const reply = (extra: Record<string, unknown>) => ({ streamId: projectId, type: 'response.create', entityId: randomUUID(), payload: { parent: { kind: 'issue', id: issueId }, inReplyTo: null, kind: 'reply', body: 'Answered', ...extra } });
        const outcomes: string[] = [];
        const mine: string[] = [];
        for (const [name, op] of [
          ['answer the reply', reply({ inReplyTo: responseId })],
          ['answer the issue', reply({})],
          ['answer the version shown', reply({ answersRev: rev })],
          ['answer a version not shown', reply({ answersRev: rev + 1 })],
          ['change status', { streamId: projectId, type: 'status.transition', entityId: randomUUID(), payload: { issueId, from: 'open', to: 'answered' } }],
          ['tick', { streamId: projectId, type: 'issue.patch', entityId: issueId, payload: { checked: true }, basedOn: { checked: 0 } }],
          ['reword the issue', { streamId: projectId, type: 'issue.patch', entityId: issueId, payload: { title: 'Theirs' }, basedOn: { title: 0 } }],
          ['remove the issue', { streamId: projectId, type: 'issue.delete', entityId: issueId, payload: {} }],
          ['reword the reply', { streamId: projectId, type: 'response.patch', entityId: responseId, payload: { body: 'Theirs' }, basedOn: { body: 0 } }],
        ] as [string, Op][]) {
          const ack = await submit(recipientId, op);
          outcomes.push(`${name}: ${ack.ok ? 'taken' : ack.rejection.code}`);
          if (ack.ok && op.type === 'response.create') mine.push(op.entityId);
        }
        const state = (await snapshot(recipientId)).state;
        // What it was sent stays, with its own answers under it.
        assert.equal(state.issues[issueId]?.checked, true);
        assert.deepEqual(mine.map((id) => state.responses[id]?.body), mine.map(() => 'Answered'));
        // The sending side still reads its document and register.
        await snapshot(authorId);
        assert.equal((await api(authorCookie, 'GET', `/api/projects/${projectId}/register`)).status, 200);
        assert.doesNotMatch(JSON.stringify(state), /Unsent/);
        if (remove && removed !== 'issue wording') {
          const table = removed === 'reply' ? 'responses' : removed === 'issue' ? 'issues' : 'markups';
          const id = removed === 'reply' ? responseId : removed === 'issue' ? issueId : markupId;
          const { rows } = await handle.pool.query(`SELECT deleted FROM ${table} WHERE id = $1`, [id]);
          assert.equal(rows[0].deleted, true, 'what was removed stays removed');
        }
        return outcomes;
      };
      assert.deepEqual(await attempt(true), await attempt(false));
    });
  }

  it('does not count a tick by a receiving side as a change to what was sent without a check', async () => {
    const { issueId, accepted } = await sidedIssue();
    // A second issue, released through the gate while it asks for no check.
    const unchecked = randomUUID();
    await seedIssue({ id: unchecked, title: 'Level at the joint', originLaneId: laneA, ownerUserId: authorId });
    await handle.pool.query(`UPDATE issues SET record_json = jsonb_set(record_json, '{markupIds}', (SELECT record_json -> 'markupIds' FROM issues WHERE id = $2)) WHERE id = $1`, [unchecked, issueId]);
    await handle.pool.query(`INSERT INTO issue_links (issue_id, markup_id) SELECT $1, markup_id FROM issue_links WHERE issue_id = $2`, [unchecked, issueId]);
    const submit = async (id: string) =>
      (await api(authorCookie, 'POST', `${base()}/checking/submit`, { items: [{ kind: 'issue', id }] })).json.results as CheckingItemResult[];
    await handle.pool.query(`UPDATE gates SET requires_check = FALSE WHERE id = $1`, [gateAB]);
    try {
      const sent = await release(newBatchId(), [{ kind: 'issue', id: unchecked }]);
      assert.deepEqual(sent.results.map((r) => r.ok), [true], JSON.stringify(sent.results));
    } finally {
      await handle.pool.query(`UPDATE gates SET requires_check = TRUE WHERE id = $1`, [gateAB]);
    }
    const stored = async () => (await handle.pool.query(`SELECT approved_rev, record_json -> 'versions' -> 'checked' AS checked FROM issues WHERE id = $1`, [unchecked])).rows[0];
    assert.equal((await stored()).approved_rev, null);
    assert.equal((await submit(unchecked))[0]?.ok, false, 'as sent');
    await accepted(recipientId, { streamId: projectId, type: 'issue.patch', entityId: unchecked, payload: { checked: true }, basedOn: { checked: (await stored()).checked?.v ?? 0 } });
    assert.equal((await submit(unchecked))[0]?.ok, false, 'ticked by the receiving side');
    await accepted(authorId, { streamId: projectId, type: 'issue.patch', entityId: unchecked, payload: { title: 'Level at the joint, again' }, basedOn: { title: 0 } });
    assert.equal((await submit(unchecked))[0]?.ok, true, 'amended');
  });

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
