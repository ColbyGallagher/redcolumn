import assert from 'node:assert/strict';
import { test } from 'node:test';
import { easeZoom, ZOOM_EASE_MS } from './smoothZoom.ts';

test('one time constant covers 1 - 1/e of the way, in ratios', () => {
  // From 1 to e the log distance is 1, so 1/e of it is left: e^(1 - 1/e).
  assert.ok(Math.abs(easeZoom(1, Math.E, ZOOM_EASE_MS) - Math.exp(1 - 1 / Math.E)) < 1e-9);
});

test('two half frames land where one whole frame does', () => {
  const halves = easeZoom(easeZoom(1, 4, 8), 4, 8);
  assert.ok(Math.abs(halves - easeZoom(1, 4, 16)) < 1e-9);
});

test('it arrives exactly on the target, in either direction', () => {
  assert.equal(easeZoom(1, 2, 1000), 2);
  assert.equal(easeZoom(2, 1, 1000), 1);
});
