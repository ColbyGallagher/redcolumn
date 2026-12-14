import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_STYLES, MarkupStore, type Markup } from '@nb/markup';
import { composeChanges, diffSnapshots, revertChanges, snapshot, type MarkupChange } from './messageUndo.ts';

const open = () => MarkupStore.open(`message-undo-${Math.random()}`, { persist: false });

function rect(id: string, extra: Partial<Markup> = {}): Markup {
  return { id, type: 'rect', pageIndex: 0, points: [[0, 0], [10, 10]], style: { ...DEFAULT_STYLES.rect }, status: 'none', author: 'A', createdAt: 1, modifiedAt: 1, ...extra };
}

/** Runs `edit` as the assistant's message and returns what it changed. */
function asMessage(store: MarkupStore, edit: () => void): MarkupChange[] {
  const before = snapshot(store);
  store.checkpoint();
  edit();
  store.checkpoint();
  return diffSnapshots(before, snapshot(store));
}

test('an added markup is removed by Undo and comes back with Redo', async () => {
  const store = await open();
  const changes = asMessage(store, () => store.add(rect('a', { subject: 'AI box' })));
  assert.deepEqual(changes.map((c) => [c.id, c.before, c.after?.subject]), [['a', null, 'AI box']]);
  assert.deepEqual(revertChanges(store, changes, 'undo'), { applied: 1, skipped: [] });
  assert.equal(store.get('a'), undefined);
  assert.deepEqual(revertChanges(store, changes, 'redo'), { applied: 1, skipped: [] });
  assert.equal(store.get('a')?.subject, 'AI box');
});

test('a changed markup gets its old value back; Undo twice changes nothing more', async () => {
  const store = await open();
  store.add(rect('a', { subject: 'Old' }));
  const changes = asMessage(store, () => store.update('a', { subject: 'New' }));
  assert.equal(changes.length, 1);
  revertChanges(store, changes, 'undo');
  assert.equal(store.get('a')?.subject, 'Old');
  assert.deepEqual(revertChanges(store, changes, 'undo'), { applied: 0, skipped: [] });
  revertChanges(store, changes, 'redo');
  assert.equal(store.get('a')?.subject, 'New');
});

test('a deleted markup is put back by Undo and deleted again by Redo', async () => {
  const store = await open();
  store.add(rect('a'));
  const changes = asMessage(store, () => store.remove(['a']));
  revertChanges(store, changes, 'undo');
  assert.ok(store.get('a'));
  revertChanges(store, changes, 'redo');
  assert.equal(store.get('a'), undefined);
});

test('a field the person changed afterwards is kept; the message’s other fields still revert', async () => {
  const store = await open();
  store.add(rect('a', { subject: 'Old', comment: 'old note' }));
  const changes = asMessage(store, () => store.update('a', { subject: 'AI', comment: 'AI note' }));
  store.update('a', { comment: 'my note', layer: 'Walls' });
  const report = revertChanges(store, changes, 'undo');
  assert.deepEqual(report, { applied: 1, skipped: [{ id: 'a', reason: 'changedSince' }] });
  const m = store.get('a')!;
  assert.equal(m.subject, 'Old');
  assert.equal(m.comment, 'my note');
  assert.equal(m.layer, 'Walls');
});

test('only the same field changed since: nothing is written and it is reported', async () => {
  const store = await open();
  store.add(rect('a', { subject: 'Old' }));
  const changes = asMessage(store, () => store.update('a', { subject: 'AI' }));
  store.update('a', { subject: 'Mine' });
  assert.deepEqual(revertChanges(store, changes, 'undo'), { applied: 0, skipped: [{ id: 'a', reason: 'changedSince' }] });
  assert.equal(store.get('a')?.subject, 'Mine');
});

test('a field the message added is removed by Undo', async () => {
  const store = await open();
  store.add(rect('a'));
  const changes = asMessage(store, () => store.update('a', { comment: 'AI note' }));
  revertChanges(store, changes, 'undo');
  assert.equal(store.get('a')?.comment, undefined);
});

test('an AI markup the person deleted since is skipped as gone; one edited since is still removed', async () => {
  const store = await open();
  const changes = asMessage(store, () => {
    store.add(rect('a'));
    store.add(rect('b'));
  });
  store.remove(['a']);
  store.update('b', { subject: 'Moved by me' });
  assert.deepEqual(revertChanges(store, changes, 'undo'), { applied: 1, skipped: [{ id: 'a', reason: 'gone' }] });
  assert.equal(store.get('b'), undefined);
});

test('Redo of an add whose id is back already is skipped; locked markups are left alone', async () => {
  const store = await open();
  const added = asMessage(store, () => store.add(rect('a')));
  assert.deepEqual(revertChanges(store, added, 'redo'), { applied: 0, skipped: [{ id: 'a', reason: 'exists' }] });
  store.add(rect('l', { subject: 'Old' }));
  const changed = asMessage(store, () => store.update('l', { subject: 'AI' }));
  store.update('l', { locked: true });
  assert.deepEqual(revertChanges(store, changed, 'undo'), { applied: 0, skipped: [{ id: 'l', reason: 'locked' }] });
  assert.equal(store.get('l')?.subject, 'AI');
});

test('Undo of a message is one ordinary undo step', async () => {
  const store = await open();
  store.add(rect('keep'));
  const changes = asMessage(store, () => {
    store.add(rect('a'));
    store.update('keep', { subject: 'AI' });
  });
  revertChanges(store, changes, 'undo');
  assert.equal(store.get('a'), undefined);
  assert.equal(store.get('keep')?.subject, undefined);
  assert.deepEqual(store.undo(), { ok: true });
  assert.ok(store.get('a'));
  assert.equal(store.get('keep')?.subject, 'AI');
});

test('composeChanges joins tool steps: add then update is one add, add then delete is nothing', () => {
  const a1 = rect('a');
  const a2 = rect('a', { subject: 'Final' });
  const b0 = rect('b');
  const b1 = rect('b', { subject: 'Edited' });
  const c0 = rect('c');
  const composed = composeChanges(
    [
      { id: 'a', before: null, after: a1 },
      { id: 'b', before: b0, after: b1 },
      { id: 'c', before: null, after: c0 },
    ],
    [
      { id: 'a', before: a1, after: a2 },
      { id: 'b', before: b1, after: null },
      { id: 'c', before: c0, after: null },
    ],
  );
  assert.deepEqual(composed, [
    { id: 'a', before: null, after: a2 },
    { id: 'b', before: b0, after: null },
  ]);
  // Changed and changed back is no change.
  assert.deepEqual(composeChanges([{ id: 'b', before: b0, after: b1 }], [{ id: 'b', before: b1, after: { ...b0, modifiedAt: 99 } }]), []);
});

test('diffSnapshots ignores the store’s modifiedAt stamp and key order', () => {
  const a = rect('a', { subject: 'S', comment: 'C' });
  const reordered = { comment: 'C', ...rect('a'), subject: 'S', modifiedAt: 5 } as Markup;
  assert.deepEqual(diffSnapshots(new Map([['a', a]]), new Map([['a', reordered]])), []);
});
