import assert from 'node:assert/strict';
import { test } from 'node:test';
import { groupsInDock, moveToolGroup, normalizeDockLayout, parseDockLayout, setToolGroupLocked } from './toolbarDock.ts';

const IDS = ['A', 'B', 'C', 'D'];

test('a new layout has every group on top in the default order', () => {
  const l = normalizeDockLayout(null, IDS);
  assert.deepEqual(groupsInDock(l, 'top'), IDS);
  assert.deepEqual(groupsInDock(l, 'left'), []);
});

test('moving a group to a rail takes it off the top row', () => {
  const l = moveToolGroup(normalizeDockLayout(null, IDS), 'B', 'left');
  assert.deepEqual(groupsInDock(l, 'top'), ['A', 'C', 'D']);
  assert.deepEqual(groupsInDock(l, 'left'), ['B']);
});

test('a group dropped before or after another lands beside it', () => {
  const l = normalizeDockLayout(null, IDS);
  assert.deepEqual(groupsInDock(moveToolGroup(l, 'D', 'top', 'B'), 'top'), ['A', 'D', 'B', 'C']);
  assert.deepEqual(groupsInDock(moveToolGroup(l, 'A', 'top', 'C', true), 'top'), ['B', 'C', 'A', 'D']);
});

test('dropping into another dock beside a group puts it in that dock at that spot', () => {
  let l = normalizeDockLayout(null, IDS);
  l = moveToolGroup(l, 'A', 'right');
  l = moveToolGroup(l, 'C', 'right');
  l = moveToolGroup(l, 'D', 'right', 'C');
  assert.deepEqual(groupsInDock(l, 'right'), ['A', 'D', 'C']);
  assert.deepEqual(groupsInDock(l, 'top'), ['B']);
});

test('dropping on an empty dock area appends to that dock', () => {
  let l = moveToolGroup(normalizeDockLayout(null, IDS), 'C', 'left');
  l = moveToolGroup(l, 'A', 'left');
  assert.deepEqual(groupsInDock(l, 'left'), ['C', 'A']);
});

test('a group dropped on itself, or an unknown group, changes nothing', () => {
  const l = normalizeDockLayout(null, IDS);
  assert.equal(moveToolGroup(l, 'A', 'top', 'A'), l);
  assert.equal(moveToolGroup(l, 'Z', 'left'), l);
});

test('a saved layout is repaired when groups are added, removed or its dock is invalid', () => {
  const l = normalizeDockLayout({ order: ['C', 'X', 'A'], docks: { C: 'right', X: 'left', A: 'bogus' as never } }, IDS);
  assert.deepEqual(l.order, ['C', 'A', 'B', 'D']);
  assert.deepEqual(groupsInDock(l, 'right'), ['C']);
  assert.deepEqual(groupsInDock(l, 'top'), ['A', 'B', 'D']);
});

test('unreadable saved text gives the default layout', () => {
  assert.deepEqual(groupsInDock(parseDockLayout('{nope', IDS), 'top'), IDS);
  assert.deepEqual(groupsInDock(parseDockLayout(null, IDS), 'top'), IDS);
  const saved = JSON.stringify(moveToolGroup(normalizeDockLayout(null, IDS), 'B', 'right'));
  assert.deepEqual(groupsInDock(parseDockLayout(saved, IDS), 'right'), ['B']);
});

test('a locked group stays where it is until it is unlocked', () => {
  let l = moveToolGroup(normalizeDockLayout(null, IDS), 'B', 'left');
  l = setToolGroupLocked(l, 'B', true);
  assert.equal(moveToolGroup(l, 'B', 'top'), l);
  assert.deepEqual(groupsInDock(l, 'left'), ['B']);
  l = setToolGroupLocked(l, 'B', false);
  assert.deepEqual(groupsInDock(moveToolGroup(l, 'B', 'top'), 'top'), ['A', 'C', 'D', 'B']);
});

test('the lock is saved with the layout and forgets groups that no longer exist', () => {
  const saved = JSON.stringify(setToolGroupLocked(normalizeDockLayout(null, [...IDS, 'Gone']), 'Gone', true));
  assert.deepEqual(parseDockLayout(saved, IDS).locked, []);
  const kept = JSON.stringify(setToolGroupLocked(normalizeDockLayout(null, IDS), 'C', true));
  assert.deepEqual(parseDockLayout(kept, IDS).locked, ['C']);
});
