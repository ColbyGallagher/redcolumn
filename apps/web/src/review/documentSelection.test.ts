import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { allState, NOTHING, press, pressAll, prune, type Selection } from './documentSelection.ts';

const ORDER = ['a', 'b', 'c', 'd', 'e'];
const ticked = (s: Selection) => ORDER.filter((id) => s.ids.has(id)).join('');
const pressing = (...presses: (string | [string, 'shift'])[]) =>
  presses.reduce<Selection>(
    (s, p) => (typeof p === 'string' ? press(s, ORDER, p, false) : press(s, ORDER, p[0], true)),
    NOTHING,
  );

describe('selecting documents', () => {
  it('ticks and unticks one at a time', () => {
    assert.equal(ticked(pressing('b', 'd')), 'bd');
    assert.equal(ticked(pressing('b', 'd', 'b')), 'd');
  });

  it('ticks a range with Shift, either way from where it started', () => {
    assert.equal(ticked(pressing('b', ['d', 'shift'])), 'bcd');
    assert.equal(ticked(pressing('d', ['b', 'shift'])), 'bcd');
    // A second Shift press still starts from the same place.
    assert.equal(ticked(pressing('b', ['d', 'shift'], ['e', 'shift'])), 'bcde');
  });

  it('unticks a range with Shift from an unticked start', () => {
    assert.equal(ticked(pressing('a', 'b', 'c', 'd', 'b', ['d', 'shift'])), 'a');
  });

  it('takes Shift with nothing pressed before as an ordinary press', () => {
    assert.equal(ticked(pressing(['c', 'shift'])), 'c');
  });

  it('ticks all shown, and unticks them when they all are', () => {
    const one = pressing('b');
    assert.equal(allState(one, ORDER), 'some');
    const all = pressAll(one, ORDER);
    assert.equal(allState(all, ORDER), 'all');
    assert.equal(allState(pressAll(all, ORDER), ORDER), 'none');
  });

  it('forgets documents that have gone, and nothing otherwise', () => {
    const some = pressing('b', 'd');
    assert.equal(prune(some, ORDER), some);
    const left = prune(some, ['a', 'b', 'c']);
    assert.deepEqual([...left.ids], ['b']);
    // The range would have started from the one that went.
    assert.equal(left.anchor, null);
  });
});
