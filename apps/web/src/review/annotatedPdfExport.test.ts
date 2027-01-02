import assert from 'node:assert/strict';
import test from 'node:test';
import type { Markup, MarkupStatusDef } from '@nb/markup';
import { PDFArray, PDFDict, PDFDocument, PDFName } from 'pdf-lib';
import {
  annotatedPdfExportFileName,
  confirmedMarkups,
  exportProjectedPdf,
  exportServerRevisionAnnotatedPdf,
  ISSUE_NUMBER_COLUMN_ID,
  projectMarkupsForPdfExport,
  scrubOpsStateForPdfExport,
} from './annotatedPdfExport.ts';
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

function sampleMarkups(): Markup[] {
  return [
    {
      id: 'm-1',
      type: 'cloud',
      pageIndex: 0,
      points: [
        [100, 100],
        [240, 100],
        [240, 180],
        [100, 180],
      ],
      style: { stroke: '#dc2626', fill: 'none', width: 2, opacity: 1 },
      author: 'Alex Reviewer',
      createdAt: 1_700_000_000_000,
      modifiedAt: 1_700_000_010_000,
      status: 'open',
      seq: 7,
      checked: true,
      subject: 'Drainage',
      comment: 'Kerb line clashes with pit lid',
      replies: [
        { id: 'r-2', author: 'Sam Lead', text: 'Confirmed', createdAt: 1_700_000_030_000, parentId: 'r-1' },
        { id: 'r-1', author: 'Priya Designer', text: 'Pit moved 300mm east', createdAt: 1_700_000_020_000 },
      ],
    },
  ];
}

test('projectMarkupsForPdfExport enriches clones without mutating inputs', () => {
  const original = sampleMarkups();
  const snapshotBefore = JSON.stringify(original);

  const projected = projectMarkupsForPdfExport(original, { statuses: STATUS_DEFS });

  // Original array and objects are completely untouched.
  assert.equal(JSON.stringify(original), snapshotBefore);

  // Issue No custom column added and populated.
  assert.equal(projected.columns.length, 1);
  assert.equal(projected.columns[0]!.id, ISSUE_NUMBER_COLUMN_ID);
  assert.equal(projected.columns[0]!.name, 'Issue No');
  assert.equal(projected.markups[0]!.fields?.[ISSUE_NUMBER_COLUMN_ID], '7');

  // Missing statusHistory synthesized from active status.
  assert.equal(projected.markups[0]!.statusHistory?.length, 1);
  assert.deepEqual(projected.markups[0]!.statusHistory![0], {
    state: 'Open',
    model: 'Review',
    author: 'Alex Reviewer',
    at: 1_700_000_010_000,
  });

  // Replies sorted chronologically.
  assert.deepEqual(
    projected.markups[0]!.replies?.map((r) => r.id),
    ['r-1', 'r-2'],
  );
});

test('projectMarkupsForPdfExport omits Issue No column when no markup is numbered', () => {
  const unnumbered = sampleMarkups().map(({ seq: _seq, ...rest }) => rest);
  const projected = projectMarkupsForPdfExport(unnumbered, { statuses: STATUS_DEFS });
  assert.equal(projected.columns.length, 0);
  assert.equal(projected.markups[0]!.fields, undefined);
});

test('exportProjectedPdf writes PDF annotations, replies, states, checkmark, and custom columns', async () => {
  const basePdf = await blankPdfBytes();
  const markups = sampleMarkups();

  const out = await exportProjectedPdf(basePdf, markups, {
    statuses: STATUS_DEFS,
    pageLabels: ['C101'],
  });

  const loaded = await PDFDocument.load(out);
  const page = loaded.getPage(0);
  const annots = page.node.lookupMaybe(PDFName.of('Annots'), PDFArray);
  assert.ok(annots, 'expected /Annots on exported page');
  // 1 cloud markup + 2 replies + 1 status state + 1 checkmark state = 5 annotations.
  assert.ok(annots.size() >= 5, `expected at least 5 annotations, got ${annots.size()}`);

  // Custom columns written in catalog (/BSIAnnotColumns).
  const cols = loaded.catalog.lookup(PDFName.of('BSIAnnotColumns'));
  assert.ok(cols instanceof PDFArray || cols instanceof PDFDict, 'expected /BSIAnnotColumns in catalog');
});

test('exportServerRevisionAnnotatedPdf fetches snapshot + PDF and exports projected markups', async () => {
  const basePdf = await blankPdfBytes();
  const snapshot: RevisionSnapshotInfo = {
    project: { id: 'proj-1', name: 'Kestrel Road' },
    document: { id: 'doc-1', number: 'KR-C-101', title: 'General Arrangement' },
    revision: { id: 'rev-1', label: 'A', pageCount: 1 },
    pages: ['pg-1'],
    pageLabels: ['C101'],
    laneId: 'lane-1',
    statuses: [
      { id: 'open', name: 'Open', category: 'open' },
      { id: 'closed', name: 'Closed', category: 'closed' },
    ],
    members: [
      { userId: 'u-alex', name: 'Alex Reviewer' },
      { userId: 'u-priya', name: 'Priya Designer' },
    ],
    state: {
      markups: {
        'm-1': {
          id: 'm-1',
          rev: 1,
          scopeId: 'scope-1',
          type: 'cloud',
          owner: { userId: 'u-alex', partyId: null, groupId: null },
          content: {
            subject: 'Drainage',
            comment: 'Raise pit lid level',
            style: { stroke: '#dc2626', fill: 'none', width: 2, opacity: 1 },
          },
          createdAt: 1_700_000_000_000,
          modifiedAt: 1_700_000_000_000,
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
          rev: 1,
          scopeId: 'scope-1',
          originatingReviewId: 'scope-1',
          number: 3,
          title: '',
          owner: { userId: 'u-alex', partyId: null, groupId: null },
          raisedBy: { userId: 'u-alex', partyId: null, groupId: null },
          markupIds: ['m-1'],
          checked: true,
          createdAt: 1_700_000_001_000,
          modifiedAt: 1_700_000_001_000,
          deleted: false,
          versions: {},
          createdBy: 'u-alex',
          clientTime: null,
        },
      },
      laneStatus: {
        'iss-1': { 'lane-1': { status: 'open', eventId: null } },
      },
      statusEvents: {},
      releases: {},
      responses: {
        'r-1': {
          id: 'r-1',
          rev: 1,
          parent: { kind: 'issue', id: 'iss-1' },
          inReplyTo: null,
          kind: 'reply',
          owner: { userId: 'u-priya', partyId: null, groupId: null },
          body: 'Will update on Rev B',
          answersRev: 1,
          createdAt: 1_700_000_010_000,
          modifiedAt: 1_700_000_010_000,
          deleted: false,
          versions: {},
          createdBy: 'u-priya',
          clientTime: null,
        },
      },
    },
  };

  const fetchMock = async (input: string): Promise<Response> => {
    if (input.endsWith('/snapshot')) {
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
  );
  assert.equal(result.filename, 'KR-C-101 Rev A.pdf');
  const loaded = await PDFDocument.load(result.bytes);
  const annots = loaded.getPage(0).node.lookupMaybe(PDFName.of('Annots'), PDFArray);
  assert.ok(annots && annots.size() >= 4, 'expected projected markup, reply, status, and checkmark annotations');
});

test('annotatedPdfExportFileName formats and sanitizes document names', () => {
  assert.equal(annotatedPdfExportFileName('KR-C-101.pdf', 'General Arrangement', 'B'), 'KR-C-101 Rev B.pdf');
  assert.equal(annotatedPdfExportFileName('', 'Drainage / Plan', 'A'), 'Drainage _ Plan Rev A.pdf');
});

test('a position nobody has confirmed on a newer revision is left out of the exported PDF', () => {
  const placement = (id: string, state: string) => ({ id, markupId: `m-${id}`, state });
  const state = {
    markups: {},
    placements: {
      checked: placement('checked', 'confirmed'),
      guessed: placement('guessed', 'suggested'),
      dragged: { ...placement('dragged', 'suggested'), method: 'manual' },
    },
  } as unknown as Parameters<typeof scrubOpsStateForPdfExport>[0];
  assert.deepEqual(Object.keys(scrubOpsStateForPdfExport(state).placements), ['checked']);
  // The caller's state is not changed.
  assert.equal(Object.keys(state.placements).length, 3);
});

test('an open revision exports only the markups whose position on it is confirmed', () => {
  const [base] = sampleMarkups();
  const markups = ['raised-here', 'confirmed', 'suggested', 'not-found'].map((id) => ({ ...base!, id }));
  const doc = { unconfirmedPlacements: () => new Set(['suggested', 'not-found']) };
  assert.deepEqual(
    confirmedMarkups(markups, doc).map((m) => m.id),
    ['raised-here', 'confirmed'],
  );
  // A list the caller chose (a selection, say) is filtered the same way.
  assert.deepEqual(confirmedMarkups([markups[2]!], doc), []);
  assert.equal(markups.length, 4);
});

test('annotatedPdfExportFileName gives a name every system can save', () => {
  // Control characters, which no file system takes, become one underscore.
  assert.equal(annotatedPdfExportFileName('A\u0000\t\n1', '', 'B\u007f'), 'A_1 Rev B_.pdf');
  // Windows drops dots and spaces at the end of a name.
  assert.equal(annotatedPdfExportFileName('A-1. . ', '', ''), 'A-1.pdf');
  assert.equal(annotatedPdfExportFileName('...', 'Plan.', 'C..'), 'Plan Rev C.pdf');
  // A device's name is not a file's, whatever its case or extension.
  for (const name of ['CON', 'nul', 'Aux', 'PRN', 'COM1', 'lpt9']) assert.equal(annotatedPdfExportFileName(name, '', ''), `_${name}.pdf`);
  assert.equal(annotatedPdfExportFileName('CON.plan', '', 'A'), '_CON.plan Rev A.pdf');
  assert.equal(annotatedPdfExportFileName('CONCRETE', '', ''), 'CONCRETE.pdf');
  assert.equal(annotatedPdfExportFileName('CON', '', 'A'), 'CON Rev A.pdf');
});
