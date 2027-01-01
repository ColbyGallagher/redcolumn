import assert from 'node:assert/strict';
import test from 'node:test';
import { foldsAround } from './markupListReveal';

const row = (id: string, groupId?: string) => ({ markup: { id, groupId } });
const groups = [
  { label: 'Fence', rows: [row('a'), row('b', 'g1')] },
  { label: 'Kerb', rows: [row('c', 'g2'), row('d', 'g2')] },
];

test('a markup is hidden by the group it is listed under', () => {
  assert.deepEqual(foldsAround(groups, 'a'), { label: 'Fence', cluster: null });
});

test('a member of a group of markups is also hidden by that group row', () => {
  assert.deepEqual(foldsAround(groups, 'd'), { label: 'Kerb', cluster: 'g:g2' });
});

test('a lone member in a list group has no group row of its own', () => {
  assert.deepEqual(foldsAround(groups, 'b'), { label: 'Fence', cluster: null });
});

test('a markup the list leaves out has nothing to unfold', () => {
  assert.equal(foldsAround(groups, 'z'), null);
});
