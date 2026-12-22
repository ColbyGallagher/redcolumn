import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inPreferredLengthUnit, setPreferredLengthUnit, type Scale } from './scale.ts';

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
