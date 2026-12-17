import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  describeReleaseSuccess,
  formatIssueNumber,
  issueTempLabel,
  previewItemName,
  previewNumberingNote,
  registerIssueLabel,
} from './issueNumbering.ts';
import { entryToListRowData, filterRegisterEntries, EMPTY_REGISTER_FILTER } from './projectRegister.ts';
import type { ProjectRegisterEntry } from './registerApi.ts';

const DRAFT_ID = '3f9a1c2e-0000-4000-8000-000000000000';

function entry(over: Partial<ProjectRegisterEntry>): ProjectRegisterEntry {
  return {
    markupId: 'm-1',
    issueId: DRAFT_ID,
    issueNumber: null,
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
    label: '',
    comment: 'Kerb line clashes with pit lid',
    text: '',
    color: '#dc2626',
    authorId: 'u-alex',
    authorName: 'Alex Reviewer',
    createdAt: Date.UTC(2026, 4, 10, 9, 0, 0),
    modifiedAt: Date.UTC(2026, 4, 10, 10, 0, 0),
    replies: [],
    closedById: null,
    closedByName: null,
    closedAt: null,
    ...over,
  };
}

describe('issue number display', () => {
  it('shows a number as #12, or plain 12 for the cells of a register file', () => {
    assert.equal(formatIssueNumber(12, DRAFT_ID), '#12');
    assert.equal(formatIssueNumber(12, DRAFT_ID, 'plain'), '12');
  });

  it('shows Draft- and four characters of the id while an issue has no number, the same each time', () => {
    assert.equal(issueTempLabel(DRAFT_ID), 'Draft-3F9A');
    assert.equal(formatIssueNumber(null, DRAFT_ID), 'Draft-3F9A');
    assert.equal(formatIssueNumber(null, DRAFT_ID, 'plain'), 'Draft-3F9A');
    assert.notEqual(issueTempLabel(DRAFT_ID), issueTempLabel('b2c4d6e8-0000-4000-8000-000000000000'));
  });
});

describe('register rows', () => {
  it('labels a row by its issue and leaves a row without an issue empty', () => {
    assert.equal(registerIssueLabel(entry({ issueNumber: 7 })), '#7');
    assert.equal(registerIssueLabel(entry({ issueNumber: null })), 'Draft-3F9A');
    assert.equal(registerIssueLabel(entry({ issueId: null, issueNumber: null })), '');
  });

  it('puts the number, or the temporary label, in the Item No cell of an exported row', () => {
    const numbered = entryToListRowData(entry({ issueNumber: 5 }), []);
    assert.equal(numbered.cells.seq?.text, '5');
    assert.equal(numbered.cells.seq?.num, 5);
    const draft = entryToListRowData(entry({ issueNumber: null }), []);
    assert.equal(draft.cells.seq?.text, 'Draft-3F9A');
    assert.equal(draft.cells.seq?.num, null);
    const noIssue = entryToListRowData(entry({ issueId: null, issueNumber: null }), []);
    assert.equal(noIssue.cells.seq?.text, '');
  });

  it('finds an unnumbered issue by its temporary label', () => {
    const rows = [entry({ markupId: 'm-1' }), entry({ markupId: 'm-2', issueId: 'b2c4d6e8-0000-4000-8000-000000000000' })];
    const found = filterRegisterEntries(rows, { ...EMPTY_REGISTER_FILTER, search: 'draft-3f9a' }, []);
    assert.deepEqual(found.map((e) => e.markupId), ['m-1']);
  });
});

describe('release preview and result', () => {
  it('leads an issue with its label in the preview and says it will be numbered', () => {
    const draft = { kind: 'issue', id: DRAFT_ID, title: 'Pit lid level', issueNumber: null, willBeNumbered: true };
    assert.equal(previewItemName(draft), 'Draft-3F9A Pit lid level');
    assert.equal(previewNumberingNote(draft), 'Will be numbered when released');
    const numbered = { kind: 'issue', id: DRAFT_ID, title: 'Pit lid level', issueNumber: 4, willBeNumbered: false };
    assert.equal(previewItemName(numbered), '#4 Pit lid level');
    assert.equal(previewNumberingNote(numbered), null);
  });

  it('names other items by title, or their id when they have none', () => {
    assert.equal(previewItemName({ kind: 'markup', id: 'm-9', title: 'Cloud' }), 'Cloud');
    assert.equal(previewItemName({ kind: 'markup', id: 'm-9', title: null }), 'm-9');
    assert.equal(previewNumberingNote({ kind: 'markup', id: 'm-9', title: 'Cloud', willBeNumbered: true }), null);
  });

  it('shows the number an issue was given by its release', () => {
    assert.equal(
      describeReleaseSuccess({ kind: 'issue', id: DRAFT_ID, ok: true, rev: 1, number: 12 }),
      'Version v1 released as #12',
    );
    assert.equal(describeReleaseSuccess({ kind: 'issue', id: DRAFT_ID, ok: true, number: 12 }), 'Released as #12');
    assert.equal(describeReleaseSuccess({ kind: 'issue', id: DRAFT_ID, ok: true, rev: 2, number: null }), 'Version v2 released');
    assert.equal(describeReleaseSuccess({ kind: 'markup', id: 'm-9', ok: true, rev: 3 }), 'Version v3 released');
    assert.equal(describeReleaseSuccess({ kind: 'markup', id: 'm-9', ok: true }), 'Released');
  });
});
