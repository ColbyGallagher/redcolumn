import { test } from 'node:test';
import assert from 'node:assert/strict';
import { asListed, buildLayerRows, type Row } from './layerRows.ts';

const layer = (id: string, name: string, depth = 0, locked = false) => ({ id, name, on: true, locked, depth });

/** Each row as "key name [count]", indented by its depth in the tree. */
function outline(rows: readonly Row[], depth = 0): string[] {
  return rows.flatMap((r) => [
    `${'  '.repeat(depth)}${r.key} ${r.name}${r.count !== undefined ? ` [${r.count}]` : ''}`,
    ...outline(r.children, depth + 1),
  ]);
}

test('a markup layer with the name of a PDF layer is listed once, on the PDF layer, with its count', () => {
  // As saved: the markup layer "Electrical" became a PDF layer of that name, and its 2 markups came back on it.
  const rows = buildLayerRows([layer('7 0', 'Electrical')], [{ name: 'Electrical', count: 2 }], [], []);
  assert.deepEqual(outline(rows), ['pdf:7 0 Electrical [2]']);
  assert.deepEqual(rows[0]!.markup, { name: 'Electrical', count: 2 });
});

test("Revu's nesting is kept: markups on a child layer show on that child", () => {
  const rows = buildLayerRows(
    [layer('1 0', 'Markups LR'), layer('2 0', 'Beams', 1), layer('3 0', 'Cols', 1), layer('4 0', 'Base')],
    [{ name: 'Beams', count: 1 }, { name: 'Cols', count: 3 }],
    [],
    [],
  );
  assert.deepEqual(outline(rows), [
    'pdf:1 0 Markups LR',
    '  pdf:2 0 Beams [1]',
    '  pdf:3 0 Cols [3]',
    'pdf:4 0 Base',
  ]);
});

test('PDF layers that share a name: the markups are counted on the first only', () => {
  const rows = buildLayerRows([layer('4 0', '0'), layer('5 0', '0')], [{ name: '0', count: 5 }], [], []);
  assert.deepEqual(outline(rows), ['pdf:4 0 0 [5]', 'pdf:5 0 0']);
  assert.equal(rows[1]!.markup, undefined);
});

test('markup layers with no PDF layer of their name keep rows of their own, after the PDF layers', () => {
  const rows = buildLayerRows(
    [layer('1 0', 'Walls')],
    [{ name: 'Walls', count: 1 }, { name: 'Notes', count: 4 }, { name: 'Clouds', count: 2 }],
    ['Empty'],
    ['Clouds'],
  );
  // "Clouds" is first in the arranged order; the others follow in the order given, then the added one.
  assert.deepEqual(outline(rows), ['pdf:1 0 Walls [1]', 'mk:Clouds Clouds [2]', 'mk:Notes Notes [4]', 'mk:Empty Empty [0]']);
});

test('markups on no layer are listed as (No Layer), among the markup layers', () => {
  const rows = buildLayerRows([layer('1 0', 'Walls')], [{ name: 'Walls', count: 1 }, { name: 'Notes', count: 2 }, { name: '', count: 3 }], [], []);
  assert.deepEqual(outline(rows), ['pdf:1 0 Walls [1]', 'mk:Notes Notes [2]', 'mk: (No Layer) [3]']);
});

test('a layer added in the panel with the name of a PDF layer adds no second row', () => {
  const rows = buildLayerRows([layer('1 0', 'Walls')], [], ['Walls'], ['Walls']);
  assert.deepEqual(outline(rows), ['pdf:1 0 Walls']);
});

test('hiding a markup layer named as PDF layers hides those PDF layers; other keys are kept', () => {
  const layers = [layer('1 0', 'Walls'), layer('4 0', '0'), layer('5 0', '0')];
  assert.deepEqual([...asListed(['mk:Walls', 'mk:Notes', 'mk:', 'pdf:9 0'], layers)], ['pdf:1 0', 'mk:Notes', 'mk:', 'pdf:9 0']);
  assert.deepEqual([...asListed(['mk:0'], layers)], ['pdf:4 0', 'pdf:5 0']);
  assert.deepEqual([...asListed(['mk:0', 'pdf:4 0'], layers)], ['pdf:4 0', 'pdf:5 0'], 'each key once');
});
