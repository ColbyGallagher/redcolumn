import assert from 'node:assert/strict';
import test from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { starterTemplate } from '../sheetsync/register.ts';
import { readWorkbook } from '../sheetsync/xlsxRead.ts';
import {
  EMPTY_REGISTER_FILTER,
  exportProjectRegisterPdf,
  exportProjectRegisterXlsx,
  filterRegisterEntries,
  projectStatusDefs,
  registerDisciplines,
  registerFileName,
  registerSummaryCounts,
} from './projectRegister.ts';
import type { ProjectRegisterData, ProjectRegisterEntry } from './registerApi.ts';

function sampleRegister(): ProjectRegisterData {
  const entries: ProjectRegisterEntry[] = [
    {
      markupId: 'm-1',
      issueId: 'iss-1',
      issueNumber: 1,
      statusId: 'open',
      checked: false,
      documentId: 'doc-1',
      documentNumber: 'KR-C-101',
      documentTitle: 'General Arrangement',
      discipline: 'Civil',
      revisionId: 'rev-1a',
      revisionLabel: 'A',
      pageIndex: 0,
      sheetNumber: 'C101',
      markupType: 'cloud',
      subject: 'Drainage',
      label: 'Pit',
      comment: 'Kerb line clashes with pit lid',
      text: '',
      color: '#dc2626',
      authorId: 'u-alex',
      authorName: 'Alex Reviewer',
      createdAt: Date.UTC(2026, 4, 10, 9, 0, 0),
      modifiedAt: Date.UTC(2026, 4, 10, 10, 0, 0),
      replies: [
        {
          id: 'r-1',
          authorId: 'u-priya',
          authorName: 'Priya Designer',
          text: 'Pit moved 300mm east',
          createdAt: Date.UTC(2026, 4, 11, 14, 0, 0),
          parentId: null,
          kind: 'reply',
        },
      ],
      closedById: null,
      closedByName: null,
      closedAt: null,
    },
    {
      markupId: 'm-2',
      issueId: 'iss-2',
      issueNumber: 2,
      statusId: 'closed',
      checked: true,
      documentId: 'doc-2',
      documentNumber: 'KR-S-201',
      documentTitle: 'Bridge Abutment',
      discipline: 'Structural',
      revisionId: 'rev-2b',
      revisionLabel: 'B',
      pageIndex: 2,
      sheetNumber: 'S201',
      markupType: 'callout',
      subject: 'Reinforcement',
      label: '',
      comment: '',
      text: 'Clarify starter bar lap length',
      color: '#16a34a',
      authorId: 'u-alex',
      authorName: 'Alex Reviewer',
      createdAt: Date.UTC(2026, 4, 12, 8, 0, 0),
      modifiedAt: Date.UTC(2026, 4, 13, 12, 0, 0),
      replies: [
        {
          id: 'r-2',
          authorId: 'u-priya',
          authorName: 'Priya Designer',
          text: 'Updated callout to 600mm lap',
          createdAt: Date.UTC(2026, 4, 12, 16, 0, 0),
          parentId: null,
          kind: 'reply',
        },
        {
          id: 'r-3',
          authorId: 'u-sam',
          authorName: 'Sam Lead',
          text: 'Verified on Rev B',
          createdAt: Date.UTC(2026, 4, 13, 12, 0, 0),
          parentId: 'r-2',
          kind: 'reply',
        },
      ],
      closedById: 'u-sam',
      closedByName: 'Sam Lead',
      closedAt: Date.UTC(2026, 4, 13, 12, 0, 0),
      revisionRaisedOnId: 'rev-2a',
      revisionRaisedOnLabel: 'A',
      revisionCheckedId: 'rev-2b',
      revisionCheckedLabel: 'B',
    },
    {
      markupId: 'm-3',
      issueId: null,
      issueNumber: null,
      statusId: 'none',
      checked: false,
      documentId: 'doc-1',
      documentNumber: 'KR-C-101',
      documentTitle: 'General Arrangement',
      discipline: 'Civil',
      revisionId: 'rev-1a',
      revisionLabel: 'A',
      pageIndex: 1,
      sheetNumber: '',
      markupType: 'rectangle',
      subject: 'Draft',
      label: '',
      comment: 'General note without issue',
      text: '',
      color: '#2563eb',
      authorId: 'u-priya',
      authorName: 'Priya Designer',
      createdAt: Date.UTC(2026, 4, 14, 9, 0, 0),
      modifiedAt: Date.UTC(2026, 4, 14, 9, 0, 0),
      replies: [],
      closedById: null,
      closedByName: null,
      closedAt: null,
    },
  ];

  return {
    project: { id: 'proj-1', name: 'Kestrel Road', number: 'KR-01', description: 'Main corridor' },
    statuses: [
      { id: 'open', name: 'Open', category: 'open' },
      { id: 'closed', name: 'Closed', category: 'closed' },
    ],
    documents: [
      { id: 'doc-1', number: 'KR-C-101', title: 'General Arrangement', discipline: 'Civil', latestRevisionId: 'rev-1a', latestRevisionLabel: 'A' },
      { id: 'doc-2', number: 'KR-S-201', title: 'Bridge Abutment', discipline: 'Structural', latestRevisionId: 'rev-2b', latestRevisionLabel: 'B' },
    ],
    entries,
    generatedAt: '2026-05-15T00:00:00.000Z',
  };
}

test('filterRegisterEntries filters by document, status, discipline, tick, issues-only, and search text', () => {
  const reg = sampleRegister();

  assert.equal(filterRegisterEntries(reg.entries, EMPTY_REGISTER_FILTER, reg.statuses).length, 3);

  assert.deepEqual(
    filterRegisterEntries(reg.entries, { ...EMPTY_REGISTER_FILTER, documentId: 'doc-2' }, reg.statuses).map((e) => e.markupId),
    ['m-2'],
  );

  assert.deepEqual(
    filterRegisterEntries(reg.entries, { ...EMPTY_REGISTER_FILTER, statusId: '__open__' }, reg.statuses).map((e) => e.markupId),
    ['m-1', 'm-3'],
  );

  assert.deepEqual(
    filterRegisterEntries(reg.entries, { ...EMPTY_REGISTER_FILTER, statusId: '__closed__' }, reg.statuses).map((e) => e.markupId),
    ['m-2'],
  );

  assert.deepEqual(
    filterRegisterEntries(reg.entries, { ...EMPTY_REGISTER_FILTER, discipline: 'Structural' }, reg.statuses).map((e) => e.markupId),
    ['m-2'],
  );

  assert.deepEqual(
    filterRegisterEntries(reg.entries, { ...EMPTY_REGISTER_FILTER, ticked: 'yes' }, reg.statuses).map((e) => e.markupId),
    ['m-2'],
  );

  assert.deepEqual(
    filterRegisterEntries(reg.entries, { ...EMPTY_REGISTER_FILTER, onlyIssues: true }, reg.statuses).map((e) => e.markupId),
    ['m-1', 'm-2'],
  );

  // Search matches reply text as well as comment/sheet/issue number.
  assert.deepEqual(
    filterRegisterEntries(reg.entries, { ...EMPTY_REGISTER_FILTER, search: '600mm lap' }, reg.statuses).map((e) => e.markupId),
    ['m-2'],
  );
  assert.deepEqual(
    filterRegisterEntries(reg.entries, { ...EMPTY_REGISTER_FILTER, search: '#1' }, reg.statuses).map((e) => e.markupId),
    ['m-1'],
  );
});

test('registerSummaryCounts and registerDisciplines compute expected summaries', () => {
  const reg = sampleRegister();
  assert.deepEqual(registerSummaryCounts(reg.entries, reg.statuses), {
    total: 3,
    open: 2,
    closed: 1,
    ticked: 1,
  });
  assert.deepEqual(registerDisciplines(reg), ['Civil', 'Structural']);
});

test('exportProjectRegisterXlsx exports through default and custom RegisterTemplates', async () => {
  const reg = sampleRegister();

  // Default project register template
  const defaultBytes = exportProjectRegisterXlsx(reg, reg.entries, { exportedAt: '2026-05-15T00:00:00.000Z' });
  const defaultBook = await readWorkbook(defaultBytes);
  assert.deepEqual(
    defaultBook.sheets.map((s) => `${s.name}:${s.state}`),
    ['Register:visible', 'Read me:visible', '_redcolumn:veryHidden'],
  );
  const sheet = defaultBook.sheets[0]!.rows;
  assert.equal(sheet[0]![0], 'Project comment register');
  assert.equal(sheet[1]![2], 'KR-01 — Kestrel Road');
  assert.equal(sheet[2]![2], '2026-05-15');
  const header = sheet[4]!;
  assert.equal(header[0], 'Item No');
  assert.equal(header[1], 'Document');
  assert.equal(header[2], 'Rev');
  // The revision a comment was raised on sits beside the current one; the one checked closes the row.
  assert.equal(header[3], 'Revision raised on');
  assert.equal(header[6], 'Comment');
  assert.equal(header[14], 'Closed by');
  assert.equal(header[16], 'Revision checked');
  // Row 5 -> m-1: open, from an older server without the new fields, so raised on is its only revision.
  assert.equal(sheet[5]![0], 1);
  assert.equal(sheet[5]![1], 'KR-C-101 — General Arrangement');
  assert.equal(sheet[5]![2], 'A');
  assert.equal(sheet[5]![3], 'A');
  assert.equal(sheet[5]![6], 'Kerb line clashes with pit lid');
  assert.equal(sheet[5]![11], 'Pit moved 300mm east');
  assert.equal(sheet[5]![12], 'Priya Designer');
  assert.equal(sheet[5]![16] ?? '', '');
  // Row 6 -> m-2 (closed): placed now on rev B, raised on rev A, checked on rev B.
  assert.equal(sheet[6]![0], 2);
  assert.equal(sheet[6]![2], 'B');
  assert.equal(sheet[6]![3], 'A');
  assert.equal(sheet[6]![9], 'Closed');
  assert.equal(sheet[6]![13], 'Verified on Rev B');
  assert.equal(sheet[6]![14], 'Sam Lead');
  assert.equal(sheet[6]![15], '2026-05-13');
  assert.equal(sheet[6]![16], 'B');

  // Custom client RegisterTemplate (e.g. starterTemplate with custom status wording)
  const statuses = projectStatusDefs(reg.statuses);
  const customTpl = starterTemplate('client-1', statuses, 1);
  customTpl.name = 'Client Layout';
  customTpl.statuses = customTpl.statuses.map((s) => (s.id === 'closed' ? { ...s, word: 'Closed Out' } : s));

  const customBytes = exportProjectRegisterXlsx(reg, reg.entries.slice(0, 2), {
    template: customTpl,
    exportedAt: '2026-05-15T00:00:00.000Z',
  });
  const customBook = await readWorkbook(customBytes);
  const customSheet = customBook.sheets[0]!.rows;
  assert.equal(customSheet[4]![0], 'Item No');
  assert.equal(customSheet[4]![5], 'Status');
  assert.equal(customSheet[6]![5], 'Closed Out');
});

test('exportProjectRegisterPdf produces a valid PDF for filtered and empty registers', async () => {
  const reg = sampleRegister();

  const bytes = await exportProjectRegisterPdf(reg, reg.entries, {
    exportedAt: '2026-05-15T00:00:00.000Z',
    filterSummary: 'Civil',
  });
  const pdf = await PDFDocument.load(bytes);
  assert.ok(pdf.getPageCount() >= 1);
  assert.match(pdf.getTitle() ?? '', /Kestrel Road/);

  const emptyBytes = await exportProjectRegisterPdf(reg, [], { exportedAt: '2026-05-15T00:00:00.000Z' });
  const emptyPdf = await PDFDocument.load(emptyBytes);
  assert.equal(emptyPdf.getPageCount(), 1);
});

test('registerFileName sanitizes invalid filename characters', () => {
  assert.equal(registerFileName('Kestrel / Road: Stage 2', 'xlsx'), 'Kestrel _ Road_ Stage 2 Comment Register.xlsx');
  assert.equal(registerFileName('Kestrel Road', 'pdf', 'Client A'), 'Kestrel Road Client A.pdf');
});
