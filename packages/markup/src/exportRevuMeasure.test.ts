import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRef, PDFString, PDFHexString, degrees } from 'pdf-lib';
import type { Scale } from '@nb/measure';
import { exportWithAnnotations } from './export.ts';
import { DEFAULT_STYLES, type Markup, type MarkupType, type Point } from './model.ts';
import { assertValidPdf } from '../test/qpdf.ts';

// 1:100 with lengths in mm: one point of paper (0.0254 / 72 m) is 100 × that in the real world.
const POINT_M = 0.0254 / 72;
const scale: Scale = { metersPerPoint: POINT_M * 100, unit: 'mm', areaUnit: 'm', volumeUnit: 'm', feetInches: false, precision: 0, label: '1:100' };

const measure = (id: string, type: MarkupType, points: Point[], extra: Partial<Markup> = {}): Markup => ({
  id, type, pageIndex: 0, points, style: { ...DEFAULT_STYLES[type] }, status: 'none', author: 'Tester', createdAt: 1, modifiedAt: 1, ...extra,
});

async function saved() {
  const doc = await PDFDocument.create();
  doc.addPage([612, 792]);
  const square: Point[] = [[100, 100], [200, 100], [200, 200], [100, 200]];
  const bytes = await exportWithAnnotations((await doc.save()).buffer as ArrayBuffer, [
    measure('len', 'length', [[100, 300], [200, 300]], { style: { ...DEFAULT_STYLES.length, fontSize: 9, stroke: '#dc2626' } }),
    measure('quiet', 'length', [[100, 400], [200, 400]], { style: { ...DEFAULT_STYLES.length, showLabel: false } }),
    measure('area', 'area', square),
    measure('vol', 'volume', square.map(([x, y]) => [x + 200, y] as Point), { depth: 2.4 }),
  ], { scaleFor: () => scale, pageScales: { 0: scale } });
  await assertValidPdf(bytes);
  const out = await PDFDocument.load(bytes);
  const page = out.getPage(0);
  const annots = page.node.Annots()!.asArray().map((r) => out.context.lookup(r, PDFDict));
  const byIt = (it: string, k = 0) => annots.filter((a) => a.lookup(PDFName.of('IT'))?.toString() === `/${it}`)[k]!;
  const vp = page.node.lookup(PDFName.of('VP'), PDFArray).lookup(0, PDFDict).lookup(PDFName.of('Measure'), PDFDict);
  return { vp, length: byIt('LineDimension'), quiet: byIt('LineDimension', 1), area: byIt('PolygonDimension'), volume: byIt('PolygonVolume') };
}

const n = (d: PDFDict, key: string) => d.lookup(PDFName.of(key), PDFNumber).asNumber();
const text = (v: unknown) => (v instanceof PDFString || v instanceof PDFHexString ? v.decodeText() : String(v));

test("the page scale and every measurement's /Measure say how long a point of paper is, as Revu's do", async () => {
  const { vp, length, area, volume } = await saved();
  // /X is in mm: a point of paper is 0.0254 / 72 m = 0.35277… mm.
  for (const m of [vp, ...[length, area, volume].map((a) => a.lookup(PDFName.of('Measure'), PDFDict))]) {
    assert.ok(Math.abs(n(m, 'TargetUnitConversion') - POINT_M / 0.001) < 1e-9);
    // And /X over it is the drawing's ratio, 100.
    const x = n(m.lookup(PDFName.of('X'), PDFArray).lookup(0, PDFDict), 'C');
    assert.ok(Math.abs(x / n(m, 'TargetUnitConversion') - 100) < 1e-6);
  }
});

test("lengths, areas and volumes carry Revu's /MeasurementTypes, and a volume its depth for Revu to recalculate with", async () => {
  const { length, area, volume } = await saved();
  assert.equal(n(length, 'MeasurementTypes'), 130);
  assert.equal(n(area, 'MeasurementTypes'), 129);
  assert.equal(n(volume, 'MeasurementTypes'), 132);
  // 2.4 m in the scale's length unit (mm) is 2400, with that unit's number format.
  assert.ok(Math.abs(n(volume, 'Depth') - 2400) < 1e-9);
  const unit = volume.lookup(PDFName.of('DepthUnit'), PDFArray).lookup(0, PDFDict);
  assert.equal(text(unit.lookup(PDFName.of('U'))), 'mm');
  // Areas without a depth write none.
  assert.equal(area.get(PDFName.of('Depth')), undefined);
});

test('measurements say whether Revu shows their value (/Cap) and in what font and colour (/DS)', async () => {
  const { length, quiet, area, volume } = await saved();
  for (const a of [length, area, volume]) assert.equal(a.get(PDFName.of('Cap'))?.toString(), 'true');
  // A label hidden here stays hidden there.
  assert.equal(quiet.get(PDFName.of('Cap'))?.toString(), 'false');
  // The length's own label: 9 pt, its colour.
  const ds = text(length.lookup(PDFName.of('DS')));
  assert.match(ds, /font: Helvetica 9pt/);
  assert.match(ds, /text-align:center/);
  assert.match(ds, /color:#DC2626/);
});

test("the scale's /R is written as Revu writes it, paper = real with units, and reads back as the same scale", async () => {
  const { vp, length } = await saved();
  // 1:100: one millimetre of paper is 100 mm in the real world.
  assert.equal(text(vp.lookup(PDFName.of('R'))), '1 mm = 100 mm');
  assert.equal(text(length.lookup(PDFName.of('Measure'), PDFDict).lookup(PDFName.of('R'))), '1 mm = 100 mm');
  const { scaleFromMeasure } = await import('./bluebeam.ts');
  const back = scaleFromMeasure({ R: '1 mm = 100 mm', X: [{ U: 'mm', C: 35.27777777777778 }] })!;
  assert.equal(back.label, '1:100');
});

test("polylengths and angles carry Revu's /MeasurementTypes too", async () => {
  const doc = await PDFDocument.create();
  doc.addPage([612, 792]);
  const bytes = await exportWithAnnotations((await doc.save()).buffer as ArrayBuffer, [
    measure('pl', 'polylength', [[100, 100], [200, 100], [200, 200]]),
    measure('ang', 'angle', [[300, 100], [350, 100], [350, 150]]),
  ], { scaleFor: () => scale, pageScales: { 0: scale } });
  await assertValidPdf(bytes);
  const out = await PDFDocument.load(bytes);
  const annots = out.getPage(0).node.Annots()!.asArray().map((r) => out.context.lookup(r, PDFDict));
  const it = (name: string) => annots.find((a) => a.lookup(PDFName.of('IT'))?.toString() === `/${name}`)!;
  // As Revu writes its own: 130 for a polylength (as for a length), 1152 for an angle.
  assert.equal(n(it('PolyLineDimension'), 'MeasurementTypes'), 130);
  assert.equal(n(it('PolyLineAngle'), 'MeasurementTypes'), 1152);
});

test("diameters, radii, perimeters, polylengths and angles keep their value in Revu: a caption (/Cap, /DS) and Revu's /MeasurementTypes", async () => {
  const doc = await PDFDocument.create();
  doc.addPage([612, 792]);
  const bytes = await exportWithAnnotations((await doc.save()).buffer as ArrayBuffer, [
    measure('dia', 'diameter', [[100, 500], [200, 500]]),
    // Centre, a point on the circle 50 pt away.
    measure('rad', 'radius', [[350, 500], [400, 500]]),
    measure('per', 'perimeter', [[100, 600], [200, 600], [200, 700], [100, 700]]),
    measure('pl', 'polylength', [[300, 600], [400, 600], [400, 700]], { style: { ...DEFAULT_STYLES.polylength, showLabel: false } }),
    measure('ang', 'angle', [[450, 600], [500, 600], [500, 650]]),
  ], { scaleFor: () => scale, pageScales: { 0: scale } });
  await assertValidPdf(bytes);
  const out = await PDFDocument.load(bytes);
  const annots = out.getPage(0).node.Annots()!.asArray().map((r) => out.context.lookup(r, PDFDict));
  const it = (name: string) => annots.find((a) => a.lookup(PDFName.of('IT'))?.toString() === `/${name}`)!;
  const [dia, rad, per, pl, ang] = ['CircleDimension', 'PolygonRadius', 'PolygonDimension', 'PolyLineDimension', 'PolyLineAngle'].map(it) as PDFDict[];
  // Without /Cap, Revu redraws them with their caption off.
  for (const a of [dia!, rad!, per!, ang!]) {
    assert.equal(a.get(PDFName.of('Cap'))?.toString(), 'true');
    assert.match(text(a.lookup(PDFName.of('DS'))), /font: Helvetica \d+pt/);
  }
  // A label hidden here stays hidden there.
  assert.equal(pl!.get(PDFName.of('Cap'))?.toString(), 'false');
  // As Revu writes its own: 384 for a diameter, 130 for a radius (as for a length).
  assert.equal(n(dia!, 'MeasurementTypes'), 384);
  assert.equal(n(rad!, 'MeasurementTypes'), 130);
  // Our perimeter is a polygon, which Revu would take for an area if it said 130, so it says nothing.
  assert.equal(per!.get(PDFName.of('MeasurementTypes')), undefined);
});

/** Saves one volume on a page whose scale is `page`, and returns that page's /Measure and the volume's. */
async function savedWith(page: Scale) {
  const doc = await PDFDocument.create();
  doc.addPage([612, 792]);
  const square: Point[] = [[100, 100], [200, 100], [200, 200], [100, 200]];
  const bytes = await exportWithAnnotations((await doc.save()).buffer as ArrayBuffer, [measure('vol', 'volume', square, { depth: 2.4 })], { scaleFor: () => page, pageScales: { 0: page } });
  const out = await PDFDocument.load(bytes);
  const pg = out.getPage(0);
  const vp = pg.node.lookup(PDFName.of('VP'), PDFArray).lookup(0, PDFDict).lookup(PDFName.of('Measure'), PDFDict);
  const volume = out.context.lookup(pg.node.Annots()!.asArray()[0]!, PDFDict);
  return { vp, volume, volumeMeasure: volume.lookup(PDFName.of('Measure'), PDFDict) };
}
const first = (m: PDFDict, key: string) => m.lookup(PDFName.of(key), PDFArray).lookup(0, PDFDict);
const near = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} is not ${expected}`);

test('with mm, cm² and cm³ chosen in Preferences, a metre-scale page is saved in them, as Revu reads it', async () => {
  const { inPreferredLengthUnit, setPreferredAreaUnit, setPreferredLengthUnit, setPreferredVolumeUnit } = await import('@nb/measure');
  // A 1:100 page a file from another program measured in metres, as the store holds it.
  const stored: Scale = { metersPerPoint: POINT_M * 100, unit: 'm', feetInches: false, precision: 2, label: '1:100' };
  setPreferredLengthUnit('mm');
  setPreferredAreaUnit('cm');
  setPreferredVolumeUnit('cm');
  try {
    const { vp, volume, volumeMeasure } = await savedWith(inPreferredLengthUnit(stored));
    for (const m of [vp, volumeMeasure]) {
      // One point of paper is 25.4 / 72 mm, so at 1:100 /X is 100 × that: 2540 / 72 mm per point.
      assert.equal(text(first(m, 'X').lookup(PDFName.of('U'))), 'mm');
      near(n(first(m, 'X'), 'C'), 2540 / 72);
      near(n(m, 'TargetUnitConversion'), 25.4 / 72);
      assert.equal(text(m.lookup(PDFName.of('R'))), '1 mm = 100 mm');
      // 1 mm² is 0.01 cm² (a tenth of a cm, squared), 1 mm³ is 0.001 cm³ (a tenth, cubed).
      assert.equal(text(first(m, 'A').lookup(PDFName.of('U'))), 'sq cm');
      near(n(first(m, 'A'), 'C'), 0.01);
      assert.equal(text(first(m, 'V').lookup(PDFName.of('U'))), 'cu cm');
      near(n(first(m, 'V'), 'C'), 0.001);
    }
    // The 2.4 m depth is 2400 mm, as /X's unit.
    near(n(volume, 'Depth'), 2400);
    assert.equal(text(first(volume, 'DepthUnit').lookup(PDFName.of('U'))), 'mm');
    near(n(first(volume, 'DepthUnit'), 'C'), 2540 / 72);
  } finally {
    setPreferredLengthUnit(null);
    setPreferredAreaUnit(null);
    setPreferredVolumeUnit(null);
  }
});

test('a stored imperial page stays imperial when metric units are chosen in Preferences', async () => {
  const { inPreferredLengthUnit, setPreferredAreaUnit, setPreferredLengthUnit, setPreferredVolumeUnit } = await import('@nb/measure');
  // 1/4" = 1'-0": 18 points of paper (a quarter inch) are one foot, 0.3048 / 18 m per point.
  const stored: Scale = { metersPerPoint: 0.3048 / 18, unit: 'ft', feetInches: true, precision: 16, label: '1/4" = 1\'-0"' };
  setPreferredLengthUnit('mm');
  setPreferredAreaUnit('m');
  setPreferredVolumeUnit('m');
  try {
    assert.equal(inPreferredLengthUnit(stored), stored);
    const { vp, volumeMeasure } = await savedWith(stored);
    for (const m of [vp, volumeMeasure]) {
      assert.equal(text(first(m, 'X').lookup(PDFName.of('U'))), 'ft');
      // A foot per 18 points, so 1/18 ft per point; a point of paper is 0.0254 / 72 m, which is 1/864 ft.
      near(n(first(m, 'X'), 'C'), 1 / 18);
      near(n(m, 'TargetUnitConversion'), 1 / 864);
      assert.equal(text(m.lookup(PDFName.of('R'))), '1/4" = 1\'-0"');
      assert.equal(text(first(m, 'A').lookup(PDFName.of('U'))), 'sf');
      near(n(first(m, 'A'), 'C'), 1);
      assert.equal(text(first(m, 'V').lookup(PDFName.of('U'))), 'cf');
    }
  } finally {
    setPreferredLengthUnit(null);
    setPreferredAreaUnit(null);
    setPreferredVolumeUnit(null);
  }
});

test("/R is made from the scale unless its label is already paper = real in the scale's own unit", async () => {
  const mm100 = POINT_M * 100;
  const rOf = async (s: Scale) => text((await savedWith(s)).vp.lookup(PDFName.of('R')));
  // A label reworded from metres: /X is in mm, so it must not say "1 m = 100 m".
  assert.equal(await rOf({ metersPerPoint: mm100, unit: 'mm', feetInches: false, precision: 0, label: '1 m = 100 m' }), '1 mm = 100 mm');
  // Conversely, a 1:200 scale in metres writes /R in metres to match /X and /TargetUnitConversion.
  assert.equal(await rOf({ metersPerPoint: POINT_M * 200, unit: 'm', feetInches: false, precision: 2, label: '1:200' }), '1 m = 200 m');
  // A calibrated scale has no equation of its own.
  assert.equal(await rOf({ metersPerPoint: mm100, unit: 'mm', feetInches: false, precision: 0, label: 'Calibrated' }), '1 mm = 100 mm');
  // 1 inch = 10 ft: 0.3048 m × 10 over 72 points.
  assert.equal(await rOf({ metersPerPoint: (0.3048 * 10) / 72, unit: 'ft', feetInches: true, precision: 16, label: 'Calibrated' }), '1 in = 10 ft');
  // An imperial preset keeps its label.
  assert.equal(await rOf({ metersPerPoint: 0.3048 / 18, unit: 'ft', feetInches: true, precision: 16, label: '1/4" = 1\'-0"' }), '1/4" = 1\'-0"');
  // The same label on a scale of 9 points to the foot (an eighth of an inch) is not kept.
  assert.equal(await rOf({ metersPerPoint: 0.3048 / 9, unit: 'ft', feetInches: true, precision: 16, label: '1/4" = 1\'-0"' }), '1/8 in = 1 ft');
});

test('page-scale /VP, /Viewport and /Measure are indirect objects with /NM, Revu NumberFormat keys, and rotated BBox', async () => {
  const doc = await PDFDocument.create();
  doc.addPage([595.28, 841.89]);
  const turned = doc.addPage([595.28, 841.89]);
  turned.setRotation(degrees(90));
  const shifted = doc.addPage([2383.92, 1683.96]);
  shifted.setMediaBox(-1191.96, -841.98, 2383.92, 1683.96);
  shifted.setCropBox(-1191.96, -841.98, 2383.92, 1683.96);
  const bytes = await exportWithAnnotations((await doc.save()).buffer as ArrayBuffer, [], {
    pageScales: { 0: scale, 1: scale, 2: scale },
  });
  await assertValidPdf(bytes);
  const out = await PDFDocument.load(bytes);

  for (const [idx, expectedBox] of [[0, [0, 0, 595.28, 841.89]], [1, [0, 0, 841.89, 595.28]], [2, [0, 0, 2383.92, 1683.96]]] as const) {
    const page = out.getPage(idx);
    const vpRaw = page.node.get(PDFName.of('VP'));
    assert.ok(vpRaw instanceof PDFRef, 'page /VP should be an indirect reference');
    const vpArr = out.context.lookup(vpRaw, PDFArray);
    const entryRaw = vpArr.get(0);
    assert.ok(entryRaw instanceof PDFRef, 'viewport entry should be an indirect reference');
    const vpDict = out.context.lookup(entryRaw, PDFDict);
    const nm = vpDict.lookup(PDFName.of('NM'), PDFString).decodeText();
    assert.match(nm, /^[A-Z]{16}$/);
    const bbox = vpDict.lookup(PDFName.of('BBox'), PDFArray).asArray().map((v) => (v as PDFNumber).asNumber());
    expectedBox.forEach((v, k) => assert.ok(Math.abs(bbox[k]! - v) < 1e-3, `bbox[${k}] ${bbox[k]} !== ${v}`));
    const mRaw = vpDict.get(PDFName.of('Measure'));
    assert.ok(mRaw instanceof PDFRef, 'viewport /Measure should be an indirect reference');
    const m = out.context.lookup(mRaw, PDFDict);
    for (const key of ['X', 'D', 'A', 'V', 'T']) {
      assert.equal(text(first(m, key).lookup(PDFName.of('SS'))), '');
    }
    for (const key of ['A', 'V', 'T']) {
      assert.equal(first(m, key).get(PDFName.of('FD'))?.toString(), 'true');
    }
    assert.equal(text(first(m, 'T').lookup(PDFName.of('PS'))), '');
    assert.equal(first(m, 'T').lookup(PDFName.of('U'), PDFString).decodeText(), '°');
  }

  // Both unrotated and rotated pages still re-import as page scales in Redcolumn.
  const { readPdfExtras } = await import('./pdfExtras.ts');
  const { importViewports } = await import('./bluebeam.ts');
  const extras = await readPdfExtras(bytes);
  assert.ok(extras);
  for (const idx of [0, 1, 2]) {
    const back = importViewports(idx, extras.pages[idx]!);
    assert.ok(back.scale, `page ${idx} scale should re-import`);
    assert.equal(back.viewports.length, 0);
  }
});
