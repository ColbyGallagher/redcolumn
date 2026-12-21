import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_SCALE, formatArea, formatLength, formatVolume, SCALE_PRESETS } from '@nb/measure';

// settings.ts reads localStorage when it loads: preferences saved before grid spacing followed the units.
const store = new Map<string, string>([['nb.settings', JSON.stringify({ unitSystem: 'metric', gridSize: 0.25, gridUnit: 'in' })]]);
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
};

const { DEFAULT_SETTINGS, gridSpacingPoints, scaleInDefaultUnits, settings, switchUnitSystem, withDefaultUnits } = await import('./settings.ts');

const preset = (label: string) => SCALE_PRESETS.find((p) => p.label === label)!.scale;

test('a grid spacing saved in its own unit is converted to the unit system', () => {
  assert.equal(settings.get().gridSize, 6);
  assert.ok(Math.abs(gridSpacingPoints(settings.get()) - (6 * 72) / 25.4) < 1e-9);
});

test('switching units resets default units the new system lacks and converts the grid', () => {
  const metric = { ...DEFAULT_SETTINGS, lengthUnit: 'mm' as const, areaUnit: 'm' as const, gridSize: 5 };
  const patch = switchUnitSystem(metric, 'imperial');
  assert.deepEqual([patch.lengthUnit, patch.areaUnit, patch.volumeUnit], ['ft', 'ft', 'ft']);
  assert.equal(patch.gridSize, 3 / 16);
  assert.deepEqual(switchUnitSystem(metric, 'metric'), {});
});

test('a preset scale is shown in the default length, area and volume units', () => {
  const s = { ...DEFAULT_SETTINGS, lengthUnit: 'mm' as const, areaUnit: 'm' as const, volumeUnit: 'm' as const };
  const scale = withDefaultUnits(preset('1:100'), s);
  assert.equal(scale.unit, 'mm');
  assert.equal(scale.precision, 0);
  assert.equal(scale.metersPerPoint, preset('1:100').metersPerPoint);
  assert.equal(formatLength(1.5, scale), '1,500 mm');
  assert.equal(formatArea(2, { ...scale, precision: 2 }), '2.00 m²');
});

test('a scale with its own units, or from the other system, keeps them', () => {
  const s = { ...DEFAULT_SETTINGS, lengthUnit: 'km' as const, areaUnit: 'km' as const };
  const own = withDefaultUnits({ ...preset('1:100'), areaUnit: 'mm' }, s);
  assert.equal(own.areaUnit, 'mm');
  const calibrated = withDefaultUnits({ ...preset('1:100'), label: 'Calibrated' }, s);
  assert.equal(calibrated.unit, 'm');
  assert.equal(calibrated.areaUnit, 'km');
  assert.deepEqual(withDefaultUnits(preset('1/8" = 1\'-0"'), s), preset('1/8" = 1\'-0"'));
});

test('scaleInDefaultUnits rewords a page scale in the default units without changing its size', () => {
  const metric = { ...DEFAULT_SETTINGS, ...switchUnitSystem(DEFAULT_SETTINGS, 'metric'), unitSystem: 'metric' as const };
  const imperial = { ...DEFAULT_SETTINGS, ...switchUnitSystem(metric, 'imperial'), unitSystem: 'imperial' as const };
  const base = preset('1:100');
  const inFeet = scaleInDefaultUnits(base, imperial);
  assert.equal(inFeet.unit, 'ft');
  assert.equal(inFeet.areaUnit, 'ft');
  assert.equal(inFeet.metersPerPoint, base.metersPerPoint);
  assert.equal(inFeet.label, base.label);
  assert.equal(inFeet.feetInches, false);
  const back = scaleInDefaultUnits(inFeet, metric);
  assert.equal(back.unit, 'm');
  assert.equal(back.areaUnit, 'm');
  // Inch fractions survive a move between feet and inches.
  const fractional = { ...preset('1/8" = 1\'-0"'), feetInches: true, precision: 16 };
  assert.equal(scaleInDefaultUnits(fractional, { ...imperial, lengthUnit: 'in' }).feetInches, true);
});

test('Imperial -> Metric -> Imperial restores feet-inches and its precision', () => {
  const metric = { ...DEFAULT_SETTINGS, ...switchUnitSystem(DEFAULT_SETTINGS, 'metric'), unitSystem: 'metric' as const };
  const imperial = { ...DEFAULT_SETTINGS, ...switchUnitSystem(metric, 'imperial'), unitSystem: 'imperial' as const };
  const fractional = { ...preset('1/8" = 1\'-0"'), feetInches: true, precision: 16 };
  const inMetric = scaleInDefaultUnits(fractional, metric);
  assert.equal(inMetric.unit, 'm');
  const back = scaleInDefaultUnits(inMetric, imperial);
  assert.equal(back.unit, 'ft');
  assert.equal(back.feetInches, true);
  assert.equal(back.precision, 16);
});

test('a units change keeps Bluebeam area wording and a picked precision', () => {
  const metric = { ...DEFAULT_SETTINGS, ...switchUnitSystem(DEFAULT_SETTINGS, 'metric'), unitSystem: 'metric' as const };
  const revu = { ...preset('1:100'), unit: 'mm' as const, areaUnit: 'm' as const, volumeUnit: 'm' as const, areaLabel: { unit: 'm' as const, label: 'sq m' }, volumeLabel: { unit: 'm' as const, label: 'cu m' }, precision: 3 };
  const out = scaleInDefaultUnits(revu, { ...metric, lengthUnit: 'cm' });
  assert.deepEqual(out.areaLabel, revu.areaLabel);
  assert.deepEqual(out.volumeLabel, revu.volumeLabel);
  const same = scaleInDefaultUnits({ ...revu, unit: 'cm' }, { ...metric, lengthUnit: 'cm' });
  assert.equal(same.precision, 3);
  assert.equal(scaleInDefaultUnits(same, { ...metric, lengthUnit: 'cm' }), same);
});

test('pages with no scale use the default units', () => {
  settings.set({ unitSystem: 'imperial' });
  assert.equal(DEFAULT_SCALE.unit, 'ft');
  settings.set({ unitSystem: 'metric', lengthUnit: 'mm' });
  assert.equal(DEFAULT_SCALE.unit, 'mm');
  assert.equal(DEFAULT_SCALE.areaUnit, 'm');
});

test("areas follow Preferences › Units › Area whatever unit the page's scale or its measurements use", () => {
  settings.set({ unitSystem: 'metric', lengthUnit: 'mm', areaUnit: 'm' });
  const base = { ...preset('1:100'), unit: 'mm' as const, precision: 2 };
  // 2.5 m² is 2,500,000 mm²: a scale saying mm², or saying nothing beside mm lengths, still shows m².
  assert.equal(formatArea(2.5, { ...base, areaUnit: 'mm' }), '2.50 m²');
  assert.equal(formatArea(2.5, base), '2.50 m²');
  // Bluebeam's own wording for mm² does not name m², so m² is written the usual way.
  assert.equal(formatArea(2.5, { ...base, areaUnit: 'mm', areaLabel: { unit: 'mm', label: 'sq mm' } }), '2.50 m²');
  // A change of preference applies at once: 2.5 m² is 25,000 cm².
  settings.set({ areaUnit: 'cm' });
  assert.equal(formatArea(2.5, base), '25,000.00 cm²');
  // A page drawn in the other system keeps its own units (Preferences only offer this system's).
  const feet = preset('1/8" = 1\'-0"');
  assert.match(formatArea(1, feet), / sf$/);
  settings.set({ areaUnit: 'm' });
});

test("volumes follow Preferences › Units › Volume whatever unit the page's scale or its measurements use", () => {
  settings.set({ unitSystem: 'metric', lengthUnit: 'mm', areaUnit: 'm', volumeUnit: 'm' });
  const base = { ...preset('1:100'), unit: 'mm' as const, precision: 2 };
  // 1.5 m³ is 1,500,000,000 mm³: a scale saying mm³, or saying nothing beside mm lengths, still shows m³.
  assert.equal(formatVolume(1.5, { ...base, volumeUnit: 'mm' }), '1.50 m³');
  assert.equal(formatVolume(1.5, { ...base, areaUnit: 'mm' }), '1.50 m³');
  // Bluebeam's own wording for mm³ does not name m³, so m³ is written the usual way.
  assert.equal(formatVolume(1.5, { ...base, volumeUnit: 'mm', volumeLabel: { unit: 'mm', label: 'cu mm' } }), '1.50 m³');
  // A change of preference applies at once: 1.5 m³ is 1,500,000 cm³.
  settings.set({ volumeUnit: 'cm' });
  assert.equal(formatVolume(1.5, base), '1,500,000.00 cm³');
  // A page drawn in the other system keeps its own units (Preferences only offer this system's).
  assert.match(formatVolume(1, preset('1/8" = 1\'-0"')), / cf$/);
  settings.set({ volumeUnit: 'm' });
});

test('zoomToSearchResults defaults to true and parses from exported preferences', () => {
  assert.equal(DEFAULT_SETTINGS.zoomToSearchResults, true);
  assert.deepEqual(settings.parse(JSON.stringify({ settings: { zoomToSearchResults: false } })), { zoomToSearchResults: false });
});

test('centreSearchResults defaults to true and parses from exported preferences', () => {
  assert.equal(DEFAULT_SETTINGS.centreSearchResults, true);
  assert.deepEqual(settings.parse(JSON.stringify({ settings: { centreSearchResults: false } })), { centreSearchResults: false });
});

test('pickboxCursor defaults to false and parses from exported preferences', () => {
  assert.equal(DEFAULT_SETTINGS.pickboxCursor, false);
  assert.deepEqual(settings.parse(JSON.stringify({ settings: { pickboxCursor: true } })), { pickboxCursor: true });
});

const { TUNING_LIMITS, clampTuning } = await import('./settings.ts');

test('a tuning number is held within its limits, and the default replaces a non-number', () => {
  const { min, max } = TUNING_LIMITS.connectInLineTolerance;
  assert.equal(clampTuning('connectInLineTolerance', -3), min);
  assert.equal(clampTuning('connectInLineTolerance', 1000), max);
  assert.equal(clampTuning('connectInLineTolerance', 0), 0, 'zero is allowed');
  assert.equal(clampTuning('connectInLineTolerance', 2.5), 2.5);
  assert.equal(clampTuning('connectInLineTolerance', 'x'), DEFAULT_SETTINGS.connectInLineTolerance);
  assert.equal(clampTuning('connectInLineTolerance', Number.NaN), DEFAULT_SETTINGS.connectInLineTolerance);
});

test('settings.set and settings.parse hold tuning numbers within their limits', () => {
  settings.set({ connectInLineTolerance: 9999 });
  assert.equal(settings.get().connectInLineTolerance, TUNING_LIMITS.connectInLineTolerance.max);
  settings.set({ connectInLineTolerance: -1 });
  assert.equal(settings.get().connectInLineTolerance, TUNING_LIMITS.connectInLineTolerance.min);
  assert.equal(settings.parse(JSON.stringify({ settings: { connectInLineTolerance: 500 } })).connectInLineTolerance, TUNING_LIMITS.connectInLineTolerance.max);
  settings.set({ connectInLineTolerance: DEFAULT_SETTINGS.connectInLineTolerance });
});

test('the toolbar keeps its wrapping layout unless One Row is switched on', () => {
  assert.equal(DEFAULT_SETTINGS.toolbarOneRow, false);
  assert.equal(settings.get().toolbarOneRow, false);
  settings.set({ toolbarOneRow: true });
  assert.equal(settings.get().toolbarOneRow, true);
  assert.equal(JSON.parse(store.get('nb.settings')!).toolbarOneRow, true);
  settings.set({ toolbarOneRow: false });
  assert.equal(settings.get().toolbarOneRow, false);
});

test('an imported toolbarOneRow is kept only when it is a boolean', () => {
  assert.deepEqual(settings.parse(JSON.stringify({ settings: { toolbarOneRow: true } })), { toolbarOneRow: true });
  assert.deepEqual(settings.parse(JSON.stringify({ settings: { toolbarOneRow: 'yes' } })), {});
  assert.deepEqual(settings.parse(JSON.stringify({ settings: { toolbarOneRow: 1 } })), {});
});
