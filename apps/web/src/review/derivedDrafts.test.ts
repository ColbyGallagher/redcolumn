import assert from 'node:assert/strict';
import test from 'node:test';
import type { Markup } from '@nb/markup';
import {
  fileOwnMarkups,
  isDerivedDraftId,
  issueAttemptFor,
  issuedFileName,
  issueFile,
  issueKey,
  mayDerive,
  leftOutOfIssue,
  newDraftId,
  readDraft,
  suggestSummary,
  unissuedDraftsOf,
  unissuedDraftsOfPerson,
  writeDraft,
  type DerivedDraft,
  type DraftContents,
} from './derivedDrafts.ts';
import { settleDrafts, settleOrStay, type DraftChoice } from './settleDrafts.ts';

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

const contents = (more: Partial<DraftContents> = {}): DraftContents => ({
  all: () => [],
  importedAnnotations: () => ({}),
  importedSpaces: () => ({}),
  scaleFor: () => ({ metersPerPoint: 0.001, unit: 'm', label: '', feetInches: false, precision: 2 }),
  allViewports: () => [],
  columnSet: () => ({ columns: [], statuses: [] }),
  allLinks: () => [],
  allScales: () => ({}),
  editedGeo: () => ({}),
  places: () => [],
  allSheets: () => ({}),
  outlineImported: () => false,
  bookmarks: () => [],
  ...more,
});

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
  // 100 different steps, oldest "Rotate 100 pages": as many as fit in 500 characters, whole.
  const many = Array.from({ length: 100 }, (_, i) => ({ label: `Rotate ${i + 1} pages` }));
  const note = suggestSummary(many);
  assert.ok(note.startsWith('Rotate 100 pages, Rotate 99 pages, '));
  assert.ok(note.length <= 500 && note.length > 480);
  assert.ok(note.endsWith(' pages'));
});

test('nothing written in a markup goes into the suggested note', () => {
  // The labels the undo history gives markup steps carry the markup's subject.
  const history = [
    { label: 'Comment on Rotate 1 page of liability' },
    { label: 'Move 3 markups' },
    { label: 'Edit text of Back-charge risk' },
    { label: 'Redact' },
    { label: 'Delete Back-charge risk' },
    { label: 'Add Back-charge risk' },
    { label: 'Flattening 2 markups' },
  ];
  assert.equal(suggestSummary(history), 'Flattening 2 markups, Redact');
});

test('the issued file is named after the document, zeros and all', () => {
  assert.equal(issuedFileName('S-200'), 'S-200.pdf');
  assert.equal(issuedFileName(`A/1${String.fromCharCode(92)}2${String.fromCharCode(0)}3`), 'A-1-2-3.pdf');
});

test('a retry is a new upload when anything the file is built from changes', () => {
  const key = (more: Partial<DraftContents> = {}) => issueKey('hash', 'B', 'note', contents(more));
  assert.equal(key(), key());
  const scale = { metersPerPoint: 0.01, unit: 'm' as const, label: '1:100', feetInches: false, precision: 2 };
  for (const [what, changed] of Object.entries<Partial<DraftContents>>({
    viewports: { allViewports: () => [{ id: 'v', pageIndex: 0, name: 'Detail', rect: { x: 0, y: 0, w: 10, h: 10 }, scale }] },
    scales: { allScales: () => ({ 0: scale }) },
    links: { allLinks: () => [{ id: 'l', pageIndex: 0, rect: { x: 0, y: 0, w: 1, h: 1 }, label: 'L', kind: 'sheet', detail: null, targetPage: 1, targetRect: null, confidence: 1, status: 'accepted' }] },
    bookmarks: { outlineImported: () => true, bookmarks: () => [{ id: 'b', title: 'Stair', pageIndex: 0, rect: null, children: [] }] },
    labels: { allSheets: () => ({ 2: { number: 'A-103' } }) },
    places: { places: () => [{ id: 'p', name: 'Plant', pageIndex: 0, rect: null }] },
    statuses: { columnSet: () => ({ columns: [], statuses: [{ id: 's', name: 'Checked', color: '#000000' }] }) },
  })) {
    assert.notEqual(key(changed), key(), what);
  }
});

test('the server’s admins are offered a derived revision, as its project admins are', () => {
  assert.equal(mayDerive('project_admin', { isAdmin: false }), true);
  assert.equal(mayDerive('reviewer', { isAdmin: false }), false);
  assert.equal(mayDerive(null, { isAdmin: true }), true);
  assert.equal(mayDerive('viewer', null), false);
});

test('signing out asks about unissued drafts, and keeps or discards them as told', async () => {
  const storage = memory();
  writeDraft('derived-draft:1', draft, storage);
  writeDraft('derived-draft:2', { ...draft, documentId: 'd-2' }, storage);
  writeDraft('derived-draft:3', { ...draft, issuedLabel: 'B' }, storage);
  writeDraft('derived-draft:4', { ...draft, userId: 'u-ben' }, storage);
  const mine = unissuedDraftsOfPerson(draft, storage);
  assert.deepEqual(mine, ['derived-draft:1', 'derived-draft:2']);

  const run = async (drafts: string[], choice: DraftChoice) => {
    const asked: number[] = [];
    const discarded: string[] = [];
    const signOut = await settleDrafts(drafts, async (count) => (asked.push(count), choice), async (id) => void discarded.push(id));
    return { signOut, asked, discarded };
  };
  assert.deepEqual(await run([], null), { signOut: true, asked: [], discarded: [] });
  assert.deepEqual(await run(mine, 'keep'), { signOut: true, asked: [2], discarded: [] });
  assert.deepEqual(await run(mine, 'discard'), { signOut: true, asked: [2], discarded: mine });
  assert.deepEqual(await run(mine, null), { signOut: false, asked: [2], discarded: [] });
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

test('a draft that cannot be discarded keeps the person signed in, and says why', async () => {
  const discarded: string[] = [];
  const reported: unknown[] = [];
  const broken = new Error('storage failed');
  const signOut = await settleOrStay(
    () =>
      settleDrafts(['one', 'two', 'three'], async () => 'discard', async (id) => {
        if (id === 'two') throw broken;
        discarded.push(id);
      }),
    (err) => reported.push(err),
  );
  assert.equal(signOut, false);
  assert.deepEqual(reported, [broken]);
  assert.deepEqual(discarded, ['one']);
});

test('signing out is not held up, and nothing is reported, when settling the drafts works', async () => {
  const reported: unknown[] = [];
  assert.equal(await settleOrStay(async () => true, (err) => reported.push(err)), true);
  assert.equal(await settleOrStay(async () => false, (err) => reported.push(err)), false);
  assert.deepEqual(reported, []);
});
