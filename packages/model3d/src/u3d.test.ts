import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { BitReader, BitWriter, rangeContext } from './u3dBits.ts';
import { parseU3d } from './u3d.ts';
import { sceneBounds, triangleCount } from './mesh.ts';
import { box, grid, writeU3d } from '../test/u3dWriter.ts';

test('plain values are their little-endian bytes', () => {
  const w = new BitWriter();
  w.u8(0x12);
  w.u16(0x3456);
  w.u32(0x789abcde);
  w.string('Hi');
  w.f32(1);
  assert.deepEqual([...w.finish()], [0x12, 0x56, 0x34, 0xde, 0xbc, 0x9a, 0x78, 2, 0, 0x48, 0x69, 0, 0, 0x80, 0x3f]);
});

test('compressed values in adaptive and range contexts read back in order, plain values between them', () => {
  // A pseudo-random sequence (fixed seed) of every kind of value, long enough to make the
  // adaptive histogram halve its counts (0x1FFF occurrences) and to escape new values.
  let seed = 7;
  const next = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31);
  const ops: [kind: string, context: number, value: number][] = [];
  for (let i = 0; i < 12000; i++) {
    const r = next() % 6;
    if (r === 0) ops.push(['u8', 0, next() % 256]);
    else if (r === 1) ops.push(['u32', 0, next()]);
    else if (r === 2) ops.push(['c32', 5, next() % 4]); // narrow: mostly coded from the histogram
    else if (r === 3) ops.push(['c32', 6, next() % 70000]); // wide: mostly escapes
    else if (r === 4) ops.push(['c32', rangeContext(1000), next() % 1000]);
    else ops.push(['c16', 9, next() % 3]);
  }
  const w = new BitWriter();
  for (const [kind, context, value] of ops) {
    if (kind === 'u8') w.u8(value);
    else if (kind === 'u32') w.u32(value);
    else if (kind === 'c16') w.compressedU16(context, value);
    else w.compressedU32(context, value);
  }
  const r = new BitReader(w.finish());
  const back = ops.map(([kind, context]) =>
    kind === 'u8' ? r.u8() : kind === 'u32' ? r.u32() : kind === 'c16' ? r.compressedU16(context) : r.compressedU32(context),
  );
  assert.deepEqual(back, ops.map((o) => o[2]));
});

test('a box: 8 positions and 12 triangles, inside its corners', () => {
  const scene = parseU3d(writeU3d({ meshes: [{ name: 'Box', ...box([0, 0, 0], [2, 3, 4]) }] }));
  assert.equal(scene.parts.length, 1);
  assert.equal(scene.parts[0]!.name, 'Box');
  assert.equal(scene.parts[0]!.positions.length / 3, 8);
  assert.equal(triangleCount(scene), 12);
  assert.deepEqual(sceneBounds(scene), { min: [0, 0, 0], max: [2, 3, 4] });
  assert.deepEqual(scene.skipped, []);
  assert.equal(scene.unitsInMetres, null);
  // Every triangle as written: the indices survive the arithmetic coder.
  assert.deepEqual([...scene.parts[0]!.indices], box([0, 0, 0], [2, 3, 4]).triangles);
});

test('the material named by the node\'s shader colours its part', () => {
  const scene = parseU3d(writeU3d({ meshes: [{ name: 'Red', color: [1, 0, 0, 0.5], ...box([0, 0, 0], [1, 1, 1]) }] }));
  assert.deepEqual(scene.parts[0]!.color, [1, 0, 0, 0.5]);
});

test('a node is placed by its own matrix and its parent group\'s', () => {
  // The group moves 10 along x; the node, inside it, moves 5 along z and doubles in size.
  const group = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 10, 0, 0, 1];
  const node = [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 0, 0, 5, 1];
  const scene = parseU3d(writeU3d({ groups: [{ name: 'Frame', matrix: group }], meshes: [{ name: 'Box', parent: 'Frame', matrix: node, ...box([0, 0, 0], [1, 1, 1]) }] }));
  // Corners (0,0,0) and (1,1,1) become (0,0,5) and (2,2,7) in the group, then x + 10.
  assert.deepEqual(sceneBounds(scene), { min: [10, 0, 5], max: [12, 2, 7] });
});

test('two nodes sharing one mesh draw it twice, each with its own colour', () => {
  const shift = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 5, 0, 1];
  const scene = parseU3d(
    writeU3d({
      meshes: [
        { name: 'A', resource: 'Shared', color: [0, 0, 1, 1], ...box([0, 0, 0], [1, 1, 1]) },
        { name: 'B', resource: 'Shared', color: [0, 1, 0, 1], matrix: shift },
      ],
    }),
  );
  assert.deepEqual(scene.parts.map((p) => [p.name, p.color]), [['A', [0, 0, 1, 1]], ['B', [0, 1, 0, 1]]]);
  assert.equal(triangleCount(scene), 24);
  assert.deepEqual(sceneBounds(scene), { min: [0, 0, 0], max: [1, 6, 1] });
});

test('normals at the corners, a no-compression file and defined units read the same geometry', () => {
  const mesh = { name: 'Box', normals: true, ...box([-1, -1, -1], [1, 1, 1]) };
  for (const uncompressed of [false, true]) {
    const scene = parseU3d(writeU3d({ meshes: [mesh], uncompressed, units: 0.001 }));
    assert.equal(triangleCount(scene), 12);
    assert.deepEqual(sceneBounds(scene), { min: [-1, -1, -1], max: [1, 1, 1] });
    assert.equal(scene.unitsInMetres, 0.001);
  }
});

test('more positions than a range context holds (16 383 or more) are written plain', () => {
  // 128 x 128 squares: 129^2 = 16 641 positions, 2 * 128^2 = 32 768 triangles.
  const scene = parseU3d(writeU3d({ meshes: [{ name: 'Grid', ...grid(128) }] }));
  assert.equal(scene.parts[0]!.positions.length / 3, 16641);
  assert.equal(triangleCount(scene), 32768);
  assert.deepEqual(sceneBounds(scene), { min: [0, 0, 0], max: [128, 128, 0] });
});

test('positions added by progressive updates are reported as skipped', () => {
  const scene = parseU3d(writeU3d({ meshes: [{ name: 'Box', progressive: 40, ...box([0, 0, 0], [1, 1, 1]) }] }));
  assert.equal(triangleCount(scene), 12);
  assert.deepEqual(scene.skipped, [{ kind: 'progressive', count: 40 }]);
});

test('not a U3D file', () => {
  assert.throws(() => parseU3d(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13])), /Not a U3D file/);
});

test('the committed fixture is what the fixture script writes', () => {
  const fixture = new Uint8Array(readFileSync(new URL('../test/fixtures/two-boxes.u3d', import.meta.url)));
  const scene = parseU3d(fixture);
  // make-3d-fixtures.ts: a 4 x 2 x 1 red slab and a 1 x 1 x 3 blue post standing on it at (3, 1).
  assert.deepEqual(scene.parts.map((p) => p.name), ['Slab', 'Post']);
  assert.equal(triangleCount(scene), 24);
  assert.deepEqual(sceneBounds(scene), { min: [0, 0, 0], max: [4, 2, 4] });
});
