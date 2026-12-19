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
  assert.deepEqual(plan, { fills: [], conflicts: [] });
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
  assert.deepEqual(chosen.map((c) => [c.targetId, c.itemNo]).sort(), [['d1', 'M-2'], ['d2', 'M-2'], ['lib', 'M-2']]);
  assert.deepEqual(resolveConflicts(plan, new Map([[plan.conflicts[0]!.key, 'nope']])), []);
});

test('groups with no number anywhere, or a single member, produce nothing', () => {
  assert.deepEqual(planSync([{ id: 'lib', label: 'L', items: [it('a', 'Stud'), it('b', 'Plate', 'P-1')] }, { id: 'd', label: 'D', items: [it('a', 'Stud')] }]), { fills: [], conflicts: [] });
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
