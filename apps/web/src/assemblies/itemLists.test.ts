import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ProductList } from '@nb/markup';
import { editedLists, linkProductList, mergeEditedLists, withoutUnusedBlankRecords } from './itemLists.ts';

const list = (id: string, records: string[] = []): ProductList => ({ id, name: id, columns: [], records: records.map((r) => ({ id: r, values: {} })) });

test('picking a list links to its first record', () => {
  const lists = [list('a', ['r1', 'r2'])];
  assert.deepEqual(linkProductList(lists, 'a'), { listRef: { listId: 'a', recordId: 'r1' }, lists });
});

test('picking a list with no records yet still links, to a blank record added to it', () => {
  const lists = [list('a'), list('b', ['r'])];
  const out = linkProductList(lists, 'a', () => 'new');
  assert.deepEqual(out.listRef, { listId: 'a', recordId: 'new' });
  assert.deepEqual(out.lists[0]!.records, [{ id: 'new', values: {} }]);
  assert.equal(out.lists[1], lists[1]);
  assert.deepEqual(lists[0]!.records, [], 'the original list is not changed');
});

test('picking nothing, or a list that is gone, clears the link', () => {
  const lists = [list('a')];
  assert.deepEqual(linkProductList(lists, ''), { listRef: undefined, lists });
  assert.deepEqual(linkProductList(lists, 'zz'), { listRef: undefined, lists });
});

test('changed and new lists are saved with the items, and replace the document’s copy', () => {
  const before = [list('a'), list('b', ['r'])];
  const after = [{ ...before[0]!, records: [{ id: 'x', values: {} }] }, before[1]!, list('c')];
  const edited = editedLists(before, after);
  assert.deepEqual(edited.map((l) => l.id), ['a', 'c']);
  assert.deepEqual(mergeEditedLists(before, edited).map((l) => [l.id, l.records.length]), [['a', 1], ['b', 1], ['c', 0]]);
});

test('a blank record added for a list the item no longer uses is not saved', () => {
  const before = [list('a'), list('b')];
  const tried = linkProductList(before, 'a', () => 'tmp').lists;
  const item = { id: 'i', name: 'Bolts', category: 'material' as const, unit: 'ea', listRef: { listId: 'b', recordId: 'x' } };
  const after = withoutUnusedBlankRecords(before, tried, [item]);
  assert.deepEqual(after[0]!.records, []);
  assert.deepEqual(editedLists(before, after), []);
  // Still linked: kept.
  const kept = withoutUnusedBlankRecords(before, tried, [{ ...item, listRef: { listId: 'a', recordId: 'tmp' } }]);
  assert.deepEqual(kept[0]!.records.map((r) => r.id), ['tmp']);
});
