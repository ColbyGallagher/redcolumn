import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import {
  PROTOCOL_VERSION,
  type Issue,
  type LaneStatus,
  type MarkupRecord,
  type Placement,
  type Response as OpsResponse,
  type StatusDef,
  type StatusEvent,
} from '@nb/ops';
import { buildServer, type ServerInstance } from './app.ts';
import { createLocalUser, type UserProfile } from './auth.ts';
import { loadConfig, type ServerConfig } from './config.ts';
import { createDb, type DbHandle } from './db.ts';
import { runMigrations } from './migrate.ts';
import { buildProjectRegister, type ProjectRegisterData } from './register.ts';
import { ensureReaderRole } from './syncFeed.ts';
import { createDocumentFixture } from './testSupport.ts';

const DATABASE_URL = process.env.DATABASE_URL?.trim();
if (!DATABASE_URL && process.env.REQUIRE_POSTGRES_TESTS === '1') {
  throw new Error('REQUIRE_POSTGRES_TESTS=1 is set but DATABASE_URL is not configured');
}

const STATUSES: StatusDef[] = [
  { id: 'open', name: 'Open', category: 'open' },
  { id: 'answered', name: 'Answered', category: 'open' },
  { id: 'closed', name: 'Closed', category: 'closed' },
  { id: 'void', name: 'Void', category: 'void' },
];

const actor = (userId: string) => ({ userId, partyId: null, groupId: null });

test('buildProjectRegister aggregates across documents, picks newest revision placement, threads replies, and computes close-out', () => {
  const names = new Map<string, string>([
    ['u-alex', 'Alex Reviewer'],
    ['u-priya', 'Priya Designer'],
    ['u-sam', 'Sam Lead'],
  ]);

  const markups: { documentId: string; record: MarkupRecord }[] = [
    {
      documentId: 'doc-2',
      record: {
        id: 'm-1',
        rev: 1,
        scopeId: 'scope-1',
        type: 'cloud',
        owner: actor('u-alex'),
        content: { subject: 'Drainage', comment: 'Pit lid clashes with kerb line', style: { stroke: '#dc2626', fill: 'none', width: 2, opacity: 1 } },
        createdAt: 1_700_000_000_000,
        modifiedAt: 1_700_000_010_000,
        deleted: false,
        versions: {},
        createdBy: 'u-alex',
        clientTime: null,
      },
    },
    {
      documentId: 'doc-1',
      record: {
        id: 'm-2',
        rev: 1,
        scopeId: 'scope-1',
        type: 'callout',
        owner: actor('u-alex'),
        content: { subject: 'Levels', text: 'Verify invert level at MH-04', style: { stroke: '#2563eb', fill: 'none', width: 1, opacity: 1 } },
        createdAt: 1_700_000_020_000,
        modifiedAt: 1_700_000_020_000,
        deleted: false,
        versions: {},
        createdBy: 'u-alex',
        clientTime: null,
      },
    },
    {
      documentId: 'doc-1',
      record: {
        id: 'm-3',
        rev: 1,
        scopeId: 'scope-1',
        type: 'rect',
        owner: actor('u-unknown'),
        content: { subject: 'Note', comment: 'Unnumbered markup without issue', style: { stroke: '#2563eb', fill: 'none', width: 1, opacity: 1 } },
        createdAt: 1_700_000_030_000,
        modifiedAt: 1_700_000_030_000,
        deleted: false,
        versions: {},
        createdBy: 'u-unknown',
        clientTime: null,
      },
    },
    {
      documentId: 'doc-1',
      record: {
        id: 'm-deleted',
        rev: 1,
        scopeId: 'scope-1',
        type: 'cloud',
        owner: actor('u-alex'),
        content: { comment: 'Deleted markup', style: { stroke: '#dc2626', fill: 'none', width: 1, opacity: 1 } },
        createdAt: 1_700_000_040_000,
        modifiedAt: 1_700_000_040_000,
        deleted: true,
        versions: {},
        createdBy: 'u-alex',
        clientTime: null,
      },
    },
  ];

  const placements: Placement[] = [
    // m-1 placed on rev A and later on rev B -> rev B should win.
    {
      id: 'p-1a',
      rev: 1,
      markupId: 'm-1',
      revisionId: 'rev-2a',
      pageId: 'pg-2a-1',
      geometry: { points: [[10, 10], [50, 50]] },
      method: 'original',
      state: 'confirmed',
      confidence: 1,
      modifiedAt: 1_700_000_000_000,
      deleted: false,
      versions: {},
      createdBy: 'u-alex',
      createdAt: 1_700_000_000_000,
      clientTime: null,
    },
    {
      id: 'p-1b',
      rev: 1,
      markupId: 'm-1',
      revisionId: 'rev-2b',
      pageId: 'pg-2b-2',
      geometry: { points: [[10, 10], [50, 50]] },
      method: 'aligned',
      state: 'confirmed',
      confidence: 1,
      modifiedAt: 1_700_000_050_000,
      deleted: false,
      versions: {},
      createdBy: 'u-alex',
      createdAt: 1_700_000_050_000,
      clientTime: null,
    },
    {
      id: 'p-2',
      rev: 1,
      markupId: 'm-2',
      revisionId: 'rev-1a',
      pageId: 'pg-1a-1',
      geometry: { points: [[10, 10], [50, 30]] },
      method: 'original',
      state: 'confirmed',
      confidence: 1,
      modifiedAt: 1_700_000_020_000,
      deleted: false,
      versions: {},
      createdBy: 'u-alex',
      createdAt: 1_700_000_020_000,
      clientTime: null,
    },
    {
      id: 'p-3',
      rev: 1,
      markupId: 'm-3',
      revisionId: 'rev-1a',
      pageId: 'pg-1a-1',
      geometry: { points: [[60, 60], [90, 90]] },
      method: 'original',
      state: 'confirmed',
      confidence: 1,
      modifiedAt: 1_700_000_030_000,
      deleted: false,
      versions: {},
      createdBy: 'u-unknown',
      createdAt: 1_700_000_030_000,
      clientTime: null,
    },
    {
      id: 'p-deleted',
      rev: 1,
      markupId: 'm-deleted',
      revisionId: 'rev-1a',
      pageId: 'pg-1a-1',
      geometry: { points: [[0, 0], [10, 10]] },
      method: 'original',
      state: 'confirmed',
      confidence: 1,
      modifiedAt: 1_700_000_040_000,
      deleted: false,
      versions: {},
      createdBy: 'u-alex',
      createdAt: 1_700_000_040_000,
      clientTime: null,
    },
  ];

  const issues: Issue[] = [
    {
      id: 'iss-1',
      rev: 1,
      scopeId: 'scope-1',
      originatingReviewId: 'scope-1',
      number: 2,
      title: '',
      owner: actor('u-alex'),
      raisedBy: actor('u-alex'),
      markupIds: ['m-1'],
      checked: true,
      createdAt: 1_700_000_001_000,
      modifiedAt: 1_700_000_100_000,
      deleted: false,
      versions: {},
      createdBy: 'u-alex',
      clientTime: null,
    },
    {
      id: 'iss-2',
      rev: 1,
      scopeId: 'scope-1',
      originatingReviewId: 'scope-1',
      number: 1,
      title: '',
      owner: actor('u-alex'),
      raisedBy: actor('u-alex'),
      markupIds: ['m-2'],
      checked: false,
      createdAt: 1_700_000_021_000,
      modifiedAt: 1_700_000_021_000,
      deleted: false,
      versions: {},
      createdBy: 'u-alex',
      clientTime: null,
    },
  ];

  const laneStatuses = new Map<string, LaneStatus>([
    ['iss-1', { status: 'closed', eventId: 'ev-close' }],
    ['iss-2', { status: 'open', eventId: 'ev-reopen' }],
  ]);

  const statusEvents: StatusEvent[] = [
    {
      id: 'ev-ans',
      rev: 1,
      issueId: 'iss-1',
      laneId: 'lane-1',
      from: 'open',
      to: 'answered',
      note: null,
      revisionSeenId: null,
      actor: actor('u-priya'),
      at: 1_700_000_060_000,
      clientTime: null,
    },
    {
      id: 'ev-close',
      rev: 1,
      issueId: 'iss-1',
      laneId: 'lane-1',
      from: 'answered',
      to: 'closed',
      note: 'Confirmed on Rev B',
      revisionSeenId: 'rev-2b',
      actor: actor('u-sam'),
      at: 1_700_000_090_000,
      clientTime: null,
    },
    // iss-2 was closed then reopened -> must NOT report closedBy/closedAt.
    {
      id: 'ev-close-2',
      rev: 1,
      issueId: 'iss-2',
      laneId: 'lane-1',
      from: 'open',
      to: 'closed',
      note: null,
      revisionSeenId: null,
      actor: actor('u-sam'),
      at: 1_700_000_070_000,
      clientTime: null,
    },
    {
      id: 'ev-reopen',
      rev: 1,
      issueId: 'iss-2',
      laneId: 'lane-1',
      from: 'closed',
      to: 'open',
      note: 'Still wrong',
      revisionSeenId: null,
      actor: actor('u-alex'),
      at: 1_700_000_080_000,
      clientTime: null,
    },
  ];

  const responses: OpsResponse[] = [
    {
      id: 'r-1',
      rev: 1,
      parent: { kind: 'issue', id: 'iss-1' },
      inReplyTo: null,
      kind: 'reply',
      owner: actor('u-priya'),
      body: 'Pit relocated 300mm east',
      answersRev: 1,
      createdAt: 1_700_000_055_000,
      modifiedAt: 1_700_000_055_000,
      deleted: false,
      versions: {},
      createdBy: 'u-priya',
      clientTime: null,
    },
    {
      id: 'r-del',
      rev: 1,
      parent: { kind: 'issue', id: 'iss-1' },
      inReplyTo: 'r-1',
      kind: 'reply',
      owner: actor('u-alex'),
      body: 'Deleted middle reply',
      answersRev: 1,
      createdAt: 1_700_000_056_000,
      modifiedAt: 1_700_000_056_000,
      deleted: true,
      versions: {},
      createdBy: 'u-alex',
      clientTime: null,
    },
    {
      id: 'r-2',
      rev: 1,
      parent: { kind: 'issue', id: 'iss-1' },
      inReplyTo: 'r-del',
      kind: 'reply',
      owner: actor('u-sam'),
      body: 'Checked and accepted',
      answersRev: 1,
      createdAt: 1_700_000_085_000,
      modifiedAt: 1_700_000_085_000,
      deleted: false,
      versions: {},
      createdBy: 'u-sam',
      clientTime: null,
    },
  ];

  const register = buildProjectRegister({
    project: { id: 'proj-1', name: 'Kestrel Road Upgrade', number: 'KR-01', description: 'Stage 2' },
    laneId: 'lane-1',
    statuses: STATUSES,
    documents: [
      { id: 'doc-2', number: 'KR-C-201', title: 'Drainage Plan', discipline: 'Civil' },
      { id: 'doc-1', number: 'KR-C-101', title: 'General Arrangement', discipline: 'Civil' },
    ],
    revisions: [
      { id: 'rev-1a', documentId: 'doc-1', label: 'A', order: 0 },
      { id: 'rev-2a', documentId: 'doc-2', label: 'A', order: 1 },
      { id: 'rev-2b', documentId: 'doc-2', label: 'B', order: 2 },
    ],
    pages: [
      { id: 'pg-1a-1', revisionId: 'rev-1a', position: 0, sheetNumber: 'C101' },
      { id: 'pg-2a-1', revisionId: 'rev-2a', position: 0, sheetNumber: 'C201' },
      { id: 'pg-2b-1', revisionId: 'rev-2b', position: 0, sheetNumber: 'C201' },
      { id: 'pg-2b-2', revisionId: 'rev-2b', position: 1, sheetNumber: 'C202' },
    ],
    names,
    markups,
    placements,
    issues,
    issueLinks: [
      { issueId: 'iss-1', markupId: 'm-1' },
      { issueId: 'iss-2', markupId: 'm-2' },
    ],
    laneStatuses,
    statusEvents,
    responses,
    generatedAt: '2026-12-01T10:00:00.000Z',
  });

  // Documents sorted by number with latest revision metadata.
  assert.deepEqual(
    register.documents.map((d) => [d.number, d.latestRevisionLabel]),
    [
      ['KR-C-101', 'A'],
      ['KR-C-201', 'B'],
    ],
  );

  // Entries sorted: #1 (m-2), #2 (m-1), then unnumbered (m-3). Deleted markup excluded.
  assert.deepEqual(
    register.entries.map((e) => [e.markupId, e.issueNumber]),
    [
      ['m-2', 1],
      ['m-1', 2],
      ['m-3', null],
    ],
  );

  // Reopened issue has no close-out metadata.
  const first = register.entries[0]!;
  assert.equal(first.statusId, 'open');
  assert.equal(first.closedById, null);
  assert.equal(first.closedByName, null);
  assert.equal(first.closedAt, null);
  assert.equal(first.sheetNumber, 'C101');
  assert.equal(first.text, 'Verify invert level at MH-04');

  // Closed issue picks Rev B placement (page 1 / C202), collapses deleted reply parent, records closedBy/closedAt.
  const second = register.entries[1]!;
  assert.equal(second.revisionId, 'rev-2b');
  assert.equal(second.revisionLabel, 'B');
  assert.equal(second.pageIndex, 1);
  assert.equal(second.sheetNumber, 'C202');
  assert.equal(second.checked, true);
  assert.equal(second.statusId, 'closed');
  assert.equal(second.closedById, 'u-sam');
  assert.equal(second.closedByName, 'Sam Lead');
  assert.equal(second.closedAt, 1_700_000_090_000);
  assert.deepEqual(
    second.replies.map((r) => ({ id: r.id, authorName: r.authorName, parentId: r.parentId, text: r.text })),
    [
      { id: 'r-1', authorName: 'Priya Designer', parentId: null, text: 'Pit relocated 300mm east' },
      { id: 'r-2', authorName: 'Sam Lead', parentId: 'r-1', text: 'Checked and accepted' },
    ],
  );

  // Unnumbered markup resolves unknown user gracefully.
  const third = register.entries[2]!;
  assert.equal(third.issueId, null);
  assert.equal(third.statusId, 'none');
  assert.equal(third.authorName, 'Unknown user');
});

test('buildProjectRegister clears hidden/missing reply parentId, respects laneStatus.eventId, and leaves closedBy null without a close event', () => {
  const names = new Map<string, string>([
    ['u-alex', 'Alex Reviewer'],
    ['u-priya', 'Priya Designer'],
    ['u-sam', 'Sam Lead'],
  ]);

  const makeMarkup = (id: string): { documentId: string; record: MarkupRecord } => ({
    documentId: 'doc-1',
    record: {
      id,
      rev: 1,
      scopeId: 'scope-1',
      type: 'cloud',
      owner: actor('u-alex'),
      content: { comment: id, style: { stroke: '#dc2626', fill: 'none', width: 1, opacity: 1 } },
      createdAt: 1_700_000_000_000,
      modifiedAt: 1_700_000_000_000,
      deleted: false,
      versions: {},
      createdBy: 'u-alex',
      clientTime: null,
    },
  });

  const makePlacement = (id: string, markupId: string): Placement => ({
    id,
    rev: 1,
    markupId,
    revisionId: 'rev-1',
    pageId: 'pg-1',
    geometry: { points: [[10, 10], [20, 20]] },
    method: 'original',
    state: 'confirmed',
    confidence: 1,
    createdAt: 1_700_000_000_000,
    modifiedAt: 1_700_000_000_000,
    deleted: false,
    versions: {},
    createdBy: 'u-alex',
    clientTime: null,
  });

  const makeIssue = (id: string, number: number, markupId: string): Issue => ({
    id,
    rev: 1,
    scopeId: 'scope-1',
    originatingReviewId: 'scope-1',
    number,
    title: '',
    owner: actor('u-alex'),
    raisedBy: actor('u-alex'),
    markupIds: [markupId],
    checked: false,
    createdAt: 1_700_000_001_000,
    modifiedAt: 1_700_000_001_000,
    deleted: false,
    versions: {},
    createdBy: 'u-alex',
    clientTime: null,
  });

  const register = buildProjectRegister({
    project: { id: 'proj-1', name: 'Kestrel Road', number: null, description: null },
    laneId: 'lane-1',
    statuses: STATUSES,
    documents: [{ id: 'doc-1', number: 'KR-1', title: 'Plan', discipline: null }],
    revisions: [{ id: 'rev-1', documentId: 'doc-1', label: 'A', order: 0 }],
    pages: [{ id: 'pg-1', revisionId: 'rev-1', position: 0, sheetNumber: 'S1' }],
    names,
    markups: [makeMarkup('m-tie'), makeMarkup('m-no-event')],
    placements: [makePlacement('p-1', 'm-tie'), makePlacement('p-2', 'm-no-event')],
    issues: [makeIssue('iss-tie', 1, 'm-tie'), makeIssue('iss-no-event', 2, 'm-no-event')],
    issueLinks: [
      { issueId: 'iss-tie', markupId: 'm-tie' },
      { issueId: 'iss-no-event', markupId: 'm-no-event' },
    ],
    // iss-tie points to ev-a even though ev-z shares the exact same timestamp and sorts after ev-a.
    // iss-no-event is closed with no status event at all.
    laneStatuses: new Map<string, LaneStatus>([
      ['iss-tie', { status: 'closed', eventId: 'ev-a' }],
      ['iss-no-event', { status: 'closed', eventId: null }],
    ]),
    statusEvents: [
      {
        id: 'ev-a',
        rev: 1,
        issueId: 'iss-tie',
        laneId: 'lane-1',
        from: 'open',
        to: 'closed',
        note: null,
        revisionSeenId: null,
        actor: actor('u-priya'),
        at: 1_700_000_050_000,
        clientTime: null,
      },
      {
        id: 'ev-z',
        rev: 1,
        issueId: 'iss-tie',
        laneId: 'lane-1',
        from: 'open',
        to: 'closed',
        note: null,
        revisionSeenId: null,
        actor: actor('u-sam'),
        at: 1_700_000_050_000,
        clientTime: null,
      },
    ],
    responses: [
      // Reply whose parent was filtered out by RLS (not present in `responses`) must get parentId: null.
      {
        id: 'r-visible',
        rev: 1,
        parent: { kind: 'issue', id: 'iss-tie' },
        inReplyTo: 'hidden-parent-uuid',
        kind: 'reply',
        owner: actor('u-priya'),
        body: 'Visible reply under hidden ancestor',
        answersRev: 1,
        createdAt: 1_700_000_060_000,
        modifiedAt: 1_700_000_060_000,
        deleted: false,
        versions: {},
        createdBy: 'u-priya',
        clientTime: null,
      },
    ],
    generatedAt: '2026-12-01T10:00:00.000Z',
  });

  const tied = register.entries[0]!;
  assert.equal(tied.markupId, 'm-tie');
  assert.equal(tied.closedById, 'u-priya');
  assert.equal(tied.closedByName, 'Priya Designer');
  assert.equal(tied.closedAt, 1_700_000_050_000);
  assert.equal(tied.replies.length, 1);
  assert.equal(tied.replies[0]!.parentId, null);

  const noEvent = register.entries[1]!;
  assert.equal(noEvent.markupId, 'm-no-event');
  assert.equal(noEvent.statusId, 'closed');
  assert.equal(noEvent.closedById, null);
  assert.equal(noEvent.closedByName, null);
  assert.equal(noEvent.closedAt, null);
});

const PASSWORD = 'fictional-pass-246810';

interface Person {
  user: UserProfile;
  cookie: string;
}

describe('project register & snapshot routes (Postgres 17)', { skip: !DATABASE_URL ? 'DATABASE_URL is not set' : false }, () => {
  let dbHandle: DbHandle;
  let blobDir: string;
  let config: ServerConfig;
  let server: ServerInstance;
  let baseUrl: string;

  before(async () => {
    dbHandle = createDb(DATABASE_URL!);
    await runMigrations(dbHandle.pool);
    await ensureReaderRole(dbHandle.pool);
    blobDir = await mkdtemp(join(tmpdir(), 'rc-register-blobs-'));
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

  async function api(who: Person, path: string): Promise<Response> {
    return fetch(`${baseUrl}${path}`, { headers: { cookie: who.cookie, origin: baseUrl } });
  }

  it('enforces membership, readiness, and RLS across /register and /snapshot', async () => {
    const ada = await person('Ada Admin');
    const ben = await person('Ben Reviewer');
    const outsider = await person('Cy Outsider');

    const fixture = await createDocumentFixture(dbHandle.db, ada.user, [{ userId: ben.user.id, role: 'reviewer' }]);
    const adaActor = actor(ada.user.id);
    const benActor = actor(ben.user.id);

    // Non-members receive 404 on both endpoints.
    assert.equal((await api(outsider, `/api/projects/${fixture.projectId}/register`)).status, 404);
    assert.equal(
      (await api(outsider, `/api/projects/${fixture.projectId}/documents/${fixture.documentId}/revisions/${fixture.revisionId}/snapshot`)).status,
      404,
    );

    // An unready revision returns 409 on /snapshot.
    const pendingRevId = randomUUID();
    await dbHandle.db
      .insertInto('revisions')
      .values({
        id: pendingRevId,
        document_id: fixture.documentId,
        label: '2',
        file_sha256: 'b'.repeat(64),
        file_size: 1,
        page_count: 1,
        processing_status: 'pending',
        processing_error: null,
        issued_by: ada.user.id,
        issued_at: new Date(),
      })
      .execute();
    assert.equal(
      (await api(ada, `/api/projects/${fixture.projectId}/documents/${fixture.documentId}/revisions/${pendingRevId}/snapshot`)).status,
      409,
    );

    // Create a visible markup + placement + issue + reply + close status event.
    const visibleMarkupId = randomUUID();
    const visiblePlacementId = randomUUID();
    const visibleIssueId = randomUUID();
    const visibleReplyId = randomUUID();
    const closeEventId = randomUUID();

    const docBatch = await server.pipeline.submitBatch(
      [
        {
          v: PROTOCOL_VERSION,
          opId: randomUUID(),
          batchId: 'b-vis-doc',
          batchIndex: 0,
          batchSize: 2,
          streamId: fixture.documentId,
          type: 'markup.create',
          entityId: visibleMarkupId,
          base: {},
          payload: {
            scopeId: fixture.scopeId,
            type: 'cloud',
            content: { subject: 'Drainage', comment: 'Check pit cover level', style: { stroke: '#dc2626', fill: null, width: 2, opacity: 1 } },
          },
          clientTime: null,
        },
        {
          v: PROTOCOL_VERSION,
          opId: randomUUID(),
          batchId: 'b-vis-doc',
          batchIndex: 1,
          batchSize: 2,
          streamId: fixture.documentId,
          type: 'placement.create',
          entityId: visiblePlacementId,
          base: {},
          payload: {
            markupId: visibleMarkupId,
            revisionId: fixture.revisionId,
            pageId: fixture.pageIds[0]!,
            geometry: { points: [[10, 10], [80, 60]] },
            method: 'original',
            state: 'confirmed',
            confidence: 1,
          },
          clientTime: null,
        },
      ],
      adaActor,
    );
    assert.equal(docBatch.ok, true);

    const issueCreate = await server.pipeline.submitOperation(
      {
        v: PROTOCOL_VERSION,
        opId: randomUUID(),
        streamId: fixture.projectId,
        type: 'issue.create',
        entityId: visibleIssueId,
        base: {},
        payload: {
          scopeId: fixture.scopeId,
          markupIds: [visibleMarkupId],
          status: 'open',
          title: '',
        },
        clientTime: null,
      },
      adaActor,
    );
    assert.equal(issueCreate.ok, true);

    const replyCreate = await server.pipeline.submitOperation(
      {
        v: PROTOCOL_VERSION,
        opId: randomUUID(),
        streamId: fixture.projectId,
        type: 'response.create',
        entityId: visibleReplyId,
        base: {},
        payload: {
          parent: { kind: 'issue', id: visibleIssueId },
          inReplyTo: null,
          kind: 'reply',
          body: 'Updated on Rev 1',
          answersRev: 1,
        },
        clientTime: null,
      },
      benActor,
    );
    assert.equal(replyCreate.ok, true);

    const closeOp = await server.pipeline.submitOperation(
      {
        v: PROTOCOL_VERSION,
        opId: randomUUID(),
        streamId: fixture.projectId,
        type: 'status.transition',
        entityId: closeEventId,
        base: {},
        payload: {
          issueId: visibleIssueId,
          from: 'open',
          to: 'closed',
          note: 'Verified',
          revisionSeenId: fixture.revisionId,
        },
        clientTime: null,
      },
      adaActor,
    );
    assert.equal(closeOp.ok, true);

    // Create a second markup and restrict its item_access to a separate lane that Ben is NOT in.
    const hiddenMarkupId = randomUUID();
    const hiddenPlacementId = randomUUID();
    const hiddenBatch = await server.pipeline.submitBatch(
      [
        {
          v: PROTOCOL_VERSION,
          opId: randomUUID(),
          batchId: 'b-hid-doc',
          batchIndex: 0,
          batchSize: 2,
          streamId: fixture.documentId,
          type: 'markup.create',
          entityId: hiddenMarkupId,
          base: {},
          payload: {
            scopeId: fixture.scopeId,
            type: 'cloud',
            content: { subject: 'Private', comment: 'Hidden other-lane note', style: { stroke: '#dc2626', fill: null, width: 2, opacity: 1 } },
          },
          clientTime: null,
        },
        {
          v: PROTOCOL_VERSION,
          opId: randomUUID(),
          batchId: 'b-hid-doc',
          batchIndex: 1,
          batchSize: 2,
          streamId: fixture.documentId,
          type: 'placement.create',
          entityId: hiddenPlacementId,
          base: {},
          payload: {
            markupId: hiddenMarkupId,
            revisionId: fixture.revisionId,
            pageId: fixture.pageIds[0]!,
            geometry: { points: [[100, 100], [160, 140]] },
            method: 'original',
            state: 'confirmed',
            confidence: 1,
          },
          clientTime: null,
        },
      ],
      adaActor,
    );
    assert.equal(hiddenBatch.ok, true);

    const walledLaneId = randomUUID();
    await dbHandle.db
      .insertInto('lanes')
      .values({
        id: walledLaneId,
        project_id: fixture.projectId,
        scope_id: fixture.scopeId,
        name: 'Checkers',
        position: 1,
        default_draft_visibility: 'lane',
        party_visibility_mode: 'open',
        lead_party_id: null,
      })
      .execute();
    await dbHandle.db
      .updateTable('item_access')
      .set({ lane_id: walledLaneId })
      .where('item_id', 'in', [hiddenMarkupId, hiddenPlacementId])
      .execute();

    // Ben reads /register: sees the visible markup/issue/reply/closedBy, never the hidden other-lane markup.
    const regRes = await api(ben, `/api/projects/${fixture.projectId}/register`);
    assert.equal(regRes.status, 200);
    const register = (await regRes.json()) as ProjectRegisterData;
    assert.equal(register.entries.length, 1);
    const entry = register.entries[0]!;
    assert.equal(entry.markupId, visibleMarkupId);
    assert.equal(entry.issueId, visibleIssueId);
    assert.equal(entry.statusId, 'closed');
    assert.equal(entry.closedById, ada.user.id);
    assert.equal(entry.closedByName, 'Ada Admin');
    assert.ok(typeof entry.closedAt === 'number');
    assert.equal(entry.replies.length, 1);
    assert.equal(entry.replies[0]!.text, 'Updated on Rev 1');
    assert.equal(entry.replies[0]!.authorName, 'Ben Reviewer');

    // Ben reads /snapshot: sees the visible markup, never the hidden other-lane markup.
    const snapRes = await api(
      ben,
      `/api/projects/${fixture.projectId}/documents/${fixture.documentId}/revisions/${fixture.revisionId}/snapshot`,
    );
    assert.equal(snapRes.status, 200);
    const snapshot = (await snapRes.json()) as { state: { markups: Record<string, unknown> } };
    assert.ok(visibleMarkupId in snapshot.state.markups);
    assert.equal(hiddenMarkupId in snapshot.state.markups, false);
  });
});
