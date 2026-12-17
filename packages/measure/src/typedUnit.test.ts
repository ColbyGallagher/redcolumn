import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseLength, parseScaleNumber, typedLengthUnit } from './scale.ts';

test('the unit a typed length names first is read from its marks or words', () => {
  assert.equal(typedLengthUnit(`10'-0"`), 'ft');
  assert.equal(typedLengthUnit(`6"`), 'in');
  assert.equal(typedLengthUnit('450mm'), 'mm');
  assert.equal(typedLengthUnit('1.2 m'), 'm');
  assert.equal(typedLengthUnit('2 feet'), 'ft');
  // The first unit named wins, and a trailing bare number (5' 6 is 5 ft 6 in) names none of its own.
  assert.equal(typedLengthUnit(`5' 6`), 'ft');
  assert.equal(typedLengthUnit('1m 25cm'), 'm');
  assert.equal(typedLengthUnit('1 1/2"'), 'in');
  // A plain number names no unit; text that is not a length names none either.
  assert.equal(typedLengthUnit('25'), null);
  assert.equal(typedLengthUnit('ten feet'), null);
});

test('10\'-0" read in the unit it names is 10 feet, wherever metric is the default', () => {
  const unit = typedLengthUnit(`10'-0"`)!;
  assert.equal(parseLength(`10'-0"`, unit), 10);
});

test('text far longer than a typed length is not read as one', () => {
  // 101 characters: one more than the longest text read.
  const long = `1${' '.repeat(99)}m`;
  assert.equal(long.length, 101);
  assert.equal(parseLength(long, 'm'), null);
  assert.equal(typedLengthUnit(long), null);
  // At the limit it still reads.
  assert.equal(parseLength(`1${' '.repeat(98)}m`, 'm'), 1);
});

test('a scale number is digits with an optional decimal part, or a decimal part alone', () => {
  assert.deepEqual(['12', '1.5', '.25', '1/4', '1 1/2'].map(parseScaleNumber), [12, 1.5, 0.25, 0.25, 1.5]);
  assert.deepEqual(['5.', '.', '1.2.3', '0', ''].map(parseScaleNumber), [null, null, null, null, null]);
  // A long run of digits then a bad character is rejected without quadratic backtracking.
  assert.equal(parseScaleNumber('0'.repeat(100000) + '!'), null);
});
