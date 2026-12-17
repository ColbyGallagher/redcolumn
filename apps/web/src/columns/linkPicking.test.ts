import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CustomColumn, Markup, MarkupStore } from '@nb/markup';
import { endLinkPicking, linkPicking, setPicked, startLinkPicking, subscribeLinkPicking, togglePicked } from './linkPicking';

const WALL_LENGTH: CustomColumn = { id: 'wl', name: 'Wall Length', type: 'number' };

/** Just what a session reads from a store: the markups by id. */
const storeOf = (markups: Partial<Markup>[]) => ({ get: (id: string) => markups.find((m) => m.id === id) }) as unknown as MarkupStore;

test('a session starts from the field’s current link, and clicks add and remove markups', () => {
  const store = storeOf([{ id: 'room', fieldLinks: { wl: { column: 'Wall Length', sources: [{ id: 'w1', key: 'measurement', column: undefined }], value: '20', broken: true } } }]);
  let heard = 0;
  const off = subscribeLinkPicking(() => heard++);
  startLinkPicking(store, 'room', WALL_LENGTH);
  // Only the markup and its value come along (names and broken state belong to the saved link).
  assert.deepEqual(linkPicking()?.picked, [{ id: 'w1', key: 'measurement' }]);
  togglePicked('w2', 'area');
  assert.deepEqual(linkPicking()?.picked, [{ id: 'w1', key: 'measurement' }, { id: 'w2', key: 'area' }]);
  // A markup clicked again leaves, whatever value was offered.
  togglePicked('w1', 'length');
  assert.deepEqual(linkPicking()?.picked, [{ id: 'w2', key: 'area' }]);
  setPicked([{ id: 'w3', key: 'custom:h' }]);
  assert.deepEqual(linkPicking()?.picked, [{ id: 'w3', key: 'custom:h' }]);
  endLinkPicking();
  assert.equal(linkPicking(), null);
  // Started, three changes, ended.
  assert.equal(heard, 5);
  // With no session, a click does nothing.
  togglePicked('w4', 'measurement');
  assert.equal(linkPicking(), null);
  off();
});

test('a field with no link starts with nothing picked', () => {
  startLinkPicking(storeOf([{ id: 'room' }]), 'room', WALL_LENGTH);
  assert.deepEqual(linkPicking()?.picked, []);
  endLinkPicking();
});
