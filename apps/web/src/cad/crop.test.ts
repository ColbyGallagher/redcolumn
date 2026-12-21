import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cropToBoundary } from './crop';
import { arcCmds, circleM, pathBox, polyPath, type Cmd } from './geom';
import type { Prim, StrokePrim } from './render';

const rect = polyPath(
  [
    [0, 0],
    [100, 0],
    [100, 50],
    [0, 50],
  ],
  true,
);
const stroke = (d: Cmd[], dash: number[] | null = null): StrokePrim => ({ k: 'stroke', d, rgb: [0, 0, 0], layer: 'L', width: 1, dash });
const strokes = (ps: Prim[]) => ps.filter((p): p is StrokePrim => p.k === 'stroke');

test('a line crossing the viewport is cut where it leaves it', () => {
  const [s, ...rest] = strokes(cropToBoundary([stroke([['M', -50, 25], ['L', 150, 25]])], rect));
  assert.equal(rest.length, 0);
  assert.deepEqual(s!.d, [
    ['M', 0, 25],
    ['L', 100, 25],
  ]);
});

test('line work wholly outside is dropped, wholly inside kept as drawn', () => {
  const inside = stroke(polyPath([[10, 10], [20, 10], [20, 20]], true));
  const out = cropToBoundary([stroke([['M', 200, 0], ['L', 300, 0]]), inside], rect);
  assert.deepEqual(out, [inside]);
});

test('a closed outline half outside keeps its inside edges, closing edge included', () => {
  // A square from x 50 to 150: its left edge, and the parts of the top and bottom up to x 100.
  const [s] = strokes(cropToBoundary([stroke(polyPath([[50, 10], [150, 10], [150, 40], [50, 40]], true))], rect));
  const segs: number[][] = [];
  let at: number[] = [];
  for (const c of s!.d) {
    if (c[0] === 'M') at = [c[1], c[2]];
    else if (c[0] === 'L') {
      segs.push([...at, c[1], c[2]]);
      at = [c[1], c[2]];
    }
  }
  const length = segs.reduce((sum, [x0, y0, x1, y1]) => sum + Math.hypot(x1! - x0!, y1! - y0!), 0);
  // 50 along the bottom, 50 along the top, 30 up the left side.
  assert.ok(Math.abs(length - 130) < 1e-9, String(length));
  assert.ok(segs.every(([x0, , x1]) => x0! <= 100 && x1! <= 100));
});

test('a dashed line cut by the viewport keeps its pattern where it was', () => {
  const [s] = strokes(cropToBoundary([stroke([['M', -30, 25], ['L', 150, 25]], [6, 3])], rect));
  // The line starts 30 pt before the viewport's edge: the visible part starts 30 pt into its pattern.
  assert.equal(s!.phase, 30);
  assert.deepEqual(s!.dash, [6, 3]);
});

test('a circle across the edge keeps only the arcs inside, close to the edge', () => {
  const circle = arcCmds(circleM([100, 25], 20), 0, 2 * Math.PI, true);
  const out = strokes(cropToBoundary([stroke(circle)], rect));
  const box = pathBox(out.flatMap((s) => s.d));
  // The left half stays; pieces crossing the edge after 8 halvings reach at most 1/256 of a quarter
  // circle (about 0.12 pt) past it.
  assert.ok(box.x0 > 79.99 && box.x0 < 80.01, `left ${box.x0}`);
  assert.ok(box.x1 <= 100 + (Math.PI * 20) / 2 / 256 + 1e-9 && box.x1 >= 99.5, `right ${box.x1}`);
});

test('a polygonal (L-shaped) viewport boundary cuts across its notch', () => {
  const ell = polyPath(
    [
      [0, 0],
      [100, 0],
      [100, 50],
      [50, 50],
      [50, 100],
      [0, 100],
    ],
    true,
  );
  // A line along y = 75 runs through the upper arm only (x 0 to 50).
  const [s] = strokes(cropToBoundary([stroke([['M', -10, 75], ['L', 110, 75]])], ell));
  assert.deepEqual(s!.d, [
    ['M', 0, 75],
    ['L', 50, 75],
  ]);
});

test('fills are cut to a rectangular viewport, holes kept', () => {
  // 80 x 40 square from x 60 with a 10 x 10 hole at x 70: inside x <= 100 that is 40 x 40 less the hole.
  const d: Cmd[] = [...polyPath([[60, 5], [140, 5], [140, 45], [60, 45]], true), ...polyPath([[70, 20], [80, 20], [80, 30], [70, 30]], true)];
  const [f] = cropToBoundary([{ k: 'fill', d, rgb: [0, 0, 0], layer: 'L' }], rect) as Extract<Prim, { k: 'fill' }>[];
  const rings: [number, number][][] = [];
  for (const c of f!.d) {
    if (c[0] === 'M') rings.push([[c[1], c[2]]]);
    else if (c[0] === 'L') rings[rings.length - 1]!.push([c[1], c[2]]);
  }
  const area = (r: [number, number][]) => Math.abs(r.reduce((s, p, i) => s + p[0] * r[(i + 1) % r.length]![1] - r[(i + 1) % r.length]![0] * p[1], 0)) / 2;
  const areas = rings.map(area).sort((a, b) => b - a);
  assert.equal(areas[0]! - areas[1]!, 40 * 40 - 100);
});

test('text and pictures wholly outside are dropped', () => {
  const text = (x: number): Prim => ({ k: 'text', layer: 'L', rgb: [0, 0, 0], font: 'sans', lines: ['A'], origin: [x, 10], u: [1, 0], v: [0, 1], h: 5, widthFactor: 1, oblique: 0, halign: 0, valign: 0, block: false, wrap: null, spacing: 8, fit: null, fitHeight: false });
  const out = cropToBoundary([text(10), text(500)], rect);
  assert.equal(out.length, 1);
  assert.deepEqual((out[0] as Extract<Prim, { k: 'text' }>).origin, [10, 10]);
});

test('hatch pattern lines are cut too, and a hatch outside is dropped', () => {
  const hatch = (x: number): Prim => ({ k: 'hatch', clip: polyPath([[x, 0], [x + 20, 0], [x + 20, 20], [x, 20]], true), lines: [['M', x - 5, 10], ['L', x + 25, 10]], rgb: [0, 0, 0], layer: 'L', width: 0.5 });
  const out = cropToBoundary([hatch(90), hatch(300)], rect) as Extract<Prim, { k: 'hatch' }>[];
  assert.equal(out.length, 1);
  assert.deepEqual(out[0]!.lines, [
    ['M', 85, 10],
    ['L', 100, 10],
  ]);
});

// A curve is kept when any part of it is inside; these cases once lost it because the control hull
// never crossed the boundary, or only touched it at the curve's own end.
test('a curve through a small viewport inside its control hull is kept', () => {
  // Quarter circle of radius 200 (kappa 0.5523): its midpoint (141.4, 141.4) is in this 3 x 3 viewport,
  // which sits between the hull's c1-c2 side and the diagonals, so no hull segment meets the viewport.
  const k = 200 * 0.5522847498;
  const viewport = polyPath([[140, 140], [143, 140], [143, 143], [140, 143]], true);
  const out = strokes(cropToBoundary([stroke([['M', 200, 0], ['C', 200, k, k, 200, 0, 200]])], viewport));
  assert.ok(out.length > 0, 'the curve through the viewport was dropped');
  const box = pathBox(out.flatMap((s) => s.d));
  assert.ok(box.x0 < 143 && box.x1 > 140 && box.y0 < 143 && box.y1 > 140, `kept ${JSON.stringify(box)}`);
});

test('a curve that starts on the top or right edge and heads inward is kept', () => {
  // The second segment leaves the viewport, so the whole stroke is not inside it.
  for (const [start, c1, c2, end] of [
    [[75, 50], [70, 30], [80, 20], [75, 10]],
    [[100, 25], [80, 30], [70, 20], [60, 25]],
  ] as const) {
    const d: Cmd[] = [['M', start[0], start[1]], ['C', c1[0], c1[1], c2[0], c2[1], end[0], end[1]], ['L', 300, 300]];
    const out = strokes(cropToBoundary([stroke(d)], rect));
    const curves = out.flatMap((s) => s.d).filter((c) => c[0] === 'C');
    assert.ok(curves.length > 0, `curve from ${start} was dropped`);
  }
});

// A degenerate (collinear or zero-length) curve has a flat control hull; it must not count as holding
// every point of its supporting line, or of the plane.
const notch = polyPath([[0, 0], [100, 0], [100, 50], [50, 50], [50, 100], [0, 100]], true);

test('a collinear curve outside the notch of an L-shaped viewport is dropped', () => {
  const out = cropToBoundary([stroke([['M', 60, 60], ['C', 70, 70, 80, 80, 90, 90]])], notch);
  assert.deepEqual(strokes(out), []);
});

test('a zero-length curve outside the notch is dropped', () => {
  const out = cropToBoundary([stroke([['M', 75, 75], ['C', 75, 75, 75, 75, 75, 75]])], notch);
  assert.deepEqual(strokes(out), []);
});

test('a curve with two coincident control points outside the notch is dropped', () => {
  const out = cropToBoundary([stroke([['M', 60, 60], ['C', 60, 60, 80, 80, 90, 70]])], notch);
  assert.deepEqual(strokes(out), []);
});

test('a zero-length curve inside a stroke that leaves the viewport is not subdivided', () => {
  const [s] = strokes(cropToBoundary([stroke([['M', 50, 25], ['C', 50, 25, 50, 25, 50, 25], ['L', 200, 25]])], rect));
  assert.deepEqual(s!.d, [
    ['M', 50, 25],
    ['C', 50, 25, 50, 25, 50, 25],
    ['L', 100, 25],
  ]);
});
