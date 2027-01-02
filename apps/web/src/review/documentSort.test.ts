import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { DocumentSummary, RevisionSummary } from './documentsApi.ts';
import { DEFAULT_SORT, documentName, fileNameOf, latestReady, sideBySide, nextSort, rememberedSort, rememberSort, sortDocuments, type Sort } from './documentSort.ts';

const revision = (label: string, pageCount = 1, over: Partial<RevisionSummary> = {}): RevisionSummary => ({
  id: `r-${label}`,
  label,
  fileSize: 1,
  pageCount,
  processingStatus: 'ready',
  processingError: null,
  createdAt: null,
  ...over,
});

const doc = (number: string, revisions: RevisionSummary[], over: Partial<DocumentSummary> = {}): DocumentSummary => ({
  id: number,
  number,
  title: `${number}.pdf`,
  revisions,
  ...over,
});

const DOCS = [
  doc('S-10', [revision('2', 3)], { comments: { open: 1, total: 4 } }),
  doc('S-2', [revision('1', 9), revision('10', 12)], { comments: { open: 1, total: 2 } }),
  doc('S-1', [revision('9', 1)], { comments: { open: 0, total: 7 } }),
  // Still being read, and with comments not known.
  doc('S-3', [revision('3', 0, { processingStatus: 'processing' })]),
];

const order = (sort: Sort) => sortDocuments(DOCS, sort).map((d) => d.number);

describe('the order of the documents table', () => {
  it('counts numbers inside names as numbers', () => {
    assert.deepEqual(order(DEFAULT_SORT), ['S-1', 'S-2', 'S-3', 'S-10']);
    assert.deepEqual(order({ key: 'file', direction: 'descending' }), ['S-10', 'S-3', 'S-2', 'S-1']);
  });

  it('sorts by the latest revision’s label, as a number', () => {
    // Latest labels: S-10 2, S-2 10, S-1 9, S-3 3.
    assert.deepEqual(order({ key: 'revision', direction: 'ascending' }), ['S-10', 'S-3', 'S-1', 'S-2']);
  });

  it('sorts by pages of the latest revision, one not read yet last either way', () => {
    assert.deepEqual(order({ key: 'pages', direction: 'ascending' }), ['S-1', 'S-10', 'S-2', 'S-3']);
    assert.deepEqual(order({ key: 'pages', direction: 'descending' }), ['S-2', 'S-10', 'S-1', 'S-3']);
  });

  it('sorts by open comments then all, unknown ones last either way', () => {
    assert.deepEqual(order({ key: 'comments', direction: 'ascending' }), ['S-1', 'S-2', 'S-10', 'S-3']);
    assert.deepEqual(order({ key: 'comments', direction: 'descending' }), ['S-10', 'S-2', 'S-1', 'S-3']);
  });

  it('turns a column round when its header is pressed again', () => {
    assert.deepEqual(nextSort(DEFAULT_SORT, 'file'), { key: 'file', direction: 'descending' });
    assert.deepEqual(nextSort({ key: 'file', direction: 'descending' }, 'pages'), { key: 'pages', direction: 'ascending' });
  });

  it('remembers the order chosen', () => {
    rememberSort({ key: 'pages', direction: 'descending' });
    assert.deepEqual(rememberedSort(), { key: 'pages', direction: 'descending' });
  });
});

describe('the names in a row', () => {
  it('shows the latest file’s name, and the document’s own where there is none', () => {
    assert.equal(fileNameOf(doc('A-1', [revision('1', 1, { fileName: 'old.pdf' }), revision('2', 1, { fileName: 'new.pdf' })])), 'new.pdf');
    assert.equal(fileNameOf(doc('A-1', [revision('1')], { title: 'Roof plan' })), 'Roof plan');
    assert.equal(fileNameOf(doc('A-1', [], { title: '' })), 'A-1');
  });

  it('gives the number under it, with the name only where that says more', () => {
    assert.deepEqual(documentName(doc('A-1', [revision('1', 1, { fileName: 'A-1 roof.pdf' })], { title: 'A-1 roof.pdf' }), 'A-1 roof.pdf'), ['A-1']);
    assert.deepEqual(documentName(doc('A-1', [revision('1', 1, { fileName: 'A-1 roof.pdf' })], { title: 'Roof plan' }), 'A-1 roof.pdf'), ['A-1', 'Roof plan']);
  });
});

describe('the revision a document opens at', () => {
  it('is the newest the server has read', () => {
    const reading = revision('3', 0, { processingStatus: 'processing' });
    assert.equal(latestReady(doc('A', [revision('1'), revision('2'), reading]))?.label, '2');
    assert.equal(latestReady(doc('A', [revision('1'), revision('2')]))?.label, '2');
    assert.equal(latestReady(doc('A', [reading])), null);
    assert.equal(latestReady(doc('A', [])), null);
  });
});

describe('two documents side by side', () => {
  it('are taken in the order given, each at the newest revision read', () => {
    const a = doc('A', [revision('1'), revision('2', 0, { processingStatus: 'processing' })]);
    const b = doc('B', [revision('3')]);
    assert.deepEqual(sideBySide([b, a])?.map((p) => [p.document.number, p.revision.label]), [['B', '3'], ['A', '1']]);
  });

  it('need two, each with something to open', () => {
    const read = doc('A', [revision('1')]);
    const unread = doc('B', [revision('1', 0, { processingStatus: 'failed' })]);
    assert.equal(sideBySide([read, unread]), null);
    assert.equal(sideBySide([read]), null);
    assert.equal(sideBySide([read, read, read]), null);
  });
});
