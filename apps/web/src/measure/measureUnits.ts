import {
  areaUnitOf,
  UNIT_PRECISION,
  volumeUnitOf,
  type LengthUnit,
  type Scale,
} from '@nb/measure';
import { SYSTEM_DEFAULTS, systemOf, type UnitSystem } from '../settings/settings';
import { precisionValue } from './scalePresets';

export type MeasureQuantity = 'length' | 'area' | 'volume';

/**
 * A tool-level unit/precision override for newly drawn measurements while a measure tool is active.
 * Unset fields inherit from the page (or viewport) scale where the measurement is placed.
 */
export interface MeasureUnitOverride {
  unitSystem?: UnitSystem;
  unit?: LengthUnit;
  areaUnit?: LengthUnit;
  volumeUnit?: LengthUnit;
  feetInches?: boolean;
  precision?: number;
  areaPrecision?: number;
  volumePrecision?: number;
}

/** The display unit of `scale` for a given measurement quantity. */
export function quantityUnitOf(scale: Scale, quantity: MeasureQuantity): LengthUnit {
  if (quantity === 'area') return areaUnitOf(scale);
  if (quantity === 'volume') return volumeUnitOf(scale);
  return scale.unit;
}

/** The precision dropdown value (`d2`, `f16`, ...) of `scale` for a given measurement quantity. */
export function quantityPrecisionValue(scale: Scale, quantity: MeasureQuantity): string {
  if (quantity === 'area') return `d${scale.areaPrecision ?? (scale.feetInches ? 2 : scale.precision)}`;
  if (quantity === 'volume') return `d${scale.volumePrecision ?? (scale.feetInches ? 2 : scale.precision)}`;
  return precisionValue(scale, `d${UNIT_PRECISION[scale.unit]}`);
}

/** Returns `base` switched to `system` (metric or imperial) with `ownUnits: true`, preserving its real-world scale. */
export function scaleWithUnitSystem(base: Scale, system: UnitSystem): Scale {
  const defaults = SYSTEM_DEFAULTS[system];
  const curArea = areaUnitOf(base);
  const curVol = volumeUnitOf(base);
  const unit = systemOf(base.unit) === system ? base.unit : defaults.lengthUnit;
  const areaUnit = systemOf(curArea) === system ? curArea : defaults.areaUnit;
  const volumeUnit = systemOf(curVol) === system ? curVol : defaults.volumeUnit;
  const feetInches = base.feetInches && (unit === 'ft' || unit === 'in');
  const precision = feetInches ? base.precision : unit === base.unit && !base.feetInches ? base.precision : UNIT_PRECISION[unit];
  const next: Scale = {
    ...base,
    unit,
    areaUnit,
    volumeUnit,
    feetInches,
    precision,
    ownUnits: true,
  };
  if (next.areaLabel && next.areaLabel.unit !== areaUnit) delete next.areaLabel;
  if (next.volumeLabel && next.volumeLabel.unit !== volumeUnit) delete next.volumeLabel;
  return next;
}

/** Returns `base` with its unit for `quantity` overridden to `unit` and `ownUnits: true`. */
export function scaleWithQuantityUnit(base: Scale, quantity: MeasureQuantity, unit: LengthUnit): Scale {
  if (quantity === 'area') {
    const next: Scale = { ...base, areaUnit: unit, ownUnits: true };
    if (next.areaLabel && next.areaLabel.unit !== unit) delete next.areaLabel;
    return next;
  }
  if (quantity === 'volume') {
    const next: Scale = { ...base, volumeUnit: unit, ownUnits: true };
    if (next.volumeLabel && next.volumeLabel.unit !== unit) delete next.volumeLabel;
    return next;
  }
  const feetInches = base.feetInches && (unit === 'ft' || unit === 'in');
  const precision = feetInches ? base.precision : base.unit === unit && !base.feetInches ? base.precision : UNIT_PRECISION[unit];
  return { ...base, unit, feetInches, precision, ownUnits: true };
}

/** Returns `base` with its precision for `quantity` overridden and `ownUnits: true`. */
export function scaleWithPrecision(base: Scale, quantity: MeasureQuantity, feetInches: boolean, precision: number): Scale {
  if (quantity === 'area') return { ...base, areaPrecision: precision, ownUnits: true };
  if (quantity === 'volume') return { ...base, volumePrecision: precision, ownUnits: true };
  const fi = feetInches && (base.unit === 'ft' || base.unit === 'in');
  return { ...base, feetInches: fi, precision, ownUnits: true };
}

/** Applies a tool-level override to `base`, returning undefined when no override is active. */
export function applyMeasureOverride(base: Scale, override: MeasureUnitOverride | null): Scale | undefined {
  if (!override) return undefined;
  const hasAny =
    override.unitSystem !== undefined ||
    override.unit !== undefined ||
    override.areaUnit !== undefined ||
    override.volumeUnit !== undefined ||
    override.precision !== undefined ||
    override.areaPrecision !== undefined ||
    override.volumePrecision !== undefined;
  if (!hasAny) return undefined;
  let next: Scale = override.unitSystem ? scaleWithUnitSystem(base, override.unitSystem) : { ...base, ownUnits: true };
  if (override.unit !== undefined) next = scaleWithQuantityUnit(next, 'length', override.unit);
  if (override.areaUnit !== undefined) next = scaleWithQuantityUnit(next, 'area', override.areaUnit);
  if (override.volumeUnit !== undefined) next = scaleWithQuantityUnit(next, 'volume', override.volumeUnit);
  if (override.precision !== undefined) next = scaleWithPrecision(next, 'length', !!override.feetInches, override.precision);
  if (override.areaPrecision !== undefined) next = scaleWithPrecision(next, 'area', false, override.areaPrecision);
  if (override.volumePrecision !== undefined) next = scaleWithPrecision(next, 'volume', false, override.volumePrecision);
  return next;
}

/** Updates a page's default measurement units on `base` with `ownUnits: true` so the page keeps its own default. */
export function scaleWithPageUnits(
  base: Scale,
  patch: { unitSystem?: UnitSystem; lengthUnit?: LengthUnit; areaUnit?: LengthUnit; volumeUnit?: LengthUnit },
): Scale {
  let next: Scale = patch.unitSystem ? scaleWithUnitSystem(base, patch.unitSystem) : { ...base, ownUnits: true };
  if (patch.lengthUnit !== undefined) next = scaleWithQuantityUnit(next, 'length', patch.lengthUnit);
  if (patch.areaUnit !== undefined) next = scaleWithQuantityUnit(next, 'area', patch.areaUnit);
  if (patch.volumeUnit !== undefined) next = scaleWithQuantityUnit(next, 'volume', patch.volumeUnit);
  return next;
}
