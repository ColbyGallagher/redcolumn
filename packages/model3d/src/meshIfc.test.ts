import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as WebIFC from 'web-ifc';
import { ifcGuid, ifcReal, ifcString, meshSceneToIfc } from './meshIfc.ts';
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
