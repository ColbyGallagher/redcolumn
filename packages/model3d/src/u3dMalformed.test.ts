/**
 * U3D files that lie about their counts: reading stops with an error, or at a limit, instead of
 * reading zeros past the end of the data, or values that take no bits, for ever.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BitReader, BitWriter, rangeContext } from './u3dBits.ts';
import { MAX_U3D_PLACEMENTS, parseU3d, U3D_BLOCK, worldMatrices, type U3dNode } from './u3d.ts';
import { IDENTITY } from './mesh.ts';
import { CLOD_CONTEXT, readResolutionUpdates } from './u3dClod.ts';
import { block } from '../test/u3dWriter.ts';

test('reading on past the end of a block\'s data is an error, not zeros', () => {
  const r = new BitReader(new Uint8Array([1, 2, 3, 4]));
  assert.equal(r.u32(), 0x04030201);
  // The decoder looks ahead 16 bits, so the first value past the end can still be read.
  assert.throws(() => {
    for (let i = 0; i < 10; i++) r.u8();
  }, /ends early/);
});

test('values that take no bits cannot be read without limit', () => {
  // A range of one value: each read takes no bits, so only the value limit stops a loop over them.
  const r = new BitReader(new Uint8Array([0]));
  assert.equal(r.compressedU32(rangeContext(1)), 0);
  assert.throws(() => {
    for (let i = 0; i < 1_000_000; i++) r.compressedU32(rangeContext(1));
  }, /too many values/);
});

test('nodes that each have their parent twice place a model at most MAX_U3D_PLACEMENTS times', () => {
  // Level i has level i - 1 as both of its parents: 2^16 paths to the root.
  const nodes = new Map<string, U3dNode>([['L0', { parents: [], resource: null, visible: false }]]);
  for (let i = 1; i <= 16; i++) {
    const up = { name: `L${i - 1}`, matrix: IDENTITY };
    nodes.set(`L${i}`, { parents: [up, up], resource: null, visible: false });
  }
  const placements = worldMatrices(nodes, 'L16');
  assert.equal(placements.length, MAX_U3D_PLACEMENTS);
  // Few enough parents are all placed: level 3 has 2^3 paths.
  assert.equal(worldMatrices(nodes, 'L3').length, 8);
});

/** A U3D file: the header block, then `blocks`. */
function u3dFile(blocks: Uint8Array[]): Uint8Array {
  const head = new BitWriter();
  head.u16(0);
  head.u16(0);
  head.u32(0); // profile
  head.u32(0); // declaration size
  head.u32(0); // file size, low and high
  head.u32(0);
  head.u32(106); // UTF-8
  const parts = [block(U3D_BLOCK.header, head.finish()), ...blocks];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

test('a base mesh that claims millions of faces is refused before they are sized', () => {
  const decl = new BitWriter();
  decl.string('R');
  decl.u32(0); // chain index
  decl.u32(0); // attributes
  for (let i = 0; i < 6; i++) decl.u32(0);
  decl.u32(0); // no shading descriptions
  for (let i = 0; i < 5; i++) decl.u32(0);
  decl.f32(1);
  const base = new BitWriter();
  base.string('R');
  base.u32(0); // chain index
  base.u32(9_000_000); // faces
  for (let i = 0; i < 5; i++) base.u32(0); // positions, normals, diffuse, specular, texture coordinates
  const file = u3dFile([block(U3D_BLOCK.clodDeclaration, decl.finish()), block(U3D_BLOCK.clodBaseMesh, base.finish())]);
  assert.throws(() => parseU3d(file), /too large/);
});

test('a progressive update that claims millions of new faces is refused before they are added', () => {
  const w = new BitWriter();
  w.compressedU32(0, 0); // split position (plain, the mesh has none yet)
  for (const count of [CLOD_CONTEXT.newDiffuseColorsCount, CLOD_CONTEXT.newSpecularColorsCount, CLOD_CONTEXT.newTexCoordsCount]) w.compressedU16(count, 0);
  w.compressedU32(CLOD_CONTEXT.numNewFaces, 9_000_000);
  const mesh = { positions: [], faces: [] };
  assert.throws(() => readResolutionUpdates(new BitReader(w.finish()), mesh, { excludeNormals: true, shading: [], positionInverseQuant: 1 }, 0, 1), /too large/);
  assert.equal(mesh.faces.length, 0);
});
