import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Item } from '@nb/markup';
import { applyItemNumbers, planSync, resolveConflicts, specKey } from './itemNumberSync.ts';

const it = (id: string, name: string, itemNo?: string, extra: Partial<Item> = {}): Item => ({ id, name, category: 'material', unit: 'ea', ...(itemNo ? { itemNo } : {}), ...extra });

test('a blank number takes the number its id twin carries', () => {
  const plan = planSync([
    { id: 'lib', label: 'Library', items: [it('a', 'Stud', 'M-100')] },
    { id: 'd1', label: 'One.pdf', items: [it('a', 'Stud renamed')] },
  ]);
  assert.deepEqual(plan.fills.map((f) => [f.targetId, f.itemId, f.itemNo, f.by]), [['d1', 'a', 'M-100', 'id']]);
  assert.equal(plan.conflicts.length, 0);
});

test('different ids match by name, description, unit and category, ignoring case and spacing', () => {
  const plan = planSync([
    { id: 'lib', label: 'Library', items: [it('a', 'Stud  90mm', 'M-1', { description: 'Steel' })] },
    { id: 'd1', label: 'One.pdf', items: [it('b', 'stud 90MM', undefined, { description: 'steel' })] },
  ]);
  assert.deepEqual(plan.fills.map((f) => [f.itemId, f.itemNo, f.by]), [['b', 'M-1', 'spec']]);
  assert.notEqual(specKey(it('x', 'Stud')), specKey(it('x', 'Stud', undefined, { unit: 'm' })));
  assert.notEqual(specKey(it('x', 'Stud')), specKey(it('x', 'Stud', undefined, { category: 'labor' })));
});

test('items that differ in unit or category are not matched', () => {
  const plan = planSync([
    { id: 'lib', label: 'Library', items: [it('a', 'Stud', 'M-1')] },
    { id: 'd1', label: 'One.pdf', items: [it('b', 'Stud', undefined, { unit: 'm' })] },
  ]);
  assert.deepEqual(plan, { fills: [], conflicts: [], blocked: [] });
});

test('differing numbers are a conflict and are not changed by default', () => {
  const targets = [
    { id: 'lib', label: 'Library', items: [it('a', 'Stud', 'M-1')] },
    { id: 'd1', label: 'One.pdf', items: [it('a', 'Stud', 'M-2')] },
    { id: 'd2', label: 'Two.pdf', items: [it('a', 'Stud')] },
  ];
  const plan = planSync(targets);
  assert.deepEqual(plan.fills, []);
  assert.equal(plan.conflicts.length, 1);
  assert.deepEqual(plan.conflicts[0]!.numbers.map((n) => n.itemNo), ['M-1', 'M-2']);
  const chosen = resolveConflicts(plan, new Map([[plan.conflicts[0]!.key, 'M-2']]));
  // d1 already has M-2, so only the others change.
  assert.deepEqual(chosen.map((c) => [c.targetId, c.itemNo]).sort(), [['d2', 'M-2'], ['lib', 'M-2']]);
  assert.deepEqual(resolveConflicts(plan, new Map([[plan.conflicts[0]!.key, 'nope']])), []);
});

test('groups with no number anywhere, or a single member, produce nothing', () => {
  assert.deepEqual(planSync([{ id: 'lib', label: 'L', items: [it('a', 'Stud'), it('b', 'Plate', 'P-1')] }, { id: 'd', label: 'D', items: [it('a', 'Stud')] }]), { fills: [], conflicts: [], blocked: [] });
});

test('applying changes only item numbers: rates, links and formulas stay', () => {
  const rich = it('a', 'Stud', undefined, { unitCost: 4.5, unitPrice: 6, waste: 10, roundUp: true, roundTo: 2, listRef: { listId: 'l', recordId: 'r' } });
  const other = it('b', 'Plate');
  const out = applyItemNumbers([rich, other], 'd1', [{ targetId: 'd1', itemId: 'a', name: 'Stud', itemNo: 'M-1', by: 'id' }, { targetId: 'd2', itemId: 'b', name: 'Plate', itemNo: 'X', by: 'id' }]);
  assert.deepEqual(out[0], { ...rich, itemNo: 'M-1' });
  assert.equal(out[1], other);
  assert.equal(rich.itemNo, undefined);
  const items = [other];
  assert.equal(applyItemNumbers(items, 'd1', []), items);
});

test('a renamed item does not pull a differently numbered twin into its number', () => {
  // Library "Stud 90" = S-90; the document renamed the same item to "Stud 70", and has a separate "Stud 90" with no number.
  const plan = planSync([
    { id: 'lib', label: 'Library', items: [it('a', 'Stud 90', 'S-90')] },
    { id: 'd1', label: 'One.pdf', items: [it('a', 'Stud 70', 'S-90'), it('b', 'Stud 90')] },
  ]);
  assert.deepEqual(plan, { fills: [], conflicts: [], blocked: [] });
});

test('a blank item matched by id takes the number its renamed twin has, and an unrelated same-named item takes nothing', () => {
  const plan = planSync([
    { id: 'lib', label: 'Library', items: [it('a', 'Stud')] },
    { id: 'd1', label: 'One.pdf', items: [it('a', 'Plate', 'P-1'), it('b', 'Stud')] },
  ]);
  assert.deepEqual(plan.fills.map((f) => [f.targetId, f.itemId, f.itemNo, f.by]), [['lib', 'a', 'P-1', 'id']]);
  assert.equal(plan.conflicts.length, 0);
});

test('id matches and name matches never chain into a false conflict', () => {
  const plan = planSync([
    { id: 'lib', label: 'Library', items: [it('a', 'Stud 90', 'S-90'), it('b', 'Stud 70', 'S-70')] },
    { id: 'd1', label: 'One.pdf', items: [it('a', 'Stud 70')] },
  ]);
  assert.deepEqual(plan.conflicts, []);
  assert.deepEqual(plan.fills.map((f) => [f.itemId, f.itemNo]), [['a', 'S-90']]);
});

test('two items of one place with the same specification are ambiguous and left alone', () => {
  const plan = planSync([
    { id: 'lib', label: 'Library', items: [it('a', 'Stud', 'S-1')] },
    { id: 'd1', label: 'One.pdf', items: [it('b', 'Stud'), it('c', 'stud')] },
  ]);
  assert.deepEqual(plan, { fills: [], conflicts: [], blocked: [] });
});

test('choosing a conflict number does not count items that already have it', () => {
  const plan = planSync([
    { id: 'lib', label: 'Library', items: [it('a', 'Stud', 'M-1')] },
    { id: 'd1', label: 'One.pdf', items: [it('a', 'Stud', 'M-2')] },
    { id: 'd2', label: 'Two.pdf', items: [it('a', 'Stud', 'M-2')] },
  ]);
  const out = resolveConflicts(plan, new Map([[plan.conflicts[0]!.key, 'M-2']]));
  assert.deepEqual(out.map((c) => c.targetId), ['lib']);
});

test('applying changes that match the current numbers returns the same array', () => {
  const items = [it('a', 'Stud', 'M-1')];
  assert.equal(applyItemNumbers(items, 'd1', [{ targetId: 'd1', itemId: 'a', name: 'Stud', itemNo: 'M-1', by: 'id' }]), items);
});

test('a fill is not proposed when the document already uses that number on another item', () => {
  const plan = planSync([
    { id: 'lib', label: 'Library', items: [it('a', 'Stud', 'M-1')] },
    { id: 'd1', label: 'One.pdf', items: [it('a', 'Stud'), it('z', 'Other', 'M-1')] },
  ]);
  assert.deepEqual(plan.fills, []);
  assert.deepEqual(plan.blocked.map((b) => [b.targetId, b.itemId, b.itemNo, b.otherName]), [['d1', 'a', 'M-1', 'Other']]);
});

test('two fills that would give one document the same number on two items: the first is kept, the second is blocked', () => {
  const plan = planSync([
    { id: 'lib', label: 'Library', items: [it('a', 'Stud', 'M-1'), it('b', 'Plate', 'M-1')] },
    { id: 'd1', label: 'One.pdf', items: [it('a', 'Stud'), it('b', 'Plate')] },
  ]);
  assert.deepEqual(plan.fills.map((f) => f.itemId), ['a']);
  assert.deepEqual(plan.blocked.map((b) => [b.itemId, b.otherName]), [['b', 'Stud']]);
});

test('an id that does not form an id group still falls back to its name', () => {
  // "b" is in the library twice (so not a group of its own), and the document's "b" still matches by name.
  const plan = planSync([
    { id: 'lib', label: 'Library', items: [it('b', 'Bolt', 'B-1'), it('b', 'Other bolt', 'B-2'), it('c', 'Stud', 'S-1')] },
    { id: 'd1', label: 'One.pdf', items: [it('x', 'Stud')] },
  ]);
  assert.deepEqual(plan.fills.map((f) => [f.itemId, f.itemNo, f.by]), [['x', 'S-1', 'spec']]);
});

test('ticking another place does not remove a fill that matched by name', () => {
  const lib = { id: 'lib', label: 'Library', items: [it('a', 'Stud', 'S-1')] };
  const d1 = { id: 'd1', label: 'One.pdf', items: [it('b', 'Stud')] };
  const d2 = { id: 'd2', label: 'Two.pdf', items: [it('c', 'Unrelated')] };
  assert.deepEqual(planSync([lib, d1]).fills.map((f) => f.itemId), ['b']);
  assert.deepEqual(planSync([lib, d1, d2]).fills.map((f) => f.itemId), ['b']);
});

test('a copy of a document with the same ids and no numbers does not hide a fill that matches by name', () => {
  const lib = { id: 'lib', label: 'Library', items: [it('a', 'Stud', 'S-1')] };
  const d1 = { id: 'd1', label: 'One.pdf', items: [it('b', 'Stud')] };
  const copy = { id: 'd2', label: 'Copy.pdf', items: [it('b', 'Stud')] };
  assert.deepEqual(planSync([lib, d1]).fills.map((f) => f.targetId), ['d1']);
  assert.deepEqual(planSync([lib, d1, copy]).fills.map((f) => f.targetId), ['d1', 'd2']);
});
