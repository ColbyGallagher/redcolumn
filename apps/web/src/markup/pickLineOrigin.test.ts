import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickAsForOrigin, pickOriginOfTab } from './pickLineOrigin';

test('Measurement start turns the simple markup types into measurements', () => {
  assert.equal(pickAsForOrigin('measure', 'line'), 'length');
  assert.equal(pickAsForOrigin('measure', 'polyline'), 'polylength');
});

test('Markup start turns the measurement types back into simple markups', () => {
  assert.equal(pickAsForOrigin('markup', 'length'), 'line');
  assert.equal(pickAsForOrigin('markup', 'polylength'), 'polyline');
});

test('other Create as choices are kept from either start', () => {
  for (const t of ['arrow', 'perimeter', 'area'] as const) {
    assert.equal(pickAsForOrigin('measure', t), t);
    assert.equal(pickAsForOrigin('markup', t), t);
  }
  assert.equal(pickAsForOrigin('measure', 'length'), 'length');
  assert.equal(pickAsForOrigin('markup', 'line'), 'line');
});

test('the Measure and Takeoff tabs start measurements, every other tab starts markups', () => {
  assert.equal(pickOriginOfTab('measure'), 'measure');
  assert.equal(pickOriginOfTab('takeoff'), 'measure');
  assert.equal(pickOriginOfTab('markup'), 'markup');
  assert.equal(pickOriginOfTab('home'), 'markup');
});
