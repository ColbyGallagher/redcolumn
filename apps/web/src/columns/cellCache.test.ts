import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_STYLES, type Assembly, type CustomColumn, type Markup } from '@nb/markup';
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

// ---- Stale cache: every input a cell reads must show up in the cells after it changes. ----

/** What a list does for a cell it shows: ask the cache, with the context the list has now. */
const shown = (m: Markup, ctx: CellContext, cache: CellCache, key: string) => cachedCells(m, ctx, cache)[key]!.text;

test('editing any field of a markup changes its cell', () => {
  const ctx: CellContext = { ...context(), columns: [{ id: 'c1', name: 'Room', type: 'text' } as CustomColumn] };
  const cache: CellCache = new WeakMap();
  const a = markup('a', 'Door', { layer: 'L1', comment: 'one', fields: { c1: 'Kitchen' }, locked: false, checked: false });
  const edits: [string, Partial<Markup>, string][] = [
    ['subject', { subject: 'Window' }, 'Window'],
    ['author', { author: 'Other' }, 'Other'],
    ['layer', { layer: 'L2' }, 'L2'],
    ['comment', { comment: 'two' }, 'two'],
    ['page', { pageIndex: 4 }, '5'],
    ['locked', { locked: true }, '🔒'],
    ['checked', { checked: true }, '✓'],
    ['status', { status: 'done' }, 'done'],
    ['raisedRev', { raisedRev: 'B' }, 'B'],
    ['color', { style: { ...DEFAULT_STYLES.rect, stroke: '#123456' } }, '#123456'],
    ['c:c1', { fields: { c1: 'Hall' } }, 'Hall'],
  ];
  const keyOf = (k: string) => (k.startsWith('c:') ? `custom:${k.slice(2)}` : k);
  for (const [k, change, text] of edits) {
    const key = keyOf(k);
    assert.equal(shown({ ...a, ...change }, ctx, cache, key), text, `${k} after the edit`);
    assert.notEqual(shown(a, ctx, cache, key), text, `${k} of the old markup is unchanged`);
  }
});

test('a measurement cell follows the scale and units of the new context', () => {
  const cache: CellCache = new WeakMap();
  const a = markup('a', 'Wall', { type: 'length', style: DEFAULT_STYLES.length, points: [[0, 0], [100, 0]] });
  const ft = { ...context(), scaleOf: () => ({ ...DEFAULT_SCALE, unit: 'ft' as const }) };
  const m = { ...context(), scaleOf: () => ({ ...DEFAULT_SCALE, unit: 'm' as const, metersPerPoint: DEFAULT_SCALE.metersPerPoint * 2 }) };
  const first = cachedCells(a, ft, cache);
  const second = cachedCells(a, m, cache);
  assert.deepEqual(second, cellsFor(a, m));
  assert.notEqual(second.measurement!.text, first.measurement!.text);
  assert.notEqual(second.length!.text, first.length!.text);
  assert.deepEqual(cachedCells(a, ft, cache), cellsFor(a, ft));
});

test('sheets, statuses, columns, formulas, Spaces and assemblies of a new context replace the cached cells', () => {
  const cache: CellCache = new WeakMap();
  const a = markup('a', 'Door', { status: 's1', assemblyId: 'as1', fields: { n: '3' } });
  const base = context();
  assert.equal(shown(a, base, cache, 'sheet'), '');
  assert.equal(shown(a, { ...base, sheets: { 0: { number: 'A-101' } as never } }, cache, 'sheet'), 'A-101');
  assert.equal(shown(a, { ...base, sheets: { 0: { number: 'A-102' } as never } }, cache, 'sheet'), 'A-102');

  assert.equal(shown(a, { ...base, statuses: [{ id: 's1', name: 'Open', color: '#000' } as never] }, cache, 'status'), 'Open');
  assert.equal(shown(a, { ...base, statuses: [{ id: 's1', name: 'Closed', color: '#000' } as never] }, cache, 'status'), 'Closed');

  const num = { id: 'n', name: 'Qty', type: 'number' } as CustomColumn;
  const double = { id: 'f', name: 'Double', type: 'formula', formula: '[Qty] * 2' } as CustomColumn;
  const triple = { ...double, formula: '[Qty] * 3' };
  assert.equal(shown(a, { ...base, columns: [num, double] }, cache, 'custom:f'), '6');
  assert.equal(shown(a, { ...base, columns: [num, triple] }, cache, 'custom:f'), '9');
  assert.equal(shown(a, { ...base, columns: [{ ...num, decimals: 2 }, triple] }, cache, 'custom:f'), '9');
  assert.equal(shown(a, { ...base, columns: [{ ...num, decimals: 2 }, triple] }, cache, 'custom:n'), '3.00');

  const as = (name: string) => [{ id: 'as1', name, variables: [] } as unknown as Assembly];
  assert.equal(shown(a, { ...base, assemblies: as('Slab') }, cache, 'assembly'), 'Slab');
  assert.equal(shown(a, { ...base, assemblies: as('Footing') }, cache, 'assembly'), 'Footing');

  const space = (name: string) => markup('sp', name, { type: 'space', points: [[0, 0], [100, 0], [100, 100], [0, 100]] });
  assert.equal(shown(a, { ...base, spaces: [space('Lobby')] }, cache, 'space'), 'Lobby');
  assert.equal(shown(a, { ...base, spaces: [space('Atrium')] }, cache, 'space'), 'Atrium');
});

test('an unchanged context costs nothing: cells are worked out once per markup, not once per rebuild', () => {
  let worked = 0;
  const ctx: CellContext = { ...context(), scaleOf: () => (worked++, DEFAULT_SCALE) };
  const markups = Array.from({ length: 2000 }, (_, i) => markup(`m${i}`, `Item ${i}`, { createdAt: i }));
  const cache: CellCache = new WeakMap();

  // Without a cache, each of 5 rebuilds works out all 2000 rows.
  for (let i = 0; i < 5; i++) buildRows(markups, ctx, {}, null);
  const uncached = worked;
  assert.equal(uncached, 5 * 2000);

  worked = 0;
  for (let i = 0; i < 5; i++) buildRows(markups, ctx, {}, null, null, cache);
  assert.equal(worked, 2000, 'five rebuilds with the cache work out each markup once');

  // One markup is edited: only it is worked out again.
  worked = 0;
  const edited = markups.map((m, i) => (i === 7 ? { ...m, subject: 'Edited' } : m));
  const rows = buildRows(edited, ctx, {}, null, null, cache);
  assert.equal(worked, 1);
  assert.equal(rows.find((r) => r.markup.id === 'm7')!.cells.subject!.text, 'Edited');

  // A new context (a scale change) works every row out again.
  worked = 0;
  buildRows(edited, { ...ctx }, {}, null, null, cache);
  assert.equal(worked, 2000);
  console.log(`cell cache: 5 rebuilds of 2000 rows = ${uncached} cell computations uncached, 2000 cached; one edit = 1`);
});

test('a temporary ID that changes also updates formula cells that read [ID]', () => {
  let label = 'T1';
  const ctx: CellContext = {
    ...context(() => label),
    columns: [{ id: 'f', name: 'Tag', type: 'formula', formula: 'CONCAT("M-", [ID])' } as CustomColumn],
  };
  const cache: CellCache = new WeakMap();
  const a = markup('a', 'Door');
  assert.equal(cachedCells(a, ctx, cache)['custom:f']!.text, 'M-T1');
  label = 'T2';
  const cells = cachedCells(a, ctx, cache);
  assert.equal(cells.seq!.text, 'T2');
  assert.equal(cells['custom:f']!.text, 'M-T2');
  assert.deepEqual(cells, cellsFor(a, ctx));
});
