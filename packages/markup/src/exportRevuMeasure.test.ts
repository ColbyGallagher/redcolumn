import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFString, PDFHexString } from 'pdf-lib';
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
