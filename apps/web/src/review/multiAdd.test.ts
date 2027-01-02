import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { DocumentSummary } from './documentsApi.ts';
import { addAs, matchingDocument, numberFromName, planAdd, problemOf } from './multiAdd.ts';

const doc = (number: string, fileName: string, labels = ['1']): DocumentSummary => ({
  id: number,
  number,
  title: fileName,
  revisions: labels.map((label) => ({
    id: `${number}-${label}`,
    label,
    fileName,
    fileSize: 1,
    pageCount: 1,
    processingStatus: 'ready',
    processingError: null,
    createdAt: null,
  })),
});

const DOCS = [doc('S-101', 'S-101.pdf', ['1', '2']), doc('A-200-plan', 'A-200 plan rev A.pdf', ['A'])];

const file = (name: string, size = 10, type = 'application/pdf') => ({ name, size, type, lastModified: 1 });

describe('matching a file to a document', () => {
  it('gives a file the number the server would', () => {
    assert.equal(numberFromName('S-101 roof (final).pdf'), 'S-101-roof-final');
  });

  it('matches by number or file name, with or without the revision at the end', () => {
    for (const name of ['S-101.pdf', 's-101.PDF', 'S-101 rev 3.pdf', 'S-101_R3.pdf', 'S-101 (Rev C).pdf']) {
      assert.equal(matchingDocument(name, DOCS)?.number, 'S-101', name);
    }
    assert.equal(matchingDocument('A-200 plan rev B.pdf', DOCS)?.number, 'A-200-plan');
  });

  it('suggests nothing for another drawing, or where two would do', () => {
    assert.equal(matchingDocument('S-102.pdf', DOCS), null);
    assert.equal(matchingDocument('S-101 roof.pdf', DOCS), null);
    assert.equal(matchingDocument('B-1.pdf', [doc('B-1-old', 'B-1 rev A.pdf'), doc('B-1-new', 'B-1 rev B.pdf')]), null);
  });
});

describe('the list to check before adding several files', () => {
  it('names and leaves out what is not a PDF, is empty or is there twice', () => {
    const { items, skipped } = planAdd(
      [file('new.pdf'), file('notes.docx', 10, 'application/msword'), file('New.pdf'), file('blank.pdf', 0)],
      DOCS,
    );
    assert.deepEqual(items.map((i) => i.file.name), ['new.pdf']);
    assert.deepEqual(skipped, [
      { name: 'notes.docx', reason: 'not-pdf' },
      { name: 'New.pdf', reason: 'duplicate' },
      { name: 'blank.pdf', reason: 'empty' },
    ]);
  });

  it('starts a match as that document’s next revision, counting those before it in the list', () => {
    const { items } = planAdd([file('S-101 rev 3.pdf'), file('S-101 rev 4.pdf'), file('S-300.pdf')], DOCS);
    assert.deepEqual(
      items.map((i) => [i.documentId, i.label, i.number]),
      [
        ['S-101', '3', 'S-101-rev-3'],
        ['S-101', '4', 'S-101-rev-4'],
        [null, '1', 'S-300'],
      ],
    );
    assert.deepEqual(items.map((i) => problemOf(i, items, DOCS)), [null, null, null]);
    // Files added to the list afterwards count the same way.
    const more = planAdd([file('S-101 rev 5.pdf')], DOCS, items);
    assert.equal(more.items[3]!.label, '5');
  });

  it('says what would be refused', () => {
    const { items } = planAdd([file('S-101.pdf'), file('x.pdf'), file('x.pdf', 20)], DOCS);
    const [match, first, second] = items as [(typeof items)[0], (typeof items)[0], (typeof items)[0]];
    assert.equal(problemOf(first, items, DOCS), 'number-taken');
    assert.equal(problemOf(second, items, DOCS), 'number-taken');
    // Chosen as a new document instead, it wants a number of its own.
    const asNew = addAs(match, null, items);
    assert.deepEqual([asNew.label, problemOf(asNew, [asNew], DOCS)], ['1', 'number-taken']);
    assert.equal(problemOf({ ...asNew, number: ' ' }, [], DOCS), 'no-number');
    assert.equal(problemOf({ ...match, label: '2' }, items, DOCS), 'label-taken');
    assert.equal(problemOf({ ...match, label: '' }, items, DOCS), 'no-label');
  });
});
