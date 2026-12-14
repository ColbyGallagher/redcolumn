import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_STYLES, type Markup } from '@nb/markup';
import { DEFAULT_SCALE } from '@nb/measure';
import { buildRows, cachedCells, cellsFor, type CellCache, type CellContext } from './listColumns.ts';

const markup = (id: string, subject: string, extra: Partial<Markup> = {}): Markup => ({
  id,
  type: 'rect',
  pageIndex: 0,
  points: [
    [0, 0],
    [10, 10],
  ],
  style: DEFAULT_STYLES.rect,
  author: 'Reviewer',
  createdAt: 1,
  modifiedAt: 1,
  status: 'none',
  subject,
  ...extra,
});

const context = (idLabel?: (m: Markup) => string | null): CellContext => ({ scaleOf: () => DEFAULT_SCALE, sheets: {}, statuses: [], columns: [], idLabel });

test('a markup seen before gets its cells from the cache, an edited one has them worked out again', () => {
  const ctx = context();
  const cache: CellCache = new WeakMap();
  const a = markup('a', 'Door');
  const first = cachedCells(a, ctx, cache);
  assert.equal(cachedCells(a, ctx, cache), first);
  assert.deepEqual(first, cellsFor(a, ctx));
  // An edit makes a new markup object, which is not in the cache.
  const edited = { ...a, subject: 'Window' };
  assert.equal(cachedCells(edited, ctx, cache).subject!.text, 'Window');
});

test('rows built with a cache are the same as rows built without one', () => {
  const ctx = context();
  const cache: CellCache = new WeakMap();
  const markups = [markup('a', 'Door', { createdAt: 2 }), markup('b', 'Wall', { createdAt: 1 }), markup('c', 'Arch', { createdAt: 3 })];
  const sort = { key: 'subject', dir: 'asc' as const };
  const plain = buildRows(markups, ctx, {}, sort);
  buildRows(markups, ctx, {}, sort, null, cache);
  const cached = buildRows(markups, ctx, {}, sort, null, cache);
  assert.deepEqual(
    cached.map((r) => [r.markup.id, r.cells]),
    plain.map((r) => [r.markup.id, r.cells]),
  );
  assert.deepEqual(
    cached.map((r) => r.markup.id),
    ['c', 'a', 'b'],
  );
});

test("a cached markup's temporary ID follows the live session, which can number it without editing it", () => {
  let label: string | null = 'T1';
  const ctx = context(() => label);
  const cache: CellCache = new WeakMap();
  const a = markup('a', 'Door');
  assert.equal(cachedCells(a, ctx, cache).seq!.text, 'T1');
  label = 'T2';
  assert.equal(cachedCells(a, ctx, cache).seq!.text, 'T2');
  label = null;
  assert.equal(cachedCells(a, ctx, cache).seq!.text, '');
});
