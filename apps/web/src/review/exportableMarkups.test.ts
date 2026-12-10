import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Markup } from '@nb/markup';
import { exportableMarkups } from './exportableMarkups.ts';

const markups = ['raised-here', 'confirmed', 'suggested', 'not-found'].map((id) => ({ id }) as Markup);
const ids = (list: readonly Markup[]) => list.map((m) => m.id);

test('a server revision exports only the markups whose position on it is confirmed', () => {
  const store = { unconfirmedPlacements: () => new Set(['suggested', 'not-found']) };
  assert.deepEqual(ids(exportableMarkups(store, markups)), ['raised-here', 'confirmed']);
  // A list the caller chose (a page, a selection) is filtered the same way.
  assert.deepEqual(ids(exportableMarkups(store, [markups[2]!])), []);
  assert.equal(markups.length, 4);
});

test('a file on this device exports its list as it is', () => {
  assert.equal(exportableMarkups({}, markups), markups);
  assert.equal(exportableMarkups(null, markups), markups);
  assert.equal(exportableMarkups(undefined, markups), markups);
});

test('the answer is asked of the store each time, so confirming a position puts it back', () => {
  const unconfirmed = new Set(['suggested']);
  const store = { unconfirmedPlacements: () => unconfirmed };
  assert.deepEqual(ids(exportableMarkups(store, markups)), ['raised-here', 'confirmed', 'not-found']);
  unconfirmed.delete('suggested');
  assert.equal(exportableMarkups(store, markups), markups);
});
