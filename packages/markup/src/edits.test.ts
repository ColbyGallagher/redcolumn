import { test } from 'node:test';
import assert from 'node:assert/strict';
import { measureValue, METERS_PER_UNIT, type Scale } from '@nb/measure';
import { autoSizedPoints, canAutoSize, canResizeAngle, canResizeLength, canResizeSegment, canRoundCorners, defaultCornerRadius, markupColours, recolouredStyle, resizedAngle, resizedMeasurement, resizedSegment } from './edits.ts';
import { markupShape } from './geometry.ts';
import { legendRows } from './legend.ts';
import { DEFAULT_STYLES, measureProps, type Markup, type MarkupType, type Point } from './model.ts';
import { MarkupStore } from './store.ts';

function mk(type: MarkupType, points: Point[], extra: Partial<Markup> = {}): Markup {
  return { id: `${type}-${points.length}`, type, pageIndex: 0, points, style: { ...DEFAULT_STYLES[type] }, status: 'none', author: '', createdAt: 1, modifiedAt: 1, ...extra };
}

test('Change Colours lists each colour once and swaps line, fill and text colours', () => {
  const a = mk('rect', [[0, 0], [10, 10]], { style: { ...DEFAULT_STYLES.rect, stroke: '#FF0000', fill: '#00ff00' } });
  const b = mk('text', [[0, 0], [10, 10]], { style: { ...DEFAULT_STYLES.text, stroke: '#ff0000', fill: null, textColor: '#0000ff' } });
  assert.deepEqual(markupColours([a, b]), ['#ff0000', '#00ff00', '#0000ff']);
  const map = { '#ff0000': '#123456' };
  assert.deepEqual([recolouredStyle(a.style, map)?.stroke, recolouredStyle(a.style, map)?.fill], ['#123456', '#00ff00']);
  assert.equal(recolouredStyle(b.style, { '#0000ff': '#ffffff' })?.textColor, '#ffffff');
  assert.equal(recolouredStyle(a.style, { '#abcdef': '#000000' }), null);
});

test('rounded corners curve rectangles, polygons and polylines, but not text boxes', () => {
  const curves = (m: Markup) => markupShape(m)[0]!.path.filter((c) => c[0] === 'C').length;
  const rect = mk('rect', [[0, 0], [100, 50]]);
  assert.equal(curves(rect), 0);
  assert.equal(curves({ ...rect, style: { ...rect.style, cornerRadius: 10 } }), 4);
  const poly = mk('polygon', [[0, 0], [100, 0], [50, 80]], { style: { ...DEFAULT_STYLES.polygon, cornerRadius: 8 } });
  assert.equal(curves(poly), 3);
  // A polyline's ends stay sharp: only its inner corners round.
  const line = mk('polyline', [[0, 0], [50, 0], [50, 50], [100, 50]], { style: { ...DEFAULT_STYLES.polyline, cornerRadius: 8 } });
  assert.equal(curves(line), 2);
  assert.deepEqual([canRoundCorners(rect), canRoundCorners({ type: 'text' }), canRoundCorners({ type: 'polygon' })], [true, false, true]);
  assert.equal(defaultCornerRadius(rect), 5);
});

test('Auto-size fits a text box to its text and keeps its top-left corner', () => {
  const measure = (s: string) => s.length * 6;
  const box = mk('text', [[20, 30], [400, 300]], { text: 'Hello\nwide world line', style: { ...DEFAULT_STYLES.text, fontSize: 10 } });
  const pts = autoSizedPoints(box, measure)!;
  // 15 characters × 6 + padding; 2 lines × 12 + padding.
  assert.deepEqual(pts, [[20, 30], [20 + Math.ceil(90 + 8 + 1.5), 30 + Math.ceil(24 + 8)]]);
  const callout = mk('callout', [[0, 0], [10, 10], [50, 50], [300, 200]], { text: 'ab', style: { ...DEFAULT_STYLES.callout, fontSize: 10 } });
  const c = autoSizedPoints(callout, measure)!;
  assert.deepEqual(c.slice(0, 3), [[0, 0], [10, 10], [50, 50]], 'the leader stays where it was');
  assert.equal(canAutoSize({ type: 'rect', text: 'x' }), false);
  assert.equal(canAutoSize({ type: 'text', text: '' }), false);
});

test('markups left out of legends are not listed', () => {
  const legend = mk('legend', [[0, 0], [100, 100]]);
  const shown = mk('rect', [[0, 0], [10, 10]], { id: 'a' });
  const left = mk('cloud', [[0, 0], [10, 10]], { id: 'b', legendHidden: true });
  assert.deepEqual(legendRows(legend, [legend, shown, left]).map((r) => r.sample.id), ['a']);
});

test('flattening some markups moves the remaining imported ones to their annotations’ new places', async () => {
  const store = await MarkupStore.open('flat', { persist: false });
  const imported = (id: string, index: number, owned?: number[]): Markup => ({ ...mk('rect', [[0, 0], [1, 1]]), id, pdfAnnot: { index, digest: 'x', ...(owned ? { owned } : {}) } });
  store.importAnnotations([imported('a', 0, [1]), imported('b', 2, [3, 4]), imported('c', 5), { ...mk('rect', [[0, 0], [1, 1]]), id: 'mine' }], [], { 0: [0, 1, 2, 3, 4, 5] });
  // "a" (with its reply at 1) and "mine" are flattened.
  store.removeFlattened(['a', 'mine'], { 0: [0, 1] });
  assert.deepEqual(store.all().map((m) => [m.id, m.pdfAnnot?.index, m.pdfAnnot?.owned]), [['b', 0, [1, 2]], ['c', 3, undefined]]);
  assert.deepEqual(store.importedAnnotations(), { 0: [0, 1, 2, 3] });
  assert.equal(store.undoHistory().length, 0);
  await store.destroy();
});

test('an auto-sized text box grows with its line spacing', () => {
  const measure = (s: string) => s.length * 6;
  const height = (lineHeight?: number) => {
    const m = mk('text', [[0, 0], [100, 50]], { text: 'one\ntwo\nthree', style: { ...DEFAULT_STYLES.text, fontSize: 10, lineHeight } });
    const [a, b] = autoSizedPoints(m, measure)!;
    return b![1] - a![1];
  };
  assert.equal(height(), Math.ceil(3 * 10 * 1.2 + 8));
  assert.equal(height(2), 3 * 10 * 2 + 8);
  assert.ok(height(2) > height(1));
});

const FT = METERS_PER_UNIT.ft;
const SCALE_10PT_FT: Scale = { metersPerPoint: FT / 10, unit: 'ft', feetInches: true, precision: 16, label: '10 pt = 1 ft' };

test('canResizeLength accepts length-based measurements with enough points', () => {
  assert.equal(canResizeLength(mk('length', [[0, 0], [100, 0]])), true);
  assert.equal(canResizeLength(mk('diameter', [[0, 0], [100, 0]])), true);
  assert.equal(canResizeLength(mk('radius', [[0, 0], [100, 0]])), true);
  assert.equal(canResizeLength(mk('polylength', [[0, 0], [100, 0], [100, 50]])), true);
  assert.equal(canResizeLength(mk('perimeter', [[0, 0], [100, 0], [100, 50]])), true);
  assert.equal(canResizeLength(mk('arcLength', [[0, 0], [50, -50], [100, 0]])), true);
  assert.equal(canResizeLength(mk('length', [[0, 0]])), false);
  assert.equal(canResizeLength(mk('perimeter', [[0, 0], [100, 0]])), false);
  assert.equal(canResizeLength(mk('area', [[0, 0], [100, 0], [100, 50]])), false);
  assert.equal(canResizeLength(mk('count', [[0, 0]])), false);
  assert.equal(canResizeLength(mk('angle', [[0, 0], [50, 0], [50, 50]])), false);
  assert.equal(canResizeLength(mk('manual', [[0, 0]])), false);
  assert.equal(canResizeLength(mk('line', [[0, 0], [100, 0]])), false);
});

test('resizedMeasurement extends and shortens straight two-point measurements from their start point', () => {
  // 200 pt = 20 ft -> 35 ft (350 pt), keeping [300, 450] fixed and preserving direction.
  const len = mk('length', [[300, 450], [500, 450]]);
  const grown = resizedMeasurement(len, 35 * FT, SCALE_10PT_FT)!;
  assert.deepEqual(grown.points, [[300, 450], [650, 450]]);

  // Diagonal drawn down-left: 3-4-5 triangle -> 50 pt (5 ft) scaled to 10 ft (100 pt).
  const diag = mk('radius', [[100, 100], [70, 140]]);
  const diagResized = resizedMeasurement(diag, 10 * FT, SCALE_10PT_FT)!;
  assert.equal(diagResized.points[0]![0], 100);
  assert.equal(diagResized.points[0]![1], 100);
  assert.ok(Math.abs(diagResized.points[1]![0] - 40) < 1e-9);
  assert.ok(Math.abs(diagResized.points[1]![1] - 180) < 1e-9);

  // Coincident endpoints extend rightward.
  const zero = mk('diameter', [[10, 20], [10, 20]]);
  assert.deepEqual(resizedMeasurement(zero, 4 * FT, SCALE_10PT_FT)!.points, [[10, 20], [50, 20]]);
});

test('resizedMeasurement handles slopes and impossible elevation lengths', () => {
  // 6:12 pitch: factor = sqrt(1 + 0.25) = sqrt(1.25).
  const sloped = mk('length', [[0, 0], [200, 0]], { slope: { kind: 'pitch', value: 6 } });
  const target = 20 * FT * Math.sqrt(1.25);
  const res = resizedMeasurement(sloped, target, SCALE_10PT_FT)!;
  assert.ok(Math.abs(res.points[1]![0] - 200) < 1e-9);
  assert.ok(Math.abs(measureValue('length', res.points, SCALE_10PT_FT.metersPerPoint, measureProps(sloped)) - target) < 1e-9);

  // Elevation slope from 0 to 3 m: target 5 m -> plan 4 m (40 m at 0.1 m/pt).
  const metric: Scale = { metersPerPoint: 0.1, unit: 'm', feetInches: false, precision: 2, label: '10 pt = 1 m' };
  const elev = mk('length', [[0, 0], [20, 0]], { slope: { kind: 'elevation', from: 0, to: 3 } });
  const elevRes = resizedMeasurement(elev, 5, metric)!;
  assert.ok(Math.abs(elevRes.points[1]![0] - 40) < 1e-9);
  assert.equal(resizedMeasurement(elev, 3, metric), null, 'equal to vertical rise is impossible');
  assert.equal(resizedMeasurement(elev, 2, metric), null, 'shorter than vertical rise is impossible');
});

test('resizedMeasurement scales multi-segment, curved, and separate-Y-scale measurements accurately', () => {
  // Polylength: 200 + 100 = 300 pt (30 ft) -> 45 ft (factor 1.5).
  const poly = mk('polylength', [[10, 20], [210, 20], [210, 120]]);
  const polyRes = resizedMeasurement(poly, 45 * FT, SCALE_10PT_FT)!;
  assert.deepEqual(polyRes.points, [[10, 20], [310, 20], [310, 170]]);

  // Curved polylength with bulge: total length doubles.
  const curved = mk('polylength', [[0, 0], [100, 0]], { bulges: [1] });
  const before = measureValue('polylength', curved.points, SCALE_10PT_FT.metersPerPoint, measureProps(curved));
  const curvedRes = resizedMeasurement(curved, before * 2, SCALE_10PT_FT)!;
  const after = measureValue('polylength', curvedRes.points, SCALE_10PT_FT.metersPerPoint, measureProps({ ...curved, ...curvedRes }));
  assert.ok(Math.abs(after - before * 2) < 1e-6);

  // Separate Y scale: vertical length of 100 pt at yMetersPerPoint = 2 * metersPerPoint is 20 ft -> resize to 10 ft = 50 pt.
  const xyScale: Scale = { ...SCALE_10PT_FT, yMetersPerPoint: SCALE_10PT_FT.metersPerPoint * 2 };
  const vert = mk('length', [[50, 50], [50, 150]]);
  const vertRes = resizedMeasurement(vert, 10 * FT, xyScale)!;
  assert.deepEqual(vertRes.points, [[50, 50], [50, 100]]);
  assert.ok(Math.abs(measureValue('length', vertRes.points, xyScale.metersPerPoint, measureProps(vert), xyScale.yMetersPerPoint) - 10 * FT) < 1e-9);

  // Perimeter: 200 x 100 rectangle (60 ft) -> 30 ft (factor 0.5).
  const perim = mk('perimeter', [[0, 0], [200, 0], [200, 100], [0, 100]]);
  const perimRes = resizedMeasurement(perim, 30 * FT, SCALE_10PT_FT)!;
  assert.deepEqual(perimRes.points, [[0, 0], [100, 0], [100, 50], [0, 50]]);

  // Arc length: half-circle of radius 100 pt (10 ft) -> double length.
  const arc = mk('arcLength', [[0, 0], [100, -100], [200, 0]]);
  const arcBefore = measureValue('arcLength', arc.points, SCALE_10PT_FT.metersPerPoint);
  const arcRes = resizedMeasurement(arc, arcBefore * 2, SCALE_10PT_FT)!;
  const arcAfter = measureValue('arcLength', arcRes.points, SCALE_10PT_FT.metersPerPoint);
  assert.ok(Math.abs(arcAfter - arcBefore * 2) < 1e-6);

  // Non-positive or non-finite values are rejected.
  assert.equal(resizedMeasurement(poly, 0, SCALE_10PT_FT), null);
  assert.equal(resizedMeasurement(poly, -5, SCALE_10PT_FT), null);
  assert.equal(resizedMeasurement(poly, Number.NaN, SCALE_10PT_FT), null);
});

test('resizedSegment updates one segment of a polylength or perimeter edge', () => {
  // Polylength: 200 + 100 pt (20 ft + 10 ft). Editing segment 0 to 30 ft shifts segment 1 downstream.
  const poly = mk('polylength', [[0, 0], [200, 0], [200, 100]]);
  assert.equal(canResizeSegment(poly, 0), true);
  assert.equal(canResizeSegment(poly, 1), true);
  assert.equal(canResizeSegment(poly, 2), false);
  const polySeg = resizedSegment(poly, 0, 30 * FT, SCALE_10PT_FT)!;
  assert.deepEqual(polySeg.points, [[0, 0], [300, 0], [300, 100]]);

  // Editing segment 1 of the polylength leaves segment 0 unchanged.
  const polySeg2 = resizedSegment(poly, 1, 5 * FT, SCALE_10PT_FT)!;
  assert.deepEqual(polySeg2.points, [[0, 0], [200, 0], [200, 50]]);

  // Curved polylength segment scales proportionally while shifting downstream vertices.
  const curved = mk('polylength', [[0, 0], [100, 0], [100, 50]], { bulges: [1, 0] });
  const segBefore = measureValue('polylength', [curved.points[0]!, curved.points[1]!], SCALE_10PT_FT.metersPerPoint, { bulges: [1] });
  const curvedRes = resizedSegment(curved, 0, segBefore * 2, SCALE_10PT_FT)!;
  const segAfter = measureValue('polylength', [curvedRes.points[0]!, curvedRes.points[1]!], SCALE_10PT_FT.metersPerPoint, { bulges: [1] });
  assert.ok(Math.abs(segAfter - segBefore * 2) < 1e-6);
  assert.ok(Math.abs(curvedRes.points[2]![0] - 200) < 1e-6);
  assert.ok(Math.abs(curvedRes.points[2]![1] - 50) < 1e-6);

  // Perimeter: 4 closed edges including the closing edge (index 3).
  const perim = mk('perimeter', [[0, 0], [200, 0], [200, 100], [0, 100]]);
  assert.equal(canResizeSegment(perim, 3), true);
  assert.equal(canResizeSegment(perim, 4), false);
  const perimEdge = resizedSegment(perim, 0, 25 * FT, SCALE_10PT_FT)!;
  assert.deepEqual(perimEdge.points, [[0, 0], [250, 0], [200, 100], [0, 100]]);
  const closingEdge = resizedSegment(perim, 3, 15 * FT, SCALE_10PT_FT)!;
  assert.deepEqual(closingEdge.points, [[0, -50], [200, 0], [200, 100], [0, 100]]);

  // Disallowed types / indices / values return null.
  assert.equal(canResizeSegment(mk('area', [[0, 0], [100, 0], [100, 50]]), 0), false);
  assert.equal(resizedSegment(poly, 0, 0, SCALE_10PT_FT), null);
});

test('resizedAngle rotates the second ray about the vertex preserving length, side, and separate Y scale', () => {
  const ang = mk('angle', [[300, 450], [400, 450], [300, 350]]);
  assert.equal(canResizeAngle(ang), true);
  assert.equal(canResizeAngle(mk('angle', [[0, 0], [10, 0]])), false);
  assert.equal(canResizeAngle(mk('length', [[0, 0], [10, 0], [10, 10]])), false);

  const res90 = resizedAngle(ang, 90)!;
  assert.deepEqual(res90.points.slice(0, 2), [[300, 450], [400, 450]]);
  assert.ok(Math.abs(measureValue('angle', res90.points, 1) - 90) < 1e-9);
  const rBefore = Math.hypot(300 - 400, 350 - 450);
  const rAfter = Math.hypot(res90.points[2]![0] - 400, res90.points[2]![1] - 450);
  assert.ok(Math.abs(rAfter - rBefore) < 1e-9);
  assert.ok(res90.points[2]![1] < 450, 'keeps the second ray on the same side (above vertex)');

  // Separate Y scale: angle computed in stretched space matches target.
  const xyScale: Scale = { ...SCALE_10PT_FT, yMetersPerPoint: SCALE_10PT_FT.metersPerPoint * 2 };
  const resXY = resizedAngle(ang, 60, xyScale)!;
  assert.ok(Math.abs(measureValue('angle', resXY.points, xyScale.metersPerPoint, {}, xyScale.yMetersPerPoint) - 60) < 1e-9);

  // Boundary & out-of-range values.
  assert.ok(Math.abs(measureValue('angle', resizedAngle(ang, 0)!.points, 1) - 0) < 1e-9);
  assert.ok(Math.abs(measureValue('angle', resizedAngle(ang, 180)!.points, 1) - 180) < 1e-9);
  assert.equal(resizedAngle(ang, -1), null);
  assert.equal(resizedAngle(ang, 181), null);
});
