import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_STYLES, type Markup, type Point } from './model.ts';
import { applyTransform, canClip, clipMarkup, clipPath, clipPolygon, composeTransforms, invertTransform, isIdentity, polygonArea, transformMarkup, transformScale, transformTurn, twoPointTransform, usableTransform, MIN_TRANSFORM_SCALE } from './portalGeometry.ts';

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
  nearPt(applyTransform(composeTransforms(invertTransform(t)!, t), [7, -3]), [7, -3]);
  const move: number[] = [1, 0, 0, 1, 100, 0];
  nearPt(applyTransform(composeTransforms(move, t), [0, 10]), [85, 5]);
  assert.equal(twoPointTransform([[1, 1], [1, 1]], [[0, 0], [1, 0]]), null);
});

test('a moved markup keeps its measurement: an own scale is divided by how much it grew', () => {
  const t = twoPointTransform([[0, 0], [100, 0]], [[0, 0], [90, 0]])!;
  const m = mk('length', [[0, 0], [100, 0]], { measureScale: { metersPerPoint: 0.009, unit: 'm' } as Markup['measureScale'] });
  const moved = transformMarkup(m, t)!;
  nearPt(moved.points[1]!, [90, 0]);
  // 100 pt × 0.009 = 0.9 m before; 90 pt × 0.01 = 0.9 m after.
  near(moved.measureScale!.metersPerPoint, 0.01);
  // A box turned a quarter, (x, y) → (−y, x), keeps its upright corners about its moved middle
  // ((10, 5) → (−5, 10)) and takes the turn as its rotation.
  const turned = transformMarkup(mk('rect', [[0, 0], [20, 10]]), twoPointTransform([[0, 0], [10, 0]], [[0, 0], [0, 10]])!)!;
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
  // Half over the edge (no corner on it; the sides cross it): 250 → 300 is 50 deep, 100 wide = 5000 inside.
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

// ---- Hardening (inputs the first version mishandled) ----------------------------------------

const BAD = [NaN, Infinity, -Infinity];

test('two reference points: coincident `to` points, non-finite input and overflow give null', () => {
  assert.equal(twoPointTransform([[0, 0], [1, 0]], [[5, 5], [5, 5]]), null);
  for (const bad of BAD) {
    assert.equal(twoPointTransform([[bad, 0], [1, 0]], [[0, 0], [1, 0]]), null);
    assert.equal(twoPointTransform([[0, 0], [1, 0]], [[0, 0], [1, bad]]), null);
  }
  // 1e200 apart: the squared distance overflows to Infinity.
  assert.equal(twoPointTransform([[0, 0], [1e200, 0]], [[0, 0], [1e200, 0]]), null);
});

test('two reference points: an identical pair is the identity with no negative zero', () => {
  const t = twoPointTransform([[0, 0], [10, 0]], [[0, 0], [10, 0]])!;
  assert.deepEqual(t, [1, 0, 0, 1, 0, 0]);
  for (const v of t) assert.ok(!Object.is(v, -0), 'no -0');
  assert.ok(isIdentity(t));
});

test('isIdentity: missing is identity; a move, a turn or a scale is not', () => {
  assert.equal(isIdentity(undefined), true);
  assert.equal(isIdentity(null), true);
  assert.equal(isIdentity([1, 0, 0, 1, 0, 0]), true);
  assert.equal(isIdentity([1, 0, 0, 1, 1, 0]), false);
  assert.equal(isIdentity([0, 1, -1, 0, 0, 0]), false);
  assert.equal(isIdentity([2, 0, 0, 2, 0, 0]), false);
});

test('invertTransform: singular and infinite transforms have no inverse (null)', () => {
  assert.equal(invertTransform([0, 0, 0, 0, 5, 5]), null);
  assert.equal(invertTransform([1, 2, 2, 4, 0, 0]), null); // det = 0
  assert.equal(invertTransform([Infinity, 0, 0, Infinity, 0, 0]), null);
  assert.equal(invertTransform([NaN, 0, 0, 1, 0, 0]), null);
  assert.equal(invertTransform([1e-8, 0, 0, 1e-8, 0, 0]), null); // det 1e-16: collapses the plane
  // x' = 2x + 10: the inverse maps 14 back to 2.
  nearPt(applyTransform(invertTransform([2, 0, 0, 2, 10, 10])!, [14, 14]), [2, 2]);
});

test('transformMarkup: a transform that cannot be applied gives null, never the markup in the wrong place', () => {
  const m = mk('length', [[0, 0], [100, 0]], { measureScale: { metersPerPoint: 0.5, unit: 'm' } as Markup['measureScale'] });
  const unusable = [
    [0, 0, 0, 0, 0, 0],
    [NaN, 0, 0, 1, 0, 0],
    [Infinity, 0, 0, Infinity, 0, 0],
    [1e200, 0, 0, 1e200, 0, 0], // finite entries, but the scale (1e200 * 1e200) overflows
    [0, 1e200, -1e200, 0, 0, 0],
    [1e-8, 0, 0, 1e-8, 0, 0], // flattens the sheet
  ];
  for (const t of unusable) assert.equal(transformMarkup(m, t), null, String(t));
  // The usable path is unchanged, and the identity returns the markup itself.
  assert.equal(transformMarkup(m, [1, 0, 0, 1, 0, 0]), m);
  assert.deepEqual(transformMarkup(m, [2, 0, 0, 2, 5, 0])!.points, [[5, 0], [205, 0]]);
});

test('one usability rule for twoPointTransform, invertTransform and transformMarkup', () => {
  // 1:5000 drawn on a 1:1 sheet: k = 2e-4, well above the minimum.
  const small = twoPointTransform([[0, 0], [1000, 0]], [[0, 0], [0.2, 0]])!;
  assert.ok(small);
  near(transformScale(small), 2e-4);
  assert.ok(invertTransform(small));
  assert.ok(transformMarkup(mk('line', [[0, 0], [1000, 0]]), small));
  assert.ok(usableTransform(small));
  // k = 1e-7 is below MIN_TRANSFORM_SCALE: all three refuse it.
  assert.ok(MIN_TRANSFORM_SCALE > 1e-7 && MIN_TRANSFORM_SCALE < 2e-4);
  assert.equal(twoPointTransform([[0, 0], [1000, 0]], [[0, 0], [1e-4, 0]]), null);
  const tiny: number[] = [1e-7, 0, 0, 1e-7, 0, 0];
  assert.equal(usableTransform(tiny), false);
  assert.equal(invertTransform(tiny), null);
  assert.equal(transformMarkup(mk('line', [[0, 0], [1000, 0]]), tiny), null);
  // The same rule at the other end, and for non-finite entries.
  assert.equal(usableTransform([1e200, 0, 0, 1e200, 0, 0]), false);
  assert.equal(invertTransform([1e200, 0, 0, 1e200, 0, 0]), null);
  assert.equal(usableTransform([1, 0, 0, 1, NaN, 0]), false);
});

test('transformMarkup moves cubic curves and cutout curves with the points', () => {
  const m = mk('polyline', [[0, 0], [10, 0]], { curves: [[[2, 5], [8, 5]], null] });
  const moved = transformMarkup(m, [1, 0, 0, 1, 100, 200])!;
  assert.deepEqual(moved.points, [[100, 200], [110, 200]]);
  assert.deepEqual(moved.curves, [[[102, 205], [108, 205]], null]);
  const area = mk('area', [[0, 0], [10, 0], [10, 10]], { holes: [[[1, 1], [2, 1], [2, 2]]], holeCurves: [[[[1, 2], [2, 3]], null, null], null] });
  const turned = transformMarkup(area, [0, 1, -1, 0, 0, 0])!; // (x, y) → (−y, x)
  assert.deepEqual(turned.holeCurves, [[[[-2, 1], [-3, 2]], null, null], null]);
  assert.deepEqual(turned.holes, [[[-1, 1], [-1, 2], [-2, 2]]]);
});

test('clipPolygon: coordinates near the float limit give no rings, not infinite ones', () => {
  const big = 1e154; // 8 * big² overflows inside the clip
  assert.deepEqual(clipPolygon([[0, 0], [big, 0], [big, big], [0, big]], [[big / 2, big / 4], [2 * big, big / 4], [2 * big, 3 * big / 4], [big / 2, 3 * big / 4]]), []);
});

test('canClip: curved sides of any kind, including cutouts, stop a cut', () => {
  assert.equal(canClip({ type: 'polyline' }), true);
  assert.equal(canClip({ type: 'area', holeBulges: [[0.3, 0]] }), false);
  assert.equal(canClip({ type: 'area', holeBulges: [[0, 0]] }), true);
  assert.equal(canClip({ type: 'polyline', curves: [null, [[1, 1], [2, 2]]] } as Pick<Markup, 'type' | 'curves'>), false);
  assert.equal(canClip({ type: 'polyline', curves: [null, null] } as Pick<Markup, 'type' | 'curves'>), true);
  assert.equal(canClip({ type: 'area', holeCurves: [[[[1, 1], [2, 2]]]] } as Pick<Markup, 'type' | 'holeCurves'>), false);
  assert.equal(clipMarkup(mk('polyline', [[50, 150], [250, 150]], { curves: [[[100, 0], [200, 0]]] }), SQUARE), null);
});

test('clipPath: along an outline edge counts as inside; touching a vertex keeps the path whole', () => {
  // Along the bottom edge y = 300, from x = 150 to 250: all inside.
  const along = clipPath([[150, 300], [250, 300]], SQUARE);
  assert.equal(along.length, 1);
  near(pathLength(along[0]!), 100);
  // Dips from inside to the corner (300,300) and back: it never leaves.
  const touch = clipPath([[200, 200], [300, 300], [200, 250]], SQUARE);
  assert.equal(touch.length, 1);
  near(pathLength(touch[0]!), Math.hypot(100, 100) + Math.hypot(100, 50));
  // Outside, grazing only the corner (100,100) from the left: a single point is no run.
  assert.deepEqual(clipPath([[0, 200], [100, 100], [0, 0]], SQUARE), []);
});

test('clipPath, clipPolygon, count: an outline of fewer than 3 points encloses nothing', () => {
  const seg: Point[] = [[100, 100], [200, 100]];
  assert.deepEqual(clipPath([[50, 100], [250, 100]], seg), []);
  assert.deepEqual(clipPath([[50, 100], [250, 100]], []), []);
  assert.deepEqual(clipPolygon(SQUARE, seg), []);
  assert.deepEqual(clipMarkup(mk('count', [[150, 100]]), seg), []);
});

test('clipPolygon: disjoint shapes leave nothing; containment either way; winding does not matter', () => {
  assert.deepEqual(clipPolygon([[500, 500], [600, 500], [600, 600], [500, 600]], SQUARE), []);
  const inner: Point[] = [[150, 150], [250, 150], [250, 250], [150, 250]];
  // Inside the outline: kept whole, 100 × 100.
  const a = clipPolygon(inner, SQUARE);
  assert.equal(a.length, 1);
  near(Math.abs(polygonArea(a[0]!)), 10000);
  // Around the outline: the outline itself, 200 × 200.
  const big: Point[] = [[0, 0], [400, 0], [400, 400], [0, 400]];
  const b = clipPolygon(big, SQUARE);
  assert.equal(b.length, 1);
  near(Math.abs(polygonArea(b[0]!)), 40000);
  // Counter-clockwise subject and outline give the same quarter: 50 × 50.
  const ccwSubject = [[50, 50], [150, 50], [150, 150], [50, 150]].reverse() as Point[];
  const ccwOutline = [...SQUARE].reverse();
  for (const [s, o] of [[ccwSubject, SQUARE], [ccwSubject, ccwOutline]] as const) {
    const r = clipPolygon(s, o);
    assert.equal(r.length, 1);
    near(Math.abs(polygonArea(r[0]!)), 2500);
  }
});

test('clipPolygon: shapes that only touch the outline from outside leave nothing', () => {
  // Sharing the edge x = 300 from the right.
  assert.deepEqual(clipPolygon([[300, 150], [400, 150], [400, 250], [300, 250]], SQUARE), []);
  // Touching at the corner (300, 300) only.
  assert.deepEqual(clipPolygon([[300, 300], [400, 300], [400, 400], [300, 400]], SQUARE), []);
});

test('clipPolygon: a corner on the edge with the rest inside keeps the whole triangle, 100 × 100 / 2 = 5000', () => {
  const r = clipPolygon([[200, 300], [250, 200], [150, 200]], SQUARE);
  assert.equal(r.length, 1);
  near(Math.abs(polygonArea(r[0]!)), 5000, 1e-3);
});

test('clipPolygon: non-finite coordinates give no rings, never NaN ones', () => {
  assert.deepEqual(clipPolygon([[NaN, 0], [150, 150], [250, 150], [200, 250]], SQUARE), []);
  assert.deepEqual(clipPolygon([[150, 150], [Infinity, 150], [250, 250]], SQUARE), []);
  assert.deepEqual(clipPolygon([[150, 150], [250, 150], [250, 250]], [[0, 0], [NaN, 0], [100, 100]]), []);
  // A span past the float range.
  assert.deepEqual(clipPolygon([[0, 0], [Number.MAX_VALUE, 0], [0, Number.MAX_VALUE]], SQUARE), []);
});

test('clipPolygon: 100,000 vertices does not overflow the stack', () => {
  const n = 100_000;
  // A circle of radius 50 round (200,200): well inside the square, so the area comes back whole.
  const circle: Point[] = Array.from({ length: n }, (_, i) => [200 + 50 * Math.cos((2 * Math.PI * i) / n), 200 + 50 * Math.sin((2 * Math.PI * i) / n)]);
  const rings = clipPolygon(circle, SQUARE);
  assert.equal(rings.length, 1);
  assert.equal(rings[0]!.length, n);
  near(Math.abs(polygonArea(rings[0]!)), Math.PI * 2500, 1);
});

test('clipMarkup: a cutout outside every piece is dropped, not given to the first piece', () => {
  // Outer 110..150 square and a cutout 200..250 beside it; both inside SQUARE. Net area stays 40 × 40 = 1600.
  const m = mk('area', [[110, 110], [150, 110], [150, 150], [110, 150]], { holes: [[[200, 200], [250, 200], [250, 250], [200, 250]]] });
  const pieces = clipMarkup(m, SQUARE)!;
  assert.equal(pieces.length, 1);
  assert.equal(pieces[0]!.holes, undefined);
});

test('clipMarkup: an area cut in two gives each piece its own cutout', () => {
  // A subject across both legs of a U-shaped outline is cut in two; each piece keeps its own 10 × 10 cutout.
  const m = mk('area', [[20, 20], [280, 20], [280, 60], [20, 60]], { holes: [[[40, 30], [50, 30], [50, 40], [40, 40]], [[250, 30], [260, 30], [260, 40], [250, 40]]] });
  // Outline: left block 0..100 and right block 200..300 joined below y = 100.
  const outline: Point[] = [[0, 0], [100, 0], [100, 100], [200, 100], [200, 0], [300, 0], [300, 200], [0, 200]];
  const pieces = clipMarkup(m, outline)!;
  assert.equal(pieces.length, 2);
  for (const p of pieces) {
    assert.equal(p.holes?.length, 1);
    near(Math.abs(polygonArea(p.holes![0]!)), 100, 1e-3);
  }
  // Left piece 20..100 × 20..60 = 3200, right 200..280 × 20..60 = 3200; each less 100.
  for (const p of pieces) near(Math.abs(polygonArea(p.points)), 3200, 1e-3);
});

test('clipMarkup: a cutout touching the piece boundary stays with that piece', () => {
  // Cutout 100..120 × 150..170 hugs the outline edge x = 100 inside an outer area 50..250.
  const m = mk('area', [[50, 50], [250, 50], [250, 250], [50, 250]], { holes: [[[100, 150], [120, 150], [120, 170], [100, 170]]] });
  const pieces = clipMarkup(m, SQUARE)!;
  assert.equal(pieces.length, 1);
  assert.equal(pieces[0]!.holes?.length, 1);
  near(Math.abs(polygonArea(pieces[0]!.holes![0]!)), 400, 1e-3);
});

test('two reference points that differ only by float noise give no transform (#873)', () => {
  // 0.1 + 0.2 is 5.5e-17 past 0.3: one point twice.
  assert.equal(twoPointTransform([[0.3, 0], [0.1 + 0.2, 0]], [[0, 0], [1000, 0]]), null);
  assert.equal(twoPointTransform([[0, 0], [1000, 0]], [[0.3, 0], [0.1 + 0.2, 0]]), null);
  assert.equal(twoPointTransform([[0, 0], [1e-7, 0]], [[0, 0], [0, 1e-7]]), null);
});

test('the scale limit holds both ways, so a usable transform has a usable inverse (#873)', () => {
  const huge = [1e7, 0, 0, 1e7, 0, 0];
  assert.equal(usableTransform(huge), false);
  assert.equal(invertTransform(huge), null);
  assert.equal(transformMarkup(mk('line', [[0, 0], [1, 0]]), huge), null);
  // 5000 times up, the inverse of a 1:5000 plot, is well inside the limit.
  assert.ok(usableTransform([5000, 0, 0, 5000, 0, 0]));
});

test('a turned three-point arc adds the turn to its pointsTurn (#873)', () => {
  const quarter = [0, 1, -1, 0, 0, 0]; // 90° clockwise
  const back = [0, -1, 1, 0, 0, 0]; // 90° the other way
  const arc = (pointsTurn?: number) => mk('arc', [[0, 0], [10, -5], [20, 0]], pointsTurn === undefined ? {} : { pointsTurn });
  assert.equal(transformMarkup(arc(30), quarter)!.pointsTurn, 120);
  assert.equal(transformMarkup(arc(), quarter)!.pointsTurn, 90);
  assert.equal(transformMarkup(arc(30), back)!.pointsTurn, 300);
  assert.equal('pointsTurn' in transformMarkup(arc(90), back)!, false);
  // A plain move keeps it.
  assert.equal(transformMarkup(arc(30), [1, 0, 0, 1, 5, 5])!.pointsTurn, 30);
});

test('a turned callout keeps its text box shape and takes the turn as its rotation (#873)', () => {
  const callout = mk('callout', [[0, 0], [50, 0], [100, 0], [200, 20]]);
  const turned = transformMarkup(callout, [0, 1, -1, 0, 0, 0])!; // (x, y) → (−y, x)
  assert.equal(turned.rotation, 90);
  // The 100 × 20 box keeps its size about its turned middle, (150, 10) → (−10, 150).
  nearPt(turned.points[2]!, [-60, 140]);
  nearPt(turned.points[3]!, [40, 160]);
  // Leader points are in the box's own frame: where the turn puts them, (0, 0) and (0, 50),
  // turned back 90° about (−10, 150).
  nearPt(turned.points[0]!, [-160, 140]);
  nearPt(turned.points[1]!, [-110, 140]);
  // And back again.
  const back = transformMarkup(turned, [0, -1, 1, 0, 0, 0])!;
  assert.equal('rotation' in back, false);
  back.points.forEach((p, i) => nearPt(p, callout.points[i]!));
});
