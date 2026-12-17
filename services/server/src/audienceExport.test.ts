import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { PROTOCOL_VERSION, type AnyOperation, type Issue, type MarkupRecord, type Placement, type Response as OpsResponse, type StatusDef, type StatusEvent } from '@nb/ops';
import { buildServer, type ServerInstance } from './app.ts';
import { filterReviewDataForAudience, type AudienceExportPreview, type AudienceReleaseRow } from './audienceExport.ts';
import { createLocalUser, createSession } from './auth.ts';
import { loadConfig } from './config.ts';
import { createDb, createPool, type DbHandle } from './db.ts';
import { createLogger } from './logger.ts';
import { runMigrations } from './migrate.ts';
import { buildProjectRegister, type ProjectRegisterData } from './register.ts';
import type { ReleaseBatchView } from './releaseStore.ts';
import { ensureReaderRole } from './syncFeed.ts';

const DATABASE_URL = process.env.DATABASE_URL?.trim();
const REQUIRE_POSTGRES = process.env.REQUIRE_POSTGRES_TESTS === '1';

if (!DATABASE_URL && REQUIRE_POSTGRES) {
  throw new Error('REQUIRE_POSTGRES_TESTS=1 is set but DATABASE_URL is not configured');
}

const TEST_STATUSES: StatusDef[] = [
  { id: 'open', name: 'Open', category: 'open' },
  { id: 'actioned', name: 'Actioned', category: 'open' },
  { id: 'closed', name: 'Closed', category: 'closed' },
];

describe('filterReviewDataForAudience pure unit tests', () => {
  it('projects exact released item_versions snapshot and strips unreleased drafts, replies, and status changes', () => {
    const markupV2: MarkupRecord = {
      id: 'm-1',
      rev: 2,
      scopeId: 'scope-1',
      type: 'cloud',
      owner: { userId: 'u-a', partyId: null, groupId: null },
      content: {
        comment: 'Clean V2 Wording',
        subject: 'Civil',
        style: { stroke: '#dc2626', fill: 'none', width: 2, opacity: 1 },
      },
      createdAt: 1000,
      modifiedAt: 2000,
      deleted: false,
      versions: {},
      createdBy: 'u-a',
      clientTime: null,
    };
    const markupV3Draft: MarkupRecord = {
      ...markupV2,
      rev: 3,
      content: {
        comment: 'UNRELEASED_V3_DRAFT',
        subject: 'Civil',
        style: { stroke: '#dc2626', fill: 'none', width: 2, opacity: 1 },
      },
      modifiedAt: 3000,
    };
    const placementV1: Placement = {
      id: 'p-1',
      rev: 1,
      markupId: 'm-1',
      revisionId: 'rev-1',
      pageId: 'pg-1',
      geometry: { points: [[0, 0], [10, 10]] },
      method: 'original',
      state: 'confirmed',
      confidence: 1,
      createdAt: 1000,
      modifiedAt: 1000,
      deleted: false,
      versions: {},
      createdBy: 'u-a',
      clientTime: null,
    };
    const issueV2: Issue = {
      id: 'iss-1',
      rev: 2,
      scopeId: 'scope-1',
      originatingReviewId: 'scope-1',
      number: 1,
      title: 'Clean V2 Wording',
      owner: { userId: 'u-a', partyId: null, groupId: null },
      raisedBy: { userId: 'u-a', partyId: null, groupId: null },
      markupIds: ['m-1'],
      checked: false,
      createdAt: 1000,
      modifiedAt: 2000,
      deleted: false,
      versions: {},
      createdBy: 'u-a',
      clientTime: null,
    };
    const issueV3Draft: Issue = {
      ...issueV2,
      rev: 3,
      title: 'UNRELEASED_V3_TITLE',
      modifiedAt: 3000,
    };
    const unreleasedDraftIssue: Issue = {
      ...issueV2,
      id: 'iss-draft',
      rev: 1,
      number: null,
      title: 'CANARY_DRAFT_TITLE',
      markupIds: [],
    };
    const internalReply: OpsResponse = {
      id: 'r-int',
      rev: 1,
      parent: { kind: 'issue', id: 'iss-1' },
      inReplyTo: null,
      kind: 'reply',
      owner: { userId: 'u-hidden', partyId: null, groupId: null },
      body: 'CANARY_INTERNAL_REPLY',
      answersRev: 2,
      createdAt: 2500,
      modifiedAt: 2500,
      deleted: false,
      versions: {},
      createdBy: 'u-hidden',
      clientTime: null,
    };
    const publicReply: OpsResponse = {
      ...internalReply,
      id: 'r-pub',
      owner: { userId: 'u-a', partyId: null, groupId: null },
      createdBy: 'u-a',
      body: 'Public reply',
      createdAt: 2600,
      modifiedAt: 2600,
    };
    const internalStatusEv: StatusEvent = {
      id: 'se-int',
      rev: 1,
      issueId: 'iss-1',
      laneId: 'lane-a',
      from: 'open',
      to: 'actioned',
      actor: { userId: 'u-hidden', partyId: null, groupId: null },
      at: 2800,
      clientTime: null,
      note: 'CANARY_INTERNAL_STATUS_NOTE',
      revisionSeenId: null,
    };

    const releases: AudienceReleaseRow[] = [
      { id: 'rel-i', itemKind: 'issue', itemId: 'iss-1', versionRev: 2, fromLaneId: 'lane-a', toLaneId: 'lane-b', releasedAt: 2100 },
      { id: 'rel-m', itemKind: 'markup', itemId: 'm-1', versionRev: 2, fromLaneId: 'lane-a', toLaneId: 'lane-b', releasedAt: 2100 },
      { id: 'rel-p', itemKind: 'placement', itemId: 'p-1', versionRev: 1, fromLaneId: 'lane-a', toLaneId: 'lane-b', releasedAt: 2100 },
      { id: 'rel-r', itemKind: 'response', itemId: 'r-pub', versionRev: 1, fromLaneId: 'lane-a', toLaneId: 'lane-b', releasedAt: 2700 },
    ];

    const itemVersions = new Map<string, Record<string, unknown>>([
      ['issue:iss-1:2', issueV2 as unknown as Record<string, unknown>],
      ['markup:m-1:2', markupV2 as unknown as Record<string, unknown>],
      ['placement:p-1:1', placementV1 as unknown as Record<string, unknown>],
      ['response:r-pub:1', publicReply as unknown as Record<string, unknown>],
    ]);

    const filtered = filterReviewDataForAudience({
      callerLaneId: 'lane-a',
      audienceLaneId: 'lane-b',
      statuses: TEST_STATUSES,
      markups: [{ documentId: 'doc-1', originLaneId: 'lane-a', rev: 3, record: markupV3Draft }],
      placements: [{ originLaneId: 'lane-a', rev: 1, record: placementV1 }],
      issues: [
        { originLaneId: 'lane-a', rev: 3, record: issueV3Draft },
        { originLaneId: 'lane-a', rev: 1, record: unreleasedDraftIssue },
      ],
      issueLinks: [{ issueId: 'iss-1', markupId: 'm-1' }],
      callerLaneStatuses: new Map([['iss-1', { status: 'actioned', eventId: 'se-int' }]]),
      statusEvents: [internalStatusEv],
      responses: [
        { originLaneId: 'lane-a', rev: 1, record: internalReply },
        { originLaneId: 'lane-a', rev: 1, record: publicReply },
      ],
      releases,
      itemVersions,
      audienceAccessMaxRev: new Map(),
    });

    assert.equal(filtered.issues.length, 1);
    assert.equal(filtered.issues[0]!.id, 'iss-1');
    assert.equal(filtered.issues[0]!.title, 'Clean V2 Wording');
    assert.equal(filtered.markups.length, 1);
    assert.equal((filtered.markups[0]!.record.content as { comment: string }).comment, 'Clean V2 Wording');
    assert.equal(filtered.responses.length, 1);
    assert.equal(filtered.responses[0]!.body, 'Public reply');
    assert.equal(filtered.statusEvents.length, 0);
    assert.equal(filtered.laneStatuses.get('iss-1')?.status, 'open');

    const serialized = JSON.stringify(filtered);
    for (const canary of [
      'UNRELEASED_V3_DRAFT',
      'UNRELEASED_V3_TITLE',
      'CANARY_DRAFT_TITLE',
      'CANARY_INTERNAL_REPLY',
      'CANARY_INTERNAL_STATUS_NOTE',
      'u-hidden',
      'actioned',
    ]) {
      assert.equal(serialized.includes(canary), false, `serialized output leaked canary: ${canary}`);
    }
  });

  it('withholds private drafts when exporting for caller own lane without item_access', () => {
    const issuePrivate: Issue = {
      id: 'iss-priv',
      rev: 1,
      scopeId: 'scope-1',
      originatingReviewId: 'scope-1',
      number: null,
      title: 'Private draft',
      owner: { userId: 'u-a', partyId: null, groupId: null },
      raisedBy: { userId: 'u-a', partyId: null, groupId: null },
      markupIds: [],
      checked: false,
      createdAt: 1000,
      modifiedAt: 1000,
      deleted: false,
      versions: {},
      createdBy: 'u-a',
      clientTime: null,
    };

    const filtered = filterReviewDataForAudience({
      callerLaneId: 'lane-a',
      audienceLaneId: 'lane-a',
      statuses: TEST_STATUSES,
      markups: [],
      placements: [],
      issues: [{ originLaneId: 'lane-a', rev: 1, record: issuePrivate }],
      issueLinks: [],
      callerLaneStatuses: new Map([['iss-priv', { status: 'open', eventId: null }]]),
      statusEvents: [],
      responses: [],
      releases: [],
      itemVersions: new Map(),
      audienceAccessMaxRev: new Map(), // no lane-level item_access row
    });

    assert.equal(filtered.issues.length, 0);
  });

  it('uses a removed placement for revision raised on only when the audience was shown it', () => {
    const actor = { userId: 'u-a', partyId: null, groupId: null };
    const base = { owner: actor, createdAt: 1000, modifiedAt: 1000, versions: {}, createdBy: 'u-a', clientTime: null };
    const markup: MarkupRecord = { ...base, id: 'm-1', rev: 1, scopeId: 'scope-1', type: 'cloud', content: { comment: 'Door swing', style: { stroke: '#dc2626', fill: 'none', width: 2, opacity: 1 } }, deleted: false };
    const placement = (id: string, revisionId: string, method: Placement['method'], deleted: boolean): Placement => ({
      ...base,
      id,
      rev: deleted ? 2 : 1,
      markupId: 'm-1',
      revisionId,
      pageId: `pg-${revisionId}`,
      geometry: { points: [[0, 0], [10, 10]] },
      method,
      state: 'confirmed',
      confidence: 1,
      deleted,
    });
    const release = (itemKind: AudienceReleaseRow['itemKind'], itemId: string): AudienceReleaseRow => ({
      id: `rel-${itemId}`,
      itemKind,
      itemId,
      versionRev: 1,
      fromLaneId: 'lane-a',
      toLaneId: 'lane-b',
      releasedAt: 1500,
    });
    // Lane A raised the comment on revision 1, carried it to revision 2, then removed the first placement.
    const filter = (releases: AudienceReleaseRow[]) =>
      filterReviewDataForAudience({
        callerLaneId: 'lane-a',
        audienceLaneId: 'lane-b',
        statuses: TEST_STATUSES,
        markups: [{ documentId: 'doc-1', originLaneId: 'lane-a', rev: 1, record: markup }],
        placements: [{ originLaneId: 'lane-a', rev: 1, record: placement('p-2', 'rev-2', 'aligned', false) }],
        placementVersions: [{ originLaneId: 'lane-a', rev: 2, record: placement('p-1', 'rev-1', 'original', true) }],
        issues: [],
        issueLinks: [],
        callerLaneStatuses: new Map(),
        statusEvents: [],
        responses: [],
        releases,
        itemVersions: new Map([['placement:p-1:1', placement('p-1', 'rev-1', 'original', false) as unknown as Record<string, unknown>]]),
        audienceAccessMaxRev: new Map(),
      });
    const register = (filtered: ReturnType<typeof filter>) =>
      buildProjectRegister({
        project: { id: 'proj-1', name: 'Wattle Lane Library', number: null, description: null },
        laneId: 'lane-b',
        statuses: TEST_STATUSES,
        documents: [{ id: 'doc-1', number: 'WL-A-101', title: 'Ground floor plan', discipline: null }],
        revisions: [
          { id: 'rev-1', documentId: 'doc-1', label: '1', order: 0 },
          { id: 'rev-2', documentId: 'doc-1', label: '2', order: 1 },
        ],
        pages: [
          { id: 'pg-rev-1', revisionId: 'rev-1', position: 0, sheetNumber: 'A101' },
          { id: 'pg-rev-2', revisionId: 'rev-2', position: 0, sheetNumber: 'A101' },
        ],
        names: new Map(),
        ...filtered,
        isSingleLaneScope: true,
        responses: [],
        generatedAt: '2026-12-10T00:00:00.000Z',
      });

    // Lane B was shown the first placement before it was removed: still raised on revision 1, and the
    // removed placement is not among those listed.
    const shown = filter([release('markup', 'm-1'), release('placement', 'p-1'), release('placement', 'p-2')]);
    assert.deepEqual(shown.placements.map((p) => p.id), ['p-2']);
    const shownEntry = register(shown).entries[0]!;
    assert.deepEqual([shownEntry.revisionLabel, shownEntry.revisionRaisedOnLabel], ['2', '1']);

    // Lane B was never shown it: nothing says the comment was on revision 1.
    const hidden = filter([release('markup', 'm-1'), release('placement', 'p-2')]);
    assert.deepEqual(hidden.raisedOnPlacements, []);
    const hiddenEntry = register(hidden).entries[0]!;
    assert.deepEqual([hiddenEntry.revisionRaisedOnId, hiddenEntry.revisionRaisedOnLabel], ['rev-2', '2']);
  });

  it('shows an audience only the revision checked by a closing change it may see', () => {
    // Lane A closed the issue having checked revision 1 and released that close to lane B; it then
    // reopened it and closed it again on revision 2, and has not released either of those changes.
    const actor = { userId: 'u-a', partyId: null, groupId: null };
    const markup: MarkupRecord = {
      id: 'm-1',
      rev: 1,
      scopeId: 'scope-1',
      type: 'cloud',
      owner: actor,
      content: { comment: 'Lintel bearing too short', style: { stroke: '#dc2626', fill: 'none', width: 2, opacity: 1 } },
      createdAt: 1000,
      modifiedAt: 1000,
      deleted: false,
      versions: {},
      createdBy: 'u-a',
      clientTime: null,
    };
    const placement: Placement = {
      id: 'p-1',
      rev: 1,
      markupId: 'm-1',
      revisionId: 'rev-1',
      pageId: 'pg-1',
      geometry: { points: [[0, 0], [10, 10]] },
      method: 'original',
      state: 'confirmed',
      confidence: 1,
      createdAt: 1000,
      modifiedAt: 1000,
      deleted: false,
      versions: {},
      createdBy: 'u-a',
      clientTime: null,
    };
    const issue: Issue = {
      id: 'iss-1',
      rev: 1,
      scopeId: 'scope-1',
      originatingReviewId: 'scope-1',
      number: 1,
      title: '',
      owner: actor,
      raisedBy: actor,
      markupIds: ['m-1'],
      checked: false,
      createdAt: 1000,
      modifiedAt: 1000,
      deleted: false,
      versions: {},
      createdBy: 'u-a',
      clientTime: null,
    };
    const event = (id: string, from: string, to: string, at: number, revisionSeenId: string | null): StatusEvent => ({
      id,
      rev: 1,
      issueId: 'iss-1',
      laneId: 'lane-a',
      from,
      to,
      note: null,
      revisionSeenId,
      actor,
      at,
      clientTime: null,
    });
    const statusEvents = [
      event('se-1', 'open', 'closed', 2000, 'rev-1'),
      event('se-2', 'closed', 'open', 3000, null),
      event('se-3', 'open', 'closed', 4000, 'rev-2'),
    ];
    const releases: AudienceReleaseRow[] = [
      { id: 'rel-i', itemKind: 'issue', itemId: 'iss-1', versionRev: 1, fromLaneId: 'lane-a', toLaneId: 'lane-b', releasedAt: 1500 },
      { id: 'rel-m', itemKind: 'markup', itemId: 'm-1', versionRev: 1, fromLaneId: 'lane-a', toLaneId: 'lane-b', releasedAt: 1500 },
      { id: 'rel-p', itemKind: 'placement', itemId: 'p-1', versionRev: 1, fromLaneId: 'lane-a', toLaneId: 'lane-b', releasedAt: 1500 },
      { id: 'rel-s', itemKind: 'statusEvent', itemId: 'se-1', versionRev: 1, fromLaneId: 'lane-a', toLaneId: 'lane-b', releasedAt: 2500 },
    ];
    const registerFor = (laneId: string, data: Pick<ReturnType<typeof filterReviewDataForAudience>, 'markups' | 'placements' | 'issues' | 'issueLinks' | 'laneStatuses' | 'statusEvents'>) =>
      buildProjectRegister({
        project: { id: 'proj-1', name: 'Wattle Lane Library', number: null, description: null },
        laneId,
        statuses: TEST_STATUSES,
        documents: [{ id: 'doc-1', number: 'WL-A-101', title: 'Ground floor plan', discipline: null }],
        revisions: [
          { id: 'rev-1', documentId: 'doc-1', label: '1', order: 0 },
          { id: 'rev-2', documentId: 'doc-1', label: '2', order: 1 },
        ],
        pages: [{ id: 'pg-1', revisionId: 'rev-1', position: 0, sheetNumber: 'A101' }],
        names: new Map(),
        ...data,
        isSingleLaneScope: true,
        responses: [],
        generatedAt: '2026-12-10T00:00:00.000Z',
      });

    // Lane A's own register shows its latest close, on revision 2.
    const own = registerFor('lane-a', {
      markups: [{ documentId: 'doc-1', record: markup }],
      placements: [placement],
      issues: [issue],
      issueLinks: [{ issueId: 'iss-1', markupId: 'm-1' }],
      laneStatuses: new Map([['iss-1', { status: 'closed', eventId: 'se-3' }]]),
      statusEvents,
    }).entries[0]!;
    assert.equal(own.revisionCheckedId, 'rev-2');
    assert.equal(own.revisionRaisedOnLabel, '1');

    // Lane B has only seen the first close, so its export says revision 1 was checked.
    const filtered = filterReviewDataForAudience({
      callerLaneId: 'lane-a',
      audienceLaneId: 'lane-b',
      statuses: TEST_STATUSES,
      markups: [{ documentId: 'doc-1', originLaneId: 'lane-a', rev: 1, record: markup }],
      placements: [{ originLaneId: 'lane-a', rev: 1, record: placement }],
      issues: [{ originLaneId: 'lane-a', rev: 1, record: issue }],
      issueLinks: [{ issueId: 'iss-1', markupId: 'm-1' }],
      callerLaneStatuses: new Map([['iss-1', { status: 'closed', eventId: 'se-3' }]]),
      statusEvents,
      responses: [],
      releases,
      itemVersions: new Map(),
      audienceAccessMaxRev: new Map(),
    });
    const forB = registerFor('lane-b', filtered);
    const entry = forB.entries[0]!;
    assert.equal(entry.statusId, 'closed');
    assert.equal(entry.revisionCheckedId, 'rev-1');
    assert.equal(entry.revisionCheckedLabel, '1');
    assert.equal(entry.revisionRaisedOnLabel, '1');
    assert.equal(JSON.stringify(forB.entries).includes('rev-2'), false);

    // Without the released close, lane B sees the issue open and no revision checked at all.
    const unreleased = filterReviewDataForAudience({
      callerLaneId: 'lane-a',
      audienceLaneId: 'lane-b',
      statuses: TEST_STATUSES,
      markups: [{ documentId: 'doc-1', originLaneId: 'lane-a', rev: 1, record: markup }],
      placements: [{ originLaneId: 'lane-a', rev: 1, record: placement }],
      issues: [{ originLaneId: 'lane-a', rev: 1, record: issue }],
      issueLinks: [{ issueId: 'iss-1', markupId: 'm-1' }],
      callerLaneStatuses: new Map([['iss-1', { status: 'closed', eventId: 'se-3' }]]),
      statusEvents,
      responses: [],
      releases: releases.filter((r) => r.itemKind !== 'statusEvent'),
      itemVersions: new Map(),
      audienceAccessMaxRev: new Map(),
    });
    const hidden = registerFor('lane-b', unreleased).entries[0]!;
    assert.equal(hidden.statusId, 'open');
    assert.equal(hidden.revisionCheckedId, null);
    assert.equal(hidden.revisionCheckedLabel, null);
  });
});

describe('audience-limited exports & preview (Postgres 17)', { skip: !DATABASE_URL ? 'DATABASE_URL is not set' : false }, () => {
  const suffix = randomBytes(4).toString('hex');
  const dbName = `rc_w27_${suffix}`;
  let adminPool: ReturnType<typeof createPool>;
  let handle: DbHandle;
  let server: ServerInstance;
  let baseUrl: string;
  let sessionCookieName: string;

  let workspaceId: string;
  let projectId: string;
  let foreignProjectId: string;
  let foreignLaneId: string;
  let scopeId: string;
  let laneAId: string;
  let laneBId: string;
  let gateAtoB: string;
  let documentId: string;
  let revisionId: string;
  let pageId: string;

  let laneALeadId: string;
  let laneAInternalAuthorId: string;
  let laneBLeadId: string;
  let outsiderId: string;
  let laneACookie: string;
  let laneAInternalCookie: string;
  let laneBCookie: string;
  let outsiderCookie: string;

  async function api(cookie: string | null, method: string, path: string, body?: unknown) {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (cookie) headers.cookie = cookie;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    const json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    return { status: res.status, headers: res.headers, text, json };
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

    const uA = await createLocalUser(handle.db, {
      email: 'lane-a-lead@example.test',
      name: 'Morgan Reviewer',
      password: 'Password123!@#',
    });
    const uAInternal = await createLocalUser(handle.db, {
      email: 'lane-a-internal@example.test',
      name: 'Canary Internal Author',
      password: 'Password123!@#',
    });
    const uB = await createLocalUser(handle.db, {
      email: 'lane-b-lead@northbridge.example',
      name: 'Jordan Designer',
      password: 'Password123!@#',
    });
    const uOutsider = await createLocalUser(handle.db, {
      email: 'outsider@example.test',
      name: 'Casey Outsider',
      password: 'Password123!@#',
    });

    laneALeadId = uA.id;
    laneAInternalAuthorId = uAInternal.id;
    laneBLeadId = uB.id;
    outsiderId = uOutsider.id;

    laneACookie = `${sessionCookieName}=${(await createSession(handle.db, laneALeadId, 3_600_000)).token}`;
    laneAInternalCookie = `${sessionCookieName}=${(await createSession(handle.db, laneAInternalAuthorId, 3_600_000)).token}`;
    laneBCookie = `${sessionCookieName}=${(await createSession(handle.db, laneBLeadId, 3_600_000)).token}`;
    outsiderCookie = `${sessionCookieName}=${(await createSession(handle.db, outsiderId, 3_600_000)).token}`;

    workspaceId = `ws-${suffix}`;
    projectId = `proj-w27-${suffix}`;
    foreignProjectId = `proj-foreign-${suffix}`;
    scopeId = `scope-w27-${suffix}`;
    const foreignScopeId = `scope-foreign-${suffix}`;
    laneAId = `lane-a-${suffix}`;
    laneBId = `lane-b-${suffix}`;
    foreignLaneId = `lane-foreign-${suffix}`;
    gateAtoB = `gate-ab-${suffix}`;
    documentId = `doc-w27-${suffix}`;
    revisionId = `rev-w27-${suffix}`;
    pageId = `page-w27-${suffix}`;

    await handle.pool.query(`INSERT INTO workspaces (id, name) VALUES ($1, 'W27 Test Workspace')`, [workspaceId]);
    await handle.pool.query(
      `INSERT INTO projects (id, workspace_id, name, number) VALUES
         ($1, $3, 'Northbridge Export Test', 'NB-207'),
         ($2, $3, 'Foreign Project', 'FP-999')`,
      [projectId, foreignProjectId, workspaceId],
    );
    await handle.pool.query(
      `INSERT INTO statuses (project_id, id, name, category, position) VALUES
         ($1, 'open', 'Open', 'open', 0),
         ($1, 'actioned', 'Actioned', 'open', 1),
         ($1, 'closed', 'Closed', 'closed', 2)`,
      [projectId],
    );

    const partyA = `party-a-${suffix}`;
    const partyB = `party-b-${suffix}`;
    await handle.pool.query(
      `INSERT INTO parties (id, project_id, name, contract_role) VALUES
         ($1, $3, 'Harbour Authority', 'client'),
         ($2, $3, 'Northbridge Consulting', 'designer')`,
      [partyA, partyB, projectId],
    );

    await handle.pool.query(
      `INSERT INTO project_members (project_id, user_id, party_id, role, state) VALUES
         ($1, $2, $5, 'project_admin', 'active'),
         ($1, $3, $5, 'reviewer', 'active'),
         ($1, $4, $6, 'project_admin', 'active')`,
      [projectId, laneALeadId, laneAInternalAuthorId, laneBLeadId, partyA, partyB],
    );

    await handle.pool.query(
      `INSERT INTO scopes (id, project_id, kind, name, default_draft_visibility, auto_release_on_create, numbering_mode) VALUES
         ($1, $2, 'review', 'Design Review', 'lane', FALSE, 'on_first_crossing'),
         ($3, $4, 'review', 'Foreign Review', 'lane', FALSE, 'on_create')`,
      [scopeId, projectId, foreignScopeId, foreignProjectId],
    );

    await handle.pool.query(
      `INSERT INTO lanes (id, project_id, scope_id, name, position, default_draft_visibility, party_visibility_mode) VALUES
         ($1, $4, $5, 'Client', 0, 'lane', 'open'),
         ($2, $4, $5, 'Designer', 1, 'lane', 'open'),
         ($3, $6, $7, 'Foreign Side', 0, 'lane', 'open')`,
      [laneAId, laneBId, foreignLaneId, projectId, scopeId, foreignProjectId, foreignScopeId],
    );

    await handle.pool.query(
      `INSERT INTO lane_members (lane_id, subject_kind, subject_id) VALUES
         ($1, 'party', $3),
         ($2, 'party', $4)`,
      [laneAId, laneBId, partyA, partyB],
    );

    await handle.pool.query(
      `INSERT INTO gates (id, scope_id, from_lane_id, name, item_kinds, requires_check, checker_can_approve, checker_can_edit_wording, checker_can_delete)
       VALUES ($1, $2, $3, 'Issue to Designer', ARRAY['comment','response','status']::text[], FALSE, TRUE, TRUE, TRUE)`,
      [gateAtoB, scopeId, laneAId],
    );
    await handle.pool.query(`INSERT INTO gate_targets (gate_id, to_lane_id) VALUES ($1, $2)`, [gateAtoB, laneBId]);

    await handle.pool.query(
      `INSERT INTO documents (id, project_id, number, title, discipline)
       VALUES ($1, $2, 'NB-C-101', 'General Arrangement', 'Civil')`,
      [documentId, projectId],
    );
    await handle.pool.query(
      `INSERT INTO revisions (id, document_id, label, file_sha256, file_size, page_count, processing_status)
       VALUES ($1, $2, 'A', $3, 1024, 1, 'ready')`,
      [revisionId, documentId, 'b'.repeat(64)],
    );
    const sheetId = `sheet-w27-${suffix}`;
    await handle.pool.query(
      `INSERT INTO sheets (id, document_id, sheet_number, title) VALUES ($1, $2, 'C101', 'Plan')`,
      [sheetId, documentId],
    );
    await handle.pool.query(
      `INSERT INTO pages (id, revision_id, sheet_id, position, width, height)
       VALUES ($1, $2, $3, 0, 612, 792)`,
      [pageId, revisionId, sheetId],
    );
    await handle.pool.query(
      `INSERT INTO streams (id, kind, project_id) VALUES ($1, 'project', $1), ($2, 'document', $1)`,
      [projectId, documentId],
    );

    // --- Seed canary scenario ---
    // 1. Unreleased draft d1 (markup + placement + issue) with CANARY_DRAFT_TITLE
    const mDraftId = `m-draft-${suffix}`;
    const pDraftId = `p-draft-${suffix}`;
    const d1Id = `iss-draft-${suffix}`;
    const draftBatchId = randomUUID();
    const draftDocOps: AnyOperation[] = [
      {
        schemaVersion: PROTOCOL_VERSION,
        opId: randomUUID(),
        streamId: documentId,
        batchId: draftBatchId,
        batchSize: 2,
        type: 'markup.create',
        entityId: mDraftId,
        payload: {
          scopeId,
          type: 'cloud',
          content: {
            comment: 'CANARY_DRAFT_TITLE',
            subject: 'Internal Draft',
            style: { stroke: '#dc2626', fill: 'none', width: 2, opacity: 1 },
          },
        },
      },
      {
        schemaVersion: PROTOCOL_VERSION,
        opId: randomUUID(),
        streamId: documentId,
        batchId: draftBatchId,
        batchSize: 2,
        type: 'placement.create',
        entityId: pDraftId,
        payload: {
          markupId: mDraftId,
          revisionId,
          pageId,
          geometry: { points: [[10, 10], [50, 10], [50, 50], [10, 50]] },
          method: 'original',
          state: 'confirmed',
          confidence: 1,
        },
      },
    ];
    let res = await api(laneACookie, 'POST', `/api/projects/${projectId}/streams/${documentId}/ops`, { ops: draftDocOps });
    assert.equal(res.status, 200, res.text);

    const draftIssueOp: AnyOperation = {
      schemaVersion: PROTOCOL_VERSION,
      opId: randomUUID(),
      streamId: projectId,
      type: 'issue.create',
      entityId: d1Id,
      payload: {
        scopeId,
        title: 'CANARY_DRAFT_TITLE',
        status: 'open',
        markupIds: [mDraftId],
      },
    };
    res = await api(laneACookie, 'POST', `/api/projects/${projectId}/streams/${projectId}/ops`, { ops: [draftIssueOp] });
    assert.equal(res.status, 200, res.text);

    // 2. Issue i1 created at v1 with CANARY_V1_WORDING, checker-edited to v2 ("Clean V2 Wording"), then released to Lane B
    const m1Id = `m-rel-${suffix}`;
    const p1Id = `p-rel-${suffix}`;
    const i1Id = `iss-rel-${suffix}`;
    const i1BatchId = randomUUID();
    const i1DocOps: AnyOperation[] = [
      {
        schemaVersion: PROTOCOL_VERSION,
        opId: randomUUID(),
        streamId: documentId,
        batchId: i1BatchId,
        batchSize: 2,
        type: 'markup.create',
        entityId: m1Id,
        payload: {
          scopeId,
          type: 'cloud',
          content: {
            text: 'CANARY_V1_WORDING',
            subject: 'Drainage',
            style: { stroke: '#dc2626', fill: 'none', width: 2, opacity: 1 },
          },
        },
      },
      {
        schemaVersion: PROTOCOL_VERSION,
        opId: randomUUID(),
        streamId: documentId,
        batchId: i1BatchId,
        batchSize: 2,
        type: 'placement.create',
        entityId: p1Id,
        payload: {
          markupId: m1Id,
          revisionId,
          pageId,
          geometry: { points: [[100, 100], [200, 100], [200, 180], [100, 180]] },
          method: 'original',
          state: 'confirmed',
          confidence: 1,
        },
      },
    ];
    res = await api(laneACookie, 'POST', `/api/projects/${projectId}/streams/${documentId}/ops`, { ops: i1DocOps });
    assert.equal(res.status, 200, res.text);

    const i1IssueOp: AnyOperation = {
      schemaVersion: PROTOCOL_VERSION,
      opId: randomUUID(),
      streamId: projectId,
      type: 'issue.create',
      entityId: i1Id,
      payload: {
        scopeId,
        title: 'CANARY_V1_WORDING',
        status: 'open',
        markupIds: [m1Id],
      },
    };
    res = await api(laneACookie, 'POST', `/api/projects/${projectId}/streams/${projectId}/ops`, { ops: [i1IssueOp] });
    assert.equal(res.status, 200, res.text);

    // Checker edits both issue and markup to rev 2 ("Clean V2 Wording").
    res = await api(laneACookie, 'POST', `/api/projects/${projectId}/checking/edit`, {
      scopeId,
      itemKind: 'issue',
      itemId: i1Id,
      patch: { title: 'Clean V2 Wording' },
      note: 'Sanitised for external side',
    });
    assert.equal(res.status, 200, res.text);

    res = await api(laneACookie, 'POST', `/api/projects/${projectId}/checking/edit`, {
      scopeId,
      itemKind: 'markup',
      itemId: m1Id,
      patch: { text: 'Clean V2 Wording' },
    });
    assert.equal(res.status, 200, res.text);

    // Release i1 (and linked m1 + p1) at rev 2 to Lane B.
    const batch1Id = `batch-i1-${suffix}`;
    res = await api(laneACookie, 'POST', `/api/projects/${projectId}/releases`, {
      batchId: batch1Id,
      scopeId,
      gateId: gateAtoB,
      targetLaneIds: [laneBId],
      items: [{ kind: 'issue', id: i1Id }],
    });
    assert.ok(res.status === 200 || res.status === 202, res.text);
    const batch1 = await waitForBatch(laneACookie, projectId, batch1Id);
    assert.equal(batch1.status, 'completed');
    assert.equal(batch1.results[0]!.ok, true);

    // 3. Unreleased internal reply r_int (by Canary Internal Author) + released reply r_rel ("Public reply")
    const rIntId = `r-int-${suffix}`;
    const rRelId = `r-rel-${suffix}`;
    const rIntOp: AnyOperation = {
      schemaVersion: PROTOCOL_VERSION,
      opId: randomUUID(),
      streamId: projectId,
      type: 'response.create',
      entityId: rIntId,
      payload: {
        parent: { kind: 'issue', id: i1Id },
        inReplyTo: null,
        kind: 'reply',
        body: 'CANARY_INTERNAL_REPLY',
        answersRev: 2,
      },
    };
    res = await api(laneAInternalCookie, 'POST', `/api/projects/${projectId}/streams/${projectId}/ops`, {
      ops: [rIntOp],
    });
    assert.equal(res.status, 200, res.text);

    const rRelOp: AnyOperation = {
      schemaVersion: PROTOCOL_VERSION,
      opId: randomUUID(),
      streamId: projectId,
      type: 'response.create',
      entityId: rRelId,
      payload: {
        parent: { kind: 'issue', id: i1Id },
        inReplyTo: null,
        kind: 'reply',
        body: 'Public reply',
        answersRev: 2,
      },
    };
    res = await api(laneACookie, 'POST', `/api/projects/${projectId}/streams/${projectId}/ops`, {
      ops: [rRelOp],
    });
    assert.equal(res.status, 200, res.text);

    const batchReplyId = `batch-r-${suffix}`;
    res = await api(laneACookie, 'POST', `/api/projects/${projectId}/releases`, {
      batchId: batchReplyId,
      scopeId,
      gateId: gateAtoB,
      targetLaneIds: [laneBId],
      items: [{ kind: 'response', id: rRelId }],
    });
    assert.ok(res.status === 200 || res.status === 202, res.text);
    const batchReply = await waitForBatch(laneACookie, projectId, batchReplyId);
    assert.equal(batchReply.status, 'completed');
    assert.equal(batchReply.results[0]!.ok, true);

    // 4. Unreleased internal status transition in Lane A to "actioned" with CANARY_INTERNAL_STATUS_NOTE
    const statusOp: AnyOperation = {
      schemaVersion: PROTOCOL_VERSION,
      opId: randomUUID(),
      streamId: projectId,
      type: 'status.transition',
      entityId: `se-int-${suffix}`,
      payload: {
        issueId: i1Id,
        from: 'open',
        to: 'actioned',
        note: 'CANARY_INTERNAL_STATUS_NOTE',
      },
    };
    res = await api(laneACookie, 'POST', `/api/projects/${projectId}/streams/${projectId}/ops`, {
      ops: [statusOp],
    });
    assert.equal(res.status, 200, res.text);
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

  it('canary scan: Lane A preview & register & snapshot for audience Lane B have ZERO leaks', async () => {
    const canaries = [
      'CANARY_DRAFT_TITLE',
      'CANARY_V1_WORDING',
      'CANARY_INTERNAL_REPLY',
      'Canary Internal Author',
      'CANARY_INTERNAL_STATUS_NOTE',
      'Actioned',
      'actioned',
    ];

    // 1. Export preview
    const previewRes = await api(laneACookie, 'POST', `/api/projects/${projectId}/exports/preview`, {
      audienceLaneId: laneBId,
    });
    assert.equal(previewRes.status, 200, previewRes.text);
    assert.equal(previewRes.headers.get('cache-control'), 'no-store');
    const preview = previewRes.json as unknown as AudienceExportPreview;
    assert.deepEqual(preview.audienceLane, { id: laneBId, name: 'Designer' });
    assert.equal(preview.included.issues, 1);
    assert.equal(preview.included.markups, 1);
    assert.equal(preview.included.replies, 1);
    assert.equal(preview.included.statusEvents, 0);
    assert.ok(preview.excluded.issues >= 1, `expected excluded.issues >= 1, got ${preview.excluded.issues}`);
    assert.ok(preview.excluded.markups >= 1, `expected excluded.markups >= 1, got ${preview.excluded.markups}`);
    assert.ok(preview.excluded.replies >= 1, `expected excluded.replies >= 1, got ${preview.excluded.replies}`);
    assert.ok(preview.excluded.statusEvents >= 1, `expected excluded.statusEvents >= 1, got ${preview.excluded.statusEvents}`);
    assert.equal(preview.sampleIssues.length, 1);
    assert.equal(preview.sampleIssues[0]!.title, 'Clean V2 Wording');
    assert.equal(preview.sampleIssues[0]!.statusId, 'open');

    for (const canary of canaries) {
      assert.equal(previewRes.text.includes(canary), false, `preview leaked canary: ${canary}`);
    }

    // 2. Audience-limited register
    const regRes = await api(
      laneACookie,
      'GET',
      `/api/projects/${projectId}/register?audienceLaneId=${encodeURIComponent(laneBId)}`,
    );
    assert.equal(regRes.status, 200, regRes.text);
    assert.equal(regRes.headers.get('cache-control'), 'no-store');
    const reg = regRes.json as unknown as ProjectRegisterData;
    assert.equal(reg.entries.length, 1);
    const entry = reg.entries[0]!;
    assert.equal(entry.text, 'Clean V2 Wording');
    assert.equal(entry.statusId, 'open');
    assert.equal(entry.sharedStatus, null);
    assert.equal(entry.statusDivergesFromShared, false);
    assert.equal(entry.pendingStatusEventId, null);
    assert.equal(entry.replies.length, 1);
    assert.equal(entry.replies[0]!.text, 'Public reply');
    assert.equal(entry.statusHistory.length, 0);

    // Strip the static project `statuses` catalog before scanning for "Actioned"/"actioned",
    // since the project's status definitions themselves include the status id/name.
    const entriesJson = JSON.stringify(reg.entries);
    for (const canary of canaries) {
      assert.equal(entriesJson.includes(canary), false, `register entries leaked canary: ${canary}`);
    }
    // Also verify all non-catalog canaries are absent from the entire serialized JSON response.
    for (const canary of canaries.filter((c) => c !== 'Actioned' && c !== 'actioned')) {
      assert.equal(regRes.text.includes(canary), false, `full register JSON leaked canary: ${canary}`);
    }

    // 3. Audience-limited revision snapshot (for annotated PDF export)
    const snapRes = await api(
      laneACookie,
      'GET',
      `/api/projects/${projectId}/documents/${documentId}/revisions/${revisionId}/snapshot?audienceLaneId=${encodeURIComponent(laneBId)}`,
    );
    assert.equal(snapRes.status, 200, snapRes.text);
    const snapStateJson = JSON.stringify({ state: snapRes.json.state, members: snapRes.json.members });
    for (const canary of canaries) {
      assert.equal(snapStateJson.includes(canary), false, `snapshot leaked canary: ${canary}`);
    }
    assert.ok(snapStateJson.includes('Clean V2 Wording'));
    assert.ok(snapStateJson.includes('Public reply'));
  });

  it('never more than its creator may see: Lane B requesting audience Lane A sees ZERO of Lane A unreleased items', async () => {
    const canaries = [
      'CANARY_DRAFT_TITLE',
      'CANARY_V1_WORDING',
      'CANARY_INTERNAL_REPLY',
      'Canary Internal Author',
      'CANARY_INTERNAL_STATUS_NOTE',
      'Actioned',
      'actioned',
    ];

    const previewRes = await api(laneBCookie, 'POST', `/api/projects/${projectId}/exports/preview`, {
      audienceLaneId: laneAId,
    });
    assert.equal(previewRes.status, 200, previewRes.text);
    const preview = previewRes.json as unknown as AudienceExportPreview;
    assert.equal(preview.included.issues, 1);
    assert.equal(preview.excluded.issues, 0);
    assert.equal(preview.excluded.replies, 0);
    assert.equal(preview.excluded.statusEvents, 0);
    for (const canary of canaries) {
      assert.equal(previewRes.text.includes(canary), false, `Lane B preview leaked canary: ${canary}`);
    }

    const regRes = await api(
      laneBCookie,
      'GET',
      `/api/projects/${projectId}/register?audienceLaneId=${encodeURIComponent(laneAId)}`,
    );
    assert.equal(regRes.status, 200, regRes.text);
    const reg = regRes.json as unknown as ProjectRegisterData;
    assert.equal(reg.entries.length, 1);
    const entriesJson = JSON.stringify(reg.entries);
    for (const canary of canaries) {
      assert.equal(entriesJson.includes(canary), false, `Lane B register leaked canary: ${canary}`);
    }
  });

  it('leaves a firm’s internal work out of an export for its own side when the side keeps firms apart', async () => {
    const secret = 'CANARY_ONE_FIRM_ONLY';
    const markupId = `m-firm-${suffix}`;
    const placementId = `p-firm-${suffix}`;
    const issueId = `iss-firm-${suffix}`;
    const batchId = randomUUID();
    const docOps: AnyOperation[] = [
      {
        schemaVersion: PROTOCOL_VERSION,
        opId: randomUUID(),
        streamId: documentId,
        batchId,
        batchSize: 2,
        type: 'markup.create',
        entityId: markupId,
        payload: { scopeId, type: 'cloud', content: { comment: secret, style: { stroke: '#dc2626', fill: 'none', width: 2, opacity: 1 } } },
      },
      {
        schemaVersion: PROTOCOL_VERSION,
        opId: randomUUID(),
        streamId: documentId,
        batchId,
        batchSize: 2,
        type: 'placement.create',
        entityId: placementId,
        payload: { markupId, revisionId, pageId, geometry: { points: [[300, 300], [360, 340]] }, method: 'original', state: 'confirmed', confidence: 1 },
      },
    ];
    const created = await api(laneACookie, 'POST', `/api/projects/${projectId}/streams/${documentId}/ops`, { ops: docOps });
    assert.equal(created.status, 200, created.text);
    const issueOp: AnyOperation = {
      schemaVersion: PROTOCOL_VERSION,
      opId: randomUUID(),
      streamId: projectId,
      type: 'issue.create',
      entityId: issueId,
      payload: { scopeId, title: secret, status: 'open', markupIds: [markupId] },
    };
    const raised = await api(laneACookie, 'POST', `/api/projects/${projectId}/streams/${projectId}/ops`, { ops: [issueOp] });
    assert.equal(raised.status, 200, raised.text);
    // Name the author's firm as the owner on the access rows: operations sent this way record none.
    const owned = await handle.pool.query(
      `UPDATE item_access SET owner_party_id = $1 WHERE item_id = ANY($2::text[]) AND lane_id = $3 AND kind = 'internal'`,
      [`party-a-${suffix}`, [markupId, placementId, issueId], laneAId],
    );
    assert.equal(owned.rowCount, 3);

    // A second firm on the same side.
    const partyC = `party-c-${suffix}`;
    const other = await createLocalUser(handle.db, { email: 'lane-a-second-firm@example.test', name: 'Riley Surveyor', password: 'Password123!@#' });
    await handle.pool.query(`INSERT INTO parties (id, project_id, name, contract_role) VALUES ($1, $2, 'Second Firm Surveys', 'client')`, [partyC, projectId]);
    await handle.pool.query(`INSERT INTO project_members (project_id, user_id, party_id, role, state) VALUES ($1, $2, $3, 'reviewer', 'active')`, [projectId, other.id, partyC]);
    await handle.pool.query(`INSERT INTO lane_members (lane_id, subject_kind, subject_id) VALUES ($1, 'party', $2)`, [laneAId, partyC]);
    const otherCookie = `${sessionCookieName}=${(await createSession(handle.db, other.id, 3_600_000)).token}`;

    const register = `/api/projects/${projectId}/register`;
    const forOwnSide = async () => {
      const preview = await api(laneACookie, 'POST', `/api/projects/${projectId}/exports/preview`, { audienceLaneId: laneAId });
      const reg = await api(laneACookie, 'GET', `${register}?audienceLaneId=${laneAId}`);
      const snapshot = await api(laneACookie, 'GET', `/api/projects/${projectId}/documents/${documentId}/revisions/${revisionId}/snapshot?audienceLaneId=${laneAId}`);
      for (const res of [preview, reg, snapshot]) assert.equal(res.status, 200, res.text);
      return { preview: preview.json as unknown as AudienceExportPreview, register: reg.text, snapshot: snapshot.text };
    };

    // While the side's firms see each other's work, it is the side's to export.
    const open = await forOwnSide();
    assert.ok(open.register.includes(secret));
    assert.ok(open.snapshot.includes(secret));

    await handle.pool.query(`UPDATE lanes SET party_visibility_mode = 'separated' WHERE id = $1`, [laneAId]);
    try {
      const theirs = await api(otherCookie, 'GET', register);
      assert.equal(theirs.status, 200, theirs.text);
      assert.equal(theirs.text.includes(secret), false, 'the other firm cannot see it');
      assert.ok((await api(laneACookie, 'GET', register)).text.includes(secret), 'its own firm still can');

      const apart = await forOwnSide();
      assert.equal(apart.register.includes(secret), false, 'but it is not part of an export for the whole side');
      assert.equal(apart.snapshot.includes(secret), false);
      assert.equal(JSON.stringify(apart.preview.sampleIssues).includes(secret), false);
      assert.ok(apart.preview.excluded.issues > open.preview.excluded.issues, 'and the preview counts it as left out');
      // What was released is still the side's.
      assert.ok(apart.register.includes('Clean V2 Wording'));
    } finally {
      await handle.pool.query(`UPDATE lanes SET party_visibility_mode = 'open' WHERE id = $1`, [laneAId]);
    }
  });

  it('rejects cross-project IDOR foreign audienceLaneId, non-members, and unauthenticated callers', async () => {
    // Foreign lane id -> 404
    const foreignReg = await api(
      laneACookie,
      'GET',
      `/api/projects/${projectId}/register?audienceLaneId=${encodeURIComponent(foreignLaneId)}`,
    );
    assert.equal(foreignReg.status, 404);

    const foreignPreview = await api(laneACookie, 'POST', `/api/projects/${projectId}/exports/preview`, {
      audienceLaneId: foreignLaneId,
    });
    assert.equal(foreignPreview.status, 404);

    const foreignSnap = await api(
      laneACookie,
      'GET',
      `/api/projects/${projectId}/documents/${documentId}/revisions/${revisionId}/snapshot?audienceLaneId=${encodeURIComponent(foreignLaneId)}`,
    );
    assert.equal(foreignSnap.status, 404);

    // Non-member -> 404
    const outsiderReg = await api(
      outsiderCookie,
      'GET',
      `/api/projects/${projectId}/register?audienceLaneId=${encodeURIComponent(laneBId)}`,
    );
    assert.equal(outsiderReg.status, 404);

    const outsiderPreview = await api(outsiderCookie, 'POST', `/api/projects/${projectId}/exports/preview`, {
      audienceLaneId: laneBId,
    });
    assert.equal(outsiderPreview.status, 404);

    // Repeated ?audienceLaneId= query params -> 400
    const repeatedReg = await api(
      laneACookie,
      'GET',
      `/api/projects/${projectId}/register?audienceLaneId=${encodeURIComponent(laneAId)}&audienceLaneId=${encodeURIComponent(laneBId)}`,
    );
    assert.equal(repeatedReg.status, 400);

    const repeatedSnap = await api(
      laneACookie,
      'GET',
      `/api/projects/${projectId}/documents/${documentId}/revisions/${revisionId}/snapshot?audienceLaneId=${encodeURIComponent(laneAId)}&audienceLaneId=${encodeURIComponent(laneBId)}`,
    );
    assert.equal(repeatedSnap.status, 400);

    // Unauthenticated -> 401
    const unauthPreview = await api(null, 'POST', `/api/projects/${projectId}/exports/preview`, {
      audienceLaneId: laneBId,
    });
    assert.equal(unauthPreview.status, 401);
  });

  it('an audience export shows the revision checked only from a closing change released to that audience', async () => {
    // Runs last: it adds an issue that the counts above do not expect.
    const checkedRevisionId = `rev-checked-${suffix}`;
    await handle.pool.query(
      `INSERT INTO revisions (id, document_id, label, file_sha256, file_size, page_count, processing_status)
       VALUES ($1, $2, 'QX7', $3, 1024, 1, 'ready')`,
      [checkedRevisionId, documentId, 'd'.repeat(64)],
    );
    const markupId = `m-checked-${suffix}`;
    const issueId = `iss-checked-${suffix}`;
    const batchId = randomUUID();
    const docOps: AnyOperation[] = [
      {
        schemaVersion: PROTOCOL_VERSION,
        opId: randomUUID(),
        streamId: documentId,
        batchId,
        batchSize: 2,
        type: 'markup.create',
        entityId: markupId,
        payload: { scopeId, type: 'cloud', content: { text: 'Pit lid level', style: { stroke: '#dc2626', fill: 'none', width: 2, opacity: 1 } } },
      },
      {
        schemaVersion: PROTOCOL_VERSION,
        opId: randomUUID(),
        streamId: documentId,
        batchId,
        batchSize: 2,
        type: 'placement.create',
        entityId: `p-checked-${suffix}`,
        payload: {
          markupId,
          revisionId,
          pageId,
          geometry: { points: [[300, 300], [360, 340]] },
          method: 'original',
          state: 'confirmed',
          confidence: 1,
        },
      },
    ];
    let res = await api(laneACookie, 'POST', `/api/projects/${projectId}/streams/${documentId}/ops`, { ops: docOps });
    assert.equal(res.status, 200, res.text);
    const issueOp: AnyOperation = {
      schemaVersion: PROTOCOL_VERSION,
      opId: randomUUID(),
      streamId: projectId,
      type: 'issue.create',
      entityId: issueId,
      payload: { scopeId, title: 'Pit lid level', status: 'open', markupIds: [markupId] },
    };
    res = await api(laneACookie, 'POST', `/api/projects/${projectId}/streams/${projectId}/ops`, { ops: [issueOp] });
    assert.equal(res.status, 200, res.text);

    // Released to lane B while open; lane A then closes it, having checked revision QX7, and keeps that to itself.
    const releaseId = `batch-checked-${suffix}`;
    res = await api(laneACookie, 'POST', `/api/projects/${projectId}/releases`, {
      batchId: releaseId,
      scopeId,
      gateId: gateAtoB,
      targetLaneIds: [laneBId],
      items: [{ kind: 'issue', id: issueId }],
    });
    assert.ok(res.status === 200 || res.status === 202, res.text);
    const released = await waitForBatch(laneACookie, projectId, releaseId);
    assert.equal(released.status, 'completed');
    const closeOp: AnyOperation = {
      schemaVersion: PROTOCOL_VERSION,
      opId: randomUUID(),
      streamId: projectId,
      type: 'status.transition',
      entityId: `se-checked-${suffix}`,
      payload: { issueId, from: 'open', to: 'closed', revisionSeenId: checkedRevisionId },
    };
    res = await api(laneACookie, 'POST', `/api/projects/${projectId}/streams/${projectId}/ops`, { ops: [closeOp] });
    assert.equal(res.status, 200, res.text);

    // Lane A's own register shows the revision checked.
    res = await api(laneACookie, 'GET', `/api/projects/${projectId}/register`);
    assert.equal(res.status, 200, res.text);
    const own = (res.json as unknown as ProjectRegisterData).entries.find((e) => e.issueId === issueId)!;
    assert.equal(own.statusId, 'closed');
    assert.equal(own.revisionCheckedId, checkedRevisionId);
    assert.equal(own.revisionCheckedLabel, 'QX7');

    // Lane A's export for lane B: still open there, and nothing says which revision lane A checked.
    res = await api(laneACookie, 'GET', `/api/projects/${projectId}/register?audienceLaneId=${encodeURIComponent(laneBId)}`);
    assert.equal(res.status, 200, res.text);
    const forB = (res.json as unknown as ProjectRegisterData).entries;
    const entry = forB.find((e) => e.issueId === issueId)!;
    assert.equal(entry.statusId, 'open');
    assert.equal(entry.closedByName, null);
    assert.equal(entry.revisionCheckedId, null);
    assert.equal(entry.revisionCheckedLabel, null);
    assert.equal(entry.revisionRaisedOnLabel, 'A');
    const entriesJson = JSON.stringify(forB);
    assert.equal(entriesJson.includes(checkedRevisionId), false);
    assert.equal(entriesJson.includes('QX7'), false);
  });

  it('keeps revision raised on in the receiving lane after the original placement is deleted, only if that placement was released to it', async () => {
    const laterRevisionId = `rev-later-${suffix}`;
    const laterPageId = `page-later-${suffix}`;
    await handle.pool.query(
      `INSERT INTO revisions (id, document_id, label, file_sha256, file_size, page_count, processing_status)
       VALUES ($1, $2, 'B', $3, 1024, 1, 'ready')`,
      [laterRevisionId, documentId, 'd'.repeat(64)],
    );
    await handle.pool.query(
      `INSERT INTO pages (id, revision_id, sheet_id, position, width, height) VALUES ($1, $2, NULL, 0, 612, 792)`,
      [laterPageId, laterRevisionId],
    );

    const submit = async (streamId: string, ops: AnyOperation[]) => {
      const res = await api(laneACookie, 'POST', `/api/projects/${projectId}/streams/${streamId}/ops`, { ops });
      assert.equal(res.status, 200, res.text);
      const results = res.json.results as { ok: boolean }[];
      assert.ok(results.every((r) => r.ok), res.text);
    };
    const op = (streamId: string, type: AnyOperation['type'], entityId: string, payload: unknown): AnyOperation =>
      ({ schemaVersion: PROTOCOL_VERSION, opId: randomUUID(), streamId, type, entityId, payload }) as AnyOperation;
    const placement = (markupId: string, revId: string, pgId: string, method: Placement['method']) => ({
      markupId,
      revisionId: revId,
      pageId: pgId,
      geometry: { points: [[10, 10], [50, 50]] },
      method,
      state: 'confirmed',
      confidence: 1,
    });
    // Lane A raises a comment on revision A and carries it to revision B.
    const raiseAndCarry = async (name: string) => {
      const ids = {
        markup: `m-${name}-${suffix}`,
        original: `p-${name}-a-${suffix}`,
        carried: `p-${name}-b-${suffix}`,
        issue: `iss-${name}-${suffix}`,
      };
      const batchId = randomUUID();
      await submit(documentId, [
        {
          ...op(documentId, 'markup.create', ids.markup, {
            scopeId,
            type: 'cloud',
            content: { comment: `Kerb ramp ${name}`, style: { stroke: '#dc2626', fill: 'none', width: 2, opacity: 1 } },
          }),
          batchId,
          batchSize: 2,
        },
        { ...op(documentId, 'placement.create', ids.original, placement(ids.markup, revisionId, pageId, 'original')), batchId, batchSize: 2 },
      ]);
      await submit(projectId, [
        op(projectId, 'issue.create', ids.issue, { scopeId, title: `Kerb ramp ${name}`, status: 'open', markupIds: [ids.markup] }),
      ]);
      await submit(documentId, [op(documentId, 'placement.create', ids.carried, placement(ids.markup, laterRevisionId, laterPageId, 'aligned'))]);
      return ids;
    };
    const release = async (issueId: string) => {
      const batchId = `batch-${issueId}`;
      const res = await api(laneACookie, 'POST', `/api/projects/${projectId}/releases`, {
        batchId,
        scopeId,
        gateId: gateAtoB,
        targetLaneIds: [laneBId],
        items: [{ kind: 'issue', id: issueId }],
      });
      assert.ok(res.status === 200 || res.status === 202, res.text);
      const batch = await waitForBatch(laneACookie, projectId, batchId);
      assert.equal(batch.results[0]!.ok, true);
    };
    const releasedPlacements = async (ids: { original: string; carried: string }) => {
      const { rows } = await handle.pool.query(
        `SELECT item_id FROM releases WHERE item_kind = 'placement' AND to_lane_id = $1 AND item_id IN ($2, $3) ORDER BY item_id`,
        [laneBId, ids.original, ids.carried],
      );
      return rows.map((r: { item_id: string }) => r.item_id);
    };
    const remove = (placementId: string) => submit(documentId, [op(documentId, 'placement.delete', placementId, {})]);

    // `shown`: both placements are released to lane B, then the original is deleted.
    const shown = await raiseAndCarry('shown');
    await release(shown.issue);
    assert.deepEqual(await releasedPlacements(shown), [shown.original, shown.carried]);
    await remove(shown.original);
    // `unshown`: the original is deleted first, so lane B is never sent any version of it.
    const unshown = await raiseAndCarry('unshown');
    await remove(unshown.original);
    await release(unshown.issue);
    assert.deepEqual(await releasedPlacements(unshown), [unshown.carried]);

    const raisedOn = async (cookie: string, query = '') => {
      const res = await api(cookie, 'GET', `/api/projects/${projectId}/register${query}`);
      assert.equal(res.status, 200, res.text);
      const { entries } = res.json as unknown as ProjectRegisterData;
      return [shown, unshown].map((ids) => {
        const entry = entries.find((e) => e.issueId === ids.issue)!;
        return [entry.revisionLabel, entry.revisionRaisedOnLabel];
      });
    };
    const forLaneB = `?audienceLaneId=${encodeURIComponent(laneBId)}`;
    // [revision shown on, revision raised on] for `shown`, then `unshown`.
    // Lane A may see its own deleted placements, so both were raised on A.
    assert.deepEqual(await raisedOn(laneACookie), [['B', 'A'], ['B', 'A']], "lane A's own register");
    // Lane B was never sent the original of `unshown`, so for it that comment starts on B.
    assert.deepEqual(await raisedOn(laneACookie, forLaneB), [['B', 'A'], ['B', 'B']], "lane A's export for lane B");
    assert.deepEqual(await raisedOn(laneBCookie), [['B', 'A'], ['B', 'B']], "lane B's own register");
    assert.deepEqual(await raisedOn(laneBCookie, forLaneB), [['B', 'A'], ['B', 'B']], "lane B's export for itself");
  });
});
