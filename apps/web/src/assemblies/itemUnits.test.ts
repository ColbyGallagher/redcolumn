import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_UNITS } from './itemUnits.ts';

test('the default units are unique, trimmed and cover the common kinds', () => {
  assert.equal(new Set(DEFAULT_UNITS).size, DEFAULT_UNITS.length);
  assert.ok(DEFAULT_UNITS.every((u) => u === u.trim() && u.length > 0));
  for (const u of ['m', 'm²', 'm³', 'lm', 'each', 'no.', 'set', 'hr', 'day', 'kg', 't', 'L', 'ea']) assert.ok(DEFAULT_UNITS.includes(u), u);
  assert.ok(DEFAULT_UNITS.length >= 30);
});
