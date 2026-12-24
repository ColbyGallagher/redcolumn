import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatArea, formatVolume, inPreferredLengthUnit, setPreferredAreaUnit, setPreferredLengthUnit, setPreferredVolumeUnit, type Scale } from './scale.ts';

const POINT_M = 0.0254 / 72;
const scaleIn = (unit: Scale['unit'], precision: number): Scale => ({ metersPerPoint: POINT_M * 100, unit, feetInches: false, precision, label: '1:100' });

test("a precision the user set on a scale keeps its resolution in the preferred length unit; a unit's default becomes the new unit's", () => {
  try {
    setPreferredLengthUnit('mm');
    // Metres at the default 2 decimals: the default of mm, whole millimetres.
    assert.equal(inPreferredLengthUnit(scaleIn('m', 2)).precision, 0);
    // 3 decimals of a metre is a millimetre: still whole mm. 4 is a tenth of a millimetre.
    assert.equal(inPreferredLengthUnit(scaleIn('m', 3)).precision, 0);
    assert.equal(inPreferredLengthUnit(scaleIn('m', 4)).precision, 1);
    // 5 decimals of a metre is a hundredth of a millimetre; 3 of a kilometre (its default) is whole mm.
    assert.equal(inPreferredLengthUnit(scaleIn('m', 5)).precision, 2);
    assert.equal(inPreferredLengthUnit(scaleIn('km', 3)).precision, 0);
    // 2 decimals of a kilometre is 10 m: no decimals of a millimetre.
    assert.equal(inPreferredLengthUnit(scaleIn('km', 2)).precision, 0);
    setPreferredLengthUnit('m');
    // 5 decimals of a kilometre is a centimetre: 2 of a metre. 1 mm shown to a tenth is 4 of a metre.
    assert.equal(inPreferredLengthUnit(scaleIn('km', 5)).precision, 2);
    assert.equal(inPreferredLengthUnit(scaleIn('mm', 1)).precision, 4);
  } finally {
    setPreferredLengthUnit(null);
  }
});

const architectural = (): Scale => ({ metersPerPoint: POINT_M * 48, unit: 'ft', feetInches: true, precision: 16, label: '1/4" = 1\'-0"' });

test('an inch-fraction scale (precision is a denominator) takes the new unit default decimals, not a huge count', () => {
  try {
    // 16 is 1/16 in here, not 16 decimals: yd and mi are 2 and 3 places by default.
    setPreferredLengthUnit('yd');
    const yd = inPreferredLengthUnit(architectural());
    assert.equal(yd.feetInches, false);
    assert.equal(yd.precision, 2);
    setPreferredLengthUnit('mi');
    assert.equal(inPreferredLengthUnit(architectural()).precision, 3);
  } finally {
    setPreferredLengthUnit(null);
  }
});

test('an inch-fraction scale keeps its fractions when the preferred unit is in', () => {
  try {
    setPreferredLengthUnit('in');
    const shown = inPreferredLengthUnit(architectural());
    assert.equal(shown.unit, 'in');
    assert.equal(shown.feetInches, true);
    assert.equal(shown.precision, 16);
  } finally {
    setPreferredLengthUnit(null);
  }
});

test('a decimal precision converted to a smaller unit never exceeds the largest decimal choice', () => {
  try {
    setPreferredLengthUnit('km');
    // 4 decimals of a millimetre is 10 decimals of a kilometre by resolution; capped at 4.
    assert.equal(inPreferredLengthUnit(scaleIn('mm', 4)).precision, 4);
  } finally {
    setPreferredLengthUnit(null);
  }
});

test('a scale with ownUnits keeps its document units and area/volume precision', () => {
  try {
    setPreferredLengthUnit('m');
    setPreferredAreaUnit('cm');
    setPreferredVolumeUnit('cm');
    const docScale: Scale = {
      ...scaleIn('mm', 2),
      areaUnit: 'm',
      volumeUnit: 'm',
      areaPrecision: 2,
      volumePrecision: 2,
      ownUnits: true,
    };
    const shown = inPreferredLengthUnit(docScale);
    assert.equal(shown.unit, 'mm');
    assert.equal(shown.precision, 2);
    assert.equal(formatArea(0.2345, shown), '0.23 m²');
    assert.equal(formatVolume(1.2345, shown), '1.23 m³');
    // Even without ownUnits, explicit areaPrecision/volumePrecision prevents length precision blow-up from affecting areas.
    const converted = inPreferredLengthUnit({ ...docScale, ownUnits: undefined });
    assert.equal(converted.unit, 'm');
    assert.equal(converted.precision, 4);
    assert.equal(formatArea(0.2345, { ...converted, areaUnit: 'm' }), '2,345.00 cm²');
  } finally {
    setPreferredLengthUnit(null);
    setPreferredAreaUnit(null);
    setPreferredVolumeUnit(null);
  }
});
