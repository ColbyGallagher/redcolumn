import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import test, { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import {
  PROTOCOL_VERSION,
  type Issue,
  type LaneStatus,
  type MarkupRecord,
  type Operation,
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
import { makeTempDir } from '../../../scripts/lib/safe-node.mjs';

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
  // Reopened: the earlier close's revision is not shown.
  assert.equal(first.revisionRaisedOnLabel, 'A');
  assert.equal(first.revisionCheckedId, null);
  assert.equal(first.revisionCheckedLabel, null);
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
  // Raised on rev A (its original placement), though now shown on rev B; closed having checked rev B.
  assert.equal(second.revisionRaisedOnId, 'rev-2a');
  assert.equal(second.revisionRaisedOnLabel, 'A');
  assert.equal(second.revisionCheckedId, 'rev-2b');
  assert.equal(second.revisionCheckedLabel, 'B');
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

test('buildProjectRegister leaves revision checked blank when the close named none or one the reader cannot see', () => {
  const base = { rev: 1, scopeId: 'scope-1', owner: actor('u-alex'), createdAt: 1000, modifiedAt: 1000, deleted: false, versions: {}, createdBy: 'u-alex', clientTime: null };
  const markups = ['m-a', 'm-b', 'm-c'].map((id) => ({
    documentId: 'doc-1',
    record: { ...base, id, type: 'cloud', content: { comment: `Comment ${id}` } } as MarkupRecord,
  }));
  const placement = (id: string, markupId: string, revisionId: string, pageId: string, method: Placement['method']): Placement => ({
    ...base,
    id,
    markupId,
    revisionId,
    pageId,
    geometry: { points: [[0, 0], [5, 5]] },
    method,
    state: 'confirmed',
    confidence: 1,
  });
  const issue = (id: string, number: number, markupId: string): Issue => ({
    ...base,
    id,
    originatingReviewId: 'scope-1',
    number,
    title: '',
    raisedBy: actor('u-alex'),
    markupIds: [markupId],
    checked: false,
  });
  const close = (id: string, issueId: string, revisionSeenId: string | null): StatusEvent => ({
    id,
    rev: 1,
    issueId,
    laneId: 'lane-1',
    from: 'open',
    to: 'closed',
    note: null,
    revisionSeenId,
    actor: actor('u-sam'),
    at: 2000,
    clientTime: null,
  });

  const register = buildProjectRegister({
    project: { id: 'proj-1', name: 'Wattle Lane Library', number: null, description: null },
    laneId: 'lane-1',
    statuses: STATUSES,
    documents: [{ id: 'doc-1', number: 'WL-A-101', title: 'Ground floor plan', discipline: null }],
    revisions: [
      { id: 'rev-1', documentId: 'doc-1', label: '1', order: 0 },
      { id: 'rev-2', documentId: 'doc-1', label: '2', order: 1 },
      { id: 'rev-3', documentId: 'doc-1', label: '3', order: 2 },
    ],
    pages: [
      { id: 'pg-1', revisionId: 'rev-1', position: 0, sheetNumber: 'A101' },
      { id: 'pg-2', revisionId: 'rev-2', position: 0, sheetNumber: 'A101' },
      { id: 'pg-3', revisionId: 'rev-3', position: 0, sheetNumber: 'A101' },
    ],
    names: new Map([['u-sam', 'Sam Lead']]),
    markups,
    placements: [
      placement('p-a', 'm-a', 'rev-1', 'pg-1', 'original'),
      // m-b has no original placement in view: raised on its oldest, rev 2, not its newest, rev 3.
      placement('p-b3', 'm-b', 'rev-3', 'pg-3', 'manual'),
      placement('p-b2', 'm-b', 'rev-2', 'pg-2', 'aligned'),
      placement('p-c', 'm-c', 'rev-2', 'pg-2', 'original'),
    ],
    issues: [issue('i-a', 1, 'm-a'), issue('i-b', 2, 'm-b'), issue('i-c', 3, 'm-c')],
    issueLinks: [
      { issueId: 'i-a', markupId: 'm-a' },
      { issueId: 'i-b', markupId: 'm-b' },
      { issueId: 'i-c', markupId: 'm-c' },
    ],
    laneStatuses: new Map<string, LaneStatus>([
      ['i-a', { status: 'closed', eventId: 'e-a' }],
      ['i-b', { status: 'closed', eventId: 'e-b' }],
      ['i-c', { status: 'closed', eventId: 'e-c' }],
    ]),
    statusEvents: [close('e-a', 'i-a', null), close('e-b', 'i-b', 'rev-hidden'), close('e-c', 'i-c', 'rev-3')],
    responses: [],
    generatedAt: '2026-12-10T00:00:00.000Z',
  });

  assert.deepEqual(
    register.entries.map((e) => [e.issueNumber, e.revisionLabel, e.revisionRaisedOnLabel, e.closedByName, e.revisionCheckedLabel]),
    [
      // A close that records no revision (imported or legacy data): closed, but nothing is guessed.
      [1, '1', '1', 'Sam Lead', null],
      // Names a revision not among those the reader can see: shown blank, never by id.
      [2, '3', '2', 'Sam Lead', null],
      [3, '2', '2', 'Sam Lead', '3'],
    ],
  );
  assert.equal(register.entries[1]!.revisionCheckedId, null);
});

test('buildProjectRegister takes revision checked from the latest close, and none once reopened', () => {
  const base = { rev: 1, scopeId: 'scope-1', owner: actor('u-alex'), createdAt: 1000, modifiedAt: 1000, deleted: false, versions: {}, createdBy: 'u-alex', clientTime: null };
  const markups = ['m-a', 'm-b'].map((id) => ({
    documentId: 'doc-1',
    record: { ...base, id, type: 'cloud', content: { comment: `Comment ${id}` } } as MarkupRecord,
  }));
  const placements: Placement[] = markups.map(({ record }) => ({
    ...base,
    id: `p-${record.id}`,
    markupId: record.id,
    revisionId: 'rev-1',
    pageId: 'pg-1',
    geometry: { points: [[0, 0], [5, 5]] },
    method: 'original',
    state: 'confirmed',
    confidence: 1,
  }));
  const issue = (id: string, number: number, markupId: string): Issue => ({
    ...base,
    id,
    originatingReviewId: 'scope-1',
    number,
    title: '',
    raisedBy: actor('u-alex'),
    markupIds: [markupId],
    checked: false,
  });
  const event = (id: string, issueId: string, from: string, to: string, at: number, revisionSeenId: string | null, userId: string): StatusEvent => ({
    id,
    rev: 1,
    issueId,
    laneId: 'lane-1',
    from,
    to,
    note: null,
    revisionSeenId,
    actor: actor(userId),
    at,
    clientTime: null,
  });

  const register = buildProjectRegister({
    project: { id: 'proj-1', name: 'Wattle Lane Library', number: null, description: null },
    laneId: 'lane-1',
    statuses: STATUSES,
    documents: [{ id: 'doc-1', number: 'WL-A-101', title: 'Ground floor plan', discipline: null }],
    revisions: [
      { id: 'rev-1', documentId: 'doc-1', label: 'A', order: 0 },
      { id: 'rev-2', documentId: 'doc-1', label: 'B', order: 1 },
    ],
    pages: [{ id: 'pg-1', revisionId: 'rev-1', position: 0, sheetNumber: 'A101' }],
    names: new Map([
      ['u-sam', 'Sam Lead'],
      ['u-kim', 'Kim Checker'],
    ]),
    markups,
    placements,
    issues: [issue('i-a', 1, 'm-a'), issue('i-b', 2, 'm-b')],
    issueLinks: [
      { issueId: 'i-a', markupId: 'm-a' },
      { issueId: 'i-b', markupId: 'm-b' },
    ],
    laneStatuses: new Map<string, LaneStatus>([
      ['i-a', { status: 'closed', eventId: 'a3' }],
      ['i-b', { status: 'open', eventId: 'b2' }],
    ]),
    statusEvents: [
      // i-a: Sam closes having checked A, Kim reopens, then Kim closes having checked B.
      event('a1', 'i-a', 'open', 'closed', 2000, 'rev-1', 'u-sam'),
      event('a2', 'i-a', 'closed', 'open', 3000, null, 'u-kim'),
      event('a3', 'i-a', 'open', 'closed', 4000, 'rev-2', 'u-kim'),
      // i-b: Sam closes having checked B, then Kim reopens it and it stays open.
      event('b1', 'i-b', 'open', 'closed', 2000, 'rev-2', 'u-sam'),
      event('b2', 'i-b', 'closed', 'open', 3000, null, 'u-kim'),
    ],
    responses: [],
    generatedAt: '2026-12-10T00:00:00.000Z',
  });

  assert.deepEqual(
    register.entries.map((e) => [e.issueNumber, e.statusId, e.closedByName, e.closedAt, e.revisionCheckedId, e.revisionCheckedLabel]),
    [
      [1, 'closed', 'Kim Checker', 4000, 'rev-2', 'B'],
      [2, 'open', null, null, null, null],
    ],
  );
});

test('buildProjectRegister keeps revision raised on when the original placement is deleted, without listing that placement', () => {
  const base = { rev: 1, scopeId: 'scope-1', owner: actor('u-alex'), createdAt: 1000, modifiedAt: 1000, deleted: false, versions: {}, createdBy: 'u-alex', clientTime: null };
  const markup = { documentId: 'doc-1', record: { ...base, id: 'm-1', type: 'cloud', content: { comment: 'Stair nosing missing' } } as MarkupRecord };
  const placement = (id: string, revisionId: string, pageId: string, method: Placement['method'], deleted: boolean): Placement => ({
    ...base,
    rev: deleted ? 2 : 1,
    deleted,
    id,
    markupId: 'm-1',
    revisionId,
    pageId,
    geometry: { points: [[0, 0], [5, 5]] },
    method,
    state: 'confirmed',
    confidence: 1,
  });
  const build = (raisedOnPlacements?: Placement[]) =>
    buildProjectRegister({
      project: { id: 'proj-1', name: 'Wattle Lane Library', number: null, description: null },
      laneId: 'lane-1',
      statuses: STATUSES,
      documents: [{ id: 'doc-1', number: 'WL-A-101', title: 'Ground floor plan', discipline: null }],
      revisions: [
        { id: 'rev-a', documentId: 'doc-1', label: 'A', order: 0 },
        { id: 'rev-b', documentId: 'doc-1', label: 'B', order: 1 },
        { id: 'rev-c', documentId: 'doc-1', label: 'C', order: 2 },
      ],
      pages: [
        { id: 'pg-a', revisionId: 'rev-a', position: 0, sheetNumber: 'A101' },
        { id: 'pg-b', revisionId: 'rev-b', position: 0, sheetNumber: 'A101' },
        { id: 'pg-c', revisionId: 'rev-c', position: 0, sheetNumber: 'A101' },
      ],
      names: new Map(),
      markups: [markup],
      // Only the live placement, carried to B.
      placements: [placement('p-b', 'rev-b', 'pg-b', 'aligned', false)],
      ...(raisedOnPlacements ? { raisedOnPlacements } : {}),
      issues: [],
      issueLinks: [],
      laneStatuses: new Map(),
      statusEvents: [],
      responses: [],
      generatedAt: '2026-12-10T00:00:00.000Z',
    });

  // Raised on A, whose placement was deleted; a deleted placement on C is newer but never shown.
  const kept = build([placement('p-a', 'rev-a', 'pg-a', 'original', true), placement('p-c', 'rev-c', 'pg-c', 'manual', true)]).entries[0]!;
  assert.deepEqual([kept.revisionLabel, kept.revisionRaisedOnId, kept.revisionRaisedOnLabel], ['B', 'rev-a', 'A']);
  // Without the deleted placements, B is all there is to go on.
  const without = build().entries[0]!;
  assert.deepEqual([without.revisionLabel, without.revisionRaisedOnLabel], ['B', 'B']);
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
    blobDir = makeTempDir('rc-register-blobs-');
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

    const docBatchOps: Operation[] = [
      {
        schemaVersion: PROTOCOL_VERSION,
        opId: randomUUID(),
        batchId: 'b-vis-doc',
        batchSize: 2,
        streamId: fixture.documentId,
        type: 'markup.create',
        entityId: visibleMarkupId,
        payload: {
          scopeId: fixture.scopeId,
          type: 'cloud',
          content: { subject: 'Drainage', comment: 'Check pit cover level', style: { stroke: '#dc2626', fill: null, width: 2, opacity: 1 } },
        },
      },
      {
        schemaVersion: PROTOCOL_VERSION,
        opId: randomUUID(),
        batchId: 'b-vis-doc',
        batchSize: 2,
        streamId: fixture.documentId,
        type: 'placement.create',
        entityId: visiblePlacementId,
        payload: {
          markupId: visibleMarkupId,
          revisionId: fixture.revisionId,
          pageId: fixture.pageIds[0]!,
          geometry: { points: [[10, 10], [80, 60]] },
          method: 'original',
          state: 'confirmed',
          confidence: 1,
        },
      },
    ];
    const docBatch = await server.pipeline.submitBatch(docBatchOps, adaActor);
    assert.equal(docBatch.ok, true);

    const issueCreateOp: Operation = {
      schemaVersion: PROTOCOL_VERSION,
      opId: randomUUID(),
      streamId: fixture.projectId,
      type: 'issue.create',
      entityId: visibleIssueId,
      payload: {
        scopeId: fixture.scopeId,
        markupIds: [visibleMarkupId],
        status: 'open',
        title: '',
      },
    };
    const issueCreate = await server.pipeline.submitOperation(issueCreateOp, adaActor);
    assert.equal(issueCreate.ok, true);

    const replyCreateOp: Operation = {
      schemaVersion: PROTOCOL_VERSION,
      opId: randomUUID(),
      streamId: fixture.projectId,
      type: 'response.create',
      entityId: visibleReplyId,
      payload: {
        parent: { kind: 'issue', id: visibleIssueId },
        inReplyTo: null,
        kind: 'reply',
        body: 'Updated on Rev 1',
        answersRev: 1,
      },
    };
    const replyCreate = await server.pipeline.submitOperation(replyCreateOp, benActor);
    assert.equal(replyCreate.ok, true);

    const closeOpReq: Operation = {
      schemaVersion: PROTOCOL_VERSION,
      opId: randomUUID(),
      streamId: fixture.projectId,
      type: 'status.transition',
      entityId: closeEventId,
      payload: {
        issueId: visibleIssueId,
        from: 'open',
        to: 'closed',
        note: 'Verified',
        revisionSeenId: fixture.revisionId,
      },
    };
    const closeOp = await server.pipeline.submitOperation(closeOpReq, adaActor);
    assert.equal(closeOp.ok, true);

    // Create a second markup and restrict its item_access to a separate lane that Ben is NOT in.
    const hiddenMarkupId = randomUUID();
    const hiddenPlacementId = randomUUID();
    const hiddenBatchOps: Operation[] = [
      {
        schemaVersion: PROTOCOL_VERSION,
        opId: randomUUID(),
        batchId: 'b-hid-doc',
        batchSize: 2,
        streamId: fixture.documentId,
        type: 'markup.create',
        entityId: hiddenMarkupId,
        payload: {
          scopeId: fixture.scopeId,
          type: 'cloud',
          content: { subject: 'Private', comment: 'Hidden other-lane note', style: { stroke: '#dc2626', fill: null, width: 2, opacity: 1 } },
        },
      },
      {
        schemaVersion: PROTOCOL_VERSION,
        opId: randomUUID(),
        batchId: 'b-hid-doc',
        batchSize: 2,
        streamId: fixture.documentId,
        type: 'placement.create',
        entityId: hiddenPlacementId,
        payload: {
          markupId: hiddenMarkupId,
          revisionId: fixture.revisionId,
          pageId: fixture.pageIds[0]!,
          geometry: { points: [[100, 100], [160, 140]] },
          method: 'original',
          state: 'confirmed',
          confidence: 1,
        },
      },
    ];
    const hiddenBatch = await server.pipeline.submitBatch(hiddenBatchOps, adaActor);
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

  it('keeps revision raised on when the original placement of a comment carried to a newer revision is deleted', async () => {
    const ada = await person('Ada Admin');
    const ben = await person('Ben Reviewer');
    const fixture = await createDocumentFixture(dbHandle.db, ada.user, [{ userId: ben.user.id, role: 'reviewer' }]);
    const benActor = actor(ben.user.id);
    const revisionB = randomUUID();
    const pageB = randomUUID();
    await dbHandle.db
      .insertInto('revisions')
      .values({
        id: revisionB,
        document_id: fixture.documentId,
        label: '2',
        file_sha256: 'b'.repeat(64),
        file_size: 1,
        page_count: 1,
        processing_status: 'ready',
        processing_error: null,
        issued_by: ada.user.id,
        issued_at: new Date(),
      })
      .execute();
    await dbHandle.db
      .insertInto('pages')
      .values({ id: pageB, revision_id: revisionB, sheet_id: null, position: 0, width: 842, height: 595, rotation: 0 as const })
      .execute();

    const envelope = (type: Operation['type'], entityId: string, payload: unknown, batch?: string): Operation =>
      ({
        schemaVersion: PROTOCOL_VERSION,
        opId: randomUUID(),
        ...(batch ? { batchId: batch, batchSize: 2 } : {}),
        streamId: fixture.documentId,
        type,
        entityId,
        payload,
      }) as Operation;
    const markupId = randomUUID();
    const originalId = randomUUID();
    const carriedId = randomUUID();
    const batch = randomUUID();
    const raised = await server.pipeline.submitBatch(
      [
        envelope('markup.create', markupId, {
          scopeId: fixture.scopeId,
          type: 'cloud',
          content: { comment: 'Handrail height', style: { stroke: '#dc2626', fill: null, width: 2, opacity: 1 } },
        }, batch),
        envelope('placement.create', originalId, {
          markupId,
          revisionId: fixture.revisionId,
          pageId: fixture.pageIds[0]!,
          geometry: { points: [[10, 10], [50, 50]] },
          method: 'original',
          state: 'confirmed',
          confidence: 1,
        }, batch),
      ],
      benActor,
    );
    assert.equal(raised.ok, true);
    const carried = await server.pipeline.submitOperation(
      envelope('placement.create', carriedId, {
        markupId,
        revisionId: revisionB,
        pageId: pageB,
        geometry: { points: [[10, 10], [50, 50]] },
        method: 'aligned',
        state: 'confirmed',
        confidence: 1,
      }),
      benActor,
    );
    assert.equal(carried.ok, true);
    const deleted = await server.pipeline.submitOperation(envelope('placement.delete', originalId, {}), benActor);
    assert.equal(deleted.ok, true);
    const rows = await dbHandle.db.selectFrom('placements').select(['id', 'deleted']).where('markup_id', '=', markupId).execute();
    assert.deepEqual(new Map(rows.map((r) => [r.id, r.deleted])), new Map([[originalId, true], [carriedId, false]]));

    const regRes = await api(ben, `/api/projects/${fixture.projectId}/register`);
    assert.equal(regRes.status, 200);
    const entry = ((await regRes.json()) as ProjectRegisterData).entries.find((e) => e.markupId === markupId)!;
    // Shown on revision 2, where it now is; raised on revision 1, though that placement is deleted.
    assert.deepEqual(
      [entry.revisionId, entry.revisionLabel, entry.revisionRaisedOnId, entry.revisionRaisedOnLabel],
      [revisionB, '2', fixture.revisionId, '1'],
    );
  });

  it('records the revision checked when closing, and refuses one from another document or project alike', async () => {
    const ada = await person('Ada Admin');
    const ben = await person('Ben Reviewer');
    const cy = await person('Cy Outsider');
    const fixture = await createDocumentFixture(dbHandle.db, ada.user, [{ userId: ben.user.id, role: 'reviewer' }]);
    // Another firm's project that neither Ada nor Ben is a member of.
    const foreign = await createDocumentFixture(dbHandle.db, cy.user);
    const benActor = actor(ben.user.id);
    // Ada is on the closing list (the project's admin); Ben, a reviewer, raises the issues.
    const adaActor = actor(ada.user.id);

    const addRevision = async (documentId: string, label: string, status: 'ready' | 'pending') => {
      const id = randomUUID();
      await dbHandle.db
        .insertInto('revisions')
        .values({
          id,
          document_id: documentId,
          label,
          file_sha256: 'c'.repeat(64),
          file_size: 1,
          page_count: 1,
          processing_status: status,
          processing_error: null,
          issued_by: ada.user.id,
          issued_at: new Date(),
        })
        .execute();
      return id;
    };
    // Created after revision 1, so the register orders it newer.
    const revision2 = await addRevision(fixture.documentId, '2', 'ready');
    const pendingRevision = await addRevision(fixture.documentId, '3', 'pending');
    const otherDocumentId = randomUUID();
    await dbHandle.db
      .insertInto('documents')
      .values({ id: otherDocumentId, project_id: fixture.projectId, number: 'S-900', title: 'Stair details', discipline: null })
      .execute();
    const otherDocumentRevision = await addRevision(otherDocumentId, '1', 'ready');

    const envelope = (streamId: string, type: Operation['type'], entityId: string, payload: unknown, batch?: string): Operation =>
      ({
        schemaVersion: PROTOCOL_VERSION,
        opId: randomUUID(),
        ...(batch ? { batchId: batch, batchSize: 2 } : {}),
        streamId,
        type,
        entityId,
        payload,
      }) as Operation;

    const raiseIssue = async (x: number) => {
      const markupId = randomUUID();
      const issueId = randomUUID();
      const batch = randomUUID();
      const placed = await server.pipeline.submitBatch(
        [
          envelope(fixture.documentId, 'markup.create', markupId, {
            scopeId: fixture.scopeId,
            type: 'cloud',
            content: { comment: `Bearing at grid ${x}`, style: { stroke: '#dc2626', fill: null, width: 2, opacity: 1 } },
          }, batch),
          envelope(fixture.documentId, 'placement.create', randomUUID(), {
            markupId,
            revisionId: fixture.revisionId,
            pageId: fixture.pageIds[0]!,
            geometry: { points: [[x, 10], [x + 40, 50]] },
            method: 'original',
            state: 'confirmed',
            confidence: 1,
          }, batch),
        ],
        benActor,
      );
      assert.equal(placed.ok, true);
      const raised = await server.pipeline.submitOperation(
        envelope(fixture.projectId, 'issue.create', issueId, { scopeId: fixture.scopeId, markupIds: [markupId], status: 'open', title: '' }),
        benActor,
      );
      assert.equal(raised.ok, true);
      return { markupId, issueId };
    };
    const close = (issueId: string, revisionSeenId: string) =>
      server.pipeline.submitOperation(
        envelope(fixture.projectId, 'status.transition', randomUUID(), {
          issueId,
          from: 'open',
          to: 'closed',
          revisionSeenId,
        }),
        adaActor,
        undefined,
        { clientWrite: true },
      );

    const checkedOnNewer = await raiseIssue(10);

    // A revision of another project, of another document, still processing, or none at all: one answer.
    const refusals = [];
    for (const revisionSeenId of [foreign.revisionId, otherDocumentRevision, pendingRevision, randomUUID()]) {
      const ack = await close(checkedOnNewer.issueId, revisionSeenId);
      assert.equal(ack.ok, false);
      refusals.push(ack.ok ? null : ack.rejection);
    }
    assert.deepEqual(refusals, Array(4).fill({ code: 'invalid', message: 'Unknown revision or page' }));
    const refusedRows = await dbHandle.db.selectFrom('status_events').select('id').where('issue_id', '=', checkedOnNewer.issueId).execute();
    assert.equal(refusedRows.length, 0);

    // Checked on revision 2 of the same document: recorded as it was sent.
    const closed = await close(checkedOnNewer.issueId, revision2);
    assert.equal(closed.ok, true);

    const rows = await dbHandle.db
      .selectFrom('status_events')
      .select(['issue_id', 'to_status', 'revision_seen_id'])
      .where('issue_id', '=', checkedOnNewer.issueId)
      .execute();
    assert.deepEqual(
      rows.map((r) => [r.issue_id, r.to_status, r.revision_seen_id]),
      [[checkedOnNewer.issueId, 'closed', revision2]],
    );

    const regRes = await api(ada, `/api/projects/${fixture.projectId}/register`);
    assert.equal(regRes.status, 200);
    const register = (await regRes.json()) as ProjectRegisterData;
    const byIssue = new Map(register.entries.map((e) => [e.issueId, e]));
    const newer = byIssue.get(checkedOnNewer.issueId)!;
    assert.deepEqual(
      [newer.revisionLabel, newer.revisionRaisedOnLabel, newer.revisionCheckedId, newer.revisionCheckedLabel, newer.closedByName],
      ['1', '1', revision2, '2', 'Ada Admin'],
    );
  });
});
