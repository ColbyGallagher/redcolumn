import { test } from 'node:test';
import assert from 'node:assert/strict';
import { areaUnitOf, calibratedScale, formatArea, formatLength, formatVolume, volumeUnitOf, type Scale } from '@nb/measure';
import {
  applyMeasureOverride,
  quantityPrecisionValue,
  quantityUnitOf,
  scaleWithPageUnits,
  scaleWithPrecision,
  scaleWithQuantityUnit,
  scaleWithUnitSystem,
} from './measureUnits.ts';

const imperialScale: Scale = {
  ...calibratedScale(100, 10, 'ft', false),
  precision: 2,
};

test('scaleWithUnitSystem switches system with ownUnits while keeping real size', () => {
  const metric = scaleWithUnitSystem(imperialScale, 'metric');
  assert.equal(metric.ownUnits, true);
  assert.equal(metric.unit, 'm');
  assert.equal(areaUnitOf(metric), 'm');
  assert.equal(volumeUnitOf(metric), 'm');
  assert.equal(metric.feetInches, false);
  assert.equal(metric.precision, 2);
  assert.equal(metric.metersPerPoint, imperialScale.metersPerPoint);
  // 100 pt is 10 ft = 3.048 m -> 3.05 m.
  assert.equal(formatLength(100 * metric.metersPerPoint, metric), '3.05 m');
});

test('scaleWithQuantityUnit overrides only the targeted quantity with ownUnits', () => {
  const inInches = scaleWithQuantityUnit(imperialScale, 'length', 'in');
  assert.equal(inInches.ownUnits, true);
  assert.equal(inInches.unit, 'in');
  assert.equal(inInches.precision, 2);
  assert.equal(formatLength(100 * inInches.metersPerPoint, inInches), '120.00 in');

  const inSqYd = scaleWithQuantityUnit(imperialScale, 'area', 'yd');
  assert.equal(inSqYd.ownUnits, true);
  assert.equal(inSqYd.unit, 'ft');
  assert.equal(areaUnitOf(inSqYd), 'yd');
  // 9 sq ft = 1 sy.
  assert.equal(formatArea(9 * 0.3048 * 0.3048, inSqYd), '1.00 sy');

  const inCuYd = scaleWithQuantityUnit(imperialScale, 'volume', 'yd');
  assert.equal(inCuYd.ownUnits, true);
  assert.equal(volumeUnitOf(inCuYd), 'yd');
  // 27 cu ft = 1 cy.
  assert.equal(formatVolume(27 * 0.3048 ** 3, inCuYd), '1.00 cy');
});

test('scaleWithPrecision overrides precision per quantity and respects inch fractions', () => {
  const threeDec = scaleWithPrecision(imperialScale, 'length', false, 3);
  assert.equal(threeDec.ownUnits, true);
  assert.equal(threeDec.feetInches, false);
  assert.equal(threeDec.precision, 3);
  assert.equal(quantityPrecisionValue(threeDec, 'length'), 'd3');

  const frac = scaleWithPrecision(imperialScale, 'length', true, 16);
  assert.equal(frac.feetInches, true);
  assert.equal(frac.precision, 16);
  assert.equal(quantityPrecisionValue(frac, 'length'), 'f16');

  const areaPrec = scaleWithPrecision(imperialScale, 'area', false, 4);
  assert.equal(areaPrec.areaPrecision, 4);
  assert.equal(quantityPrecisionValue(areaPrec, 'area'), 'd4');
});

test('applyMeasureOverride returns undefined when no override is set and applies overrides cleanly', () => {
  assert.equal(applyMeasureOverride(imperialScale, null), undefined);
  assert.equal(applyMeasureOverride(imperialScale, {}), undefined);

  const overridden = applyMeasureOverride(imperialScale, { unitSystem: 'metric', unit: 'mm', precision: 1 });
  assert.ok(overridden);
  assert.equal(overridden.ownUnits, true);
  assert.equal(overridden.unit, 'mm');
  assert.equal(overridden.precision, 1);
  assert.equal(overridden.metersPerPoint, imperialScale.metersPerPoint);
});

test('scaleWithPageUnits sets page-level default units with ownUnits', () => {
  const page = scaleWithPageUnits(imperialScale, { unitSystem: 'metric', lengthUnit: 'mm', areaUnit: 'm', volumeUnit: 'm' });
  assert.equal(page.ownUnits, true);
  assert.equal(quantityUnitOf(page, 'length'), 'mm');
  assert.equal(quantityUnitOf(page, 'area'), 'm');
  assert.equal(quantityUnitOf(page, 'volume'), 'm');
  assert.equal(page.metersPerPoint, imperialScale.metersPerPoint);
});
