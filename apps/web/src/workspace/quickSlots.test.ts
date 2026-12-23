import { test } from 'node:test';
import assert from 'node:assert/strict';
import { quickEntries, quickLayout, quickPlace, QUICK_KEYS } from './quickSlots.ts';
import type { ToolChestItem } from './profiles.ts';

const tool = (id: string, quickSlot?: number): ToolChestItem => ({ id, type: 'rect', style: {} as ToolChestItem['style'], label: id, ...(quickSlot === undefined ? {} : { quickSlot }) });
const ids = (items: ToolChestItem[]) => items.map((i) => `${i.id}@${i.quickSlot}`);
const at = (items: ToolChestItem[]) => quickLayout(items).slots.map((s) => s?.id ?? '-').join(',');

test('tools with no slot fill the keys in list order', () => {
  const { slots, extra } = quickLayout([tool('a'), tool('b'), tool('c')]);
  assert.deepEqual(slots.slice(0, 4).map((s) => s?.id), ['a', 'b', 'c', undefined]);
  assert.equal(extra.length, 0);
});

test('a tool keeps the slot it asks for, leaving gaps before it', () => {
  assert.equal(at([tool('a', 3)]), '-,-,-,a,-,-,-,-,-,-,-');
  assert.equal(at([tool('a', 3), tool('b')]), 'b,-,-,a,-,-,-,-,-,-,-');
});

test('two tools asking for one slot: the first keeps it, the other takes a free slot', () => {
  assert.equal(at([tool('a', 2), tool('b', 2)]), 'b,-,a,-,-,-,-,-,-,-,-');
});

test('more tools than keys leave the rest keyless', () => {
  const many = Array.from({ length: QUICK_KEYS.length + 2 }, (_, i) => tool(`t${i}`));
  const { slots, extra } = quickLayout(many);
  assert.equal(slots.filter(Boolean).length, QUICK_KEYS.length);
  assert.deepEqual(extra.map((e) => e.id), ['t11', 't12']);
  assert.deepEqual(quickEntries(many).slice(-2).map((e) => e.slot), [-1, -1]);
});

test('dragging the only tool onto key 3 puts it on key 3 instead of snapping back', () => {
  const placed = quickPlace([tool('a')], tool('a'), 3);
  assert.deepEqual(ids(placed), ['a@3']);
  assert.equal(at(placed), '-,-,-,a,-,-,-,-,-,-,-');
  assert.equal(QUICK_KEYS[3], '3');
});

test('a tool dropped on an occupied slot swaps with the one it left', () => {
  const start = quickPlace(quickPlace([], tool('a'), 0), tool('b'), 1);
  const swapped = quickPlace(start, tool('a'), 1);
  assert.equal(at(swapped), 'b,a,-,-,-,-,-,-,-,-,-');
});

test('a new tool dropped on an occupied slot sends the old one to the first free slot', () => {
  const start = quickPlace(quickPlace([], tool('a'), 0), tool('b'), 2);
  const next = quickPlace(start, tool('c'), 0);
  assert.equal(at(next), 'c,a,b,-,-,-,-,-,-,-,-');
});

test('a null slot takes the first free one', () => {
  const start = quickPlace([], tool('a'), 0);
  assert.equal(at(quickPlace(start, tool('b'), null)), 'a,b,-,-,-,-,-,-,-,-,-');
});
