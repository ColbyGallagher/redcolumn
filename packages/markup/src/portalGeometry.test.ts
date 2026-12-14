import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_STYLES, type Markup, type Point } from './model.ts';
import { applyTransform, clipMarkup, clipPath, clipPolygon, composeTransforms, invertTransform, polygonArea, transformMarkup, transformScale, transformTurn, twoPointTransform } from './portalGeometry.ts';

const near = (a: number, b: number, tol = 1e-6) => assert.ok(Math.abs(a - b) <= tol, `${a} is not ${b}`);
const nearPt = (a: Point, b: Point, tol = 1e-6) => {
  near(a[0], b[0], tol);
  near(a[1], b[1], tol);
};
const pathLength = (pts: readonly Point[]) => pts.slice(1).reduce((s, p, i) => s + Math.hypot(p[0] - pts[i]![0], p[1] - pts[i]![1]), 0);
const SQUARE: Point[] = [[100, 100], [300, 100], [300, 300], [100, 300]];

function mk(type: Markup['type'], points: Point[], extra: Partial<Markup> = {}): Markup {
  return { id: 'm', type, pageIndex: 0, points, style: { ...(DEFAULT_STYLES as Record<string, Markup['style']>)[type] ?? DEFAULT_STYLES.rect }, status: 'none', author: '', createdAt: 1, modifiedAt: 1, ...extra };
}

// ---- Alignment ------------------------------------------------------------------------------

test('two reference points: a sheet plotted 30 pt right and 20 pt down is a plain move', () => {
  // (100,100)→(130,120) and (300,100)→(330,120): no turn, no scale.
  const t = twoPointTransform([[100, 100], [300, 100]], [[130, 120], [330, 120]])!;
  nearPt(applyTransform(t, [0, 0]), [30, 20]);
  nearPt(applyTransform(t, [200, 250]), [230, 270]);
  near(transformScale(t), 1);
  near(transformTurn(t), 0);
});

test('two reference points: twice the size and a quarter turn', () => {
  // The points 10 apart along x become 20 apart along y: scale 2, turned 90°. So
  // (x, y) → (5 − 2y, 5 + 2x): (0,10) → (−15, 5).
  const t = twoPointTransform([[0, 0], [10, 0]], [[5, 5], [5, 25]])!;
  nearPt(applyTransform(t, [0, 10]), [-15, 5]);
  near(transformScale(t), 2);
  near(transformTurn(t), 90);
  // Undone by its inverse; composing applies the inner one first.
  nearPt(applyTransform(composeTransforms(invertTransform(t), t), [7, -3]), [7, -3]);
  const move: number[] = [1, 0, 0, 1, 100, 0];
  nearPt(applyTransform(composeTransforms(move, t), [0, 10]), [85, 5]);
  assert.equal(twoPointTransform([[1, 1], [1, 1]], [[0, 0], [1, 0]]), null);
});

test('a moved markup keeps its measurement: an own scale is divided by how much it grew', () => {
  const t = twoPointTransform([[0, 0], [100, 0]], [[0, 0], [90, 0]])!;
  const m = mk('length', [[0, 0], [100, 0]], { measureScale: { metersPerPoint: 0.009, unit: 'm' } as Markup['measureScale'] });
  const moved = transformMarkup(m, t);
  nearPt(moved.points[1]!, [90, 0]);
  // 100 pt × 0.009 = 0.9 m before; 90 pt × 0.01 = 0.9 m after.
  near(moved.measureScale!.metersPerPoint, 0.01);
  // A box turned a quarter, (x, y) → (−y, x), keeps its upright corners about its moved middle
  // ((10, 5) → (−5, 10)) and takes the turn as its rotation.
  const turned = transformMarkup(mk('rect', [[0, 0], [20, 10]]), twoPointTransform([[0, 0], [10, 0]], [[0, 0], [0, 10]])!);
  nearPt(turned.points[0]!, [-15, 5]);
  nearPt(turned.points[1]!, [5, 15]);
  assert.equal(turned.rotation, 90);
});

// ---- Clipping -------------------------------------------------------------------------------

test('a line crossing the edge keeps the run inside: 150 of its 200 pt', () => {
  const pieces = clipPath([[50, 200], [250, 200]], SQUARE);
  assert.equal(pieces.length, 1);
  nearPt(pieces[0]![0]!, [100, 200]);
  nearPt(pieces[0]![1]!, [250, 200]);
  near(pathLength(pieces[0]!), 150);
});

test('a path that leaves and comes back is cut into the runs inside', () => {
  // (150,150)→(350,150)→(350,250)→(150,250): 150 pt in, 50 + 100 + 50 out, 150 pt in again.
  const pieces = clipPath([[150, 150], [350, 150], [350, 250], [150, 250]], SQUARE);
  assert.equal(pieces.length, 2);
  near(pathLength(pieces[0]!), 150);
  near(pathLength(pieces[1]!), 150);
  nearPt(pieces[1]![0]!, [300, 250]);
});

test('an area crossing the corner keeps the quarter inside: 50 × 50 = 2500', () => {
  const rings = clipPolygon([[50, 50], [150, 50], [150, 150], [50, 150]], SQUARE);
  assert.equal(rings.length, 1);
  near(Math.abs(polygonArea(rings[0]!)), 2500);
});

test('a U-shaped area whose base is outside leaves two separate legs, 20 × 100 each', () => {
  const u: Point[] = [[150, 200], [170, 200], [170, 320], [230, 320], [230, 200], [250, 200], [250, 340], [150, 340]];
  const rings = clipPolygon(u, SQUARE);
  assert.equal(rings.length, 2);
  for (const r of rings) near(Math.abs(polygonArea(r)), 2000);
});

test('an area sharing the outline\'s corner and edges is kept whole (corners on the edge)', () => {
  const rings = clipPolygon([[100, 100], [200, 100], [200, 200], [100, 200]], SQUARE);
  assert.equal(rings.length, 1);
  near(Math.abs(polygonArea(rings[0]!)), 10000, 1e-3);
  for (const p of rings[0]!) assert.ok([100, 200].includes(p[0]) && [100, 200].includes(p[1]), `corner ${p} put back`);
  // Half over the edge, with two corners on it: 100 × 50 inside.
  const half = clipPolygon([[150, 250], [250, 250], [250, 350], [150, 350]], SQUARE);
  near(Math.abs(polygonArea(half[0]!)), 5000, 1e-3);
});

test('an area cut by an L-shaped (concave) outline: 50 × 50 + 100 × 50 = 7500', () => {
  const ell: Point[] = [[0, 0], [100, 0], [100, 100], [200, 100], [200, 200], [0, 200]];
  const rings = clipPolygon([[50, 50], [150, 50], [150, 150], [50, 150]], ell);
  assert.equal(rings.length, 1);
  near(Math.abs(polygonArea(rings[0]!)), 7500);
});

test('an area with a cutout over the edge: 150 × 150 less the 20 × 40 of the cutout inside = 21700', () => {
  const m = mk('area', [[50, 50], [250, 50], [250, 250], [50, 250]], { holes: [[[80, 180], [120, 180], [120, 220], [80, 220]]] });
  const pieces = clipMarkup(m, SQUARE)!;
  assert.equal(pieces.length, 1);
  const net = Math.abs(polygonArea(pieces[0]!.points)) - pieces[0]!.holes!.reduce((s, h) => s + Math.abs(polygonArea(h)), 0);
  near(net, 21700, 1e-3);
});

test('a count keeps the items inside; boxes, arcs and curved sides are not cut', () => {
  assert.deepEqual(clipMarkup(mk('count', [[150, 150], [50, 50], [200, 200]]), SQUARE), [{ points: [[150, 150], [200, 200]] }]);
  assert.equal(clipMarkup(mk('rect', [[50, 50], [150, 150]]), SQUARE), null);
  assert.equal(clipMarkup(mk('polyline', [[50, 50], [150, 150]], { bulges: [0.5] }), SQUARE), null);
  assert.deepEqual(clipMarkup(mk('length', [[400, 400], [500, 400]]), SQUARE), []);
});
