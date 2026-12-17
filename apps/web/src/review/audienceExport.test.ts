import assert from 'node:assert/strict';
import test from 'node:test';
import type { Markup, MarkupStatusDef, Reply, StatusChange } from '@nb/markup';
import type { OpsState } from '@nb/ops';
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFString } from 'pdf-lib';
import {
  exportServerRevisionAnnotatedPdf,
  projectMarkupsForPdfExport,
  scrubOpsStateForPdfExport,
} from './annotatedPdfExport.ts';
import {
  exportFormatLabel,
  formatExcludedSummary,
  formatIncludedSummary,
  formatUnconfirmedNotice,
  hasWithheldItems,
  sampleIssueLabel,
  shouldPromptForAudience,
} from './audienceExport.ts';
import type { RevisionSnapshotInfo } from './registerApi.ts';

const STATUS_DEFS: MarkupStatusDef[] = [
  { id: 'none', name: 'None', color: '#9aa1a9' },
  { id: 'open', name: 'Open', color: '#d97706' },
  { id: 'closed', name: 'Closed', color: '#16a34a' },
];

async function blankPdfBytes(): Promise<ArrayBuffer> {
  const doc = await PDFDocument.create();
  doc.addPage([612, 792]);
  const bytes = await doc.save();
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

test('D22 canary: scrubOpsStateForPdfExport and exportServerRevisionAnnotatedPdf strip raw in-markup replies and statusHistory', async () => {
  const basePdf = await blankPdfBytes();

  // Poisoned markupRecord.content carrying raw/unreleased replies, statusHistory, and hidden author names.
  const poisonedState: OpsState = {
    markups: {
      'm-1': {
        id: 'm-1',
        rev: 2,
        scopeId: 'scope-1',
        type: 'cloud',
        owner: { userId: 'u-alex', partyId: null, groupId: null },
        content: {
          subject: 'Drainage',
          comment: 'Clean V2 Wording',
          style: { stroke: '#dc2626', fill: 'none', width: 2, opacity: 1 },
          replies: [
            {
              id: 'r-raw',
              author: 'Canary Hidden Author',
              text: 'CANARY_RAW_REPLY',
              createdAt: 1_700_000_005_000,
            },
          ],
          statusHistory: [
            {
              state: 'CANARY_HIDDEN_STATE',
              model: 'Review',
              author: 'Canary Hidden Actor',
              at: 1_700_000_006_000,
            },
          ],
          status: 'actioned',
        } as unknown as OpsState['markups'][string]['content'],
        createdAt: 1_700_000_000_000,
        modifiedAt: 1_700_000_002_000,
        deleted: false,
        versions: {},
        createdBy: 'u-alex',
        clientTime: null,
      },
    },
    placements: {
      'p-1': {
        id: 'p-1',
        rev: 1,
        markupId: 'm-1',
        revisionId: 'rev-1',
        pageId: 'pg-1',
        geometry: {
          points: [
            [80, 80],
            [180, 80],
            [180, 140],
            [80, 140],
          ],
        },
        method: 'original',
        state: 'confirmed',
        confidence: 1,
        createdAt: 1_700_000_000_000,
        modifiedAt: 1_700_000_000_000,
        deleted: false,
        versions: {},
        createdBy: 'u-alex',
        clientTime: null,
      },
    },
    issues: {
      'iss-1': {
        id: 'iss-1',
        rev: 2,
        scopeId: 'scope-1',
        originatingReviewId: 'scope-1',
        number: 1,
        title: 'Clean V2 Wording',
        owner: { userId: 'u-alex', partyId: null, groupId: null },
        raisedBy: { userId: 'u-alex', partyId: null, groupId: null },
        markupIds: ['m-1'],
        checked: false,
        createdAt: 1_700_000_001_000,
        modifiedAt: 1_700_000_002_000,
        deleted: false,
        versions: {},
        createdBy: 'u-alex',
        clientTime: null,
      },
    },
    laneStatus: {
      'iss-1': { 'lane-b': { status: 'open', eventId: null } },
    },
    statusEvents: {},
    releases: {},
    responses: {
      'r-pub': {
        id: 'r-pub',
        rev: 1,
        parent: { kind: 'issue', id: 'iss-1' },
        inReplyTo: null,
        kind: 'reply',
        owner: { userId: 'u-alex', partyId: null, groupId: null },
        body: 'Public reply',
        answersRev: 2,
        createdAt: 1_700_000_010_000,
        modifiedAt: 1_700_000_010_000,
        deleted: false,
        versions: {},
        createdBy: 'u-alex',
        clientTime: null,
      },
    },
  };

  // Scrubbing does not mutate the input state and removes all raw content fields.
  const scrubbed = scrubOpsStateForPdfExport(poisonedState);
  const scrubbedContent = scrubbed.markups['m-1']!.content as Record<string, unknown>;
  assert.equal('replies' in scrubbedContent, false);
  assert.equal('statusHistory' in scrubbedContent, false);
  assert.equal('status' in scrubbedContent, false);
  assert.ok('replies' in (poisonedState.markups['m-1']!.content as Record<string, unknown>));

  const snapshot: RevisionSnapshotInfo = {
    project: { id: 'proj-1', name: 'Northbridge' },
    document: { id: 'doc-1', number: 'NB-C-101', title: 'General Arrangement' },
    revision: { id: 'rev-1', label: 'A', pageCount: 1 },
    pages: ['pg-1'],
    pageLabels: ['C101'],
    laneId: 'lane-b',
    statuses: [
      { id: 'open', name: 'Open', category: 'open' },
      { id: 'closed', name: 'Closed', category: 'closed' },
    ],
    members: [{ userId: 'u-alex', name: 'Morgan Reviewer' }],
    state: poisonedState,
  };

  const requestedUrls: string[] = [];
  const fetchMock = async (input: string): Promise<Response> => {
    requestedUrls.push(input);
    if (input.includes('/snapshot')) {
      return new Response(JSON.stringify(snapshot), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (input.endsWith('/file')) {
      return new Response(basePdf, { status: 200, headers: { 'content-type': 'application/pdf' } });
    }
    return new Response('not found', { status: 404 });
  };

  const result = await exportServerRevisionAnnotatedPdf(
    { projectId: 'proj-1', documentId: 'doc-1', revisionId: 'rev-1' },
    fetchMock,
    { audienceLaneId: 'lane-b' },
  );

  assert.ok(
    requestedUrls.some((u) => u.endsWith('/snapshot?audienceLaneId=lane-b')),
    `expected snapshot request with audienceLaneId=lane-b, got: ${requestedUrls.join(', ')}`,
  );

  // Parse every annotation dictionary on the exported page and decode all PDFString/PDFHexString values.
  const loaded = await PDFDocument.load(result.bytes);
  const annots = loaded.getPage(0).node.lookupMaybe(PDFName.of('Annots'), PDFArray);
  assert.ok(annots && annots.size() >= 2, 'expected exported PDF annotations');
  const decodedStrings: string[] = [];
  for (let i = 0; i < annots.size(); i++) {
    const dict = annots.lookupMaybe(i, PDFDict);
    if (!dict) continue;
    for (const [, val] of dict.entries()) {
      if (val instanceof PDFString || val instanceof PDFHexString) {
        decodedStrings.push(val.decodeText());
      }
    }
  }
  const allAnnotText = decodedStrings.join('\n');
  const pdfRawText = new TextDecoder('latin1').decode(result.bytes);
  for (const canary of ['CANARY_RAW_REPLY', 'Canary Hidden Author', 'CANARY_HIDDEN_STATE', 'Canary Hidden Actor']) {
    assert.equal(allAnnotText.includes(canary), false, `exported PDF annotations leaked canary: ${canary}`);
    assert.equal(pdfRawText.includes(canary), false, `exported PDF bytes leaked canary: ${canary}`);
  }
  assert.ok(allAnnotText.includes('Clean V2 Wording'), 'expected released comment in exported PDF annotations');
  assert.ok(allAnnotText.includes('Public reply'), 'expected released reply in exported PDF annotations');
});

test('projectMarkupsForPdfExport replaces raw replies and statusHistory when audience maps are supplied', () => {
  const rawMarkup: Markup = {
    id: 'm-1',
    type: 'cloud',
    pageIndex: 0,
    points: [
      [10, 10],
      [50, 10],
      [50, 50],
      [10, 50],
    ],
    style: { stroke: '#dc2626', fill: 'none', width: 2, opacity: 1 },
    author: 'Morgan Reviewer',
    createdAt: 1_700_000_000_000,
    modifiedAt: 1_700_000_010_000,
    status: 'open',
    comment: 'Clean V2 Wording',
    replies: [{ id: 'r-secret', author: 'Canary Internal Author', text: 'CANARY_INTERNAL_REPLY', createdAt: 1_700_000_011_000 }],
    statusHistory: [{ state: 'Actioned', model: 'Review', author: 'Canary Internal Author', at: 1_700_000_012_000 }],
  };

  const allowedReplies = new Map<string, Reply[]>([
    ['m-1', [{ id: 'r-pub', author: 'Morgan Reviewer', text: 'Public reply', createdAt: 1_700_000_020_000 }]],
  ]);
  const allowedHistory = new Map<string, StatusChange[]>([['m-1', []]]);

  const projected = projectMarkupsForPdfExport([rawMarkup], {
    statuses: STATUS_DEFS,
    audienceRepliesByMarkupId: allowedReplies,
    audienceStatusHistoryByMarkupId: allowedHistory,
  });

  assert.equal(projected.markups.length, 1);
  assert.deepEqual(
    projected.markups[0]!.replies?.map((r) => r.text),
    ['Public reply'],
  );
  assert.equal(projected.markups[0]!.statusHistory, undefined);
  const serialized = JSON.stringify(projected.markups);
  assert.equal(serialized.includes('CANARY_INTERNAL_REPLY'), false);
  assert.equal(serialized.includes('Canary Internal Author'), false);
  assert.equal(serialized.includes('Actioned'), false);
});

test('audienceExport helper functions format counts, labels, and multi-side gating', () => {
  assert.equal(shouldPromptForAudience(null), false);
  assert.equal(shouldPromptForAudience([]), false);
  assert.equal(shouldPromptForAudience([{ id: 'l1', name: 'Only Side' }]), false);
  assert.equal(
    shouldPromptForAudience([
      { id: 'l1', name: 'Client' },
      { id: 'l2', name: 'Designer' },
    ]),
    true,
  );

  assert.equal(exportFormatLabel('xlsx'), 'Excel register (.xlsx)');
  assert.equal(exportFormatLabel('pdf'), 'PDF register (.pdf)');
  assert.equal(exportFormatLabel('annotatedPdf'), 'Annotated PDF (.pdf)');

  assert.equal(hasWithheldItems({ issues: 0, markups: 0, replies: 0, statusEvents: 0 }), false);
  assert.equal(hasWithheldItems({ issues: 1, markups: 0, replies: 0, statusEvents: 0 }), true);

  assert.equal(
    formatIncludedSummary({ issues: 1, markups: 2, replies: 1, statusEvents: 3 }),
    '1 issue, 2 markups, 1 reply, 3 status changes',
  );
  assert.equal(
    formatExcludedSummary({ issues: 0, markups: 0, replies: 0, statusEvents: 0 }),
    'Nothing from your view is withheld.',
  );
  assert.equal(
    formatExcludedSummary({ issues: 2, markups: 1, replies: 3, statusEvents: 1 }),
    '2 issues, 1 markup, 3 replies, 1 status change withheld',
  );

  assert.equal(sampleIssueLabel({ issueId: 'iss-1', issueNumber: 4, tempLabel: null }), '#4');
  assert.equal(sampleIssueLabel({ issueId: 'iss-2', issueNumber: null, tempLabel: 'Draft-AB12' }), 'Draft-AB12');
  assert.equal(sampleIssueLabel({ issueId: 'iss-3', issueNumber: null, tempLabel: null }), 'iss-3');
});

test('an export of one revision says how many open comments it leaves out', () => {
  assert.equal(formatUnconfirmedNotice(0), null);
  assert.equal(formatUnconfirmedNotice(1), '1 open comment not confirmed on this revision is not included.');
  assert.equal(formatUnconfirmedNotice(3), '3 open comments not confirmed on this revision are not included.');
});
