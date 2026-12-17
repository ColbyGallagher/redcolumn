import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Markup } from '@nb/markup';
import { exportableMarkups, openCommentsLeftOut } from './exportableMarkups.ts';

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

const comment = (id: string, status?: string) => ({ id, type: 'rect', comment: 'Check the lintel', status }) as Markup;
const closed = new Set(['completed']);

test('a close-out counts the open comments it cannot list', () => {
  const list = [comment('confirmed', 'completed'), comment('open-1'), comment('open-2', 'rejected'), comment('open-3', 'none'), comment('done', 'completed')];
  const store = { unconfirmedPlacements: () => new Set(['open-1', 'open-2', 'open-3', 'done']) };
  // Three of the four left out are open; the closed one is not counted.
  assert.equal(openCommentsLeftOut(store, list, closed), 3);
});

test('a close-out with only suggested open comments still counts them', () => {
  const list = [comment('open-1'), comment('open-2')];
  const store = { unconfirmedPlacements: () => new Set(['open-1', 'open-2']) };
  assert.deepEqual(exportableMarkups(store, list), []);
  assert.equal(openCommentsLeftOut(store, list, closed), 2);
});

test('a markup that says nothing is not a comment left out, and a local file leaves none out', () => {
  const silent = { id: 'silent', type: 'rect' } as Markup;
  assert.equal(openCommentsLeftOut({ unconfirmedPlacements: () => new Set(['silent']) }, [silent], closed), 0);
  assert.equal(openCommentsLeftOut({}, [comment('open-1')], closed), 0);
});
