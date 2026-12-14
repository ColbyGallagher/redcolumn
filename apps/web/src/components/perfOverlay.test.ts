import { test } from 'node:test';
import assert from 'node:assert/strict';
import { perfOverlayWanted } from './perfOverlay.ts';

test('the tile-timing overlay is off unless asked for', () => {
  assert.equal(perfOverlayWanted('', null), false);
  assert.equal(perfOverlayWanted('?file=plan.pdf', null), false);
});

test('?perf=1 (or a bare ?perf) turns it on; local storage keeps it on', () => {
  assert.equal(perfOverlayWanted('?perf=1', null), true);
  assert.equal(perfOverlayWanted('?a=b&perf', null), true);
  assert.equal(perfOverlayWanted('', '1'), true);
});

test('?perf=0 turns it off even when local storage keeps it on', () => {
  assert.equal(perfOverlayWanted('?perf=0', '1'), false);
});
