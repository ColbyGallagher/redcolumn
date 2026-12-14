import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePrc } from './prc.ts';
import { triangleCount, type MeshPart } from './mesh.ts';
import { writePrc, type WriteOptions } from '../test/prcWriter.ts';
import { circle2d, segment, type WBody, type WFace } from '../test/prcBrepWriter.ts';

/** A scene of one B-rep body (no tessellation), drawn from its exact geometry. */
const scene = (faces: WFace[], extra: Partial<WriteOptions> = {}) =>
  parsePrc(
    writePrc({
      tessellations: [],
      exact: [[{ faces } satisfies WBody]],
      parts: [{ name: 'Part', items: [{ kind: 'brep', name: 'Body' }] }],
      occurrences: [{ name: 'Solid', part: 0 }],
      root: 0,
      ...extra,
    }),
  );

/** Vertices (stored as 32-bit floats, so checks allow for their rounding). */
const vertices = (p: MeshPart) => {
  const out: number[][] = [];
  for (let i = 0; i < p.positions.length; i += 3) out.push([p.positions[i]!, p.positions[i + 1]!, p.positions[i + 2]!]);
  return out;
};

/** The total area of a part's triangles. */
function area(p: MeshPart) {
  let a = 0;
  for (let t = 0; t < p.indices.length; t += 3) {
    const [x, y, z] = [0, 1, 2].map((k) => [0, 1, 2].map((c) => p.positions[p.indices[t + k]! * 3 + c]!)) as [number[], number[], number[]];
    const u = [y[0]! - x[0]!, y[1]! - x[1]!, y[2]! - x[2]!];
    const v = [z[0]! - x[0]!, z[1]! - x[1]!, z[2]! - x[2]!];
    a += Math.hypot(u[1]! * v[2]! - u[2]! * v[1]!, u[2]! * v[0]! - u[0]! * v[2]!, u[0]! * v[1]! - u[1]! * v[0]!) / 2;
  }
  return a;
}

/** The summed normal (area-weighted) of a part's triangles, as wound. */
function windingNormal(p: MeshPart) {
  const n = [0, 0, 0];
  for (let t = 0; t < p.indices.length; t += 3) {
    const [x, y, z] = [0, 1, 2].map((k) => [0, 1, 2].map((c) => p.positions[p.indices[t + k]! * 3 + c]!)) as [number[], number[], number[]];
    const u = [y[0]! - x[0]!, y[1]! - x[1]!, y[2]! - x[2]!];
    const v = [z[0]! - x[0]!, z[1]! - x[1]!, z[2]! - x[2]!];
    n[0]! += u[1]! * v[2]! - u[2]! * v[1]!;
    n[1]! += u[2]! * v[0]! - u[0]! * v[2]!;
    n[2]! += u[0]! * v[1]! - u[1]! * v[0]!;
  }
  return n;
}

const near = (a: number, b: number, rel: number) => Math.abs(a - b) <= rel * Math.abs(b);

test('a square plate with a round hole, trimmed by UV lines and a UV circle', () => {
  const square = [
    [-2, -2],
    [2, -2],
    [2, 2],
    [-2, 2],
  ];
  const outer = square.map((p, i) => ({ uv: segment(p, square[(i + 1) % 4]!) }));
  const s = scene([{ surface: { kind: 'plane' }, loops: [outer, [{ uv: circle2d([0.5, 0], 1, true) }]] }]);
  assert.deepEqual(s.skipped, []);
  const part = s.parts[0]!;
  // The plane is z = 0; no vertex inside the hole; area 16 - pi.
  for (const [x, y, z] of vertices(part)) {
    assert.equal(z, 0);
    assert.ok(Math.hypot(x! - 0.5, y!) >= 1 - 1e-6 && Math.abs(x!) <= 2 + 1e-6 && Math.abs(y!) <= 2 + 1e-6);
  }
  // The hole's boundary is a polygon inside the circle, so the area is a little over 16 - pi.
  assert.ok(near(area(part), 16 - Math.PI, 0.01), `area ${area(part)}`);
  assert.ok(windingNormal(part)[2]! > 0);
});

test('the same plate with its edges in 3D only (no UV curves) is traced by projecting them onto the plane', () => {
  // The plane turned to stand upright (x axis along x, y axis along z): it is the plane y = 0.
  const corners = [
    [0, 0, 0],
    [3, 0, 0],
    [3, 0, 2],
    [0, 0, 2],
  ];
  const s = scene([{ surface: { kind: 'plane', place: { axes: [[1, 0, 0], [0, 0, 1]] } }, loops: [corners.map((p, i) => ({ edge: segment(p, corners[(i + 1) % 4]!) }))] }]);
  const part = s.parts[0]!;
  assert.ok(near(area(part), 6, 1e-6));
  for (const [, y] of vertices(part)) assert.ok(Math.abs(y!) < 1e-6);
});

test('analytic surfaces over their whole domain: cylinder, sphere, cone and torus, within the chordal tolerance', () => {
  const tau = 2 * Math.PI;
  const cases: { face: WFace; area: number; onSurface: (p: number[]) => number }[] = [
    { face: { surface: { kind: 'cylinder', domain: [0, tau, 0, 2], r: 1 } }, area: 2 * Math.PI * 2, onSurface: ([x, y]) => Math.hypot(x!, y!) - 1 },
    { face: { surface: { kind: 'sphere', domain: [0, tau, -Math.PI / 2, Math.PI / 2], r: 1.5 } }, area: 4 * Math.PI * 1.5 ** 2, onSurface: (p) => Math.hypot(...p) - 1.5 },
    // A cone of radius 1 at v = 0 opening by 45 degrees, up to v = 1 (radius 2): slant height sqrt(2).
    { face: { surface: { kind: 'cone', domain: [0, tau, 0, 1], r: 1, semiAngle: Math.PI / 4 } }, area: Math.PI * (1 + 2) * Math.SQRT2, onSurface: ([x, y, z]) => Math.hypot(x!, y!) - (1 + z!) },
    { face: { surface: { kind: 'torus', domain: [0, tau, 0, tau], major: 3, minor: 1 } }, area: 4 * Math.PI ** 2 * 3, onSurface: ([x, y, z]) => Math.hypot(Math.hypot(x!, y!) - 3, z!) - 1 },
  ];
  for (const c of cases) {
    const part = scene([c.face]).parts[0]!;
    // Vertices are on the surface; the triangles' area is a little under the surface's.
    for (const p of vertices(part)) assert.ok(Math.abs(c.onSurface(p)) < 1e-6, `${c.face.surface.kind}`);
    const a = area(part);
    assert.ok(a <= c.area && a > c.area * 0.99, `${c.face.surface.kind}: area ${a} of ${c.area}`);
  }
});

test('a placed cylinder (moved and turned) lies where its transformation puts it', () => {
  // Axis along x (the cylinder's z axis becomes x: x axis -> y, y axis -> z), moved to (10, 0, 0).
  const part = scene([{ surface: { kind: 'cylinder', place: { translate: [10, 0, 0], axes: [[0, 1, 0], [0, 0, 1]] }, domain: [0, 2 * Math.PI, 0, 4], r: 0.5 } }]).parts[0]!;
  for (const [x, y, z] of vertices(part)) {
    assert.ok(x! >= 10 - 1e-6 && x! <= 14 + 1e-6);
    assert.ok(Math.abs(Math.hypot(y!, z!) - 0.5) < 1e-6);
  }
});

test('a NURBS surface: a bilinear patch is the saddle z = x y, met exactly at every vertex', () => {
  const surface = { kind: 'nurbs' as const, du: 1, dv: 1, nu: 2, nv: 2, points: [[0, 0, 0], [0, 1, 0], [1, 0, 0], [1, 1, 1]], ku: [0, 0, 1, 1], kv: [0, 0, 1, 1] };
  const part = scene([{ surface }]).parts[0]!;
  assert.ok(triangleCount({ parts: [part], unitsInMetres: null, skipped: [] }) >= 2);
  for (const [x, y, z] of vertices(part)) assert.ok(Math.abs(z! - x! * y!) < 1e-6);
});

test('a NURBS surface of degree 2 in u follows its control polygon (a parabola), extruded in v', () => {
  const w = Math.SQRT1_2;
  // Rational quadratic arc from (1, 0) to (0, 1) in x, y, extruded from z = 0 to 1 (linear in v).
  const arc = [
    [1, 0],
    [w, w],
    [0, 1],
  ];
  const surface = {
    kind: 'nurbs' as const,
    du: 2,
    dv: 1,
    nu: 3,
    nv: 2,
    // The writer stores x, y, z; weights go in through the rational form below.
    points: arc.flatMap(([x, y], i) => [0, 1].map((z) => (i === 1 ? [1, 1, z] : [x!, y!, z]))),
    ku: [0, 0, 0, 1, 1, 1],
    kv: [0, 0, 1, 1],
  };
  // Non-rational here (the middle point at (1, 1)): a parabola, not the circle; check it is the parabola.
  const part = scene([{ surface }]).parts[0]!;
  for (const [x, y] of vertices(part)) {
    // B(t) = (1-t)^2 (1,0) + 2t(1-t)(1,1) + t^2 (0,1): x = 1 - t^2, y = 2t - t^2.
    const t = 1 - Math.sqrt(Math.max(0, 1 - y!));
    assert.ok(Math.abs(x! - (1 - t * t)) < 1e-6);
  }
});

test('extrusion and revolution: a circle swept into a cylinder, a slanted line turned into a cone', () => {
  const extruded = scene([
    {
      surface: { kind: 'extrusion', domain: [0, 2 * Math.PI, 0, 3], sweep: [0, 0, 1], base: { kind: 'circle', is3d: true, interval: [0, 2 * Math.PI], r1: 2 } },
    },
  ]).parts[0]!;
  for (const [x, y, z] of vertices(extruded)) {
    assert.ok(Math.abs(Math.hypot(x!, y!) - 2) < 1e-6);
    assert.ok(z! >= -1e-6 && z! <= 3 + 1e-6);
  }
  assert.ok(near(area(extruded), 2 * Math.PI * 2 * 3, 0.01));
  // The line from (1, 0, 0) to (2, 0, 1) turned about the z axis: a cone frustum of slant sqrt(2).
  const revolved = scene([
    {
      surface: { kind: 'revolution', domain: [0, 2 * Math.PI, 0, Math.SQRT2], origin: [0, 0, 0], x: [1, 0, 0], y: [0, 1, 0], base: segment([1, 0, 0], [2, 0, 1]) },
    },
  ]).parts[0]!;
  for (const [x, y, z] of vertices(revolved)) assert.ok(Math.abs(Math.hypot(x!, y!) - (1 + z!)) < 1e-6);
  assert.ok(near(area(revolved), Math.PI * 3 * Math.SQRT2, 0.01));
});

test('a shell face turned inwards is wound the other way', () => {
  const plate = (orientation: number): WFace => ({ surface: { kind: 'plane', domain: [0, 1, 0, 1] }, orientation });
  assert.ok(windingNormal(scene([plate(1)]).parts[0]!)[2]! > 0);
  assert.ok(windingNormal(scene([plate(0)]).parts[0]!)[2]! < 0);
});

test('faces on surfaces that cannot be evaluated are counted; the rest of the body is drawn', () => {
  const s = scene([{ surface: { kind: 'plane', domain: [0, 1, 0, 1] } }, { surface: { kind: 'blend01', domain: [0, 1, 0, 1] } }]);
  assert.deepEqual(s.skipped, [{ kind: 'exactFaces', count: 1 }]);
  assert.equal(triangleCount(s), s.parts[0]!.indices.length / 3);
  assert.ok(triangleCount(s) >= 2);
});

test('a body whose faces are all unsupported counts as an exact body not drawn', () => {
  const s = scene([{ surface: { kind: 'blend01', domain: [0, 1, 0, 1] } }]);
  assert.deepEqual(s.skipped, [
    { kind: 'exact', count: 1 },
    { kind: 'exactFaces', count: 1 },
  ]);
});

test('a box of six trimmed planar faces (3D edges), placed by its occurrence, closes up', () => {
  // The unit cube: each side a plane placed on it, bounded by its four 3D edges.
  const c = (x: number, y: number, z: number) => [x, y, z];
  const sides: { place: { translate: number[]; axes: [number[], number[]] }; corners: number[][] }[] = [
    { place: { translate: [0, 0, 0], axes: [[0, 1, 0], [1, 0, 0]] }, corners: [c(0, 0, 0), c(0, 1, 0), c(1, 1, 0), c(1, 0, 0)] },
    { place: { translate: [0, 0, 1], axes: [[1, 0, 0], [0, 1, 0]] }, corners: [c(0, 0, 1), c(1, 0, 1), c(1, 1, 1), c(0, 1, 1)] },
    { place: { translate: [0, 0, 0], axes: [[1, 0, 0], [0, 0, 1]] }, corners: [c(0, 0, 0), c(1, 0, 0), c(1, 0, 1), c(0, 0, 1)] },
    { place: { translate: [0, 1, 0], axes: [[0, 0, 1], [1, 0, 0]] }, corners: [c(0, 1, 0), c(0, 1, 1), c(1, 1, 1), c(1, 1, 0)] },
    { place: { translate: [0, 0, 0], axes: [[0, 0, 1], [0, 1, 0]] }, corners: [c(0, 0, 0), c(0, 0, 1), c(0, 1, 1), c(0, 1, 0)] },
    { place: { translate: [1, 0, 0], axes: [[0, 1, 0], [0, 0, 1]] }, corners: [c(1, 0, 0), c(1, 1, 0), c(1, 1, 1), c(1, 0, 1)] },
  ];
  const faces: WFace[] = sides.map((s) => ({ surface: { kind: 'plane', place: s.place }, loops: [s.corners.map((p, i) => ({ edge: segment(p, s.corners[(i + 1) % 4]!) }))] }));
  const s = scene(faces, { occurrences: [{ name: 'Solid', part: 0, location: { translate: [5, 0, 0] } }] });
  assert.deepEqual(s.skipped, []);
  const part = s.parts[0]!;
  assert.ok(near(area(part), 6, 1e-6));
  // Each side's normal points outwards: the summed (area-weighted) normal is zero, and the
  // signed volume is the cube's.
  let volume = 0;
  for (let t = 0; t < part.indices.length; t += 3) {
    const [a, b, d] = [0, 1, 2].map((k) => [0, 1, 2].map((q) => part.positions[part.indices[t + k]! * 3 + q]! - [5.5, 0.5, 0.5][q]!)) as [number[], number[], number[]];
    volume += (a[0]! * (b[1]! * d[2]! - b[2]! * d[1]!) - a[1]! * (b[0]! * d[2]! - b[2]! * d[0]!) + a[2]! * (b[0]! * d[1]! - b[1]! * d[0]!)) / 6;
  }
  assert.ok(Math.abs(volume - 1) < 1e-6, `volume ${volume}`);
  for (const [x] of vertices(part)) assert.ok(x! >= 5 - 1e-6 && x! <= 6 + 1e-6);
});

test('a face and a surface stored once and reused by identifier, from a later body of the same context', () => {
  // Body 1 stores face A (the unit square at z = 0) and face B (a plane at z = 5 over [0, 2] x [0, 2]).
  // Body 2 reuses face A whole, and adds face C on B's surface over [0, 3] x [0, 1].
  const bodies: WBody[] = [
    {
      faces: [
        { name: 'A', surface: { kind: 'plane', domain: [0, 1, 0, 1] } },
        { name: 'B', surface: { kind: 'plane', place: { translate: [0, 0, 5] }, domain: [0, 2, 0, 2] } },
      ],
    },
    { faces: [{ sameAs: 'A' }, { surface: { sameAs: 'B' }, domain: [0, 3, 0, 1] }] },
  ];
  const s = parsePrc(
    writePrc({
      tessellations: [],
      exact: [bodies],
      parts: [{ name: 'Part', items: [{ kind: 'brep', name: 'First', exact: [0, 0] }, { kind: 'brep', name: 'Second', exact: [0, 1] }] }],
      occurrences: [{ name: 'Solid', part: 0 }],
      root: 0,
    }),
  );
  assert.deepEqual(s.skipped, []);
  const part = (name: string) => s.parts.find((p) => p.name === name)!;
  // Body 1: A (area 1) and B (area 4).
  assert.ok(near(area(part('First')), 1 + 4, 1e-6), `first ${area(part('First'))}`);
  // Body 2: A again (area 1, at z = 0) and C (area 3, at z = 5). Identifiers off by one would give B for A, and no surface for C.
  const second = part('Second');
  assert.ok(near(area(second), 1 + 3, 1e-6), `second ${area(second)}`);
  assert.deepEqual([...new Set(vertices(second).map((v) => v[2]))].sort(), [0, 5]);
  for (const [x, y, z] of vertices(second)) {
    const xMax = z === 0 ? 1 : 3;
    assert.ok(x! >= -1e-9 && x! <= xMax + 1e-9 && y! >= -1e-9 && y! <= 1 + 1e-9, `vertex ${x}, ${y}, ${z}`);
  }
});
