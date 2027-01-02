import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultPreset, formatPageDimensions } from './pageSizes.ts';

test('defaultPreset returns the preset a stored id names', () => {
  const a3 = defaultPreset('a3');
  assert.equal(a3.id, 'a3');
  assert.ok(Math.abs(a3.width - (297 * 72) / 25.4) < 1e-9);
  assert.ok(Math.abs(a3.height - (420 * 72) / 25.4) < 1e-9);
});

test('defaultPreset falls back to Letter for an unknown id', () => {
  const p = defaultPreset('no-such-size');
  assert.equal(p.id, 'letter');
  assert.equal(p.width, 612);
  assert.equal(p.height, 792);
});

test('formatPageDimensions writes inches in imperial and centimetres in metric', () => {
  // ARCH D, 36 × 24 in = 91.44 × 60.96 cm.
  assert.equal(formatPageDimensions(36 * 72, 24 * 72, 'imperial'), '36.00 × 24.00 in');
  assert.equal(formatPageDimensions(36 * 72, 24 * 72, 'metric'), '91.4 × 61.0 cm');
});
