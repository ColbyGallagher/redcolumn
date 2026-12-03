import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  canReparentGroup,
  childGroupsOf,
  collectGroupFileIds,
  createGroup,
  descendantGroupIds,
  flattenGroupsInOrder,
  groupPath,
  moveGroup,
  removeGroup,
  reparentGroup,
  sanitizeFileGroups,
  type FileGroup,
} from './fileGroups.ts';

const g = (id: string, name: string, opts: Partial<FileGroup> = {}): FileGroup => ({
  id,
  name,
  fileIds: opts.fileIds ?? [],
  collapsed: opts.collapsed ?? false,
  ...(opts.parentId ? { parentId: opts.parentId } : {}),
});

test('creating a sub-group attaches parentId and expands a collapsed parent', () => {
  const initial = [g('p1', 'Project A', { collapsed: true })];
  const next = createGroup(initial, { id: 'c1', name: 'Level 1', fileIds: ['f1', 'f1'], parentId: 'p1' });
  assert.equal(next.length, 2);
  assert.equal(next[0]!.collapsed, false);
  assert.deepEqual(next[1], { id: 'c1', name: 'Level 1', fileIds: ['f1'], collapsed: false, parentId: 'p1' });
});

test('creating a group with a missing parentId falls back to top-level', () => {
  const next = createGroup([], { id: 'c1', name: 'Orphan', parentId: 'missing' });
  assert.equal(next[0]!.parentId, undefined);
});

test('removing a parent group removes all nested sub-groups recursively', () => {
  const groups = [
    g('p1', 'Project A'),
    g('c1', 'Level 1', { parentId: 'p1' }),
    g('gc1', 'Electrical', { parentId: 'c1' }),
    g('p2', 'Project B'),
  ];
  const next = removeGroup(groups, 'p1');
  assert.deepEqual(next.map((x) => x.id), ['p2']);
});

test('moveGroup reorders only among siblings with the same parentId', () => {
  const groups = [
    g('p1', 'Project A'),
    g('c1', 'Sub 1', { parentId: 'p1' }),
    g('p2', 'Project B'),
    g('c2', 'Sub 2', { parentId: 'p1' }),
    g('c3', 'Sub 3', { parentId: 'p1' }),
  ];

  // Move c2 up among p1's children -> swaps with c1, leaving p2 untouched
  const up = moveGroup(groups, 'c2', -1);
  assert.deepEqual(childGroupsOf(up, 'p1').map((x) => x.id), ['c2', 'c1', 'c3']);
  assert.deepEqual(childGroupsOf(up, undefined).map((x) => x.id), ['p1', 'p2']);

  // Moving first sibling up or last sibling down is a no-op
  assert.deepEqual(moveGroup(up, 'c2', -1).map((x) => x.id), up.map((x) => x.id));
  assert.deepEqual(moveGroup(up, 'c3', 1).map((x) => x.id), up.map((x) => x.id));

  // Move top-level p1 down -> swaps with p2
  const topDown = moveGroup(groups, 'p1', 1);
  assert.deepEqual(childGroupsOf(topDown, undefined).map((x) => x.id), ['p2', 'p1']);
});

test('collectGroupFileIds gathers unique files from group and all descendants in tree order', () => {
  const groups = [
    g('p1', 'Project A', { fileIds: ['f1', 'f2'] }),
    g('c1', 'Level 1', { parentId: 'p1', fileIds: ['f2', 'f3'] }),
    g('gc1', 'HVAC', { parentId: 'c1', fileIds: ['f4'] }),
    g('c2', 'Level 2', { parentId: 'p1', fileIds: ['f1', 'f5'] }),
    g('p2', 'Other', { fileIds: ['f9'] }),
  ];
  assert.deepEqual(collectGroupFileIds(groups, 'p1'), ['f1', 'f2', 'f3', 'f4', 'f5']);
  assert.deepEqual(collectGroupFileIds(groups, 'c1'), ['f2', 'f3', 'f4']);
  assert.deepEqual(collectGroupFileIds(groups, 'missing'), []);
});

test('reparentGroup moves groups into another group or to top-level while preventing cycles', () => {
  const groups = [
    g('p1', 'Project A', { collapsed: true }),
    g('c1', 'Level 1', { parentId: 'p1' }),
    g('gc1', 'HVAC', { parentId: 'c1' }),
    g('p2', 'Project B', { collapsed: true }),
  ];

  // Cannot reparent into itself, a descendant, a missing group, or its current parent
  assert.equal(canReparentGroup(groups, 'p1', 'p1'), false);
  assert.equal(canReparentGroup(groups, 'p1', 'c1'), false);
  assert.equal(canReparentGroup(groups, 'p1', 'gc1'), false);
  assert.equal(canReparentGroup(groups, 'c1', 'p1'), false);
  assert.equal(canReparentGroup(groups, 'c1', 'missing'), false);
  assert.equal(canReparentGroup(groups, 'p1', undefined), false);

  // Move c1 under p2: updates parentId and expands p2
  assert.equal(canReparentGroup(groups, 'c1', 'p2'), true);
  const moved = reparentGroup(groups, 'c1', 'p2');
  assert.equal(moved.find((x) => x.id === 'c1')!.parentId, 'p2');
  assert.equal(moved.find((x) => x.id === 'p2')!.collapsed, false);
  assert.deepEqual([...descendantGroupIds(moved, 'p2')].sort(), ['c1', 'gc1']);

  // Promote c1 to top level
  const promoted = reparentGroup(moved, 'c1', undefined);
  assert.equal(promoted.find((x) => x.id === 'c1')!.parentId, undefined);
});

test('flattenGroupsInOrder and groupPath reflect the nested hierarchy', () => {
  const groups = [
    g('p1', 'Project A'),
    g('p2', 'Project B'),
    g('c1', 'Level 1', { parentId: 'p1' }),
    g('gc1', 'Details', { parentId: 'c1' }),
    g('c2', 'Level 2', { parentId: 'p1' }),
  ];

  const flat = flattenGroupsInOrder(groups);
  assert.deepEqual(
    flat.map(({ group, depth }) => `${depth}:${group.id}`),
    ['0:p1', '1:c1', '2:gc1', '1:c2', '0:p2'],
  );
  assert.equal(groupPath(groups, 'p1'), 'Project A');
  assert.equal(groupPath(groups, 'c1'), 'Project A / Level 1');
  assert.equal(groupPath(groups, 'gc1'), 'Project A / Level 1 / Details');
});

test('sanitizeFileGroups clears dangling parentIds and breaks cycles from corrupted storage', () => {
  const raw = [
    { id: 'a', name: 'A', fileIds: ['f1'], collapsed: false, parentId: 'b' },
    { id: 'b', name: 'B', fileIds: [], collapsed: false, parentId: 'a' },
    { id: 'orphan', name: 'Orphan', fileIds: [], collapsed: false, parentId: 'gone' },
    { id: 'self', name: 'Self', fileIds: [], collapsed: false, parentId: 'self' },
    { id: 'good', name: 'Good', fileIds: ['f2'], collapsed: true, parentId: 'orphan' },
    null,
  ];
  const cleaned = sanitizeFileGroups(raw);
  assert.deepEqual(cleaned.map((x) => x.id), ['a', 'b', 'orphan', 'self', 'good']);
  assert.equal(cleaned.find((x) => x.id === 'orphan')!.parentId, undefined);
  assert.equal(cleaned.find((x) => x.id === 'self')!.parentId, undefined);
  assert.equal(cleaned.find((x) => x.id === 'good')!.parentId, 'orphan');
  // At least one edge in the a <-> b cycle was broken so traversal terminates cleanly
  assert.equal(flattenGroupsInOrder(cleaned).length, 5);
});
