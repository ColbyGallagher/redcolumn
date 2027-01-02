import { formatFixed, formatTrimmed, normalizeNumberText } from '@nb/i18n';
import type { ElevationDatum } from './elevation.ts';

export type LengthUnit = 'in' | 'ft' | 'yd' | 'mi' | 'mm' | 'cm' | 'm' | 'km';

export const METERS_PER_UNIT: Record<LengthUnit, number> = {
  in: 0.0254,
  ft: 0.3048,
  yd: 0.9144,
  mi: 1609.344,
  mm: 0.001,
  cm: 0.01,
  m: 1,
  km: 1000,
};

export const LENGTH_UNITS = Object.keys(METERS_PER_UNIT) as LengthUnit[];

/** One PDF point is 1/72 inch of paper. */
const METERS_PER_PAPER_POINT = 0.0254 / 72;

/** Drawing scale for a page: how much real-world length one PDF point represents. */
export interface Scale {
  metersPerPoint: number;
  /** Display unit for lengths; areas use its square unless `areaUnit` is set. */
  unit: LengthUnit;
  /** Unit whose square areas are shown in (e.g. m² beside lengths in mm); `unit` when unset. */
  areaUnit?: LengthUnit;
  /** Unit whose cube volumes are shown in; `areaUnit`, else `unit`, when unset. */
  volumeUnit?: LengthUnit;
  /** Wording for areas in a unit (e.g. Bluebeam's "sq m"), used while areas are in that unit. */
  areaLabel?: { unit: LengthUnit; label: string };
  /** Wording for volumes in a unit (e.g. "cu m"), used while volumes are in that unit. */
  volumeLabel?: { unit: LengthUnit; label: string };
  /** Decimal places for areas (falls back to `precision` when unset). */
  areaPrecision?: number;
  /** Decimal places for volumes (falls back to `precision` when unset). */
  volumePrecision?: number;
  /** Decimal places for angles (one when unset). */
  anglePrecision?: number;
  /** Scale came from the PDF's own /Measure: keep its units instead of overriding with Preferences › Units. */
  ownUnits?: boolean;
  /**
   * Real-world length of one PDF point measured vertically, when the page is scaled differently
   * in Y than in X. Unset means Y uses `metersPerPoint`.
   */
  yMetersPerPoint?: number;
  /**
   * Imperial lengths with inch fractions: feet as feet-inches (12'-6 1/2"), inches as fractional
   * inches (6 1/2"). Only applies when unit is ft or in.
   */
  feetInches: boolean;
  /** Decimal places, or with fractions the denominator of an inch (e.g. 16). */
  precision: number;
  /** Human-readable scale, e.g. `1/8" = 1'-0"` or `Calibrated`. */
  label: string;
  /** Page elevation reference level (datum), attached by the store when set. */
  elevationDatum?: ElevationDatum;
}

export interface ScalePreset {
  label: string;
  group: 'Architectural' | 'Engineering' | 'Metric';
  scale: Scale;
}

function paperScale(paperInches: number, realMeters: number, unit: LengthUnit, feetInches: boolean, precision: number, label: string): Scale {
  return { metersPerPoint: realMeters / (paperInches * 72), unit, feetInches, precision, label };
}

const ft = (n: number) => n * METERS_PER_UNIT.ft;

const ARCH: [string, number][] = [
  ['1/16" = 1\'-0"', 1 / 16],
  ['3/32" = 1\'-0"', 3 / 32],
  ['1/8" = 1\'-0"', 1 / 8],
  ['3/16" = 1\'-0"', 3 / 16],
  ['1/4" = 1\'-0"', 1 / 4],
  ['3/8" = 1\'-0"', 3 / 8],
  ['1/2" = 1\'-0"', 1 / 2],
  ['3/4" = 1\'-0"', 3 / 4],
  ['1" = 1\'-0"', 1],
  ['1-1/2" = 1\'-0"', 1.5],
  ['3" = 1\'-0"', 3],
];

const ENG = [10, 20, 30, 40, 50, 60, 100, 200, 500];
const METRIC = [1, 5, 10, 20, 50, 100, 200, 250, 500, 1000, 2500, 5000];

export const SCALE_PRESETS: ScalePreset[] = [
  ...ARCH.map(([label, paperIn]): ScalePreset => ({
    label,
    group: 'Architectural',
    scale: paperScale(paperIn, ft(1), 'ft', true, 16, label),
  })),
  ...ENG.map((feet): ScalePreset => {
    const label = `1" = ${feet}'`;
    return { label, group: 'Engineering', scale: paperScale(1, ft(feet), 'ft', false, 2, label) };
  }),
  ...METRIC.map((ratio): ScalePreset => {
    const label = `1:${ratio}`;
    return {
      label,
      group: 'Metric',
      scale: { metersPerPoint: METERS_PER_PAPER_POINT * ratio, unit: ratio <= 20 ? 'mm' : 'm', feetInches: false, precision: ratio <= 20 ? 0 : 2, label },
    };
  }),
];

/** Scale used for pages nobody has set: full size, measured in inches. */
export const DEFAULT_SCALE: Scale = {
  metersPerPoint: METERS_PER_PAPER_POINT,
  unit: 'in',
  feetInches: false,
  precision: 2,
  label: '1:1 (not set)',
};

/**
 * Scale from a calibration line: a segment `lengthPoints` long on the page that is `realLength`
 * `unit`s long in reality.
 */
export function calibratedScale(lengthPoints: number, realLength: number, unit: LengthUnit, feetInches = unit === 'ft'): Scale {
  if (!(lengthPoints > 0) || !(realLength > 0)) throw new Error('Calibration needs a non-zero line and length');
  return {
    metersPerPoint: (realLength * METERS_PER_UNIT[unit]) / lengthPoints,
    unit,
    feetInches: feetInches && unit === 'ft',
    precision: feetInches && unit === 'ft' ? 16 : unit === 'mm' ? 0 : 2,
    label: 'Calibrated',
  };
}

/**
 * A scale with one axis re-calibrated from a line of known length drawn along it, the other axis
 * left exactly as it was. Calibrating X sets `metersPerPoint` (a separate Y stays as it was; with
 * none, Y keeps following X); calibrating Y sets `yMetersPerPoint`, making Y separate. With no
 * current scale the line sets both axes.
 */
export function calibrateAxis(current: Scale | null, axis: 'x' | 'y', lengthPoints: number, realLength: number, unit: LengthUnit): Scale {
  const fresh = calibratedScale(lengthPoints, realLength, unit);
  if (!current) return fresh;
  if (axis === 'x') return { ...current, metersPerPoint: fresh.metersPerPoint, label: 'Calibrated' };
  return { ...current, yMetersPerPoint: fresh.metersPerPoint, label: 'Calibrated' };
}

function gcd(a: number, b: number): number {
  return b ? gcd(b, a % b) : a;
}

/** Feet-inches with the inch fraction rounded to 1/`denominator`, e.g. `12'-6 1/2"`. */
export function formatFeetInches(feet: number, denominator = 16): string {
  const sign = feet < 0 ? '-' : '';
  const totalUnits = Math.round(Math.abs(feet) * 12 * denominator);
  const wholeFeet = Math.floor(totalUnits / (12 * denominator));
  const rem = totalUnits - wholeFeet * 12 * denominator;
  const inches = Math.floor(rem / denominator);
  const frac = rem - inches * denominator;
  let inchText = String(inches);
  if (frac) {
    const g = gcd(frac, denominator);
    inchText += ` ${frac / g}/${denominator / g}`;
  }
  return `${sign}${wholeFeet}'-${inchText}"`;
}

/** A value with `precision` decimals and digit groups, in the number format people chose (`1,250.50`, `1.250,50`). */
function trimNumber(value: number, precision: number): string {
  return formatFixed(value, precision);
}

/** Inches with the fraction rounded to 1/`denominator`, e.g. `6 1/2"`. */
export function formatFractionalInches(inches: number, denominator = 16): string {
  const sign = inches < 0 ? '-' : '';
  const total = Math.round(Math.abs(inches) * denominator);
  const whole = Math.floor(total / denominator);
  const frac = total - whole * denominator;
  if (!frac) return `${sign}${whole}"`;
  const g = gcd(frac, denominator);
  return `${sign}${whole ? `${whole} ` : ''}${frac / g}/${denominator / g}"`;
}

/** Whether a scale shows lengths with inch fractions. */
export function usesFractions(scale: Scale): boolean {
  return scale.feetInches && (scale.unit === 'ft' || scale.unit === 'in');
}

/** Precision choices for a unit: decimal places, or inch fractions for feet and inches. */
export const DECIMAL_PRECISIONS = [0, 1, 2, 3, 4];
export const FRACTION_PRECISIONS = [1, 2, 4, 8, 16, 32, 64];

/** Decimal places lengths get in a unit when the app picks the unit itself. */
export const UNIT_PRECISION: Record<LengthUnit, number> = { mm: 0, cm: 1, m: 2, km: 3, in: 2, ft: 2, yd: 2, mi: 3 };

/**
 * Decimal places a scale shows lengths with. A scale that keeps its inch fractions while its unit is
 * not ft or in (so a switch back finds them) has no decimal precision of its own: the unit's default.
 */
export function lengthDecimals(scale: Scale): number {
  return scale.feetInches ? UNIT_PRECISION[scale.unit] : scale.precision;
}

export function formatLength(meters: number, scale: Scale): string {
  const value = meters / METERS_PER_UNIT[scale.unit];
  if (scale.unit === 'ft' && scale.feetInches) return formatFeetInches(value, scale.precision);
  if (scale.unit === 'in' && scale.feetInches) return formatFractionalInches(value, scale.precision);
  return `${trimNumber(value, lengthDecimals(scale))} ${scale.unit}`;
}

export const AREA_LABELS: Record<LengthUnit, string> = {
  in: 'sq in',
  ft: 'sf',
  yd: 'sy',
  mi: 'sq mi',
  mm: 'mm²',
  cm: 'cm²',
  m: 'm²',
  km: 'km²',
};

export const VOLUME_LABELS: Record<LengthUnit, string> = {
  in: 'cu in',
  ft: 'cf',
  yd: 'cy',
  mi: 'cu mi',
  mm: 'mm³',
  cm: 'cm³',
  m: 'm³',
  km: 'km³',
};

const METRIC_UNITS: ReadonlySet<LengthUnit> = new Set(['mm', 'cm', 'm', 'km']);
// The three preferred units below are process-wide state, set only by the web app's settings
// (apps/web/src/settings). A PDF written while they are set (the web app) has its areas and volumes in
// them, and its lengths when the caller passes scales through `inPreferredLengthUnit`, as the stores do;
// a caller that never sets them (sync, desktop, headless, tests) writes each scale's own units. A caller
// that must save as the app does sets them first and resets them afterwards (a test: in a `finally`).
let preferredAreaUnit: LengthUnit | null = null;
let preferredVolumeUnit: LengthUnit | null = null;

/**
 * The area unit chosen in Preferences › Units: every scale in the same unit system (metric or
 * imperial) shows areas in it, whatever unit the scale or the file's measurements name. Null lets
 * each scale use its own.
 */
export function setPreferredAreaUnit(unit: LengthUnit | null): void {
  preferredAreaUnit = unit;
}

/** The volume unit chosen in Preferences › Units, used as `setPreferredAreaUnit` is for areas. */
export function setPreferredVolumeUnit(unit: LengthUnit | null): void {
  preferredVolumeUnit = unit;
}

let preferredLengthUnit: LengthUnit | null = null;

/**
 * The length unit chosen in Preferences › Units: every scale in the same unit system is shown with
 * lengths in it (see `inPreferredLengthUnit`), whatever unit the scale names. Null shows each
 * scale's own.
 */
export function setPreferredLengthUnit(unit: LengthUnit | null): void {
  preferredLengthUnit = unit;
}

const shownScales = new WeakMap<Scale, { unit: LengthUnit; scale: Scale }>();

/**
 * `scale` as it is shown: lengths in the preferred length unit when the scale is in the same unit
 * system, at the same real size. The precision becomes the new unit's own default (whole mm, 0.01 m)
 * when the old one was its unit's default; one the user set keeps its resolution (a metre scale at 3
 * decimals, which is 1 mm, shows whole mm; at 4, tenths of a mm). Inch fractions stay (ft and in); in any other unit the precision they were (a denominator) gives way to the unit's default.
 * The same object comes back for the same scale and preference.
 */
export function inPreferredLengthUnit(scale: Scale): Scale {
  if (scale.ownUnits) return scale;
  const unit = preferredLengthUnit;
  if (!unit || scale.unit === unit || METRIC_UNITS.has(unit) !== METRIC_UNITS.has(scale.unit)) return scale;
  const hit = shownScales.get(scale);
  if (hit?.unit === unit) return hit.scale;
  const feetInches = scale.feetInches && (unit === 'ft' || unit === 'in');
  const shown: Scale = { ...scale, unit, feetInches, precision: feetInches ? scale.precision : scale.feetInches ? UNIT_PRECISION[unit] : precisionIn(scale, unit) };
  shownScales.set(scale, { unit, scale: shown });
  return shown;
}

const MAX_DECIMALS = Math.max(...DECIMAL_PRECISIONS);

/** Decimal places for `scale`'s lengths in `unit`: its default, or the resolution the scale has now. */
function precisionIn(scale: Scale, unit: LengthUnit): number {
  if (scale.precision === UNIT_PRECISION[scale.unit]) return UNIT_PRECISION[unit];
  const places = scale.precision - Math.log10(METERS_PER_UNIT[scale.unit] / METERS_PER_UNIT[unit]);
  return Math.min(MAX_DECIMALS, Math.max(0, Math.round(places)));
}

const shownLists = new WeakMap<object, { unit: LengthUnit | null; out: object }>();

/** Each page's scale as `inPreferredLengthUnit` shows it; the same object while nothing changes. */
export function scalesInPreferredLengthUnit<K extends number>(scales: Readonly<Record<K, Scale>>): Readonly<Record<K, Scale>> {
  const hit = shownLists.get(scales);
  if (hit && hit.unit === preferredLengthUnit) return hit.out as Record<K, Scale>;
  const entries = Object.entries(scales) as [string, Scale][];
  const out = entries.some(([, s]) => inPreferredLengthUnit(s) !== s) ? (Object.fromEntries(entries.map(([k, s]) => [k, inPreferredLengthUnit(s)])) as Record<K, Scale>) : scales;
  shownLists.set(scales, { unit: preferredLengthUnit, out });
  return out;
}

/** Viewports (or anything with a scale) with their scales as `inPreferredLengthUnit` shows them. */
export function withScalesInPreferredLengthUnit<T extends { scale: Scale }>(list: readonly T[]): T[] {
  const hit = shownLists.get(list);
  if (hit && hit.unit === preferredLengthUnit) return hit.out as T[];
  const out = list.some((v) => inPreferredLengthUnit(v.scale) !== v.scale) ? list.map((v) => ({ ...v, scale: inPreferredLengthUnit(v.scale) })) : (list as T[]);
  shownLists.set(list, { unit: preferredLengthUnit, out });
  return out;
}

/** The unit a scale shows areas in: the preferred one within its unit system, else its own. */
export const areaUnitOf = (scale: Scale): LengthUnit =>
  !scale.ownUnits && preferredAreaUnit && METRIC_UNITS.has(preferredAreaUnit) === METRIC_UNITS.has(scale.unit) ? preferredAreaUnit : (scale.areaUnit ?? scale.unit);
/** The unit a scale shows volumes in: the preferred one within its unit system, else its own. */
export const volumeUnitOf = (scale: Scale): LengthUnit =>
  !scale.ownUnits && preferredVolumeUnit && METRIC_UNITS.has(preferredVolumeUnit) === METRIC_UNITS.has(scale.unit) ? preferredVolumeUnit : (scale.volumeUnit ?? scale.areaUnit ?? scale.unit);

/** How a scale names its area unit. */
export const areaLabelOf = (scale: Scale): string => {
  const unit = areaUnitOf(scale);
  return scale.areaLabel?.unit === unit ? scale.areaLabel.label : AREA_LABELS[unit];
};
/** How a scale names its volume unit. */
export const volumeLabelOf = (scale: Scale): string => {
  const unit = volumeUnitOf(scale);
  return scale.volumeLabel?.unit === unit ? scale.volumeLabel.label : VOLUME_LABELS[unit];
};

export function formatVolume(cubicMeters: number, scale: Scale): string {
  const unit = volumeUnitOf(scale);
  const per = METERS_PER_UNIT[unit];
  const value = cubicMeters / (per * per * per);
  const precision = scale.volumePrecision ?? (scale.feetInches ? 2 : scale.precision);
  return `${trimNumber(value, precision)} ${volumeLabelOf(scale)}`;
}

export function formatArea(squareMeters: number, scale: Scale): string {
  const unit = areaUnitOf(scale);
  const per = METERS_PER_UNIT[unit];
  const value = squareMeters / (per * per);
  // Areas are reported in decimal units even when lengths use feet-inches.
  const precision = scale.areaPrecision ?? (scale.feetInches ? 2 : scale.precision);
  return `${trimNumber(value, precision)} ${areaLabelOf(scale)}`;
}

/** Each unit in its system's smallest unit, so conversions within a system are exact ratios. */
const IMPERIAL_IN: Partial<Record<LengthUnit, number>> = { in: 1, ft: 12, yd: 36, mi: 63360 };
const METRIC_MM: Partial<Record<LengthUnit, number>> = { mm: 1, cm: 10, m: 1000, km: 1_000_000 };

/** `value` `from`s in `to`s, exact between units of the same system. */
function convertLength(value: number, from: LengthUnit, to: LengthUnit): number {
  if (from === to) return value;
  for (const table of [IMPERIAL_IN, METRIC_MM]) {
    if (table[from] && table[to]) return (value * table[from]) / table[to];
  }
  return (value * METERS_PER_UNIT[from]) / METERS_PER_UNIT[to];
}

const UNIT_WORDS: [RegExp, LengthUnit][] = [
  [/^(?:"|''|in|inch|inches)$/, 'in'],
  [/^(?:'|ft|foot|feet)$/, 'ft'],
  [/^(?:yd|yds|yard|yards)$/, 'yd'],
  [/^(?:mi|mile|miles)$/, 'mi'],
  [/^(?:mm|millimet(?:er|re)s?)$/, 'mm'],
  [/^(?:cm|centimet(?:er|re)s?)$/, 'cm'],
  [/^(?:m|met(?:er|re)s?)$/, 'm'],
  [/^(?:km|kilomet(?:er|re)s?)$/, 'km'],
];

/** Longer than any length a person types (`1,234,567 ft 11 15/16 in` is 24); the patterns below are not run on more. */
const MAX_TYPED_LENGTH = 100;

/**
 * One part of a typed length: a number (`2`, `2.5`, `.5`, `1/2`, `2 1/2`, `2-1/2`) and an optional
 * unit mark or word, after an optional `-` or space joining it to the part before.
 */
const LENGTH_PART = /\s*-?\s*(?:(\d+)\s*\/\s*(\d+)|(\d*\.?\d+)(?:(?:\s+|\s*-\s*)(\d+)\s*\/\s*(\d+))?)\s*("|''|'|[a-z]+\.?)?/y;

/**
 * Parses a length typed by a user into `unit`s, whatever units it is typed in. Accepts plain
 * numbers in `unit` (`25`, `25.5`, `5 1/2`), and lengths with units or unit marks, in any unit and
 * mixed (`1"`, `3/4 in`, `25'-6"`, `25' 6 1/2"`, `5' 6`, `450mm`, `1.2 m`, `1m 25cm`, `2 feet`), and
 * digit groups (`1,250.5 m`, as `formatLength` writes them). Numbers follow the chosen number format,
 * so `1,5 m` and `1.250,5 m` read in German.
 * Returns null when the text is not a positive length.
 */
export function parseLength(text: string, unit: LengthUnit): number | null {
  if (text.length > MAX_TYPED_LENGTH) return null;
  // Numbers in the chosen format first: digit groups dropped (1,250 or 1.250 is one number) and a
  // decimal comma read as a point. Before the quote marks, so a Swiss 1’250 is not feet.
  const t = normalizeNumberText(text.trim())
    .toLowerCase()
    .replace(/[“”″]/g, '"')
    .replace(/[‘’′]/g, "'");
  if (!t || t.startsWith('-')) return null;
  const parts: { value: number; unit: LengthUnit | null }[] = [];
  LENGTH_PART.lastIndex = 0;
  while (LENGTH_PART.lastIndex < t.length) {
    const at = LENGTH_PART.lastIndex;
    const m = LENGTH_PART.exec(t);
    if (!m || LENGTH_PART.lastIndex === at) return null;
    const [, fracNum, fracDen, whole, num, den, mark] = m;
    if ((den && !Number(den)) || (fracDen && !Number(fracDen))) return null;
    const value = whole !== undefined ? Number(whole) + (num ? Number(num) / Number(den) : 0) : Number(fracNum) / Number(fracDen);
    let partUnit: LengthUnit | null = null;
    if (mark) {
      const word = mark.replace(/\.$/, '');
      partUnit = UNIT_WORDS.find(([re]) => re.test(word))?.[1] ?? null;
      if (!partUnit) return null;
    }
    parts.push({ value, unit: partUnit });
  }
  let total = 0;
  for (const [i, part] of parts.entries()) {
    let from = part.unit;
    if (!from) {
      if (parts.length === 1) from = unit;
      // `5' 6` is five feet six inches.
      else if (i === parts.length - 1 && parts[i - 1]!.unit === 'ft') from = 'in';
      else return null;
    }
    total += convertLength(part.value, from, unit);
  }
  return total > 0 ? total : null;
}

/**
 * Parses an angle typed by a user into degrees (0 to 180, inclusive). Accepts plain numbers and an
 * optional trailing `°`, `deg`, or `degrees`, following the chosen number format. Returns null when
 * the text is not a valid angle in [0, 180].
 */
export function parseAngle(text: string): number | null {
  if (text.length > MAX_TYPED_LENGTH) return null;
  const trimmed = normalizeNumberText(text.trim());
  const match = /^(\d+(?:\.\d+)?|\.\d+)/.exec(trimmed);
  if (!match) return null;
  const unit = trimmed.slice(match[0].length).trim();
  if (unit && !/^(?:°|deg(?:rees?)?\.?)$/i.test(unit)) return null;
  const v = Number(match[1]);
  return Number.isFinite(v) && v >= 0 && v <= 180 ? v : null;
}

/**
 * The unit a typed length names first (`10'-0"` is feet, `450mm` millimetres), or null when it
 * names none (a plain `25`) or is not a length. So a length typed in feet can be taken in feet even
 * where metric units are the default.
 */
export function typedLengthUnit(text: string): LengthUnit | null {
  if (text.length > MAX_TYPED_LENGTH) return null;
  if (parseLength(text, 'm') === null) return null;
  const t = normalizeNumberText(text.trim())
    .toLowerCase()
    .replace(/[“”″]/g, '"')
    .replace(/[‘’′]/g, "'");
  LENGTH_PART.lastIndex = 0;
  while (LENGTH_PART.lastIndex < t.length) {
    const at = LENGTH_PART.lastIndex;
    const m = LENGTH_PART.exec(t);
    if (!m || LENGTH_PART.lastIndex === at) return null;
    const mark = m[6];
    if (mark) return UNIT_WORDS.find(([re]) => re.test(mark.replace(/\.$/, '')))?.[1] ?? null;
  }
  return null;
}

function parseInches(text: string): number | null {
  // "1", "1/4", "1-1/2", "1 1/2", "0.5"
  const m = /^(\d+(?:\.\d+)?)?(?:[\s-]*(\d+)\/(\d+))?$/.exec(text.trim());
  if (!m || (!m[1] && !m[2])) return null;
  return Number(m[1] ?? 0) + (m[2] ? Number(m[2]) / Number(m[3]) : 0);
}

/**
 * Reads a drawing scale from title-block text such as `SCALE: 1/4" = 1'-0"`, `1" = 20'`, or
 * `1:100`. Returns the matching preset when there is one, so pickers recognise it. Returns null
 * for "NTS", "AS NOTED" and anything unrecognised.
 */
export function parseScaleText(text: string): Scale | null {
  // Digit groups (1:1,000, 1:2 500) are one number.
  const t = text
    .toUpperCase()
    .replace(/[“”″]/g, '"')
    .replace(/[‘’′]/g, "'")
    .replace(/(\d)[,   ](?=\d{3}(?!\d))/g, '$1');
  if (/\b(NTS|N\.T\.S\.?|NOT TO SCALE|AS NOTED|AS SHOWN)\b/.test(t)) return null;
  const imperial = /(\d+(?:\.\d+)?(?:[\s-]+\d+\/\d+)?|\d+\/\d+)\s*"\s*=\s*(\d+(?:\.\d+)?)\s*'(?:\s*-?\s*(\d+(?:\.\d+)?)\s*")?/.exec(t);
  if (imperial) {
    const paperIn = parseInches(imperial[1]!);
    const realFt = Number(imperial[2]) + Number(imperial[3] ?? 0) / 12;
    if (!paperIn || !(realFt > 0)) return null;
    const mpp = (realFt * METERS_PER_UNIT.ft) / (paperIn * 72);
    const preset = SCALE_PRESETS.find((p) => p.group !== 'Metric' && Math.abs(p.scale.metersPerPoint / mpp - 1) < 1e-6);
    if (preset) return preset.scale;
    const arch = realFt === 1;
    return { metersPerPoint: mpp, unit: 'ft', feetInches: arch, precision: arch ? 16 : 2, label: `${imperial[1]}" = ${realFt}'` };
  }
  const metric = /\b1\s*:\s*(\d+(?:\.\d+)?)\b/.exec(t);
  if (metric) {
    const ratio = Number(metric[1]);
    if (!(ratio > 0)) return null;
    const preset = SCALE_PRESETS.find((p) => p.group === 'Metric' && p.label === `1:${ratio}`);
    if (preset) return preset.scale;
    return { metersPerPoint: METERS_PER_PAPER_POINT * ratio, unit: 'm', feetInches: false, precision: 2, label: `1:${ratio}` };
  }
  return null;
}

/**
 * Reads a scale a user typed into a field. Takes everything `parseScaleText` does, and is lenient
 * about the marks: `1/4 = 1'`, `1/4 in = 1 ft`, `1/8"=1'-0"`, `1:75`. A bare `a = b` is read as
 * inches on paper to feet in reality. Returns null when the text is not a scale.
 */
export function parseTypedScale(text: string): Scale | null {
  const direct = parseScaleText(text);
  if (direct) return direct;
  const t = text
    .trim()
    .replace(/\b(?:inches|inch|in)\b\.?/gi, '"')
    .replace(/\b(?:feet|foot|ft)\b\.?/gi, "'");
  const bare = /^(\d+(?:\.\d+)?(?:[\s-]+\d+\/\d+)?|\d+\/\d+)\s*"?\s*=\s*(\d+(?:\.\d+)?)\s*'?(?:\s*-?\s*(\d+(?:\.\d+)?)\s*"?)?$/.exec(t);
  if (!bare) return parseScaleText(t);
  return parseScaleText(`${bare[1]}" = ${bare[2]}'${bare[3] ? `-${bare[3]}"` : ''}`);
}

/** Units a scale's paper side can be entered in. */
export type PaperUnit = 'in' | 'mm' | 'cm';

const PAPER_POINTS: Record<PaperUnit, number> = { in: 72, mm: 72 / 25.4, cm: 72 / 2.54 };

/** A positive number, including an inch fraction such as `1/4` or `1 1/2`. */
export function parseScaleNumber(text: string): number | null {
  const t = normalizeNumberText(text.trim());
  if (/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(t)) {
    const v = Number(t);
    return v > 0 ? v : null;
  }
  const m = /^(?:(\d+)[\s-]+)?(\d+)\s*\/\s*(\d+)$/.exec(t);
  if (!m || !Number(m[3])) return null;
  const v = Number(m[1] ?? 0) + Number(m[2]) / Number(m[3]);
  return v > 0 ? v : null;
}

/**
 * A scale number: a reduced sixteenth when it is one, otherwise a trimmed decimal. `forPeople` writes
 * the decimal in the chosen number format, for a field someone edits; without it the decimal keeps a
 * point, as scale labels are stored.
 */
export function formatScaleNumber(n: number, forPeople = false): string {
  if (!Number.isFinite(n)) return '';
  const den = 16;
  const units = Math.round(n * den);
  if (Math.abs(n * den - units) < 1e-4) {
    const whole = Math.trunc(units / den);
    const frac = units - whole * den;
    if (!frac) return String(whole);
    const g = gcd(frac, den);
    return `${whole ? `${whole} ` : ''}${frac / g}/${den / g}`;
  }
  return forPeople ? formatTrimmed(n, 6) : String(Math.round(n * 1e6) / 1e6);
}

function scalePartsLabel(paper: number, paperUnit: PaperUnit, real: number, realUnit: LengthUnit): string {
  const ps = paperUnit === 'in' ? '"' : ` ${paperUnit}`;
  const rs = realUnit === 'ft' ? "'" : realUnit === 'in' ? '"' : ` ${realUnit}`;
  return `${formatScaleNumber(paper)}${ps} = ${formatScaleNumber(real)}${rs}`;
}

/**
 * Scale from the two sides of a custom equation, such as `1/4 in = 1 ft` or `1 mm = 100 mm`.
 * Returns null when either side is not a positive length.
 */
export function scaleFromParts(
  paper: number,
  paperUnit: PaperUnit,
  real: number,
  realUnit: LengthUnit,
  opts: { feetInches?: boolean; precision?: number } = {},
): Scale | null {
  if (!(paper > 0) || !(real > 0)) return null;
  const feetInches = !!opts.feetInches && (realUnit === 'ft' || realUnit === 'in');
  const precision = opts.precision ?? (feetInches ? 16 : realUnit === 'mm' ? 0 : 2);
  return {
    metersPerPoint: (real * METERS_PER_UNIT[realUnit]) / (paper * PAPER_POINTS[paperUnit]),
    unit: realUnit,
    feetInches,
    precision,
    label: scalePartsLabel(paper, paperUnit, real, realUnit),
  };
}

/**
 * The paper and world sides of a scale, written so an architectural scale stays a fraction of an
 * inch to a foot and a metric ratio stays `1 mm = N mm`.
 */
export function scaleParts(scale: Scale): { paper: number; paperUnit: PaperUnit; real: number; realUnit: LengthUnit } {
  const imperial = scale.unit === 'in' || scale.unit === 'ft' || scale.unit === 'yd' || scale.unit === 'mi';
  if (scale.unit === 'ft' || scale.unit === 'in') {
    const paperIn = METERS_PER_UNIT[scale.unit] / (scale.metersPerPoint * PAPER_POINTS.in);
    const sixteenths = paperIn * 16;
    if (paperIn > 0 && paperIn <= 1 && Math.round(sixteenths) > 0 && Math.abs(sixteenths - Math.round(sixteenths)) < 1e-3) {
      return { paper: Math.round(sixteenths) / 16, paperUnit: 'in', real: 1, realUnit: scale.unit };
    }
    if (paperIn > 0 && paperIn < 1) return { paper: 1, paperUnit: 'in', real: 1 / paperIn, realUnit: scale.unit };
    if (paperIn >= 1 && paperIn < 24) return { paper: paperIn, paperUnit: 'in', real: 1, realUnit: scale.unit };
  }
  if (!imperial) {
    const ratio = scale.metersPerPoint / METERS_PER_PAPER_POINT;
    if (ratio >= 1 && Math.abs(ratio - Math.round(ratio)) < 1e-2) {
      return { paper: 1, paperUnit: 'mm', real: Math.round(ratio), realUnit: 'mm' };
    }
  }
  const paperUnit: PaperUnit = imperial ? 'in' : 'mm';
  return { paper: 1, paperUnit, real: (scale.metersPerPoint * PAPER_POINTS[paperUnit]) / METERS_PER_UNIT[scale.unit], realUnit: scale.unit };
}

/** The custom-equation wording of a scale, such as `1/4" = 1'` or `1 mm = 100 mm`. */
export function scaleEquation(scale: Scale): string {
  const p = scaleParts(scale);
  return scalePartsLabel(p.paper, p.paperUnit, p.real, p.realUnit);
}

/**
 * A scale's equation for reading at a glance, such as `1" = 7'-2 3/8"` for a calibrated scale that
 * works out to 1 inch = 7.2 ft: imperial lengths in feet and inches to the nearest 1/16", other
 * units as in scaleEquation.
 */
export function readableScaleEquation(scale: Scale): string {
  const p = scaleParts(scale);
  if (p.paperUnit !== 'in' || (p.realUnit !== 'ft' && p.realUnit !== 'in')) return scaleEquation(scale);
  const real = p.realUnit === 'ft' ? formatFeetInches(p.real) : formatFractionalInches(p.real);
  return `${formatScaleNumber(p.paper)}" = ${real}`;
}

/**
 * Wording of the vertical scale when the page is scaled differently in Y than in X: the matching
 * preset's label, else the custom equation. Null when Y follows X.
 */
export function yScaleLabel(scale: Scale): string | null {
  const y = scale.yMetersPerPoint;
  if (y == null || !(y > 0) || Math.abs(y / scale.metersPerPoint - 1) < 1e-4) return null;
  const yScale: Scale = { ...scale, metersPerPoint: y };
  const preset = SCALE_PRESETS.find((p) => p.scale.unit === yScale.unit && Math.abs(p.scale.metersPerPoint / y - 1) < 1e-4);
  return preset ? preset.label : scaleEquation(yScale);
}
