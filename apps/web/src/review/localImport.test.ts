import assert from 'node:assert/strict';
import test from 'node:test';
import { importAnnotations, type ImportableAnnotation, type Markup, type MarkupStatusDef } from '@nb/markup';
import { readPdfExtras } from '@nb/markup/pdfExtras';
import {
  applyBatch,
  applyOp,
  emptyState,
  MAX_BATCH_SIZE,
  parseOperation,
  type ApplyContext,
  type Operation,
  type OpsState,
  type StatusDef,
} from '@nb/ops';
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFRef, PDFString } from 'pdf-lib';
import { exportProjectedPdf } from './annotatedPdfExport.ts';
import type { RevisionOpenInfo } from './documentsApi.ts';
import {
  formatImportedReplyBody,
  formatImportedStatusNote,
  IMPORTED_AUTHOR_FIELD,
  IMPORTED_STATUS_FIELD,
  importLocalPdfToProject,
  ORIGINAL_ID_FIELD,
  planLocalImport,
  resolveProjectStatus,
  type LocalImportProgress,
} from './localImport.ts';

const PROJECT_STATUSES: StatusDef[] = [
  { id: 'open', name: 'Open', category: 'open' },
  { id: 'answered', name: 'Answered', category: 'open' },
  { id: 'closed', name: 'Closed', category: 'closed' },
  { id: 'void', name: 'Void', category: 'void' },
];

const BLUEBEAM_STATUS_DEFS: MarkupStatusDef[] = [
  { id: 'none', name: 'None', color: '#9aa1a9' },
  { id: 'open', name: 'Open', color: '#d97706' },
  { id: 'answered', name: 'Answered', color: '#2563eb' },
  { id: 'closed', name: 'Closed', color: '#16a34a' },
];

function makeOpenInfo(pages: string[] = ['pg-1', 'pg-2']): RevisionOpenInfo {
  return {
    project: { id: 'proj-1', name: 'Kestrel Road' },
    document: { id: 'doc-1', number: 'KR-C-101', title: 'General Arrangement' },
    revision: { id: 'rev-1', label: '1', fileSha256: 'a'.repeat(64), fileSize: 1024, pageCount: pages.length },
    pages,
    streamId: 'doc-1',
    projectStreamId: 'proj-1',
    scopeId: 'scope-1',
    laneId: 'lane-1',
    role: 'reviewer',
    statuses: PROJECT_STATUSES,
    rules: { changeStatus: true, tick: true, close: 'any' },
    user: { id: 'u-importer', name: 'Pat Importer' },
    members: [{ userId: 'u-importer', name: 'Pat Importer' }],
  };
}

function deterministicIds(prefix = 'id'): () => string {
  let n = 0;
  return () => `${prefix}-${++n}`;
}

async function blankPdfBytes(pageCount = 1): Promise<ArrayBuffer> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pageCount; i++) doc.addPage([612, 792]);
  const bytes = await doc.save();
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

/**
 * Extracts `ImportableAnnotation[]` from a `pdf-lib` page (simulating PDFium's annotation reader),
 * optionally stripping `/NBData` so the test exercises pure Bluebeam PDF annotation dictionaries.
 */
async function extractPageAnnotationsForTest(
  pdfBytes: Uint8Array,
  pageIndex: number,
  stripAppData: boolean,
): Promise<{ annotations: ImportableAnnotation[]; rawBytes: ArrayBuffer }> {
  const doc = await PDFDocument.load(pdfBytes);
  const page = doc.getPage(pageIndex);
  const { height } = page.getSize();
  const annotsArr = page.node.lookupMaybe(PDFName.of('Annots'), PDFArray);
  const annotations: ImportableAnnotation[] = [];

  if (annotsArr) {
    for (let i = 0; i < annotsArr.size(); i++) {
      const ref = annotsArr.get(i);
      const dict = doc.context.lookupMaybe(ref, PDFDict);
      if (!dict) continue;
      if (stripAppData) dict.delete(PDFName.of('NBData'));

      const subtypeObj = dict.get(PDFName.of('Subtype'));
      const subtype = subtypeObj instanceof PDFName ? subtypeObj.decodeText() : '';
      const readStr = (key: string): string => {
        const val = dict.lookup(PDFName.of(key));
        if (val instanceof PDFString || val instanceof PDFHexString) return val.decodeText();
        return '';
      };
      const readNum = (key: string, fallback: number): number => {
        const val = dict.lookup(PDFName.of(key));
        return val instanceof PDFNumber ? val.asNumber() : fallback;
      };
      const rectArr = dict.lookupMaybe(PDFName.of('Rect'), PDFArray);
      const r = [0, 0, 0, 0];
      if (rectArr && rectArr.size() >= 4) {
        for (let k = 0; k < 4; k++) {
          const v = rectArr.lookup(k);
          r[k] = v instanceof PDFNumber ? v.asNumber() : 0;
        }
      }
      const x0 = Math.min(r[0]!, r[2]!);
      const x1 = Math.max(r[0]!, r[2]!);
      const y0 = height - Math.max(r[1]!, r[3]!);
      const y1 = height - Math.min(r[1]!, r[3]!);

      const vertsArr = dict.lookupMaybe(PDFName.of('Vertices'), PDFArray);
      const vertices: [number, number][] = [];
      if (vertsArr) {
        for (let k = 0; k + 1 < vertsArr.size(); k += 2) {
          const vx = vertsArr.lookup(k);
          const vy = vertsArr.lookup(k + 1);
          if (vx instanceof PDFNumber && vy instanceof PDFNumber) {
            vertices.push([vx.asNumber(), height - vy.asNumber()]);
          }
        }
      }

      const beDict = dict.lookupMaybe(PDFName.of('BE'), PDFDict);
      const beStyle = beDict?.get(PDFName.of('S'));
      const cloudy = beStyle instanceof PDFName && beStyle.decodeText() === 'C';
      const intentObj = dict.get(PDFName.of('IT'));
      const intent = intentObj instanceof PDFName ? intentObj.decodeText() : '';

      annotations.push({
        index: i,
        subtype,
        rect: { x: x0, y: y0, w: x1 - x0, h: y1 - y0 },
        color: '#dc2626',
        interior: null,
        opacity: readNum('CA', 1),
        borderWidth: 2,
        contents: readStr('Contents'),
        author: readStr('T'),
        intent,
        cloudy,
        objectNumber: ref instanceof PDFRef ? ref.objectNumber : 0,
        da: readStr('DA'),
        appData: stripAppData ? '' : readStr('NBData'),
        flags: readNum('F', 0),
        vertices,
        ink: [],
        line: null,
        link: null,
      });
    }
  }

  const saved = await doc.save();
  const rawBytes = saved.buffer.slice(saved.byteOffset, saved.byteOffset + saved.byteLength) as ArrayBuffer;
  return { annotations, rawBytes };
}

function applyAllPlanned(
  plan: ReturnType<typeof planLocalImport>,
  openInfo: RevisionOpenInfo,
): OpsState {
  const ctx: ApplyContext = {
    actor: { userId: openInfo.user.id, partyId: null, groupId: null },
    laneId: openInfo.laneId,
    now: 1_750_000_000_000,
    statuses: openInfo.statuses,
  };
  let state = emptyState();
  for (const batch of [...plan.documentBatches, ...plan.projectBatches]) {
    for (const op of batch.ops) {
      const parsed = parseOperation(op);
      assert.equal(parsed.ok, true, `Expected valid op ${op.type}, got ${!parsed.ok ? parsed.rejection.message : ''}`);
    }
    if (batch.ops.length === 1 && batch.ops[0]!.batchId === undefined) {
      const res = applyOp(state, batch.ops[0]!, ctx);
      assert.equal(res.ok, true, `applyOp failed: ${!res.ok ? JSON.stringify(res.rejection) : ''}`);
      state = res.state;
    } else {
      const res = applyBatch(state, batch.ops, ctx);
      assert.equal(res.ok, true, `applyBatch failed: ${!res.ok ? JSON.stringify(res.rejection) : ''}`);
      state = res.state;
    }
  }
  return state;
}

test('Bluebeam-marked synthetic PDF fixture: importAnnotations -> planLocalImport -> applyBatch preserves comments, threaded replies, status history, tick, original ID, and unverified author', async () => {
  const basePdf = await blankPdfBytes(1);
  const sourceMarkups: Markup[] = [
    {
      id: 'local-cloud-1',
      type: 'cloud',
      pageIndex: 0,
      points: [
        [100, 120],
        [260, 210],
      ],
      style: { stroke: '#dc2626', fill: null, width: 2, opacity: 1 },
      author: 'Alex Reviewer',
      createdAt: 1_700_000_000_000,
      modifiedAt: 1_700_000_040_000,
      status: 'closed',
      statusHistory: [
        { state: 'Open', model: 'Review', author: 'Alex Reviewer', at: 1_700_000_000_000 },
        { state: 'Answered', model: 'Review', author: 'Priya Designer', at: 1_700_000_020_000 },
        { state: 'Closed', model: 'Review', author: 'Sam Lead', at: 1_700_000_040_000 },
      ],
      seq: 42,
      checked: true,
      subject: 'Drainage',
      comment: 'Kerb line clashes with pit lid',
      replies: [
        { id: 'r-2', author: 'Sam Lead', text: 'Confirmed on updated grading', createdAt: 1_700_000_030_000, parentId: 'r-1' },
        { id: 'r-1', author: 'Priya Designer', text: 'Pit shifted 300mm east', createdAt: 1_700_000_015_000 },
      ],
    },
    {
      id: 'local-rect-2',
      type: 'rect',
      pageIndex: 0,
      points: [
        [300, 300],
        [420, 380],
      ],
      style: { stroke: '#2563eb', fill: null, width: 1.5, opacity: 1 },
      author: 'Jordan Drafter',
      createdAt: 1_700_000_050_000,
      modifiedAt: 1_700_000_050_000,
      status: 'none',
      seq: 43,
      subject: 'Reference Box',
    },
  ];

  // Generate a synthetic Bluebeam-marked PDF using the real exporter.
  const exportedPdf = await exportProjectedPdf(basePdf, sourceMarkups, {
    statuses: BLUEBEAM_STATUS_DEFS,
    pageLabels: ['C101'],
  });

  // Strip /NBData so we test true Bluebeam PDF annotation dictionaries (no proprietary appData shortcut).
  const { annotations, rawBytes } = await extractPageAnnotationsForTest(exportedPdf, 0, true);
  const extras = await readPdfExtras(rawBytes);
  assert.ok(extras, 'expected readPdfExtras to read synthetic Bluebeam PDF');
  const imported = importAnnotations(0, annotations, undefined, extras);
  assert.equal(imported.markups.length, 2, 'expected both markups imported from Bluebeam annotations');

  // Attach original local seq if imported via Bluebeam custom column (Issue No -> Original ID).
  const openInfo = makeOpenInfo(['pg-1']);
  const plan = planLocalImport(imported.markups, openInfo, { newId: deterministicIds('bb') });

  assert.equal(plan.skipped.length, 0);
  assert.equal(plan.counts.markups, 2);
  assert.equal(plan.counts.issues, 1, 'only the markup with replies/status/tick should create an issue');
  assert.equal(plan.counts.replies, 2);
  assert.equal(plan.counts.statusEvents, 2, 'Open -> Answered -> Closed produces 2 status transitions');
  assert.equal(plan.counts.checked, 1);

  const state = applyAllPlanned(plan, openInfo);

  // Verify every record is owned by the signed-in importer, never spoofed.
  const markups = Object.values(state.markups);
  assert.equal(markups.length, 2);
  for (const m of markups) {
    assert.equal(m.owner.userId, 'u-importer');
  }

  const drainageMarkup = markups.find((m) => m.content.comment?.includes('Kerb line clashes'));
  assert.ok(drainageMarkup, 'expected Drainage markup');
  assert.equal(drainageMarkup.content.fields?.[IMPORTED_AUTHOR_FIELD], 'Alex Reviewer');
  assert.equal(drainageMarkup.content.fields?.[ORIGINAL_ID_FIELD], '42');

  const refMarkup = markups.find((m) => m.content.subject === 'Reference Box');
  assert.ok(refMarkup, 'expected Reference Box markup');
  assert.equal(refMarkup.content.fields?.[IMPORTED_AUTHOR_FIELD], 'Jordan Drafter');
  assert.equal(refMarkup.content.fields?.[ORIGINAL_ID_FIELD], '43');

  // Verify issue, checkmark, and final closed status.
  const issues = Object.values(state.issues);
  assert.equal(issues.length, 1);
  const issue = issues[0]!;
  assert.equal(issue.owner.userId, 'u-importer');
  assert.deepEqual(issue.markupIds, [drainageMarkup.id]);
  assert.equal(issue.checked, true);
  assert.equal(state.laneStatus[issue.id]?.['lane-1']?.status, 'closed');

  // Verify status transition notes preserve unverified imported author and original status text.
  const statusEvents = Object.values(state.statusEvents);
  assert.equal(statusEvents.length, 2);
  assert.ok(statusEvents.some((e) => e.from === 'open' && e.to === 'answered' && e.note?.includes('Priya Designer')));
  const closeEvent = statusEvents.find((e) => e.from === 'answered' && e.to === 'closed');
  assert.ok(closeEvent, 'expected transition to closed');
  assert.equal(closeEvent.revisionSeenId, 'rev-1');
  assert.ok(closeEvent.note?.includes('Sam Lead'));
  assert.equal(closeEvent.actor.userId, 'u-importer');

  // Verify threaded replies preserve chronological order, parent link, and unverified imported author.
  const responses = Object.values(state.responses);
  assert.equal(responses.length, 2);
  const firstReply = responses.find((r) => r.body.includes('Pit shifted 300mm east'));
  const secondReply = responses.find((r) => r.body.includes('Confirmed on updated grading'));
  assert.ok(firstReply && secondReply);
  assert.equal(firstReply.owner.userId, 'u-importer');
  assert.equal(firstReply.inReplyTo, null);
  assert.ok(firstReply.body.startsWith('[Imported — Priya Designer]'));
  assert.equal(secondReply.inReplyTo, firstReply.id);
  assert.ok(secondReply.body.startsWith('[Imported — Sam Lead]'));
});

test('planLocalImport skips out-of-range pageIndex without crashing and maps unmapped statuses cleanly', () => {
  const openInfo = makeOpenInfo(['pg-1', 'pg-2']);
  const markups: Markup[] = [
    {
      id: 'bad-neg',
      type: 'rect',
      pageIndex: -1,
      points: [[0, 0], [10, 10]],
      style: { stroke: '#000', fill: null, width: 1, opacity: 1 },
      author: 'Casey',
      createdAt: 1000,
      modifiedAt: 1000,
      status: 'none',
    },
    {
      id: 'bad-high',
      type: 'rect',
      pageIndex: 2,
      points: [[0, 0], [10, 10]],
      style: { stroke: '#000', fill: null, width: 1, opacity: 1 },
      author: 'Casey',
      createdAt: 1000,
      modifiedAt: 1000,
      status: 'none',
    },
    {
      id: 'valid-custom-status',
      type: 'note',
      pageIndex: 1,
      points: [[50, 50], [70, 70]],
      style: { stroke: '#a16207', fill: '#fde047', width: 1, opacity: 1 },
      author: 'Morgan',
      createdAt: 2000,
      modifiedAt: 3000,
      status: 'Deferred to Stage 2',
      seq: 9,
      comment: 'Hold until next phase',
    },
  ];

  const plan = planLocalImport(markups, openInfo, { newId: deterministicIds('u') });
  assert.deepEqual(plan.skipped, [
    { markupId: 'bad-neg', pageIndex: -1, reason: 'page_out_of_range' },
    { markupId: 'bad-high', pageIndex: 2, reason: 'page_out_of_range' },
  ]);
  assert.equal(plan.counts.markups, 1);
  assert.equal(plan.counts.issues, 1);

  const state = applyAllPlanned(plan, openInfo);
  const saved = Object.values(state.markups)[0]!;
  assert.equal(saved.content.fields?.[IMPORTED_AUTHOR_FIELD], 'Morgan');
  assert.equal(saved.content.fields?.[ORIGINAL_ID_FIELD], '9');
  assert.equal(saved.content.fields?.[IMPORTED_STATUS_FIELD], 'Deferred to Stage 2');
  const placement = Object.values(state.placements)[0]!;
  assert.equal(placement.pageId, 'pg-2');
});

test('planLocalImport splits large imports (> MAX_BATCH_SIZE) while keeping markup.create + placement.create paired in the same batch', () => {
  const openInfo = makeOpenInfo(['pg-1']);
  // 600 markups = 1200 document ops > MAX_BATCH_SIZE (1000).
  const manyMarkups: Markup[] = Array.from({ length: 600 }, (_, i) => ({
    id: `m-${i + 1}`,
    type: 'rect',
    pageIndex: 0,
    points: [[i, i], [i + 20, i + 20]],
    style: { stroke: '#dc2626', fill: null, width: 1, opacity: 1 },
    author: 'Bulk Importer',
    createdAt: 1_700_000_000_000 + i,
    modifiedAt: 1_700_000_000_000 + i,
    status: 'none',
    seq: i + 1,
  }));

  const plan = planLocalImport(manyMarkups, openInfo, { newId: deterministicIds('bulk') });
  assert.equal(plan.counts.markups, 600);
  assert.equal(plan.documentBatches.length, 2, '1200 ops should split into 2 batches (1000 + 200)');
  assert.equal(plan.documentBatches[0]!.ops.length, MAX_BATCH_SIZE);
  assert.equal(plan.documentBatches[1]!.ops.length, 200);

  // Verify every markup.create is paired with its placement.create in the exact same batch.
  for (const batch of plan.documentBatches) {
    const createdIds = new Set(
      batch.ops.filter((op) => op.type === 'markup.create').map((op) => op.entityId),
    );
    const placedIds = new Set(
      batch.ops
        .filter((op): op is Extract<Operation, { type: 'placement.create' }> => op.type === 'placement.create')
        .map((op) => op.payload.markupId),
    );
    assert.deepEqual(createdIds, placedIds, 'markup.create and placement.create must stay paired in the same batch');
    const batchId = batch.ops[0]!.batchId;
    assert.ok(batchId);
    for (const op of batch.ops) {
      assert.equal(op.batchId, batchId);
      assert.equal(op.batchSize, batch.ops.length);
    }
  }

  // Also test odd maxBatchSize (5): 3 markups (6 ops) must pack as 4 + 2, never 5 + 1.
  const smallPlan = planLocalImport(manyMarkups.slice(0, 3), openInfo, {
    newId: deterministicIds('odd'),
    maxBatchSize: 5,
  });
  assert.deepEqual(
    smallPlan.documentBatches.map((b) => b.ops.length),
    [4, 2],
  );
});

test('importLocalPdfToProject handles unmarked PDF, processing poll, progress, and partial batch failure reporting', async () => {
  const pdfBuffer = await blankPdfBytes(1);
  const file = Object.assign(new Blob([pdfBuffer], { type: 'application/pdf' }), { name: 'SitePlan.pdf' });
  const openInfo = makeOpenInfo(['pg-1']);

  // 1. Unmarked PDF -> uploads, waits for ready, submits 0 op batches.
  let openCalls = 0;
  let opBatchCalls = 0;
  const unmarkedProgress: LocalImportProgress['phase'][] = [];

  const mockFetch = (failSecondDocBatch: boolean) => {
    let docBatchSeen = 0;
    return async (input: string, init?: RequestInit): Promise<Response> => {
      const method = init?.method ?? 'GET';
      if (input.endsWith('/uploads') && method === 'POST') {
        return new Response(JSON.stringify({ uploadId: 'up-1', chunkSize: 1024 * 1024 }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (input.endsWith('/uploads/up-1/chunks') && method === 'PUT') {
        return new Response(JSON.stringify({ receivedBytes: file.size }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (input.endsWith('/uploads/up-1/complete') && method === 'POST') {
        return new Response(JSON.stringify({ documentId: 'doc-1', revisionId: 'rev-1' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (input.endsWith('/open') && method === 'GET') {
        openCalls += 1;
        if (openCalls === 1) {
          return new Response(JSON.stringify({ error: 'revision_not_ready', processingStatus: 'processing' }), {
            status: 409,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify(openInfo), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (input.includes('/streams/') && input.endsWith('/ops') && method === 'POST') {
        opBatchCalls += 1;
        if (input.includes('/streams/doc-1/ops')) {
          docBatchSeen += 1;
          if (failSecondDocBatch && docBatchSeen === 2) {
            return new Response(
              JSON.stringify({ ok: false, error: 'invalid', rejection: { code: 'invalid', message: 'Bad op in batch 2' } }),
              { status: 400, headers: { 'content-type': 'application/json' } },
            );
          }
        }
        return new Response(JSON.stringify({ ok: true, results: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('not found', { status: 404 });
    };
  };

  const unmarkedResult = await importLocalPdfToProject('proj-1', file, {
    extractMarkups: async () => [],
    fetchImpl: mockFetch(false),
    wait: async () => {},
    onProgress: (p) => unmarkedProgress.push(p.phase),
  });
  assert.equal(unmarkedResult.importedMarkups, 0);
  assert.equal(unmarkedResult.failedBatches.length, 0);
  assert.equal(opBatchCalls, 0);
  assert.ok(unmarkedProgress.includes('extracting'));
  assert.ok(unmarkedProgress.includes('uploading'));
  assert.ok(unmarkedProgress.includes('processing'));
  assert.ok(unmarkedProgress.includes('done'));

  // 2. Partial batch failure: 2 markups with issues, maxBatchSize=2 -> 2 doc batches + 2 proj batches.
  //    Doc batch #2 fails -> proj batch #2 is skipped, doc batch #1 + proj batch #1 succeed.
  openCalls = 2; // Already ready
  const twoMarkups: Markup[] = [
    {
      id: 'm-ok',
      type: 'note',
      pageIndex: 0,
      points: [[10, 10], [30, 30]],
      style: { stroke: '#000', fill: '#ff0', width: 1, opacity: 1 },
      author: 'Alex',
      createdAt: 1000,
      modifiedAt: 1000,
      status: 'open',
      comment: 'First',
      replies: [{ id: 'r-ok', author: 'Priya', text: 'Noted', createdAt: 1500 }],
    },
    {
      id: 'm-fail',
      type: 'note',
      pageIndex: 0,
      points: [[40, 40], [60, 60]],
      style: { stroke: '#000', fill: '#ff0', width: 1, opacity: 1 },
      author: 'Sam',
      createdAt: 2000,
      modifiedAt: 2000,
      status: 'open',
      comment: 'Second',
      replies: [{ id: 'r-fail', author: 'Lee', text: 'Pending', createdAt: 2500 }],
    },
  ];
  const partialResult = await importLocalPdfToProject('proj-1', file, {
    markups: twoMarkups,
    fetchImpl: mockFetch(true),
    wait: async () => {},
    planOptions: { newId: deterministicIds('part'), maxBatchSize: 2 },
  });
  assert.equal(partialResult.importedMarkups, 1);
  assert.equal(partialResult.importedIssues, 1);
  assert.equal(partialResult.failedBatches.length, 2);
  assert.equal(partialResult.failedBatches[0]!.kind, 'document');
  assert.equal(partialResult.failedBatches[0]!.code, 'invalid');
  assert.equal(partialResult.failedBatches[1]!.kind, 'project');
  assert.equal(partialResult.failedBatches[1]!.code, 'skipped_failed_markup');
});

test('status resolution and unverified attribution helpers', () => {
  assert.equal(resolveProjectStatus('none', PROJECT_STATUSES), null);
  assert.equal(resolveProjectStatus('Closed', PROJECT_STATUSES)?.def.id, 'closed');
  assert.equal(resolveProjectStatus('Accepted', PROJECT_STATUSES)?.def.id, 'closed');
  assert.equal(resolveProjectStatus('Cancelled', PROJECT_STATUSES)?.def.id, 'void');
  assert.equal(resolveProjectStatus('Custom Hold', PROJECT_STATUSES)?.exact, false);

  assert.equal(
    formatImportedReplyBody({ author: 'Priya', text: 'Updated', createdAt: 1000 }),
    '[Imported — Priya] Updated',
  );
  assert.equal(formatImportedReplyBody({ author: '', text: 'Plain', createdAt: 1000 }), 'Plain');
  assert.ok(
    formatImportedStatusNote({ state: 'Accepted', author: 'Sam', at: 1_700_000_000_000 }).includes(
      'Imported status "Accepted" by Sam',
    ),
  );
});

test('planLocalImport respects rules.close === none and rules.tick === false without poisoning project batch', () => {
  const openInfo = makeOpenInfo(['pg-1']);
  openInfo.role = 'reviewer';
  openInfo.rules = { changeStatus: true, tick: false, close: 'none' };

  const markups: Markup[] = [
    {
      id: 'm-closed',
      type: 'cloud',
      pageIndex: 0,
      points: [[10, 10], [80, 80]],
      style: { stroke: '#dc2626', fill: null, width: 2, opacity: 1 },
      author: 'Alex Reviewer',
      createdAt: 1_700_000_000_000,
      modifiedAt: 1_700_000_020_000,
      status: 'closed',
      statusHistory: [
        { state: 'Answered', model: 'Review', author: 'Priya', at: 1_700_000_010_000 },
        { state: 'Accepted', model: 'Review', author: 'Sam', at: 1_700_000_020_000 },
      ],
      checked: true,
      comment: 'Should stay answered, not closed, and not ticked',
    },
  ];

  const plan = planLocalImport(markups, openInfo, { newId: deterministicIds('rev') });
  assert.equal(plan.counts.markups, 1);
  assert.equal(plan.counts.issues, 1);
  assert.equal(plan.counts.statusEvents, 1, 'only Open -> Answered should be emitted; Closed is skipped');
  assert.equal(plan.counts.checked, 0, 'tick should be skipped when rules.tick is false');

  const state = applyAllPlanned(plan, openInfo);
  const savedMarkup = Object.values(state.markups)[0]!;
  assert.equal(savedMarkup.content.fields?.[IMPORTED_STATUS_FIELD], 'closed');
  const savedIssue = Object.values(state.issues)[0]!;
  assert.equal(savedIssue.checked, false);
  assert.equal(state.laneStatus[savedIssue.id]?.['lane-1']?.status, 'answered');
});

test('planLocalImport sanitizes NUL/surrogate keys, strips null optional geometry fields, and skips malformed markups without poisoning valid ones', () => {
  const openInfo = makeOpenInfo(['pg-1']);
  const validWithDirtyKeys = {
    id: 'm-dirty',
    type: 'rect',
    pageIndex: 0,
    points: [[10, 10], [50, 50]],
    rotation: null,
    depth: null,
    style: { stroke: '#000', fill: null, width: 1, opacity: 1 },
    author: 'Pat\u0000',
    createdAt: 1000,
    modifiedAt: 1000,
    status: 'none',
    fields: {
      'Bad\u0000Key': 'Clean\u0000Val',
      'Surrogate\uD800Key': 'ok',
    },
  } as unknown as Markup;

  const badPoints = {
    id: 'm-bad-points',
    type: 'rect',
    pageIndex: 0,
    points: [[10]],
    style: { stroke: '#000', fill: null, width: 1, opacity: 1 },
    author: 'Pat',
    createdAt: 1000,
    modifiedAt: 1000,
    status: 'none',
  } as unknown as Markup;

  const badType = {
    id: 'm-bad-type',
    type: 'unknownWidget',
    pageIndex: 0,
    points: [[0, 0], [10, 10]],
    style: { stroke: '#000', fill: null, width: 1, opacity: 1 },
    author: 'Pat',
    createdAt: 1000,
    modifiedAt: 1000,
    status: 'none',
  } as unknown as Markup;

  const plan = planLocalImport([validWithDirtyKeys, badPoints, badType], openInfo, {
    newId: deterministicIds('san'),
  });
  assert.equal(plan.counts.markups, 1);
  assert.deepEqual(plan.skipped, [
    { markupId: 'm-bad-points', pageIndex: 0, reason: 'invalid_geometry' },
    { markupId: 'm-bad-type', pageIndex: 0, reason: 'invalid_geometry' },
  ]);

  const state = applyAllPlanned(plan, openInfo);
  const saved = Object.values(state.markups)[0]!;
  assert.equal(saved.content.fields?.['BadKey'], 'CleanVal');
  assert.equal(saved.content.fields?.['Surrogate\ufffdKey'], 'ok');
  assert.equal(saved.content.fields?.[IMPORTED_AUTHOR_FIELD], 'Pat');
});

test('planLocalImport handles self-referencing reply parentId without invalid inReplyTo', () => {
  const openInfo = makeOpenInfo(['pg-1']);
  const markups: Markup[] = [
    {
      id: 'm-self-reply',
      type: 'note',
      pageIndex: 0,
      points: [[10, 10], [30, 30]],
      style: { stroke: '#000', fill: '#ff0', width: 1, opacity: 1 },
      author: 'Alex',
      createdAt: 1000,
      modifiedAt: 1000,
      status: 'open',
      replies: [
        { id: 'r-self', author: 'Priya', text: 'Self parent', createdAt: 1500, parentId: 'r-self' },
      ],
    },
  ];

  const plan = planLocalImport(markups, openInfo, { newId: deterministicIds('self') });
  const state = applyAllPlanned(plan, openInfo);
  const responses = Object.values(state.responses);
  assert.equal(responses.length, 1);
  assert.equal(responses[0]!.inReplyTo, null);
});

test('importLocalPdfToProject sends the sheet numbers read from the PDF when it creates the upload', async () => {
  const file = Object.assign(new Blob([await blankPdfBytes(1)], { type: 'application/pdf' }), { name: 'SitePlan.pdf' });
  const sheets = [{ pageIndex: 0, sheetNumber: 'S-101', title: 'Ground floor' }];
  let body: Record<string, unknown> | null = null;
  const fetchImpl = async (_input: string, init?: RequestInit): Promise<Response> => {
    body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    // Refused, as nothing after the request that creates the upload matters here.
    return new Response(JSON.stringify({ error: 'invalid_total_bytes' }), { status: 400 });
  };
  await assert.rejects(importLocalPdfToProject('proj-1', file, { markups: [], fetchImpl, readSheetSuggestions: async () => sheets }));
  assert.deepEqual(body!.sheetSuggestions, sheets);
});

test('importLocalPdfToProject aborts polling cleanly when AbortSignal fires', async () => {
  const pdfBuffer = await blankPdfBytes(1);
  const file = Object.assign(new Blob([pdfBuffer], { type: 'application/pdf' }), { name: 'AbortTest.pdf' });
  const controller = new AbortController();

  const mockFetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const method = init?.method ?? 'GET';
    if (input.endsWith('/uploads') && method === 'POST') {
      return new Response(JSON.stringify({ uploadId: 'up-1', chunkSize: 1024 * 1024 }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (input.endsWith('/uploads/up-1/chunks') && method === 'PUT') {
      return new Response(JSON.stringify({ receivedBytes: file.size }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (input.endsWith('/uploads/up-1/complete') && method === 'POST') {
      return new Response(JSON.stringify({ documentId: 'doc-1', revisionId: 'rev-1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (input.endsWith('/open') && method === 'GET') {
      // Abort while waiting for next poll tick.
      setTimeout(() => controller.abort(), 5);
      return new Response(JSON.stringify({ error: 'revision_not_ready', processingStatus: 'processing' }), {
        status: 409,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response('not found', { status: 404 });
  };

  await assert.rejects(
    importLocalPdfToProject('proj-1', file, {
      markups: [],
      fetchImpl: mockFetch,
      pollIntervalMs: 5000,
      signal: controller.signal,
    }),
    (err: unknown) => err instanceof Error && err.name === 'AbortError',
  );
});
