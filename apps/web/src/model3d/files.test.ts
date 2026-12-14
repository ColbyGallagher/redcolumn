import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isMeshFile, isModelFile, MODEL_ACCEPT } from './files.ts';

test('IFC files are models, whatever the case of the extension', () => {
  assert.equal(isModelFile({ name: 'Kestrel Road.ifc' }), true);
  assert.equal(isModelFile({ name: 'MODEL.IFC' }), true);
  assert.equal(isModelFile({ name: 'plan.pdf' }), false);
  assert.equal(isModelFile({ name: 'model.ifc.pdf' }), false);
  assert.equal(isModelFile({ name: 'ifc' }), false);
  assert.equal(MODEL_ACCEPT, '.ifc,.u3d,.prc');
});

test('U3D and PRC files (a PDF\'s 3D content) are models too, read as meshes', () => {
  for (const name of ['pump.u3d', 'VALVE.PRC']) {
    assert.equal(isModelFile({ name }), true);
    assert.equal(isMeshFile({ name }), true);
  }
  assert.equal(isMeshFile({ name: 'model.ifc' }), false);
  assert.equal(isMeshFile({ name: 'model.u3d.pdf' }), false);
});
