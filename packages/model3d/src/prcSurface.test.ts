import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evalCost, MAX_EVAL_COST, MAX_FACE_COEDGES, tessellateFace, UnsupportedGeometry } from './prcSurface.ts';
import type { CoEdge, Curve, Face, Surface, UvParam } from './prcBrep.ts';
import { IDENTITY } from './mesh.ts';

const UNIT: UvParam = { swap: false, uMin: 0, uMax: 1, vMin: 0, vMax: 1, ua: 1, va: 1, ub: 0, vb: 0 };
const PLANE: Surface = { kind: 'plane', m: IDENTITY, uv: UNIT };
const face = (surface: Surface, loops: Face['loops'] = []): Face => ({ surface, domain: { uMin: 0, uMax: 1, vMin: 0, vMax: 1 }, loops, outerLoop: 0 });

/** A surface offset from the one before it `depth` times, starting from the plane. */
function offsets(depth: number): Surface {
  let s = PLANE;
  for (let i = 0; i < depth; i++) s = { kind: 'offset', m: IDENTITY, uv: UNIT, base: s, distance: 0.1 };
  return s;
}

test('a plane offset once or twice is drawn, its square as two triangles or more', () => {
  for (const depth of [0, 1, 2]) {
    const mesh = tessellateFace(face(offsets(depth)), false);
    assert.ok(mesh.triangles.length >= 6, `depth ${depth}`);
  }
});

test('offsets of offsets, each evaluating the one below five times, are refused once they cost too much', () => {
  // Each level costs 1 + 5 x the level below: 1, 6, 31, 156, 781, 3906, 19531.
  assert.equal(evalCost(offsets(5)), 3906);
  assert.ok(evalCost(offsets(6)) > MAX_EVAL_COST);
  assert.throws(() => tessellateFace(face(offsets(6)), false), (e) => e instanceof UnsupportedGeometry && /too costly/.test(e.message));
});

const nurbsLine = (degree: number, knots: number[]): Curve => ({
  kind: 'nurbs',
  is3d: true,
  rational: false,
  degree,
  points: [
    [0, 0, 0, 1],
    [1, 0, 0, 1],
  ],
  knots,
});

test('a NURBS curve whose degree or knots do not fit its control points is not evaluated', () => {
  assert.equal(evalCost(nurbsLine(1, [0, 0, 1, 1])), 4);
  // A degree the two control points cannot carry (the file only states it).
  assert.equal(evalCost(nurbsLine(1_000_000_000, [0, 0, 1, 1])), Infinity);
  // Knots out of order.
  assert.equal(evalCost(nurbsLine(1, [0, 1, 0.5, 1])), Infinity);
  // Too few knots.
  assert.equal(evalCost(nurbsLine(1, [0, 0, 1])), Infinity);
  const edge = (curve: Curve): CoEdge => ({ edge: { curve, interval: null }, uvCurve: null, orientation: 1, uvOrientation: 1 });
  assert.throws(() => tessellateFace(face(PLANE, [{ orientation: 1, coedges: [edge(nurbsLine(1, [0, 1, 0.5, 1]))] }]), false), UnsupportedGeometry);
});

test('a face naming more coedges than any real face has is refused before they are traced', () => {
  const line: Curve = { kind: 'line', is3d: true, m: IDENTITY, param: { min: 0, max: 1, a: 1, b: 0 }, r1: 0, r2: 0 };
  const ce: CoEdge = { edge: { curve: line, interval: null }, uvCurve: null, orientation: 1, uvOrientation: 1 };
  const loop = { orientation: 1, coedges: Array.from({ length: MAX_FACE_COEDGES + 1 }, () => ce) };
  assert.throws(() => tessellateFace(face(PLANE, [loop]), false), (e) => e instanceof UnsupportedGeometry && /too many edges/.test(e.message));
});
