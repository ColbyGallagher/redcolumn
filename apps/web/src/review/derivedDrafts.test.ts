import assert from 'node:assert/strict';
import test from 'node:test';
import type { Markup } from '@nb/markup';
import {
  fileOwnMarkups,
  isDerivedDraftId,
  issueAttemptFor,
  issueFile,
  leftOutOfIssue,
  newDraftId,
  readDraft,
  suggestSummary,
  unissuedDraftsOf,
  writeDraft,
  type DerivedDraft,
} from './derivedDrafts.ts';

function memory() {
  const kept = new Map<string, string>();
  return { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v) };
}

const draft: DerivedDraft = {
  origin: 'https://review.example.test',
  userId: 'u-ada',
  projectId: 'p-1',
  documentId: 'd-1',
  documentNumber: 'S-200',
  sourceRevisionId: 'r-a',
  sourceLabel: 'A',
};

const markup = (id: string, extra: Partial<Markup> = {}): Markup =>
  ({ id, type: 'rect', pageIndex: 0, points: [[0, 0], [10, 10]], style: { stroke: '#dc2626', fill: null, width: 1, opacity: 1 }, author: 'Ada', createdAt: 1, ...extra }) as Markup;

test('a working copy has an id no library or server document has', () => {
  assert.equal(isDerivedDraftId(newDraftId()), true);
  assert.equal(isDerivedDraftId('server:d-1:r-a'), false);
  assert.equal(isDerivedDraftId('9f86d081884c7d65'), false);
  assert.notEqual(newDraftId(), newDraftId());
});

test('what a working copy was made from is kept, found again and forgotten', () => {
  const storage = memory();
  assert.equal(readDraft('derived-draft:1', storage), null);
  writeDraft('derived-draft:1', draft, storage);
  writeDraft('derived-draft:2', { ...draft, issuedLabel: 'B' }, storage);
  writeDraft('derived-draft:3', { ...draft, userId: 'u-ben' }, storage);
  writeDraft('derived-draft:4', { ...draft, sourceRevisionId: 'r-b' }, storage);
  writeDraft('derived-draft:5', { ...draft, origin: 'https://other.example.test' }, storage);
  assert.deepEqual(readDraft('derived-draft:1', storage), draft);
  // Only this person's, on this server, from this revision, not yet issued.
  assert.deepEqual(unissuedDraftsOf(draft, storage), ['derived-draft:1']);
  writeDraft('derived-draft:1', null, storage);
  assert.equal(readDraft('derived-draft:1', storage), null);
  assert.deepEqual(unissuedDraftsOf(draft, storage), []);
});

test('damaged storage reads as no working copies', () => {
  const storage = memory();
  storage.setItem('nb.derivedDrafts', '{not json');
  assert.equal(readDraft('derived-draft:1', storage), null);
});

test('only markups standing for the file own annotations are the file’s', () => {
  const markups = [
    markup('pdf-0-0', { pdfAnnot: { index: 0 } as Markup['pdfAnnot'] }),
    // A copy of it: same link, another id.
    markup('copy', { pdfAnnot: { index: 0, id: 'pdf-0-0' } as Markup['pdfAnnot'] }),
    // A link to an annotation that was never read from this page.
    markup('stray', { pageIndex: 1, pdfAnnot: { index: 0 } as Markup['pdfAnnot'] }),
    markup('space', { type: 'space', pdfAnnot: { index: 2, space: true } as Markup['pdfAnnot'] }),
    markup('added'),
    markup('redact', { type: 'redaction' }),
  ];
  const imported = { 0: [0] };
  const spaces = { 0: [2] };
  assert.deepEqual(fileOwnMarkups(markups, imported, spaces).map((m) => m.id), ['pdf-0-0', 'space']);
  // copy, stray and added are left out; the redaction is counted on its own.
  assert.deepEqual(leftOutOfIssue(markups, imported, spaces), { added: 3, unappliedRedactions: 1 });
});

test('the suggested note lists each step once, oldest first, within the limit', () => {
  // As the undo history gives them: newest first.
  assert.equal(suggestSummary([{ label: 'Redact' }, { label: 'Crop pages' }, { label: 'Redact' }, { label: 'Rotate page' }]), 'Rotate page, Redact, Crop pages');
  assert.equal(suggestSummary([]), '');
  const long = 'x'.repeat(300);
  assert.equal(suggestSummary([{ label: 'y'.repeat(300) }, { label: long }]), long);
});

test('trying again sends the very same file, and a changed draft builds a new one', async () => {
  let builds = 0;
  // Writing a PDF stamps the time, so two builds of one draft need not be the same bytes.
  const build = async () => new File([`build ${++builds}`], 'S-200.pdf');
  const first = issueAttemptFor(null, 'B, as it is');
  assert.equal(await (await issueFile(first, build)).text(), 'build 1');
  const again = issueAttemptFor(first, 'B, as it is');
  assert.equal(again, first);
  assert.equal(await (await issueFile(again, build)).text(), 'build 1');
  const changed = issueAttemptFor(again, 'B, changed since');
  assert.deepEqual(changed.upload, {});
  assert.equal(await (await issueFile(changed, build)).text(), 'build 2');
});
