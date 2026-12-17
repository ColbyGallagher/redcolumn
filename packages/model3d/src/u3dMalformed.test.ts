/**
 * U3D files that lie about their counts: reading stops with an error, or at a limit, instead of
 * reading zeros past the end of the data, or values that take no bits, for ever.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { BitReader, BitWriter, rangeContext } from './u3dBits.ts';
import { EXCLUDE_NORMALS, MAX_U3D_PLACEMENTS, parseU3d, U3D_BLOCK, U3D_CONTEXT, u3dBlocks, worldMatrices, type U3dNode } from './u3d.ts';
import { IDENTITY } from './mesh.ts';
import { CLOD_CONTEXT, MOVE, ORIENTATION, PREDICT, THIRD_INDEX, UPDATE, readResolutionUpdates } from './u3dClod.ts';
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

// ---- Hostile block framing, nesting, counts and update kinds ----

/** One raw block header: type, data size and metadata size, as the file states them. */
function rawHeader(type: number, dataSize: number, metaSize: number): Uint8Array {
  const out = new Uint8Array(12);
  const view = new DataView(out.buffer);
  view.setUint32(0, type, true);
  view.setUint32(4, dataSize, true);
  view.setUint32(8, metaSize, true);
  return out;
}

for (const metaSize of [0xfffffff4, 0xfffffff0, 0xffffffff, 999_999]) {
  // A synchronous loop cannot be interrupted by a test timeout, so the parser runs in a child
  // process that is killed after a few seconds: a regression fails here rather than hanging or
  // exhausting this process's memory.
  test(`a block whose metadata size is ${metaSize} is refused, not looped over or accepted`, { timeout: 30_000 }, () => {
    const code = `
      import { u3dBlocks } from ${JSON.stringify(new URL('./u3d.ts', import.meta.url).href)};
      const bytes = new Uint8Array(12);
      new DataView(bytes.buffer).setUint32(0, 1, true);
      new DataView(bytes.buffer).setUint32(8, ${metaSize}, true);
      try { u3dBlocks(bytes); console.log('accepted'); } catch (e) { console.log(/U3D block/.test(String(e)) ? 'refused' : 'other: ' + e); }`;
    const result = spawnSync(process.execPath, ['--experimental-strip-types', '--max-old-space-size=256', '--input-type=module', '-e', code], { timeout: 5000, encoding: 'utf8' });
    assert.equal(result.error, undefined, `the parser did not finish in 5 s: ${String(result.error)}`);
    assert.equal(result.stdout.trim(), 'refused', result.stderr.slice(0, 300));
  });
}

test('a block whose padded data size runs past the end is refused', { timeout: 5000 }, () => {
  const bytes = new Uint8Array(12 + 5);
  bytes.set(rawHeader(1, 5, 0)); // 5 bytes fit, but they pad to 8 and only 5 follow
  assert.throws(() => u3dBlocks(bytes), /U3D block/);
});

test('blocks with sizes that are not multiples of 4 are still read, with their padding', () => {
  const bytes = new Uint8Array(12 + 4 + 12 + 4);
  bytes.set(rawHeader(7, 1, 0));
  bytes.set(rawHeader(8, 2, 0), 16);
  const blocks = u3dBlocks(bytes);
  assert.deepEqual(blocks.map((b) => [b.type, b.data.length]), [[7, 1], [8, 2]]);
});

/** `depth` modifier chains inside each other, the innermost empty. */
function nestedChains(depth: number): Uint8Array {
  const inner = (nested: Uint8Array): Uint8Array => {
    const w = new BitWriter();
    w.string('C');
    w.u32(0); // chain type
    w.u32(0); // attributes
    const head = w.finish();
    const padded = Math.ceil(head.length / 4) * 4;
    const data = new Uint8Array(padded + 4 + nested.length);
    data.set(head);
    new DataView(data.buffer).setUint32(padded, nested.length ? 1 : 0, true); // modifier count
    data.set(nested, padded + 4);
    return block(U3D_BLOCK.modifierChain, data);
  };
  let current = inner(new Uint8Array(0));
  for (let i = 1; i < depth; i++) current = inner(current);
  return current;
}

test('modifier chains nested thousands deep are refused instead of overflowing the stack', { timeout: 20000 }, () => {
  assert.throws(() => parseU3d(u3dFile([nestedChains(5000)])), /nested too deep/);
});

test('modifier chains nested a few deep are read', () => {
  assert.doesNotThrow(() => parseU3d(u3dFile([nestedChains(4)])));
});

test('a modifier chain that ends before its modifier count is refused', () => {
  const w = new BitWriter();
  w.string('C');
  w.u32(0);
  w.u32(0);
  const data = w.finish().subarray(0, 8); // cut inside the attributes
  assert.throws(() => parseU3d(u3dFile([block(U3D_BLOCK.modifierChain, data)])), /ends before its modifiers/);
});

test('a range of no values cannot be read from', () => {
  const r = new BitReader(new Uint8Array([0, 0, 0, 0]));
  assert.throws(() => r.compressedU32(rangeContext(0)), /U3D/);
});

/** A declaration of mesh `R` with no shading descriptions and the given attribute bits. */
function declaration(attributes: number): Uint8Array {
  const decl = new BitWriter();
  decl.string('R');
  decl.u32(0);
  decl.u32(attributes);
  for (let i = 0; i < 6; i++) decl.u32(0);
  decl.u32(0);
  for (let i = 0; i < 5; i++) decl.u32(0);
  decl.f32(1);
  return block(U3D_BLOCK.clodDeclaration, decl.finish());
}

/** A base mesh of one face over three positions, with its first corner index `corner0`. */
function baseMesh(positionCount: number, corner0: number): Uint8Array {
  const base = new BitWriter();
  base.string('R');
  base.u32(0);
  base.u32(1); // faces
  base.u32(positionCount);
  for (let i = 0; i < 4; i++) base.u32(0);
  for (let i = 0; i < positionCount * 3; i++) base.f32(i);
  base.compressedU32(U3D_CONTEXT.shading, 0);
  base.compressedU32(rangeContext(positionCount), corner0);
  return block(U3D_BLOCK.clodBaseMesh, base.finish());
}

test('a base mesh face that uses a position it does not have is refused', () => {
  // 3 positions, so a corner of 3 is out of range (a static context cannot even write it).
  const file = u3dFile([declaration(EXCLUDE_NORMALS), baseMesh(3, 2)]);
  assert.doesNotThrow(() => parseU3d(file));
  const wide = new BitWriter();
  wide.string('R');
  wide.u32(0);
  wide.u32(1);
  wide.u32(0x4000); // positions: a range too wide to compress, so corners are plain u32
  for (let i = 0; i < 4; i++) wide.u32(0);
  for (let i = 0; i < 0x4000 * 3; i++) wide.f32(0);
  wide.compressedU32(U3D_CONTEXT.shading, 0);
  wide.compressedU32(rangeContext(0x4000), 0x7fffffff); // plain: far past the positions
  wide.compressedU32(rangeContext(0x4000), 0);
  wide.compressedU32(rangeContext(0x4000), 1);
  const bad = u3dFile([declaration(EXCLUDE_NORMALS), block(U3D_BLOCK.clodBaseMesh, wide.finish())]);
  assert.throws(() => parseU3d(bad), /out of range/);
});

test('a face that reads from an empty range of positions is refused', () => {
  const base = new BitWriter();
  base.string('R');
  base.u32(0);
  base.u32(1); // one face, but no positions to index
  for (let i = 0; i < 5; i++) base.u32(0);
  base.compressedU32(U3D_CONTEXT.shading, 0);
  for (let i = 0; i < 20; i++) base.u8(0);
  const file = u3dFile([declaration(EXCLUDE_NORMALS), block(U3D_BLOCK.clodBaseMesh, base.finish())]);
  assert.throws(() => parseU3d(file), /U3D/);
});

test('a base mesh claiming 8 million faces in a tiny file does not allocate them up front', { timeout: 30_000 }, () => {
  const base = new BitWriter();
  base.string('R');
  base.u32(0);
  base.u32(8_388_608); // faces: just under the value cap
  base.u32(3); // positions, so the check for faces without positions passes
  for (let i = 0; i < 4; i++) base.u32(0);
  for (let i = 0; i < 9; i++) base.f32(i);
  const file = u3dFile([declaration(EXCLUDE_NORMALS), block(U3D_BLOCK.clodBaseMesh, base.finish())]);
  // Sizing an array from the claimed face count needs about 270 MB. In a child process with a small
  // heap that fails outright, which is more reliable than comparing heap sizes in this process.
  const code = `
    import { parseU3d } from ${JSON.stringify(new URL('./u3d.ts', import.meta.url).href)};
    const bytes = Uint8Array.from(Buffer.from(${JSON.stringify(Buffer.from(file).toString('base64'))}, 'base64'));
    try { parseU3d(bytes); console.log('accepted'); } catch (e) { console.log(/ends early|too many/.test(String(e)) ? 'refused' : 'other: ' + e); }`;
  const result = spawnSync(process.execPath, ['--experimental-strip-types', '--max-old-space-size=32', '--input-type=module', '-e', code], { timeout: 20_000, encoding: 'utf8' });
  assert.equal(result.error, undefined, String(result.error));
  assert.equal(result.stdout.trim(), 'refused', result.stderr.slice(0, 300));
});

test('a base mesh claiming more faces than the bytes can hold is refused before reading them', () => {
  const base = new BitWriter();
  base.string('R');
  base.u32(0);
  base.u32(8_000_000);
  base.u32(3); // positions
  for (let i = 0; i < 4; i++) base.u32(0);
  for (let i = 0; i < 9; i++) base.f32(i);
  const file = u3dFile([declaration(EXCLUDE_NORMALS), block(U3D_BLOCK.clodBaseMesh, base.finish())]);
  assert.throws(() => parseU3d(file), /too large|too many|ends early/);
});

test('a scene whose placements would copy more than the limit is refused', () => {
  // One mesh of 3 positions and a face, placed once: 3 * 3 + 3 = 12 values; a limit of 11 refuses it.
  const file = u3dFile([declaration(EXCLUDE_NORMALS), baseMesh(3, 0), modelNode('N', 'R')]);
  assert.doesNotThrow(() => parseU3d(file, 12));
  assert.throws(() => parseU3d(file, 11), /scene is too large/);
});

/** A model node `name` under the world showing mesh `resource`. */
function modelNode(name: string, resource: string): Uint8Array {
  const w = new BitWriter();
  w.string(name);
  w.u32(1); // one parent
  w.string('');
  for (const v of IDENTITY) w.f32(v);
  w.string(resource);
  w.u32(3); // visible
  return block(U3D_BLOCK.modelNode, w.finish());
}

const noNormals = { excludeNormals: true, shading: [], positionInverseQuant: 1 };

/** Update bytes up to the new faces: zero colours and the given count of new faces. */
function updatePrefix(w: BitWriter, split: number, current: number, plain = false): void {
  if (plain) {
    w.u32(split);
    for (let i = 0; i < 3; i++) w.u16(0);
    return;
  }
  if (current === 0) w.compressedU32(0, split);
  else w.compressedU32(rangeContext(current), split);
  for (const count of [CLOD_CONTEXT.newDiffuseColorsCount, CLOD_CONTEXT.newSpecularColorsCount, CLOD_CONTEXT.newTexCoordsCount]) w.compressedU16(count, 0);
}

test('a split position that is not one of the positions so far is refused', () => {
  const w = new BitWriter();
  // No positions yet, so the only split there can be is 0.
  updatePrefix(w, 5, 0);
  w.compressedU32(CLOD_CONTEXT.numNewFaces, 0);
  const mesh = { positions: [], faces: [] };
  assert.throws(() => readResolutionUpdates(new BitReader(w.finish()), mesh, noNormals, 0, 1), /out of range/);
});

test('an uncompressed file with a split past the positions so far is refused', () => {
  const w = new BitWriter();
  w.u32(7); // split, plain
  const mesh = { positions: [0, 0, 0, 1, 0, 0], faces: [0, 0, 1, 1] };
  assert.throws(() => readResolutionUpdates(new BitReader(w.finish(), true), mesh, noNormals, 2, 3), /out of range/);
});

test('a global third position past the positions so far is refused', () => {
  const w = new BitWriter();
  updatePrefix(w, 0, 2, true);
  w.u32(1); // new faces: from here every value is plain, as in an uncompressed file
  w.u32(0); // shading ID
  w.u8(ORIENTATION.left);
  w.u8(THIRD_INDEX.global);
  w.u32(0xfffffff0);
  const mesh = { positions: [0, 0, 0, 1, 0, 0], faces: [0, 0, 1, 1] };
  assert.throws(() => readResolutionUpdates(new BitReader(w.finish(), true), mesh, noNormals, 2, 3), /out of range/);
});

test('a colour change of a kind that is not new, local or global is refused', () => {
  // One moved face with diffuse colours: keep/change = change, then a change kind of 200.
  const shading = [{ attributes: 1, textureLayers: 0 }];
  const writer = new BitWriter();
  updatePrefix(writer, 0, 2);
  writer.compressedU32(CLOD_CONTEXT.numNewFaces, 0);
  writer.compressedU8(CLOD_CONTEXT.stayMove + PREDICT.none, MOVE);
  writer.compressedU8(CLOD_CONTEXT.diffuseKeepChange, UPDATE.change);
  writer.compressedU8(CLOD_CONTEXT.diffuseKeepChange + 1, 200);
  const mesh = { positions: [0, 0, 0, 1, 0, 0], faces: [0, 0, 1, 1] };
  assert.throws(() => readResolutionUpdates(new BitReader(writer.finish()), mesh, { excludeNormals: true, shading, positionInverseQuant: 1 }, 2, 3), /update kind/);
});
