import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { PROTOCOL_VERSION, type Operation, type StatusEvent } from '@nb/ops';
import { buildServer, type ServerInstance } from './app.ts';
import { createLocalUser, createSession } from './auth.ts';
import { loadConfig } from './config.ts';
import { createDb, createPool, type DbHandle } from './db.ts';
import { computeIssueSharedState, type IssueStatusReleaseRow } from './laneStatus.ts';
import { createLogger } from './logger.ts';
import { runMigrations } from './migrate.ts';
import type { ProjectRegisterData } from './register.ts';
import type { ReleaseBatchView, ReleasePreviewResult, WorkflowOverview } from './releaseStore.ts';
import { ensureReaderRole, readAsUser } from './syncFeed.ts';

const DATABASE_URL = process.env.DATABASE_URL?.trim();
const REQUIRE_POSTGRES = process.env.REQUIRE_POSTGRES_TESTS === '1';

if (!DATABASE_URL && REQUIRE_POSTGRES) {
  throw new Error('REQUIRE_POSTGRES_TESTS=1 is set but DATABASE_URL is not configured');
}

function makeStatusEvent(opts: {
  id: string;
  issueId: string;
  laneId: string;
  from: string | null;
  to: string;
  at: number;
  note?: string | null;
}): StatusEvent {
  return {
    id: opts.id,
    rev: 1,
    issueId: opts.issueId,
    laneId: opts.laneId,
    from: opts.from,
    to: opts.to,
    note: opts.note ?? null,
    revisionSeenId: null,
    actor: { userId: 'u-1', partyId: null, groupId: null },
    at: opts.at,
    clientTime: null,
  };
}

describe('computeIssueSharedState pure unit tests', () => {
  it('returns null shared state and no divergence for S1 single-lane scopes', () => {
    const res = computeIssueSharedState({
      issueId: 'iss-1',
      callerLaneIds: ['lane-only'],
      isSingleLaneScope: true,
      localStatus: 'actioned',
      statusEvents: [makeStatusEvent({ id: 'se-1', issueId: 'iss-1', laneId: 'lane-only', from: 'open', to: 'actioned', at: 2000 })],
      releases: [],
      defaultOpenStatus: 'open',
    });
    assert.deepEqual(res, {
      sharedStatus: null,
      statusDivergesFromShared: false,
      pendingStatusEventId: null,
    });
  });

  it('returns null shared state for an unreleased draft in a multi-lane scope', () => {
    const res = computeIssueSharedState({
      issueId: 'iss-1',
      callerLaneIds: ['lane-client'],
      isSingleLaneScope: false,
      localStatus: 'open',
      statusEvents: [],
      releases: [],
      defaultOpenStatus: 'open',
    });
    assert.deepEqual(res, {
      sharedStatus: null,
      statusDivergesFromShared: false,
      pendingStatusEventId: null,
    });
  });

  it('detects divergence when receiving lane changes status internally after issue release', () => {
    const issueRelease: IssueStatusReleaseRow = {
      id: 'rel-1',
      itemKind: 'issue',
      itemId: 'iss-1',
      fromLaneId: 'lane-client',
      toLaneId: 'lane-firm',
      releasedAt: 1000,
    };
    const firmEvent = makeStatusEvent({
      id: 'se-firm-1',
      issueId: 'iss-1',
      laneId: 'lane-firm',
      from: 'open',
      to: 'actioned',
      at: 2000,
    });

    const firmView = computeIssueSharedState({
      issueId: 'iss-1',
      callerLaneIds: ['lane-firm'],
      isSingleLaneScope: false,
      localStatus: 'actioned',
      statusEvents: [firmEvent],
      releases: [issueRelease],
      defaultOpenStatus: 'open',
    });
    assert.deepEqual(firmView, {
      sharedStatus: 'open',
      statusDivergesFromShared: true,
      pendingStatusEventId: 'se-firm-1',
    });

    // Client sees only the issue release and its own status, zero trace of Firm's event.
    const clientView = computeIssueSharedState({
      issueId: 'iss-1',
      callerLaneIds: ['lane-client'],
      isSingleLaneScope: false,
      localStatus: 'open',
      statusEvents: [],
      releases: [issueRelease],
      defaultOpenStatus: 'open',
    });
    assert.deepEqual(clientView, {
      sharedStatus: 'open',
      statusDivergesFromShared: false,
      pendingStatusEventId: null,
    });
  });

  it('tracks earliest baseline across multiple internal transitions and clears divergence if reverted', () => {
    const issueRelease: IssueStatusReleaseRow = {
      id: 'rel-1',
      itemKind: 'issue',
      itemId: 'iss-1',
      fromLaneId: 'lane-client',
      toLaneId: 'lane-firm',
      releasedAt: 1000,
    };
    const se1 = makeStatusEvent({ id: 'se-1', issueId: 'iss-1', laneId: 'lane-firm', from: 'open', to: 'in_progress', at: 2000 });
    const se2 = makeStatusEvent({ id: 'se-2', issueId: 'iss-1', laneId: 'lane-firm', from: 'in_progress', to: 'actioned', at: 3000 });
    const se3 = makeStatusEvent({ id: 'se-3', issueId: 'iss-1', laneId: 'lane-firm', from: 'actioned', to: 'open', at: 4000 });

    const twoSteps = computeIssueSharedState({
      issueId: 'iss-1',
      callerLaneIds: ['lane-firm'],
      isSingleLaneScope: false,
      localStatus: 'actioned',
      statusEvents: [se1, se2],
      releases: [issueRelease],
      defaultOpenStatus: 'open',
    });
    assert.deepEqual(twoSteps, {
      sharedStatus: 'open',
      statusDivergesFromShared: true,
      pendingStatusEventId: 'se-2',
    });

    const reverted = computeIssueSharedState({
      issueId: 'iss-1',
      callerLaneIds: ['lane-firm'],
      isSingleLaneScope: false,
      localStatus: 'open',
      statusEvents: [se1, se2, se3],
      releases: [issueRelease],
      defaultOpenStatus: 'open',
    });
    assert.deepEqual(reverted, {
      sharedStatus: 'open',
      statusDivergesFromShared: false,
      pendingStatusEventId: null,
    });
  });

  it('clears divergence once the statusEvent is released across the wall, and detects later divergence', () => {
    const issueRelease: IssueStatusReleaseRow = {
      id: 'rel-1',
      itemKind: 'issue',
      itemId: 'iss-1',
      fromLaneId: 'lane-client',
      toLaneId: 'lane-firm',
      releasedAt: 1000,
    };
    const se1 = makeStatusEvent({ id: 'se-1', issueId: 'iss-1', laneId: 'lane-firm', from: 'open', to: 'actioned', at: 2000 });
    const statusRelease: IssueStatusReleaseRow = {
      id: 'rel-2',
      itemKind: 'statusEvent',
      itemId: 'se-1',
      fromLaneId: 'lane-firm',
      toLaneId: 'lane-client',
      releasedAt: 2500,
    };

    const syncedFirm = computeIssueSharedState({
      issueId: 'iss-1',
      callerLaneIds: ['lane-firm'],
      isSingleLaneScope: false,
      localStatus: 'actioned',
      statusEvents: [se1],
      releases: [issueRelease, statusRelease],
      defaultOpenStatus: 'open',
    });
    assert.deepEqual(syncedFirm, {
      sharedStatus: 'actioned',
      statusDivergesFromShared: false,
      pendingStatusEventId: null,
    });

    // Subsequent internal change by Firm diverges from 'actioned'.
    const se2 = makeStatusEvent({ id: 'se-2', issueId: 'iss-1', laneId: 'lane-firm', from: 'actioned', to: 'closed', at: 3000 });
    const divergedAgain = computeIssueSharedState({
      issueId: 'iss-1',
      callerLaneIds: ['lane-firm'],
      isSingleLaneScope: false,
      localStatus: 'closed',
      statusEvents: [se1, se2],
      releases: [issueRelease, statusRelease],
      defaultOpenStatus: 'open',
    });
    assert.deepEqual(divergedAgain, {
      sharedStatus: 'actioned',
      statusDivergesFromShared: true,
      pendingStatusEventId: 'se-2',
    });
  });
});

describe('per-lane status & shared state (Postgres 17)', { skip: !DATABASE_URL ? 'DATABASE_URL is not set' : false }, () => {
  const suffix = randomBytes(4).toString('hex');
  const dbName = `rc_w25_${suffix}`;
  let adminPool: ReturnType<typeof createPool>;
  let handle: DbHandle;
  let server: ServerInstance;
  let baseUrl: string;
  let sessionCookieName: string;

  let workspaceId: string;
  let projectId: string;
  let scopeId: string;
  let clientLaneId: string;
  let firmLaneId: string;
  let gateClientToFirm: string;
  let gateFirmToClient: string;
  let documentId: string;
  let revisionId: string;
  let pageId: string;

  let clientLeadId: string;
  let firmLeadId: string;
  let clientCookie: string;
  let firmCookie: string;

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
    const text = await res.text();
    const json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    return { status: res.status, text, json };
  }

  async function waitForBatch(cookie: string, projId: string, batchId: string): Promise<ReleaseBatchView> {
    for (let i = 0; i < 60; i++) {
      const res = await api(cookie, 'GET', `/api/projects/${projId}/releases/batches/${batchId}`);
      assert.equal(res.status, 200);
      const batch = res.json as unknown as ReleaseBatchView;
      if (batch.status === 'completed' || batch.status === 'failed') return batch;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`Batch ${batchId} did not complete in time`);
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
      db: handle.db,
      pool: handle.pool,
      config,
      logger: createLogger('silent'),
    });
    await server.app.listen({ host: '127.0.0.1', port: 0 });
    const addr = server.app.server.address();
    assert.ok(addr && typeof addr === 'object');
    baseUrl = `http://127.0.0.1:${addr.port}`;
    sessionCookieName = config.sessionCookieName;

    const clientUser = await createLocalUser(handle.db, {
      email: 'client-lead@example.test',
      name: 'Morgan Client',
      password: 'Password123!@#',
    });
    const firmUser = await createLocalUser(handle.db, {
      email: 'firm-lead@northbridge.example',
      name: 'Jordan Firm',
      password: 'Password123!@#',
    });
    clientLeadId = clientUser.id;
    firmLeadId = firmUser.id;

    const clientSess = await createSession(handle.db, clientLeadId, 3_600_000);
    const firmSess = await createSession(handle.db, firmLeadId, 3_600_000);
    clientCookie = `${sessionCookieName}=${clientSess.token}`;
    firmCookie = `${sessionCookieName}=${firmSess.token}`;

    workspaceId = `ws-${suffix}`;
    projectId = `proj-s2-${suffix}`;
    scopeId = `scope-s2-${suffix}`;
    clientLaneId = `lane-client-${suffix}`;
    firmLaneId = `lane-firm-${suffix}`;
    gateClientToFirm = `gate-cf-${suffix}`;
    gateFirmToClient = `gate-fc-${suffix}`;
    documentId = `doc-s2-${suffix}`;
    revisionId = `rev-s2-${suffix}`;
    pageId = `page-s2-${suffix}`;

    await handle.pool.query(`INSERT INTO workspaces (id, name) VALUES ($1, 'S2 Test Workspace')`, [workspaceId]);
    await handle.pool.query(
      `INSERT INTO projects (id, workspace_id, name, number) VALUES ($1, $2, 'Northbridge S2 Review', 'NB-205')`,
      [projectId, workspaceId],
    );
    await handle.pool.query(
      `INSERT INTO statuses (project_id, id, name, category, position) VALUES
         ($1, 'open', 'Open', 'open', 0),
         ($1, 'actioned', 'Actioned', 'open', 1),
         ($1, 'closed', 'Closed', 'closed', 2)`,
      [projectId],
    );

    const clientPartyId = `party-client-${suffix}`;
    const firmPartyId = `party-firm-${suffix}`;
    await handle.pool.query(
      `INSERT INTO parties (id, project_id, name, contract_role) VALUES
         ($1, $3, 'Harbour Authority', 'client'),
         ($2, $3, 'Northbridge Consulting', 'designer')`,
      [clientPartyId, firmPartyId, projectId],
    );

    await handle.pool.query(
      `INSERT INTO project_members (project_id, user_id, party_id, role, state) VALUES
         ($1, $2, $4, 'project_admin', 'active'),
         ($1, $3, $5, 'project_admin', 'active')`,
      [projectId, clientLeadId, firmLeadId, clientPartyId, firmPartyId],
    );

    await handle.pool.query(
      `INSERT INTO scopes (id, project_id, kind, name, default_draft_visibility, auto_release_on_create, numbering_mode)
       VALUES ($1, $2, 'review', 'Design Review', 'lane', FALSE, 'on_create')`,
      [scopeId, projectId],
    );

    await handle.pool.query(
      `INSERT INTO lanes (id, project_id, scope_id, name, position, default_draft_visibility, party_visibility_mode) VALUES
         ($1, $3, $4, 'Client', 0, 'lane', 'open'),
         ($2, $3, $4, 'Firm', 1, 'lane', 'open')`,
      [clientLaneId, firmLaneId, projectId, scopeId],
    );

    // Assign lanes via party membership to also exercise party-based lane resolution in pipeline/register.
    await handle.pool.query(
      `INSERT INTO lane_members (lane_id, subject_kind, subject_id) VALUES
         ($1, 'party', $3),
         ($2, 'party', $4)`,
      [clientLaneId, firmLaneId, clientPartyId, firmPartyId],
    );

    // Client -> Firm gate (no check) and Firm -> Client gate (requiresCheck = TRUE to confirm statusEvent releases cleanly).
    await handle.pool.query(
      `INSERT INTO gates (id, scope_id, from_lane_id, name, item_kinds, requires_check) VALUES
         ($1, $3, $4, 'Send to Firm', ARRAY['comment','response','status']::text[], FALSE),
         ($2, $3, $5, 'Send to Client', ARRAY['comment','response','status']::text[], TRUE)`,
      [gateClientToFirm, gateFirmToClient, scopeId, clientLaneId, firmLaneId],
    );
    await handle.pool.query(
      `INSERT INTO gate_targets (gate_id, to_lane_id) VALUES
         ($1, $3),
         ($2, $4)`,
      [gateClientToFirm, gateFirmToClient, firmLaneId, clientLaneId],
    );

    // Document + ready revision + page so markups appear in the project register.
    await handle.pool.query(
      `INSERT INTO documents (id, project_id, number, title, discipline)
       VALUES ($1, $2, 'C-101', 'General Arrangement', 'Civil')`,
      [documentId, projectId],
    );
    await handle.pool.query(
      `INSERT INTO revisions (id, document_id, label, file_sha256, file_size, page_count, processing_status)
       VALUES ($1, $2, 'A', $3, 1024, 1, 'ready')`,
      [revisionId, documentId, '0'.repeat(64)],
    );
    await handle.pool.query(
      `INSERT INTO pages (id, revision_id, position, width, height)
       VALUES ($1, $2, 0, 842, 595)`,
      [pageId, revisionId],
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

  it('S2 step 6: Firm transitions c1 to Actioned internally while Client still sees Open with zero canary leaks, then releases statusEvent to sync both sides', async () => {
    const markupId = `m-c1-${suffix}`;
    const placementId = `p-c1-${suffix}`;
    const issueId = `iss-c1-${suffix}`;
    const seFirmId = `se-firm-${suffix}`;
    const canaryNote = `INTERNAL-FIRM-CANARY-${suffix}`;

    const clientActor = { userId: clientLeadId, partyId: null, groupId: null };
    const firmActor = { userId: firmLeadId, partyId: null, groupId: null };

    // 1. Client creates markup + placement on document stream.
    const docBatchId = randomUUID();
    const docBatch: Operation[] = [
      {
        opId: randomUUID(),
        schemaVersion: PROTOCOL_VERSION,
        streamId: documentId,
        batchId: docBatchId,
        batchSize: 2,
        type: 'markup.create',
        entityId: markupId,
        payload: {
          scopeId,
          type: 'cloud',
          content: {
            subject: 'Drainage',
            comment: 'Check pit lid clearance at chainage 120',
            style: { stroke: '#dc2626', fill: 'none', width: 2, opacity: 1 },
          },
        },
      },
      {
        opId: randomUUID(),
        schemaVersion: PROTOCOL_VERSION,
        streamId: documentId,
        batchId: docBatchId,
        batchSize: 2,
        type: 'placement.create',
        entityId: placementId,
        payload: {
          markupId,
          revisionId,
          pageId,
          geometry: { points: [[10, 20], [40, 60]] },
          method: 'original',
          state: 'confirmed',
          confidence: 1,
        },
      },
    ];
    const docAck = await server.pipeline.submitBatch(docBatch, clientActor, undefined, { clientWrite: true });
    assert.equal(docAck.ok, true, JSON.stringify(docAck));

    // 2. Client raises issue c1 ('open') linked to the markup.
    const issueCreateOp: Operation = {
      opId: randomUUID(),
      schemaVersion: PROTOCOL_VERSION,
      streamId: projectId,
      type: 'issue.create',
      entityId: issueId,
      payload: {
        scopeId,
        title: 'Pit lid clearance',
        status: 'open',
        markupIds: [markupId],
      },
    };
    const issueAck = await server.pipeline.submitOperation(issueCreateOp, clientActor, undefined, { clientWrite: true });
    assert.equal(issueAck.ok, true, JSON.stringify(issueAck));

    // 3. Client releases c1 to Firm.
    const relBatchId = `batch-cf-${suffix}`;
    const relStart = await api(clientCookie, 'POST', `/api/projects/${projectId}/releases`, {
      batchId: relBatchId,
      scopeId,
      gateId: gateClientToFirm,
      targetLaneIds: [firmLaneId],
      items: [{ kind: 'issue', id: issueId }],
    });
    assert.equal(relStart.status, 202, JSON.stringify(relStart.json));
    const relDone = await waitForBatch(clientCookie, projectId, relBatchId);
    assert.equal(relDone.status, 'completed');
    assert.equal(relDone.results[0]?.ok, true, JSON.stringify(relDone.results));

    // Firm sees c1 as 'open' (seeded on issue release), not diverging.
    const firmRegBefore = await api(firmCookie, 'GET', `/api/projects/${projectId}/register`);
    assert.equal(firmRegBefore.status, 200);
    const firmEntryBefore = (firmRegBefore.json as unknown as ProjectRegisterData).entries.find((e) => e.issueId === issueId);
    assert.ok(firmEntryBefore, 'Firm should see released issue c1 in register');
    assert.equal(firmEntryBefore.statusId, 'open');
    assert.equal(firmEntryBefore.sharedStatus, 'open');
    assert.equal(firmEntryBefore.statusDivergesFromShared, false);
    assert.equal(firmEntryBefore.pendingStatusEventId, null);

    // 4. S2 Step 6: Firm lead sets c1 to 'actioned' internally with an internal note.
    const transitionOp: Operation = {
      opId: randomUUID(),
      schemaVersion: PROTOCOL_VERSION,
      streamId: projectId,
      type: 'status.transition',
      entityId: seFirmId,
      payload: {
        issueId,
        from: 'open',
        to: 'actioned',
        note: canaryNote,
      },
    };
    const transAck = await server.pipeline.submitOperation(transitionOp, firmActor, undefined, { clientWrite: true });
    assert.equal(transAck.ok, true, JSON.stringify(transAck));

    // 5a. Firm's register shows local='actioned', shared='open', diverges=true, pendingStatusEventId=seFirmId.
    const firmRegDiv = await api(firmCookie, 'GET', `/api/projects/${projectId}/register`);
    assert.equal(firmRegDiv.status, 200);
    const firmEntryDiv = (firmRegDiv.json as unknown as ProjectRegisterData).entries.find((e) => e.issueId === issueId);
    assert.ok(firmEntryDiv);
    assert.equal(firmEntryDiv.statusId, 'actioned');
    assert.equal(firmEntryDiv.sharedStatus, 'open');
    assert.equal(firmEntryDiv.statusDivergesFromShared, true);
    assert.equal(firmEntryDiv.pendingStatusEventId, seFirmId);

    // 5b. Firm's workflow items show the same per-lane status and shared-state indicator.
    const firmWfDiv = await api(firmCookie, 'GET', `/api/projects/${projectId}/workflow/items`);
    assert.equal(firmWfDiv.status, 200);
    const firmWfIssue = (firmWfDiv.json as unknown as WorkflowOverview).items.find(
      (i) => i.kind === 'issue' && i.id === issueId,
    );
    assert.ok(firmWfIssue);
    assert.equal(firmWfIssue.status, 'actioned');
    assert.equal(firmWfIssue.sharedStatus, 'open');
    assert.equal(firmWfIssue.statusDivergesFromShared, true);
    assert.equal(firmWfIssue.pendingStatusEventId, seFirmId);

    // 5c. Client's register STILL shows 'open', diverges=false, pending=null, ZERO canary hits.
    const clientRegDiv = await api(clientCookie, 'GET', `/api/projects/${projectId}/register`);
    assert.equal(clientRegDiv.status, 200);
    const clientEntryDiv = (clientRegDiv.json as unknown as ProjectRegisterData).entries.find((e) => e.issueId === issueId);
    assert.ok(clientEntryDiv);
    assert.equal(clientEntryDiv.statusId, 'open');
    assert.equal(clientEntryDiv.sharedStatus, 'open');
    assert.equal(clientEntryDiv.statusDivergesFromShared, false);
    assert.equal(clientEntryDiv.pendingStatusEventId, null);
    assert.equal(clientRegDiv.text.includes(canaryNote), false, 'Client register must not leak Firm status note');
    assert.equal(clientRegDiv.text.includes(seFirmId), false, 'Client register must not leak Firm statusEvent id');
    assert.equal(
      clientRegDiv.text.includes('"statusId":"actioned"'),
      false,
      'Client register must not show Firm internal status',
    );

    // 5d. Client's workflow items STILL show 'open', diverges=false, pending=null, ZERO canary hits.
    const clientWfDiv = await api(clientCookie, 'GET', `/api/projects/${projectId}/workflow/items`);
    assert.equal(clientWfDiv.status, 200);
    const clientWfIssue = (clientWfDiv.json as unknown as WorkflowOverview).items.find(
      (i) => i.kind === 'issue' && i.id === issueId,
    );
    assert.ok(clientWfIssue);
    assert.equal(clientWfIssue.status, 'open');
    assert.equal(clientWfIssue.sharedStatus, 'open');
    assert.equal(clientWfIssue.statusDivergesFromShared, false);
    assert.equal(clientWfIssue.pendingStatusEventId, null);
    assert.equal(clientWfDiv.text.includes(canaryNote), false, 'Client workflow must not leak Firm status note');
    assert.equal(clientWfDiv.text.includes(seFirmId), false, 'Client workflow must not leak Firm statusEvent id');
    assert.equal(clientWfDiv.text.includes('actioned'), false, 'Client workflow must not leak Firm internal status');

    // 6. Direct `redcolumn_reader` RLS check: Client cannot read Firm's unreleased status_events or Firm's issue_lane_state.
    await handle.db.transaction().execute(async (trx) => {
      await readAsUser(trx, clientLeadId);
      const leakedEvents = await trx
        .selectFrom('status_events')
        .select(['id', 'to_status', 'note'])
        .where('issue_id', '=', issueId)
        .execute();
      assert.equal(
        leakedEvents.some((e) => e.id === seFirmId || e.to_status === 'actioned' || e.note === canaryNote),
        false,
        'RLS must hide Firm unreleased status_events from Client',
      );

      const visibleLaneStates = await trx
        .selectFrom('issue_lane_state')
        .select(['lane_id', 'status'])
        .where('issue_id', '=', issueId)
        .execute();
      assert.deepEqual(visibleLaneStates, [{ lane_id: clientLaneId, status: 'open' }]);
    });

    // 7. Firm previews & releases the pending statusEvent through the check-requiring status gate.
    const previewRes = await api(firmCookie, 'POST', `/api/projects/${projectId}/releases/preview`, {
      scopeId,
      gateId: gateFirmToClient,
      targetLaneIds: [clientLaneId],
      items: [{ kind: 'statusEvent', id: seFirmId }],
    });
    assert.equal(previewRes.status, 200, JSON.stringify(previewRes.json));
    const preview = previewRes.json as unknown as ReleasePreviewResult;
    assert.equal(preview.summary.releasableCount, 1, JSON.stringify(preview));
    assert.equal(preview.items[0]?.canRelease, true);

    const statusBatchId = `batch-fc-status-${suffix}`;
    const statusRelStart = await api(firmCookie, 'POST', `/api/projects/${projectId}/releases`, {
      batchId: statusBatchId,
      scopeId,
      gateId: gateFirmToClient,
      targetLaneIds: [clientLaneId],
      items: [{ kind: 'statusEvent', id: seFirmId }],
    });
    assert.equal(statusRelStart.status, 202, JSON.stringify(statusRelStart.json));
    const statusRelDone = await waitForBatch(firmCookie, projectId, statusBatchId);
    assert.equal(statusRelDone.status, 'completed');
    assert.equal(statusRelDone.results[0]?.ok, true, JSON.stringify(statusRelDone.results));

    // 8. After release: Client now sees 'actioned' and Firm's divergence is cleared.
    const clientRegAfter = await api(clientCookie, 'GET', `/api/projects/${projectId}/register`);
    assert.equal(clientRegAfter.status, 200);
    const clientEntryAfter = (clientRegAfter.json as unknown as ProjectRegisterData).entries.find((e) => e.issueId === issueId);
    assert.ok(clientEntryAfter);
    assert.equal(clientEntryAfter.statusId, 'actioned');
    assert.equal(clientEntryAfter.sharedStatus, 'actioned');
    assert.equal(clientEntryAfter.statusDivergesFromShared, false);
    assert.equal(clientEntryAfter.pendingStatusEventId, null);

    const clientWfAfter = await api(clientCookie, 'GET', `/api/projects/${projectId}/workflow/items`);
    assert.equal(clientWfAfter.status, 200);
    const clientWfIssueAfter = (clientWfAfter.json as unknown as WorkflowOverview).items.find(
      (i) => i.kind === 'issue' && i.id === issueId,
    );
    assert.ok(clientWfIssueAfter);
    assert.equal(clientWfIssueAfter.status, 'actioned');
    assert.equal(clientWfIssueAfter.sharedStatus, 'actioned');
    assert.equal(clientWfIssueAfter.statusDivergesFromShared, false);
    assert.equal(clientWfIssueAfter.pendingStatusEventId, null);

    const firmRegAfter = await api(firmCookie, 'GET', `/api/projects/${projectId}/register`);
    assert.equal(firmRegAfter.status, 200);
    const firmEntryAfter = (firmRegAfter.json as unknown as ProjectRegisterData).entries.find((e) => e.issueId === issueId);
    assert.ok(firmEntryAfter);
    assert.equal(firmEntryAfter.statusId, 'actioned');
    assert.equal(firmEntryAfter.sharedStatus, 'actioned');
    assert.equal(firmEntryAfter.statusDivergesFromShared, false);
    assert.equal(firmEntryAfter.pendingStatusEventId, null);

    const firmWfAfter = await api(firmCookie, 'GET', `/api/projects/${projectId}/workflow/items`);
    assert.equal(firmWfAfter.status, 200);
    const firmWfIssueAfter = (firmWfAfter.json as unknown as WorkflowOverview).items.find(
      (i) => i.kind === 'issue' && i.id === issueId,
    );
    assert.ok(firmWfIssueAfter);
    assert.equal(firmWfIssueAfter.status, 'actioned');
    assert.equal(firmWfIssueAfter.sharedStatus, 'actioned');
    assert.equal(firmWfIssueAfter.statusDivergesFromShared, false);
    assert.equal(firmWfIssueAfter.pendingStatusEventId, null);
  });

  it('S1 single-lane scope updates status immediately with statusDivergesFromShared=false', async () => {
    const s1ProjectId = `proj-s1-${suffix}`;
    const s1ScopeId = `scope-s1-${suffix}`;
    const s1LaneId = `lane-s1-${suffix}`;
    const s1DocId = `doc-s1-${suffix}`;
    const s1RevId = `rev-s1-${suffix}`;
    const s1PageId = `page-s1-${suffix}`;
    const s1MarkupId = `m-s1-${suffix}`;
    const s1PlacementId = `p-s1-${suffix}`;
    const s1IssueId = `iss-s1-${suffix}`;
    const s1EventId = `se-s1-${suffix}`;

    await handle.pool.query(
      `INSERT INTO projects (id, workspace_id, name, number) VALUES ($1, $2, 'S1 Internal Review', 'NB-101')`,
      [s1ProjectId, workspaceId],
    );
    await handle.pool.query(
      `INSERT INTO statuses (project_id, id, name, category, position) VALUES
         ($1, 'open', 'Open', 'open', 0),
         ($1, 'actioned', 'Actioned', 'open', 1),
         ($1, 'closed', 'Closed', 'closed', 2)`,
      [s1ProjectId],
    );
    await handle.pool.query(
      `INSERT INTO project_members (project_id, user_id, role, state) VALUES ($1, $2, 'project_admin', 'active')`,
      [s1ProjectId, clientLeadId],
    );
    await handle.pool.query(
      `INSERT INTO scopes (id, project_id, kind, name, default_draft_visibility, auto_release_on_create, numbering_mode)
       VALUES ($1, $2, 'review', 'Internal', 'lane', TRUE, 'on_create')`,
      [s1ScopeId, s1ProjectId],
    );
    await handle.pool.query(
      `INSERT INTO lanes (id, project_id, scope_id, name, position, default_draft_visibility, party_visibility_mode)
       VALUES ($1, $2, $3, 'Team', 0, 'lane', 'open')`,
      [s1LaneId, s1ProjectId, s1ScopeId],
    );
    await handle.pool.query(
      `INSERT INTO lane_members (lane_id, subject_kind, subject_id) VALUES ($1, 'user', $2)`,
      [s1LaneId, clientLeadId],
    );
    await handle.pool.query(
      `INSERT INTO documents (id, project_id, number, title) VALUES ($1, $2, 'S-100', 'Single Lane Sheet')`,
      [s1DocId, s1ProjectId],
    );
    await handle.pool.query(
      `INSERT INTO revisions (id, document_id, label, file_sha256, file_size, page_count, processing_status)
       VALUES ($1, $2, 'A', $3, 512, 1, 'ready')`,
      [s1RevId, s1DocId, '1'.repeat(64)],
    );
    await handle.pool.query(
      `INSERT INTO pages (id, revision_id, position, width, height) VALUES ($1, $2, 0, 842, 595)`,
      [s1PageId, s1RevId],
    );

    const actor = { userId: clientLeadId, partyId: null, groupId: null };
    const s1BatchId = randomUUID();
    const docAck = await server.pipeline.submitBatch(
      [
        {
          opId: randomUUID(),
          schemaVersion: PROTOCOL_VERSION,
          streamId: s1DocId,
          batchId: s1BatchId,
          batchSize: 2,
          type: 'markup.create',
          entityId: s1MarkupId,
          payload: {
            scopeId: s1ScopeId,
            type: 'cloud',
            content: { comment: 'Check setback', style: { stroke: '#2563eb', fill: 'none', width: 2, opacity: 1 } },
          },
        },
        {
          opId: randomUUID(),
          schemaVersion: PROTOCOL_VERSION,
          streamId: s1DocId,
          batchId: s1BatchId,
          batchSize: 2,
          type: 'placement.create',
          entityId: s1PlacementId,
          payload: {
            markupId: s1MarkupId,
            revisionId: s1RevId,
            pageId: s1PageId,
            geometry: { points: [[1, 2], [4, 6]] },
            method: 'original',
            state: 'confirmed',
            confidence: 1,
          },
        },
      ],
      actor,
      undefined,
      { clientWrite: true },
    );
    assert.equal(docAck.ok, true);

    const issAck = await server.pipeline.submitOperation(
      {
        opId: randomUUID(),
        schemaVersion: PROTOCOL_VERSION,
        streamId: s1ProjectId,
        type: 'issue.create',
        entityId: s1IssueId,
        payload: { scopeId: s1ScopeId, title: 'Setback check', status: 'open', markupIds: [s1MarkupId] },
      },
      actor,
      undefined,
      { clientWrite: true },
    );
    assert.equal(issAck.ok, true);

    const trAck = await server.pipeline.submitOperation(
      {
        opId: randomUUID(),
        schemaVersion: PROTOCOL_VERSION,
        streamId: s1ProjectId,
        type: 'status.transition',
        entityId: s1EventId,
        payload: { issueId: s1IssueId, from: 'open', to: 'actioned' },
      },
      actor,
      undefined,
      { clientWrite: true },
    );
    assert.equal(trAck.ok, true);

    const regRes = await api(clientCookie, 'GET', `/api/projects/${s1ProjectId}/register`);
    assert.equal(regRes.status, 200);
    const entry = (regRes.json as unknown as ProjectRegisterData).entries.find((e) => e.issueId === s1IssueId);
    assert.ok(entry);
    assert.equal(entry.statusId, 'actioned');
    assert.equal(entry.sharedStatus, null);
    assert.equal(entry.statusDivergesFromShared, false);
    assert.equal(entry.pendingStatusEventId, null);

    const wfRes = await api(clientCookie, 'GET', `/api/projects/${s1ProjectId}/workflow/items`);
    assert.equal(wfRes.status, 200);
    const wfIssue = (wfRes.json as unknown as WorkflowOverview).items.find(
      (i) => i.kind === 'issue' && i.id === s1IssueId,
    );
    assert.ok(wfIssue);
    assert.equal(wfIssue.status, 'actioned');
    assert.equal(wfIssue.sharedStatus, null);
    assert.equal(wfIssue.statusDivergesFromShared, false);
    assert.equal(wfIssue.pendingStatusEventId, null);
  });
});
