import assert from 'node:assert/strict';
import test from 'node:test';
import type { Issue, LaneStatus, MarkupRecord, Placement, Response as OpsResponse, StatusDef, StatusEvent } from '@nb/ops';
import { buildProjectRegister } from './register.ts';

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
