import { test } from 'node:test';
import assert from 'node:assert/strict';
import { itemsFrom, removeCountItems, splitCount } from './countSplit.ts';
import { DEFAULT_STYLES, type Markup, type Point } from './model.ts';

const pts = (n: number): Point[] => Array.from({ length: n }, (_, i) => [i * 10, i * 5]);
const count = (n: number): Markup => ({
  id: 'orig',
  type: 'count',
  pageIndex: 2,
  points: pts(n),
  subject: 'Sockets',
  comment: 'check',
  layer: 'L1',
  style: { ...DEFAULT_STYLES.count, stroke: '#112233' },
  status: 'none',
  author: 'Tester',
  createdAt: 1,
  modifiedAt: 1,
});

test('split from item 4 of 6 moves items 4 to 6 and keeps 1 to 3', () => {
  const m = count(6);
  const idx = itemsFrom(m, 3);
  assert.deepEqual(idx, [3, 4, 5]);
  const r = splitCount(m, idx, 'new', 99)!;
  assert.deepEqual(r.keep, [[0, 0], [10, 5], [20, 10]]);
  assert.deepEqual(r.moved.points, [[30, 15], [40, 20], [50, 25]]);
});

test('split by selected takes items 3, 7, 12 and 15 of 15 and leaves 11', () => {
  const m = count(15);
  const r = splitCount(m, [2, 6, 11, 14], 'new', 99)!;
  assert.equal(r.moved.points.length, 4);
  assert.equal(r.keep.length, 11);
  assert.deepEqual(r.moved.points, [[20, 10], [60, 30], [110, 55], [140, 70]]);
  assert.deepEqual(r.keep.slice(0, 3), [[0, 0], [10, 5], [30, 15]]);
});

test('the new count looks like the original and has its own id and time', () => {
  const m = count(4);
  const { moved } = splitCount(m, [1], 'new', 99)!;
  assert.equal(moved.id, 'new');
  assert.equal(moved.createdAt, 99);
  assert.equal(moved.modifiedAt, 99);
  assert.equal(moved.subject, 'Sockets');
  assert.equal(moved.comment, 'check');
  assert.equal(moved.layer, 'L1');
  assert.equal(moved.pageIndex, 2);
  assert.deepEqual(moved.style, m.style);
  assert.notEqual(moved.style, m.style);
});

test('the new count is not in the original group and has none of its replies', () => {
  const m: Markup = { ...count(4), groupId: 'g1', replies: [{ id: 'r', author: 'A', text: 'hi', createdAt: 1 } as never] };
  const { moved } = splitCount(m, [1], 'new', 99)!;
  assert.equal(moved.groupId, undefined);
  assert.equal(moved.replies, undefined);
});

test('the original is not changed', () => {
  const m = count(5);
  const before = structuredClone(m);
  const r = splitCount(m, [0, 4], 'new', 99)!;
  assert.deepEqual(m, before);
  r.moved.points[0]![0] = 999;
  assert.deepEqual(m, before);
});

test('splits that would leave a count empty, or are not counts, do nothing', () => {
  const m = count(3);
  assert.equal(splitCount(m, [], 'n', 1), null);
  assert.equal(splitCount(m, [0, 1, 2], 'n', 1), null);
  assert.equal(splitCount(m, [7, -1], 'n', 1), null);
  assert.deepEqual(itemsFrom(m, 0), []);
  assert.deepEqual(itemsFrom(m, 3), []);
  assert.equal(splitCount({ ...m, type: 'polyline' }, [1], 'n', 1), null);
});

test('repeated indices count once', () => {
  const r = splitCount(count(4), [1, 1, 1], 'n', 1)!;
  assert.equal(r.moved.points.length, 1);
  assert.equal(r.keep.length, 3);
});

test('removing item 5 of 12 leaves 11 points, the others in order', () => {
  const m = count(12);
  const left = removeCountItems(m, [4])!;
  assert.equal(left.length, 11);
  assert.deepEqual(left[3], [30, 15]);
  assert.deepEqual(left[4], [50, 25]);
  assert.equal(m.points.length, 12);
});

test('removing several items (items 2 and 4 of 5) keeps the rest in order', () => {
  assert.deepEqual(removeCountItems(count(5), [3, 1, 1]), [[0, 0], [20, 10], [40, 20]]);
});

test('removing is refused for every item, no real item, or a non-count', () => {
  assert.equal(removeCountItems(count(1), [0]), null);
  assert.equal(removeCountItems(count(3), [0, 1, 2]), null);
  assert.equal(removeCountItems(count(3), [3, -1]), null);
  assert.equal(removeCountItems({ ...count(3), type: 'rect' }, [0]), null);
});
