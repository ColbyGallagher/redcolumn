import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PrcBitReader, PrcBitWriter } from './prcBits.ts';
import { readCompressedIndices, readCompressedIntegers, readValueArray, writeCompressedIndices, writeCompressedIntegers, writeValueArray } from './prcArrays.ts';
import { prcLength, readCompressedTess, rebuildCompressedMesh } from './prcCompressed.ts';
import { parsePrc } from './prc.ts';
import { sceneBounds, triangleCount } from './mesh.ts';
import { encodeCompressed, writeCompressedTess, type CompressedMesh } from '../test/prcCompressedWriter.ts';
import { writePrc } from '../test/prcWriter.ts';

test('Huffman-coded character and short arrays read back, plain ones too', () => {
  const values = [0, 3, 3, 3, 1, 2, 3, 3, 0, 1, 3, 3, 3, 3, 2];
  const shorts = [5, 900, 5, 5, 1023, 0, 5];
  const w = new PrcBitWriter();
  writeValueArray(w, values, 2);
  writeValueArray(w, [7, 7, 7], 4); // a single value
  writeValueArray(w, shorts, 16, { short: true });
  writeValueArray(w, [200, 1, 77], 8, { compressed: false });
  writeValueArray(w, [], 6);
  const r = new PrcBitReader(w.finish());
  assert.deepEqual(readValueArray(r, 2), values);
  assert.deepEqual(readValueArray(r, 4), [7, 7, 7]);
  assert.deepEqual(readValueArray(r, 16, { short: true }), shorts);
  assert.deepEqual(readValueArray(r, 8), [200, 1, 77]);
  assert.deepEqual(readValueArray(r, 6), []);
});

test('compressed integers keep their signs; compressed indices are differences with changing widths', () => {
  const ints = [0, -1, 1, 1000000, -65536, 7, 0, -3];
  const indices = [0, 1, 2, 3, 40, 41, 2, 1000, 999];
  const w = new PrcBitWriter();
  writeCompressedIntegers(w, ints);
  writeCompressedIndices(w, indices);
  writeCompressedIndices(w, [4, 5], { compressed: false });
  const r = new PrcBitReader(w.finish());
  assert.deepEqual(readCompressedIntegers(r), ints);
  assert.deepEqual(readCompressedIndices(r), indices);
  assert.deepEqual(readCompressedIndices(r, { compressed: false }), [4, 5]);
});

test('lengths follow the standard: the square rounded to 32 bits, then Newton steps', () => {
  assert.equal(prcLength([3, 4, 0]), 5);
  for (const v of [
    [0.1, 0.2, 0.3],
    [12.5, -7.25, 1e-3],
    [1e-4, 0, 0],
  ] as [number, number, number][]) {
    const squared = Math.fround(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]);
    // Newton's method on the rounded square settles on its square root, to the last bit or so.
    assert.ok(Math.abs(prcLength(v)! - Math.sqrt(squared)) <= 2 * Number.EPSILON * Math.sqrt(squared));
  }
  assert.equal(prcLength([0, 0, 0]), null);
});

/** A box from min to max: 8 corners, 12 triangles wound outwards, 6 faces. */
function boxMesh(min: number[], max: number[], tolerance: number, first = 0): CompressedMesh & { corners: number[][] } {
  const corners: number[][] = [];
  for (let i = 0; i < 8; i++) corners.push([i & 1 ? max[0]! : min[0]!, i & 2 ? max[1]! : min[1]!, i & 4 ? max[2]! : min[2]!]);
  // prettier-ignore
  const triangles: [number, number, number][] = [
    [0, 2, 1], [1, 2, 3], [4, 5, 6], [5, 7, 6], [0, 1, 5], [0, 5, 4],
    [2, 6, 7], [2, 7, 3], [0, 4, 2], [2, 4, 6], [1, 3, 5], [5, 3, 7],
  ];
  return {
    coordinates: corners.flat(),
    triangles: triangles.map((t) => t.map((v) => v + first) as [number, number, number]),
    faces: [0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5],
    tolerance,
    corners,
  };
}

/** A closed cylinder of `segments` sides around z, from z = 0 to height. */
function cylinderMesh(radius: number, height: number, segments: number, tolerance: number): CompressedMesh {
  const coordinates: number[] = [];
  for (let i = 0; i < segments; i++) {
    const a = (2 * Math.PI * i) / segments;
    coordinates.push(radius * Math.cos(a), radius * Math.sin(a), 0, radius * Math.cos(a), radius * Math.sin(a), height);
  }
  coordinates.push(0, 0, 0, 0, 0, height);
  const bottom = 2 * segments;
  const top = bottom + 1;
  const triangles: [number, number, number][] = [];
  const faces: number[] = [];
  for (let i = 0; i < segments; i++) {
    const j = (i + 1) % segments;
    triangles.push([2 * i, 2 * j, 2 * j + 1], [2 * i, 2 * j + 1, 2 * i + 1]);
    faces.push(0, 0);
    triangles.push([bottom, 2 * j, 2 * i]);
    faces.push(1);
    triangles.push([top, 2 * i + 1, 2 * j + 1]);
    faces.push(2);
  }
  return { coordinates, triangles, faces, tolerance };
}

const rebuild = (m: CompressedMesh) => {
  const w = new PrcBitWriter();
  writeCompressedTess(w, m);
  return rebuildCompressedMesh(readCompressedTess(new PrcBitReader(w.finish()), 8137));
};

/** Every rebuilt vertex lies within the quantisation of a vertex of the mesh, and every triangle is one of the mesh's. */
function assertSameMesh(m: CompressedMesh, out: ReturnType<typeof rebuildCompressedMesh>) {
  const meshVertex = (p: number[]) => {
    for (let v = 0; v < m.coordinates.length / 3; v++) {
      if ([0, 1, 2].every((k) => Math.abs(m.coordinates[v * 3 + k]! - p[k]!) <= m.tolerance)) return v;
    }
    return -1;
  };
  const map: number[] = [];
  for (let i = 0; i < out.positions.length / 3; i++) {
    const v = meshVertex([out.positions[i * 3]!, out.positions[i * 3 + 1]!, out.positions[i * 3 + 2]!]);
    assert.ok(v >= 0, `vertex ${i} is not where a mesh vertex is`);
    map.push(v);
  }
  // Triangles as cycles of mesh vertices, starting at their lowest number, so winding counts.
  const cycle = (t: number[]) => {
    const k = t.indexOf(Math.min(...t));
    return [t[k], t[(k + 1) % 3], t[(k + 2) % 3]].join(',');
  };
  const expected = m.triangles.map((t) => cycle(t)).sort();
  const got: string[] = [];
  for (let i = 0; i < out.triangles.length; i += 3) got.push(cycle([map[out.triangles[i]!]!, map[out.triangles[i + 1]!]!, map[out.triangles[i + 2]!]!]));
  assert.deepEqual(got.sort(), expected);
}

test('a box comes back as its 12 triangles, wound outwards, its corners within the tolerance', () => {
  const box = boxMesh([0, 0, 0], [2, 3, 4], 0.001);
  const out = rebuild(box);
  assert.equal(out.triangles.length / 3, 12);
  assert.equal(out.positions.length / 3, 8);
  assertSameMesh(box, out);
});

test('a cylinder of 24 sides (pushes, pops and references) comes back whole', () => {
  const cylinder = cylinderMesh(5, 7.5, 24, 1e-4);
  const out = rebuild(cylinder);
  assert.equal(out.triangles.length / 3, 96);
  assert.equal(out.positions.length / 3, 50);
  assertSameMesh(cylinder, out);
});

test('two separate boxes in one tessellation: the second starts a new seed when the first is done', () => {
  const a = boxMesh([0, 0, 0], [1, 1, 1], 0.001);
  const b = boxMesh([5, 0, 0], [6, 2, 1], 0.001, 8);
  const both: CompressedMesh = { coordinates: [...a.coordinates, ...b.coordinates], triangles: [...a.triangles, ...b.triangles], faces: [...a.faces, ...b.faces.map((f) => f + 6)], tolerance: 0.001 };
  const e = encodeCompressed(both);
  // Two seeds of three slots, and one slot per other triangle.
  assert.equal(e.isReference.length, 3 * 2 + (24 - 2));
  const out = rebuild(both);
  assertSameMesh(both, out);
});

test('the seed is placed from the stored box centre (origin), and later points in units of the tolerance', () => {
  const box = boxMesh([10, -4, 2], [12, -1, 6], 0.01);
  const e = encodeCompressed(box);
  assert.deepEqual(e.origin, [11, -2.5, 4]);
  // The first stored triple is the first corner relative to the origin, in hundredths.
  assert.deepEqual(e.points.slice(0, 3), [(10 - 11) / 0.01, (-4 + 2.5) / 0.01, (2 - 4) / 0.01]);
});

test('arrays that do not fit the traversal are refused, not drawn as something else', () => {
  const box = boxMesh([0, 0, 0], [1, 1, 1], 0.001);
  const w = new PrcBitWriter();
  writeCompressedTess(w, box);
  const data = readCompressedTess(new PrcBitReader(w.finish()), 8137);
  // One reference short: the walk cannot finish the way the arrays say (whichever rule it breaks first).
  assert.throws(() => rebuildCompressedMesh({ ...data, references: data.references.slice(0, -1) }));
  assert.throws(() => rebuildCompressedMesh({ ...data, edgeStatus: data.edgeStatus.slice(0, 12) }), /one-status/);
});

test('a PRC file whose bodies are highly compressed draws them, placed and coloured by face', () => {
  const box = { ...boxMesh([0, 0, 0], [1, 1, 1], 0.001), faceStyles: [0, 0, 0, 0, 0, 1] };
  const cylinder = cylinderMesh(0.5, 2, 16, 0.001);
  const scene = parsePrc(
    writePrc({
      colors: [
        [1, 0, 0],
        [0, 0, 1],
        [0, 1, 0],
      ],
      styles: [{ color: 0 }, { color: 1 }, { color: 2 }],
      tessellations: [{ compressed: box }, { compressed: cylinder }],
      parts: [
        { name: 'Box part', items: [{ kind: 'poly', tess: 0 }] },
        { name: 'Cylinder part', items: [{ kind: 'poly', tess: 1, style: 2 }] },
      ],
      occurrences: [
        { name: 'Box', part: 0 },
        { name: 'Cylinder', part: 1, location: { translate: [5, 0, 0] } },
        { name: 'Root', sons: [0, 1] },
      ],
      root: 2,
    }),
  );
  assert.deepEqual(scene.skipped, []);
  assert.equal(triangleCount(scene), 12 + 64);
  const byColor = Object.fromEntries(scene.parts.map((p) => [`${p.name} ${p.color.slice(0, 3).join(',')}`, p.indices.length / 3]));
  // The box: five faces red (style 0), the last blue (style 1); the cylinder takes its item's green.
  assert.deepEqual(byColor, { 'Box 1,0,0': 10, 'Box 0,0,1': 2, 'Cylinder 0,1,0': 64 });
  const bounds = sceneBounds(scene)!;
  for (let k = 0; k < 3; k++) {
    assert.ok(Math.abs(bounds.min[k]! - [0, -0.5, 0][k]!) <= 0.001);
    assert.ok(Math.abs(bounds.max[k]! - [5.5, 1, 2][k]!) <= 0.001);
  }
});
