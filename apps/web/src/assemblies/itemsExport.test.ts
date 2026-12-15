import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Item, ProductList } from '@nb/markup';
import { itemsCsv } from './itemsExport.ts';
import { nextItemNoDirection, sortByItemNo } from './ordering.ts';

const labels = { itemNo: 'Item No', name: 'Name', sku: 'SKU', description: 'Description', category: 'Category', unit: 'Unit', unitCost: 'Unit Cost', unitPrice: 'Unit Price', waste: 'Waste %' };
const item = (id: string, itemNo?: string, extra: Partial<Item> = {}): Item => ({ id, name: `Item ${id}`, category: 'material', unit: 'ea', ...(itemNo ? { itemNo } : {}), ...extra });

test('item numbers sort naturally, blanks last in either direction', () => {
  const list = [item('a', 'A-10'), item('b'), item('c', 'A-2'), item('d', 'a-1')];
  assert.deepEqual(sortByItemNo(list, (i) => i.itemNo).map((i) => i.id), ['d', 'c', 'a', 'b']);
  assert.deepEqual(sortByItemNo(list, (i) => i.itemNo, 'desc').map((i) => i.id), ['a', 'c', 'd', 'b']);
});

test('the next direction is descending once the numbers already ascend', () => {
  const list = [item('a', '1'), item('b', '2'), item('c')];
  assert.equal(nextItemNoDirection(list, (i) => i.itemNo), 'desc');
  assert.equal(nextItemNoDirection([list[1]!, list[0]!], (i) => i.itemNo), 'asc');
  assert.equal(nextItemNoDirection([item('x', '5')], (i) => i.itemNo), 'asc');
});

test('the items CSV leads with the item number and keeps every item', () => {
  const lists: ProductList[] = [{ id: 'l', name: 'Supplier', columns: [{ key: 'cost', label: 'Cost', type: 'number' }], records: [{ id: 'r', values: { cost: 12.5 } }] }];
  const csv = itemsCsv([item('a', 'DW-1', { sku: 'S1', description: 'Board, 12mm', unitCost: 3, unitPrice: 4, waste: 10 }), item('b', undefined, { category: 'labor', unit: 'hr', listRef: { listId: 'l', recordId: 'r' } })], lists, labels);
  assert.deepEqual(csv.split('\r\n'), [
    'Item No,Name,SKU,Description,Category,Unit,Unit Cost,Unit Price,Waste %',
    'DW-1,Item a,S1,"Board, 12mm",Material,ea,3,4,10',
    ',Item b,,,Labour,hr,12.5,,',
  ]);
});
