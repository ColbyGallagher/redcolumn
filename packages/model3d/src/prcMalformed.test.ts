/**
 * PRC files that lie about their sizes and counts: the reader refuses them, or reads what is
 * there, without a loop or an allocation sized by the lie.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import { FACETESS, faceTriangles, faceVertexCount, MAX_PLACEMENTS, parsePrc, PRC, readPrcStructures } from './prc.ts';
import { PrcBitReader, PrcBitWriter } from './prcBits.ts';
import { huffmanDecode, readValueArray } from './prcArrays.ts';
import { CUBE_COORDINATES, CUBE_FACES, writePrc, type WriteOptions } from '../test/prcWriter.ts';

const cube = (extra: Partial<WriteOptions> = {}): WriteOptions => ({
  tessellations: [{ coordinates: CUBE_COORDINATES, faces: CUBE_FACES }],
  parts: [{ name: 'Cube part', items: [{ kind: 'poly', tess: 0 }] }],
  occurrences: [{ name: 'Cube', part: 0 }],
  root: 0,
  ...extra,
});

/** The u32 index in the file header of the first section offset (prcWriter.ts writes one file structure of 6 sections). */
const FIRST_OFFSET = 2 + 4 + 4 + 1 + 4 + 1 + 1;

/** `file` with section `index` of its file structure (3: tessellation) replaced by `section`. */
function withSection(file: Uint8Array, index: number, section: Uint8Array): Uint8Array {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  const u32At = (i: number) => 3 + 4 * i;
  const bounds = Array.from({ length: 8 }, (_, i) => view.getUint32(u32At(FIRST_OFFSET + i), true));
  const parts: Uint8Array[] = Array.from({ length: 7 }, (_, i) => file.slice(bounds[i], bounds[i + 1]));
  parts[index] = section;
  const header = file.slice(0, bounds[0]);
  const out = new Uint8Array(header.length + parts.reduce((n, p) => n + p.length, 0));
  out.set(header);
  const headerView = new DataView(out.buffer);
  let at = header.length;
  parts.forEach((p, i) => {
    headerView.setUint32(u32At(FIRST_OFFSET + i), at, true);
    out.set(p, at);
    at += p.length;
  });
  headerView.setUint32(u32At(FIRST_OFFSET + 7), at, true);
  return out;
}

/** A tessellation section: its entity type, no attributes, the current (empty) name, then `body`. */
function tessellationSection(body: (w: PrcBitWriter) => void): Uint8Array {
  const w = new PrcBitWriter().uint(PRC.ASM_FileStructureTessellation).uint(0).bit(1);
  body(w);
  return new Uint8Array(deflateSync(w.finish()));
}

test('a count larger than the bits left is refused before anything is sized by it', () => {
  const r = new PrcBitReader(new PrcBitWriter().uint(1000).uint(5).finish());
  assert.throws(() => r.count(1), /count runs past the end/);
  const ok = new PrcBitReader(new PrcBitWriter().uint(3).bit(1).bit(0).bit(1).finish());
  assert.equal(ok.count(1), 3);
});

test('a string longer than the bytes left is refused', () => {
  // Five bytes of string claimed, two given: 16 bits are left, fewer than the 40 the string needs.
  const bytes = new PrcBitWriter().bit(1).uint(5).char(65).char(66).finish();
  assert.throws(() => new PrcBitReader(bytes).string(), /string runs past the end/);
});

test('a tessellation section that claims millions of tessellations is refused by its count', () => {
  const file = withSection(writePrc(cube()), 3, tessellationSection((w) => w.uint(5_000_000)));
  const { problems } = readPrcStructures(file);
  assert.equal(problems.length, 1);
  assert.match(problems[0]!, /^tessellation: PRC count runs past the end/);
});

test('a tessellation that claims millions of coordinates is refused by its count', () => {
  const file = withSection(writePrc(cube()), 3, tessellationSection((w) => w.uint(1).uint(PRC.TESS_3D).bit(0).uint(1_000_000)));
  const { problems } = readPrcStructures(file);
  assert.equal(problems.length, 1);
  assert.match(problems[0]!, /^tessellation: PRC count runs past the end/);
});

/** An array that counts how many of its elements are read. */
function counted(values: number[]): { array: number[]; reads: () => number } {
  let reads = 0;
  const array = new Proxy(values, {
    get(target, key, receiver) {
      if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
      return Reflect.get(target, key, receiver);
    },
  });
  return { array, reads: () => reads };
}

test('a face whose sizes claim more triangles than its indices hold reads no further than the indices', () => {
  // One triangle's indices; the face claims a million triangles, then a fan of a million vertices.
  const idx = counted([0, 3, 6]);
  const tess = {
    kind: 'faces' as const,
    coordinates: new Float64Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
    normalsStored: false,
    indices: idx.array,
    faces: [{ styles: [], flags: FACETESS.triangle | FACETESS.fan, start: 0, sizes: [1_000_000, 1, 1_000_000], textureIndexes: 0, vertexColor: null }],
  };
  const { byStyle } = faceTriangles(tess, -1);
  assert.deepEqual(byStyle.get(-1), [0, 1, 2]);
  // At most the three indices and one look past them per loop.
  assert.ok(idx.reads() <= 6, `${idx.reads()} index reads`);
});

test('a fan count larger than the sizes that follow it stops at the last size', () => {
  const sizes = counted([1_000_000, 3, 4]);
  assert.equal(faceVertexCount(FACETESS.fan, sizes.array), 7);
  assert.ok(sizes.reads() <= 4, `${sizes.reads()} size reads`);
});

test('an occurrence tree that names the same sons over and over is cut off at the placement limit', () => {
  // Occurrence 0 is the cube; each one after it has the one before as both of its sons: 2^18 cubes.
  const depth = 18;
  const occurrences: WriteOptions['occurrences'] = [{ name: 'Cube', part: 0 }];
  for (let i = 1; i <= depth; i++) occurrences.push({ name: `Level ${i}`, sons: [i - 1, i - 1] });
  const scene = parsePrc(writePrc(cube({ occurrences, root: depth })));
  assert.ok(scene.parts.length <= MAX_PLACEMENTS, `${scene.parts.length} parts`);
  assert.ok(scene.parts.length > 0);
  assert.ok(scene.problems.some((p) => /too many placed occurrences/.test(p)));
});

/** Bits from the low bit of each byte up, as the PRC Huffman payload packs them. */
function lowFirstBytes(fields: [value: number, bits: number][]): Uint8Array {
  const bits: number[] = [];
  for (const [value, n] of fields) for (let i = 0; i < n; i++) bits.push(Math.floor(value / 2 ** i) % 2);
  const out = new Uint8Array(Math.ceil(bits.length / 8));
  bits.forEach((b, i) => (out[i >> 3]! |= b << (i & 7)));
  return out;
}

test('a Huffman array of one zero-bit code that claims tens of millions of values is refused', () => {
  // One leaf (value 3, code length 0), then a count of twenty million.
  const bytes = lowFirstBytes([[1, 3], [1, 8], [3, 2], [0, 1], [20_000_000, 32]]);
  assert.throws(() => huffmanDecode(bytes, 2, false), /more values than bits/);
  // A handful is read as it is.
  assert.deepEqual(huffmanDecode(lowFirstBytes([[1, 3], [1, 8], [3, 2], [0, 1], [4, 32]]), 2, false), [3, 3, 3, 3]);
});

test('a Huffman array that claims more words than the data holds is refused before they are read', () => {
  // Compressed, then thirty million words: nearly a gigabit, of which the data has none.
  const r = new PrcBitReader(new PrcBitWriter().bit(1).uint(30_000_000).finish());
  assert.throws(() => readValueArray(r, 8), /runs past the end/);
});
