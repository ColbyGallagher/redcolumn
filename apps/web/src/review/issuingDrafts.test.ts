import assert from 'node:assert/strict';
import test from 'node:test';
import type { Markup } from '@nb/markup';
import { draftSnapshot, isIssuing, isIssuingFor, notBeingIssued, onIssuingChanged, startIssuing, tidyIssuedCopy, watchIssuing, type IssuingStore } from './issuingDrafts.ts';

function fakeStore() {
  const markups: Markup[] = [];
  const history: { label: string; at: number }[] = [];
  const sheets: Record<number, { number: string; source: string }> = {};
  const store: IssuingStore = {
    all: () => markups,
    undoHistory: () => history,
    allSheets: () => sheets,
    importedAnnotations: () => ({}),
    importedSpaces: () => ({}),
    scaleFor: () => null as never,
    allViewports: () => [],
    allLinks: () => [],
    allScales: () => ({}),
    editedGeo: () => ({}),
    places: () => [],
    outlineImported: () => false,
    bookmarks: () => [],
    columnSet: () => ({ columns: [], statuses: [] }),
  };
  return { store, markups, history, sheets };
}

/** Runs the tidy-up, saying what it decided and whether it deleted. */
async function tidy(sent: ReturnType<typeof draftSnapshot>, now: () => ReturnType<typeof draftSnapshot>) {
  let removed = false;
  const copy = await tidyIssuedCopy(sent, async () => now(), async () => void (removed = true));
  return { copy, removed };
}

test('a working copy left as it was sent is deleted', async () => {
  const { store } = fakeStore();
  assert.deepEqual(await tidy(draftSnapshot('aaa', store), () => draftSnapshot('aaa', store)), { copy: 'deleted', removed: true });
});

test('a page operation made while it was being sent keeps the copy', async () => {
  const { store } = fakeStore();
  assert.deepEqual(await tidy(draftSnapshot('aaa', store), () => draftSnapshot('bbb', store)), { copy: 'changed', removed: false });
});

test('a markup added while it was being sent keeps the copy', async () => {
  const { store, markups } = fakeStore();
  const sent = draftSnapshot('aaa', store);
  markups.push({ id: 'm1', type: 'rect' } as Markup);
  assert.deepEqual(await tidy(sent, () => draftSnapshot('aaa', store)), { copy: 'changed', removed: false });
});

test('an undoable step taken, or a sheet number typed, while it was being sent keeps the copy', async () => {
  const stepped = fakeStore();
  const before = draftSnapshot('aaa', stepped.store);
  stepped.history.push({ label: 'Reject link', at: 5 });
  assert.equal((await tidy(before, () => draftSnapshot('aaa', stepped.store))).copy, 'changed');
  const typed = fakeStore();
  const untyped = draftSnapshot('aaa', typed.store);
  typed.sheets[0] = { number: 'A-101', source: 'manual' };
  assert.equal((await tidy(untyped, () => draftSnapshot('aaa', typed.store))).copy, 'changed');
});

test('a sheet number detected while it was being sent does not keep the copy', async () => {
  const { store, sheets } = fakeStore();
  const sent = draftSnapshot('aaa', store);
  sheets[0] = { number: 'A-101', source: 'text' };
  assert.equal((await tidy(sent, () => draftSnapshot('aaa', store))).copy, 'deleted');
});

test('a copy that cannot be checked or deleted is reported, not thrown', async () => {
  const { store } = fakeStore();
  const sent = draftSnapshot('aaa', store);
  const fail = async () => {
    throw new Error('storage failed');
  };
  assert.equal(await tidyIssuedCopy(sent, async () => sent, fail), 'failed');
  let removed = false;
  assert.equal(await tidyIssuedCopy(sent, fail, async () => void (removed = true)), 'failed');
  assert.equal(removed, false);
});

test('a working copy being sent counts as an upload and cannot be discarded', () => {
  const ada = { origin: 'https://review.northbridge.example', userId: 'ada' };
  let heard = 0;
  const stop = onIssuingChanged(() => void heard++);
  const run = startIssuing('derived-draft:1', ada, fakeStore().store);
  assert.equal(isIssuing('derived-draft:1'), true);
  assert.equal(isIssuingFor(ada), true);
  assert.equal(isIssuingFor({ ...ada, userId: 'grace' }), false);
  assert.deepEqual(notBeingIssued(['derived-draft:1', 'derived-draft:2']), ['derived-draft:2']);
  run.done();
  assert.equal(isIssuing('derived-draft:1'), false);
  assert.equal(isIssuingFor(ada), false);
  assert.deepEqual(notBeingIssued(['derived-draft:1', 'derived-draft:2']), ['derived-draft:1', 'derived-draft:2']);
  assert.equal(heard, 2);
  stop();
});

test('a copy opened again while it is being sent is checked by its new store', () => {
  const first = fakeStore().store;
  const second = fakeStore().store;
  const run = startIssuing('derived-draft:3', { origin: 'https://review.northbridge.example', userId: 'ada' }, first);
  watchIssuing('derived-draft:3', second);
  assert.equal(run.store(), second);
  run.done();
});
