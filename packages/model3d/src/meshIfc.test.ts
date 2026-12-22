import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as WebIFC from 'web-ifc';
import { IfcWriteError, MAX_IFC_PARTS, MAX_IFC_TRIANGLES, ifcGuid, ifcReal, ifcString, meshSceneToIfc } from './meshIfc.ts';
import { parseU3d } from './u3d.ts';
import type { MeshScene } from './mesh.ts';
import { box, writeU3d } from '../test/u3dWriter.ts';

test('STEP values: reals always have a point, strings escape quotes and non-ASCII', () => {
  assert.equal(ifcReal(1), '1.');
  assert.equal(ifcReal(-2.5), '-2.5');
  assert.equal(ifcReal(1e-7), '1.E-7');
  assert.equal(ifcString("Tom's"), "'Tom''s'");
  assert.equal(ifcString('Ø 50'), "'\\X2\\00D8\\X0\\ 50'");
});

test('ids are 22 characters from the IFC alphabet, different for each seed', () => {
  const ids = Array.from({ length: 200 }, (_, i) => ifcGuid(i));
  for (const id of ids) assert.match(id, /^[0-3][0-9A-Za-z_$]{21}$/);
  assert.equal(new Set(ids).size, ids.length);
});

/** The triangles web-ifc makes of the IFC text, and the box around their vertices. */
async function load(ifc: string) {
  const api = new WebIFC.IfcAPI();
  await api.Init();
  const model = api.OpenModel(new TextEncoder().encode(ifc));
  let triangles = 0;
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  const colors: number[][] = [];
  api.StreamAllMeshes(model, (mesh) => {
    for (let i = 0; i < mesh.geometries.size(); i++) {
      const placed = mesh.geometries.get(i);
      const geometry = api.GetGeometry(model, placed.geometryExpressID);
      const vertices = api.GetVertexArray(geometry.GetVertexData(), geometry.GetVertexDataSize());
      const indices = api.GetIndexArray(geometry.GetIndexData(), geometry.GetIndexDataSize());
      triangles += indices.length / 3;
      const m = placed.flatTransformation;
      // Six floats per vertex (position, normal), placed by the column-order matrix in web-ifc's
      // y-up frame, then turned back to the file's z-up frame: (x, y, z) = (x, -z', y').
      for (let v = 0; v < vertices.length; v += 6) {
        const p = [vertices[v]!, vertices[v + 1]!, vertices[v + 2]!];
        const yUp = [0, 1, 2].map((k) => m[k]! * p[0]! + m[4 + k]! * p[1]! + m[8 + k]! * p[2]! + m[12 + k]!);
        const zUp = [yUp[0]!, -yUp[2]!, yUp[1]!];
        for (let k = 0; k < 3; k++) {
          min[k] = Math.min(min[k]!, zUp[k]!);
          max[k] = Math.max(max[k]!, zUp[k]!);
        }
      }
      colors.push([placed.color.x, placed.color.y, placed.color.z, placed.color.w].map((c) => Math.round(c * 100) / 100));
      geometry.delete();
    }
  });
  api.CloseModel(model);
  return { triangles, min, max, colors };
}

test('web-ifc reads the boxes back: every triangle, in place and in colour', async () => {
  const scene = parseU3d(
    writeU3d({
      meshes: [
        { name: 'Red box', color: [1, 0, 0, 1], ...box([0, 0, 0], [2, 3, 4]) },
        { name: 'Blue box', color: [0, 0, 1, 0.5], ...box([5, 5, 5], [6, 6, 6]) },
      ],
    }),
  );
  const ifc = meshSceneToIfc(scene, 'Boxes');
  const { triangles, min, max, colors } = await load(ifc);
  assert.equal(triangles, 24);
  assert.deepEqual(min.map((v) => Math.round(v * 1000) / 1000 + 0), [0, 0, 0]);
  assert.deepEqual(max.map((v) => Math.round(v * 1000) / 1000 + 0), [6, 6, 6]);
  assert.deepEqual(colors, [[1, 0, 0, 1], [0, 0, 1, 0.5]]);
});

test('millimetres stay millimetres; feet are written as metres', () => {
  const scene = (units: number | null): MeshScene => ({ parts: [{ name: 'T', positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), indices: new Uint32Array([0, 1, 2]), color: [1, 1, 1, 1] }], unitsInMetres: units, skipped: [] });
  assert.match(meshSceneToIfc(scene(0.001), 'm'), /IFCSIUNIT\(\*,\.LENGTHUNIT\.,\.MILLI\.,\.METRE\.\)/);
  assert.match(meshSceneToIfc(scene(null), 'm'), /IFCSIUNIT\(\*,\.LENGTHUNIT\.,\$,\.METRE\.\)/);
  const feet = meshSceneToIfc(scene(0.3048), 'f');
  assert.match(feet, /IFCSIUNIT\(\*,\.LENGTHUNIT\.,\$,\.METRE\.\)/);
  // The vertex at 1 ft is written at 0.3048 m.
  assert.match(feet, /\(0\.3048,0\.,0\.\)/);
});

test('triangles with a repeated corner are left out', () => {
  const scene: MeshScene = { parts: [{ name: 'T', positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), indices: new Uint32Array([0, 1, 2, 0, 0, 1]), color: [1, 1, 1, 1] }], unitsInMetres: null, skipped: [] };
  assert.match(meshSceneToIfc(scene, 'x'), /IFCTRIANGULATEDFACESET\(#\d+,\$,\$,\(\(1,2,3\)\),\$\)/);
});

const tri = (over: Partial<MeshScene['parts'][number]> = {}, scene: Partial<MeshScene> = {}): MeshScene => ({
  parts: [{ name: 'T', positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), indices: new Uint32Array([0, 1, 2]), color: [1, 1, 1, 1], ...over }],
  unitsInMetres: null,
  skipped: [],
  ...scene,
});

test('strings: backslashes, apostrophes and non-ASCII cannot break out of the STEP string', () => {
  assert.equal(ifcString('a\\b'), "'a\\\\b'");
  assert.equal(ifcString("x');#9=IFCWALL(("), "'x'');#9=IFCWALL(('");
  // Text that looks like an escape is itself escaped, so it stays text.
  assert.equal(ifcString('\\X2\\0041\\X0\\'), "'\\\\X2\\\\0041\\\\X0\\\\'");
  // An astral character is UCS-4 in \\X4\\, never a surrogate pair in \\X2\\; each kind keeps its own run.
  assert.equal(ifcString('é😀'), "'\\X2\\00E9\\X0\\\\X4\\0001F600\\X0\\'");
  assert.equal(ifcString('😀😀é'), "'\\X4\\0001F6000001F600\\X0\\\\X2\\00E9\\X0\\'");
  assert.equal(ifcString('a\nb\t'), "'a\\X2\\000A\\X0\\b\\X2\\0009\\X0\\'");
  assert.equal(ifcString('\u007f'), "'\\X2\\007F\\X0\\'");
  // A lone surrogate has no encoding: it becomes U+FFFD.
  assert.equal(ifcString('\ud800'), "'\\X2\\FFFD\\X0\\'");
  // Whatever the input, the output is one quoted token of printable ASCII.
  assert.match(ifcString("\\'\u0000\u2028ø😀"), /^'[\x20-\x7e]*'$/);
});

test('names with quotes and non-ASCII are escaped in the project, the file name and the parts', () => {
  const ifc = meshSceneToIfc(tri({ name: "Tom's \\ Ø" }), "Plan 'A' Ø");
  assert.match(ifc, /IFCPROJECT\('[^']+',\$,'Plan ''A'' \\X2\\00D8\\X0\\'/);
  assert.match(ifc, /FILE_NAME\('Plan ''A'' \\X2\\00D8\\X0\\\.ifc'/);
  assert.match(ifc, /IFCBUILDINGELEMENTPROXY\('[^']+',\$,'Tom''s \\\\ \\X2\\00D8\\X0\\'/);
  assert.match(ifc, /^[\x09\x0a\x20-\x7e]*$/);
});

test('reals: a number that is not finite is refused, not written as zero', () => {
  assert.throws(() => ifcReal(NaN), IfcWriteError);
  assert.throws(() => ifcReal(Infinity), IfcWriteError);
});

test('an empty scene, or one with no usable triangle, is refused', () => {
  assert.throws(() => meshSceneToIfc({ parts: [], unitsInMetres: null, skipped: [] }, 'x'), IfcWriteError);
  assert.throws(() => meshSceneToIfc(tri({ indices: new Uint32Array(0) }), 'x'), IfcWriteError);
  assert.throws(() => meshSceneToIfc(tri({ indices: new Uint32Array([0, 0, 1]) }), 'x'), /no triangles/);
});

test('coordinates that are not finite are refused', () => {
  for (const bad of [NaN, Infinity, -Infinity]) {
    assert.throws(() => meshSceneToIfc(tri({ positions: new Float32Array([0, 0, 0, bad, 0, 0, 0, 1, 0]) }), 'x'), /finite/);
  }
  // A unit scale that overflows is caught too.
  assert.throws(() => meshSceneToIfc(tri({ positions: new Float32Array([0, 0, 0, 3e38, 0, 0, 0, 1, 0]) }, { unitsInMetres: 1e300 }), 'x'), IfcWriteError);
  // Each coordinate is finite on its own, though their sum is not: that is no reason to refuse the file.
  assert.doesNotThrow(() => meshSceneToIfc(tri({ positions: new Float32Array([0, 0, 0, 1e38, 1e38, 0, 0, 1, 0]) }, { unitsInMetres: 1e270 }), 'x'));
  // A bad vertex that no triangle uses does not matter.
  assert.doesNotThrow(() => meshSceneToIfc(tri({ positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, NaN, 0, 0]) }), 'x'));
});

test('the point list has its second attribute (the tag list) written as $', () => {
  const ifc = meshSceneToIfc(tri({}), 'x');
  const line = ifc.split('\n').find((l) => l.includes('IFCCARTESIANPOINTLIST3D('));
  assert.ok(line, 'a point list is written');
  // IFCCARTESIANPOINTLIST3D(CoordList, TagList): the list of points, then $.
  assert.match(line, /^#\d+=IFCCARTESIANPOINTLIST3D\(\(\([^()]+\)(,\([^()]+\))*\),\$\);$/);
});

test('indices outside the vertex list, or not whole numbers, are refused', () => {
  assert.throws(() => meshSceneToIfc(tri({ indices: new Uint32Array([0, 1, 3]) }), 'x'), /outside/);
  assert.throws(() => meshSceneToIfc(tri({ indices: new Uint32Array([0, 1, 4294967295]) }), 'x'), /outside/);
  assert.throws(() => meshSceneToIfc(tri({ indices: [0, 1, -1] as unknown as Uint32Array }), 'x'), /outside/);
  assert.throws(() => meshSceneToIfc(tri({ indices: [0, 1, 1.5] as unknown as Uint32Array }), 'x'), /outside/);
});

test('ragged arrays, bad units and bad colours are refused', () => {
  assert.throws(() => meshSceneToIfc(tri({ positions: new Float32Array(8) }), 'x'), /triples/);
  assert.throws(() => meshSceneToIfc(tri({ indices: new Uint32Array([0, 1, 2, 0]) }), 'x'), /whole triangles/);
  for (const units of [0, -1, NaN, Infinity]) assert.throws(() => meshSceneToIfc(tri({}, { unitsInMetres: units }), 'x'), /units/);
  assert.throws(() => meshSceneToIfc(tri({ color: [NaN, 0, 0, 1] }), 'x'), /colour/);
});

test('colours outside 0..1 are clamped', () => {
  const ifc = meshSceneToIfc(tri({ color: [2, -1, 0.5, 5] }), 'x');
  assert.match(ifc, /IFCCOLOURRGB\(\$,1\.,0\.,0\.5\)/);
  assert.match(ifc, /IFCSURFACESTYLESHADING\(#\d+,0\.\)/);
});

test('very large meshes are refused before any text is built', () => {
  const big = { name: 'B', positions: new Float32Array(9), indices: new Uint32Array((MAX_IFC_TRIANGLES + 1) * 3), color: [1, 1, 1, 1] as [number, number, number, number] };
  assert.throws(() => meshSceneToIfc({ parts: [big], unitsInMetres: null, skipped: [] }, 'x'), /Too many triangles/);
  const parts = Array.from({ length: MAX_IFC_PARTS + 1 }, () => ({ ...big, indices: new Uint32Array(0) }));
  assert.throws(() => meshSceneToIfc({ parts, unitsInMetres: null, skipped: [] }, 'x'), /Too many parts/);
});

test('a large mesh under the limits still writes every triangle', () => {
  const n = 20_000;
  const positions = new Float32Array(n * 3 + 6);
  for (let t = 0; t < n; t++) positions.set([t + 2, 0, 1], t * 3);
  positions.set([1, 0, 0, 0, 1, 0], n * 3);
  const indices = new Uint32Array(n * 3);
  for (let t = 0; t < n; t++) indices.set([t, n, n + 1], t * 3);
  const ifc = meshSceneToIfc(tri({ positions, indices }), 'big');
  assert.equal(ifc.match(/\(\d+,\d+,\d+\)/g)!.length, n);
});
