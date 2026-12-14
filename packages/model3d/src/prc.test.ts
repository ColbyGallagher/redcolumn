import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parsePrc } from './prc.ts';
import { format3d, readMeshes } from './pdf3d.ts';
import { sceneBounds, triangleCount, type MeshPart } from './mesh.ts';
import { CUBE_COORDINATES, CUBE_FACES, CUBE_TRIANGLES, writePrc, type WriteOptions } from '../test/prcWriter.ts';
import { cubeAndInstancePrc } from '../test/make-3d-fixtures.ts';

const cube = (extra: Partial<WriteOptions> = {}): WriteOptions => ({
  tessellations: [{ coordinates: CUBE_COORDINATES, faces: CUBE_FACES }],
  parts: [{ name: 'Cube part', items: [{ kind: 'poly', tess: 0 }] }],
  occurrences: [{ name: 'Cube', part: 0 }],
  root: 0,
  ...extra,
});

/** Each triangle as its three corner positions, rounded, so tests compare geometry not numbering. */
const corners = (part: MeshPart) => {
  const out: number[][][] = [];
  for (let t = 0; t < part.indices.length; t += 3) {
    out.push([0, 1, 2].map((k) => [0, 1, 2].map((a) => Math.round(part.positions[part.indices[t + k]! * 3 + a]! * 1e6) / 1e6)));
  }
  return out;
};

const cubeCorner = (v: number) => [v & 1, (v >> 1) & 1, (v >> 2) & 1];

test('a cube written as triangles, fans and strips gives its 12 triangles, inside its corners', () => {
  const scene = parsePrc(writePrc(cube()));
  assert.equal(scene.parts.length, 1);
  assert.equal(scene.parts[0]!.name, 'Cube');
  assert.equal(triangleCount(scene), 12);
  assert.deepEqual(sceneBounds(scene), { min: [0, 0, 0], max: [1, 1, 1] });
  // Fans turn about their first vertex; strips alternate their winding (prcWriter.ts CUBE_TRIANGLES).
  assert.deepEqual(corners(scene.parts[0]!), CUBE_TRIANGLES.map((tri) => tri.map(cubeCorner)));
  assert.deepEqual(scene.skipped, []);
  assert.deepEqual(scene.problems, []);
});

test('normal and texture indices between the points are stepped over, in every kind of face data', () => {
  const faces = CUBE_FACES.map((f) => ({ ...f, textured: true }));
  const oneNormal = [
    { runs: [{ kind: 'oneNormalTriangles' as const, items: [[0, 2, 1], [1, 2, 3], [4, 5, 6], [5, 7, 6]] }] },
    { runs: [{ kind: 'oneNormalFans' as const, items: [[0, 1, 5, 4], [2, 6, 7, 3]], single: true }] },
    { runs: [{ kind: 'oneNormalStrips' as const, items: [[0, 4, 2, 6], [1, 3, 5, 7]] }] },
  ];
  // All kinds in one face too: triangles, then fans, then strips, in bit order.
  const mixed = [{ runs: [CUBE_FACES[2]!.runs[0]!, CUBE_FACES[0]!.runs[0]!, CUBE_FACES[1]!.runs[0]!] }];
  for (const variant of [faces, oneNormal, mixed]) {
    for (const normals of [false, true]) {
      const scene = parsePrc(writePrc(cube({ tessellations: [{ coordinates: CUBE_COORDINATES, faces: variant, normals }] })));
      assert.equal(triangleCount(scene), 12, `normals ${normals}`);
      assert.deepEqual(
        new Set(corners(scene.parts[0]!).map((t) => JSON.stringify(t))),
        new Set(CUBE_TRIANGLES.map((tri) => JSON.stringify(tri.map(cubeCorner)))),
      );
    }
  }
});

test('an occurrence is placed by its location and its parents\', a prototype lends its part', () => {
  const scene = parsePrc(
    writePrc(
      cube({
        occurrences: [
          { name: 'Cube', part: 0 },
          // Turned a quarter about z (x axis along y), doubled, then moved 5 along x: (x, y, z) -> (5 - 2y, 2x, 2z).
          { name: 'Turned', prototype: 0, location: { translate: [5, 0, 0], axes: [[0, 1, 0], [-1, 0, 0]], scale: 2 } },
          // The assembly lifts everything 10 along z, as a general (4 x 4) transformation.
          { name: 'Assembly', sons: [0, 1], location: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 10, 1] },
        ],
        root: 2,
      }),
    ),
  );
  assert.deepEqual(scene.parts.map((p) => p.name), ['Cube', 'Turned']);
  assert.equal(triangleCount(scene), 24);
  const bounds = (p: MeshPart) => sceneBounds({ parts: [p], unitsInMetres: null, skipped: [] });
  assert.deepEqual(bounds(scene.parts[0]!), { min: [0, 0, 10], max: [1, 1, 11] });
  assert.deepEqual(bounds(scene.parts[1]!), { min: [3, 0, 10], max: [5, 2, 12] });
  // Corner (1, 0, 0) of the turned cube is at (5 - 0, 2, 0) + 10 up.
  assert.ok(corners(scene.parts[1]!).flat().some((p) => p[0] === 5 && p[1] === 2 && p[2] === 10));
});

test('a mirrored placement turns z the other way', () => {
  const scene = parsePrc(writePrc(cube({ occurrences: [{ name: 'Cube', part: 0, location: { axes: [[1, 0, 0], [0, 1, 0]], mirror: true } }] })));
  assert.deepEqual(sceneBounds(scene), { min: [0, 0, -1], max: [1, 1, 0] });
});

test('a representation item\'s own coordinate system places it inside its part', () => {
  const scene = parsePrc(
    writePrc(
      cube({
        coordinateSystems: [{ translate: [0, 0, 3] }],
        parts: [{ name: 'Cube part', items: [{ kind: 'set', items: [{ kind: 'poly', tess: 0, localCs: 0 }] }] }],
      }),
    ),
  );
  assert.deepEqual(sceneBounds(scene), { min: [0, 0, 3], max: [1, 1, 4] });
});

test('colours come from styles: a plain colour, a material with its alpha, a transparency', () => {
  const colors: [number, number, number][] = [
    [1, 0, 0],
    [0, 0.5, 1],
  ];
  const styles = [{ color: 0 }, { material: 0 }, { color: 1, transparency: 51 }];
  const scene = parsePrc(
    writePrc(
      cube({
        colors,
        materials: [{ diffuse: 1, alpha: 0.25 }],
        styles,
        occurrences: [
          { name: 'Red', part: 0, style: 0 },
          { name: 'Material', part: 0, style: 1 },
          { name: 'See-through', part: 0, style: 2 },
          { name: 'Plain', part: 0 },
          { name: 'Root', sons: [0, 1, 2, 3] },
        ],
        root: 4,
      }),
    ),
  );
  assert.deepEqual(
    scene.parts.map((p) => [p.name, p.color]),
    [
      ['Red', [1, 0, 0, 1]],
      ['Material', [0, 0.5, 1, 0.25]],
      ['See-through', [0, 0.5, 1, 51 / 255]],
      ['Plain', [0.75, 0.75, 0.75, 1]],
    ],
  );
});

test('a face\'s own style colours it; with one per triangle, the triangles split by colour', () => {
  const colors: [number, number, number][] = [
    [1, 0, 0],
    [0, 1, 0],
  ];
  const faces = [
    { ...CUBE_FACES[0]!, styles: [0] },
    { ...CUBE_FACES[1]!, styles: [1, 0] }, // two fans: the first green, the second red
    CUBE_FACES[2]!, // inherits the occurrence's (green)
  ];
  const scene = parsePrc(
    writePrc(cube({ colors, styles: [{ color: 0 }, { color: 1 }], tessellations: [{ coordinates: CUBE_COORDINATES, faces }], occurrences: [{ name: 'Cube', part: 0, style: 1 }] })),
  );
  const byColor = new Map(scene.parts.map((p) => [p.color.join(','), p.indices.length / 3]));
  // Red: four bottom/top triangles and the second fan's two; green: the first fan's two and four strip triangles.
  assert.deepEqual(Object.fromEntries(byColor), { '1,0,0,1': 6, '0,1,0,1': 6 });
});

test('vertex colours colour a face that has no style', () => {
  const faces = [{ ...CUBE_FACES[0]!, vertexColor: [0, 255, 0] as [number, number, number] }, CUBE_FACES[1]!, CUBE_FACES[2]!];
  const scene = parsePrc(writePrc(cube({ tessellations: [{ coordinates: CUBE_COORDINATES, faces }] })));
  const green = scene.parts.find((p) => p.color.join(',') === '0,1,0,1');
  assert.equal(green?.indices.length, 12);
  assert.equal(triangleCount(scene), 12);
});

test('B-rep bodies without a tessellation, and wire bodies, are counted as not shown', () => {
  const scene = parsePrc(
    writePrc(
      cube({
        parts: [{ name: 'Mixed', items: [{ kind: 'brep', tess: 0 }, { kind: 'brep' }, { kind: 'brep' }, { kind: 'wire' }] }],
      }),
    ),
  );
  // The B-rep with a tessellation is drawn from it.
  assert.equal(triangleCount(scene), 12);
  assert.deepEqual(scene.skipped, [
    { kind: 'exact', count: 2 },
    { kind: 'wires', count: 1 },
  ]);
});

test('a hidden occurrence is not drawn; when everything is hidden, everything is shown', () => {
  const two = (behaviour: number) =>
    parsePrc(
      writePrc(
        cube({
          occurrences: [
            { name: 'Shown', part: 0 },
            { name: 'Hidden', part: 0, behaviour, location: { translate: [3, 0, 0] } },
            { name: 'Root', sons: [0, 1] },
          ],
          root: 2,
        }),
      ),
    );
  assert.deepEqual(two(0).parts.map((p) => p.name), ['Shown']);
  assert.deepEqual(two(1).parts.map((p) => p.name), ['Shown', 'Hidden']);
  const allHidden = parsePrc(writePrc(cube({ occurrences: [{ name: 'Cube', part: 0, behaviour: 0 }] })));
  assert.equal(triangleCount(allHidden), 12);
});

test('units: the model file\'s millimetres per unit, as metres', () => {
  assert.equal(parsePrc(writePrc(cube({ unitInMm: 25.4 }))).unitsInMetres, 0.0254);
  assert.equal(parsePrc(writePrc(cube())).unitsInMetres, 0.001);
});

test('attributes on entities and files of an older PRC version (no loops or normals flags) read the same', () => {
  for (const version of [7000, 7040, 8137]) {
    const scene = parsePrc(writePrc(cube({ version, attributes: true, tessellations: [{ coordinates: CUBE_COORDINATES, faces: CUBE_FACES, normals: true }] })));
    assert.equal(triangleCount(scene), 12, `version ${version}`);
  }
});

test('a PRC file opens through the 3D-in-PDF entry; anything else is refused', () => {
  const bytes = writePrc(cube());
  assert.equal(format3d(bytes), 'PRC');
  assert.equal(triangleCount(readMeshes(bytes)), 12);
  assert.throws(() => parsePrc(new Uint8Array([1, 2, 3])), /Not a PRC file/);
});

test('the committed fixture is what the fixture script writes, and reads as two cubes in two colours', () => {
  const fixture = new Uint8Array(readFileSync(new URL('../test/fixtures/cube-and-instance.prc', import.meta.url)));
  assert.deepEqual(fixture, cubeAndInstancePrc());
  const scene = parsePrc(fixture);
  // make-3d-fixtures.ts: a red unit cube, and a blue half-clear copy turned a quarter about z, doubled and moved 5 along x.
  assert.deepEqual(scene.parts.map((p) => [p.name, p.color]), [
    ['Cube', [0.8, 0.1, 0.1, 1]],
    ['Cube instance', [0.1, 0.2, 0.9, 0.5]],
  ]);
  assert.equal(triangleCount(scene), 24);
  assert.deepEqual(sceneBounds(scene), { min: [0, 0, 0], max: [5, 2, 2] });
  assert.equal(scene.unitsInMetres, 1);
});
