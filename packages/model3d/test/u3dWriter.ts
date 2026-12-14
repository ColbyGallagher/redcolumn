/**
 * Writes small U3D files from the ECMA-363 block definitions, for the reader's tests and the
 * committed fixtures (make-3d-fixtures.ts). Every value goes through the Annex A encoder, so face
 * indices are arithmetic-coded the way other encoders write them.
 */
import { BitWriter, rangeContext } from '../src/u3dBits.ts';
import { EXCLUDE_NORMALS, U3D_BLOCK, U3D_CONTEXT } from '../src/u3d.ts';
import { CLOD_CONTEXT, MOVE, ORIENTATION, PREDICT, STAY, THIRD_INDEX } from '../src/u3dClod.ts';
import type { Matrix4 } from '../src/mesh.ts';

/**
 * One resolution update: position `split` is split, the new position is `position`, new faces
 * join the split position, the new one and a third, and the faces listed in `move` (by index)
 * switch from the split position to the new one.
 */
export interface WriteUpdate {
  split: number;
  position: [number, number, number];
  newFaces: { orientation: 'left' | 'right'; third: number; local?: boolean }[];
  move: number[];
}

export interface WriteMesh {
  /** The model node's name; the mesh resource is `<name>-mesh` unless `resource` names a shared one. */
  name: string;
  resource?: string;
  /** Left out for a node that shows another node's mesh (an instance). */
  positions?: number[];
  triangles?: number[];
  /** Diffuse red, green, blue and opacity. */
  color?: [number, number, number, number];
  /** The node's parent (a group written with `groups`), or the world when left out. */
  parent?: string;
  matrix?: Matrix4;
  /** Write a normal at each corner (all pointing up) instead of excluding normals. */
  normals?: boolean;
  /** Write this many progressive positions as a (header-only) progressive continuation block. */
  progressive?: number;
  /** Resolution updates after the base mesh, written in full; split across blocks of `updatesPerBlock`. */
  updates?: WriteUpdate[];
  updatesPerBlock?: number;
  /** The position difference step (Position Inverse Quant); update positions must be whole steps from their split position. */
  positionInverseQuant?: number;
}

export interface WriteGroup {
  name: string;
  matrix: Matrix4;
}

export interface WriteOptions {
  meshes: WriteMesh[];
  groups?: WriteGroup[];
  /** Metres per unit (sets the defined-units profile bit). */
  units?: number;
  /** Sets the no-compression profile bit and writes compressed values plain. */
  uncompressed?: boolean;
}

const IDENTITY: Matrix4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

const pad4 = (n: number) => (n + 3) & ~3;

export function block(type: number, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + pad4(data.length));
  const view = new DataView(out.buffer);
  view.setUint32(0, type, true);
  view.setUint32(4, data.length, true);
  view.setUint32(8, 0, true);
  out.set(data, 12);
  return out;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** A modifier chain (type 0 node, 1 model resource) holding the given declaration blocks. */
function chain(name: string, type: number, blocks: Uint8Array[]): Uint8Array {
  const w = new BitWriter();
  w.string(name);
  w.u32(type);
  w.u32(0); // no bounding sphere or box
  const head = w.finish();
  const count = new Uint8Array(4);
  new DataView(count.buffer).setUint32(0, blocks.length, true);
  const padded = new Uint8Array(pad4(head.length));
  padded.set(head);
  return block(U3D_BLOCK.modifierChain, concat([padded, count, ...blocks]));
}

function parents(w: BitWriter, parent: string | undefined, matrix: Matrix4 | undefined) {
  w.u32(1);
  w.string(parent ?? '');
  for (const v of matrix ?? IDENTITY) w.f32(v);
}

export function writeU3d(opts: WriteOptions): Uint8Array {
  const declarations: Uint8Array[] = [];
  const continuations: Uint8Array[] = [];
  for (const g of opts.groups ?? []) {
    const w = new BitWriter();
    w.string(g.name);
    parents(w, undefined, g.matrix);
    declarations.push(block(U3D_BLOCK.groupNode, w.finish()));
  }
  for (const mesh of opts.meshes) {
    const resource = mesh.resource ?? `${mesh.name}-mesh`;
    const shaderName = `${mesh.name}-shader`;
    const materialName = `${mesh.name}-material`;

    const node = new BitWriter();
    node.string(mesh.name);
    parents(node, mesh.parent, mesh.matrix);
    node.string(resource);
    node.u32(3); // front and back visible
    const shading = new BitWriter();
    shading.string(mesh.name);
    shading.u32(1); // chain index
    shading.u32(1); // mesh shading
    shading.u32(1); // one shader list
    shading.u32(1); // with one shader
    shading.string(shaderName);
    declarations.push(chain(mesh.name, 0, [block(U3D_BLOCK.modelNode, node.finish()), block(U3D_BLOCK.shadingModifier, shading.finish())]));

    const shader = new BitWriter();
    shader.string(shaderName);
    shader.u32(1); // lighting enabled
    shader.f32(0);
    shader.u32(0x617);
    shader.u32(0x606);
    shader.u32(1);
    shader.u32(0); // no texture channels
    shader.u32(0);
    shader.string(materialName);
    declarations.push(block(U3D_BLOCK.litTextureShader, shader.finish()));

    const [r, g, b, a] = mesh.color ?? [0.5, 0.5, 0.5, 1];
    const material = new BitWriter();
    material.string(materialName);
    material.u32(0x3f);
    for (const v of [r * 0.2, g * 0.2, b * 0.2, r, g, b, 0, 0, 0, 0, 0, 0, 0, a]) material.f32(v);
    declarations.push(block(U3D_BLOCK.material, material.finish()));

    if (!mesh.positions || !mesh.triangles) continue;
    const positionCount = mesh.positions.length / 3;
    const faceCount = mesh.triangles.length / 3;
    const normalCount = mesh.normals ? 1 : 0;
    const attributes = mesh.normals ? 0 : EXCLUDE_NORMALS;
    const updates = mesh.updates ?? [];
    const progressive = (mesh.progressive ?? 0) + updates.length;
    const finalFaceCount = faceCount + updates.reduce((n, u) => n + u.newFaces.length, 0);

    const decl = new BitWriter();
    decl.string(resource);
    decl.u32(0);
    decl.u32(attributes);
    for (const v of [finalFaceCount, positionCount + progressive, normalCount, 0, 0, 0]) decl.u32(v);
    decl.u32(1); // one shading description
    decl.u32(0); // no vertex colours
    decl.u32(0); // no texture layers
    decl.u32(0); // original shading ID
    decl.u32(positionCount); // minimum resolution: the base mesh
    decl.u32(positionCount + progressive); // final maximum resolution
    for (let i = 0; i < 3; i++) decl.u32(1000);
    decl.f32(mesh.positionInverseQuant ?? 1);
    for (let i = 0; i < 4; i++) decl.f32(1);
    decl.f32(0.9);
    decl.f32(0.5);
    decl.f32(0.985);
    decl.u32(0); // no bones
    declarations.push(chain(resource, 1, [block(U3D_BLOCK.clodDeclaration, decl.finish())]));

    const base = new BitWriter();
    base.string(resource);
    base.u32(0);
    for (const v of [faceCount, positionCount, normalCount, 0, 0, 0]) base.u32(v);
    for (const v of mesh.positions) base.f32(v);
    if (mesh.normals) for (const v of [0, 0, 1]) base.f32(v);
    const compressed = (context: number, value: number) => (opts.uncompressed ? base.u32(value) : base.compressedU32(context, value));
    for (let f = 0; f < faceCount; f++) {
      compressed(U3D_CONTEXT.shading, 0);
      for (let c = 0; c < 3; c++) {
        compressed(rangeContext(positionCount), mesh.triangles[f * 3 + c]!);
        if (mesh.normals) compressed(rangeContext(normalCount), 0);
      }
    }
    // A mesh made entirely of updates has no base mesh block, as the reference encoder writes it.
    if (positionCount > 0) continuations.push(block(U3D_BLOCK.clodBaseMesh, base.finish()));

    if (mesh.progressive) {
      const p = new BitWriter();
      p.string(resource);
      p.u32(0);
      p.u32(positionCount);
      p.u32(positionCount + mesh.progressive);
      continuations.push(block(U3D_BLOCK.clodProgressive, p.finish()));
    }
    if (updates.length) {
      const state = { positions: [...mesh.positions], faces: [] as number[][] };
      for (let f = 0; f < faceCount; f++) state.faces.push(mesh.triangles.slice(f * 3, f * 3 + 3));
      const per = mesh.updatesPerBlock ?? updates.length;
      for (let at = 0; at < updates.length; at += per) {
        const p = new BitWriter();
        p.string(resource);
        p.u32(0);
        const start = state.positions.length / 3;
        p.u32(start);
        p.u32(start + Math.min(per, updates.length - at));
        const out = opts.uncompressed ? plainWriter(p) : p;
        for (const u of updates.slice(at, at + per)) writeUpdate(out, state, u, mesh.positionInverseQuant ?? 1, !!mesh.normals);
        continuations.push(block(U3D_BLOCK.clodProgressive, p.finish()));
      }
    }
  }

  const profile = (opts.uncompressed ? 4 : 0) | (opts.units !== undefined ? 8 : 0);
  const headerSize = 12 + (opts.units !== undefined ? 32 : 24);
  const declarationSize = headerSize + declarations.reduce((n, d) => n + d.length, 0);
  const fileSize = declarationSize + continuations.reduce((n, d) => n + d.length, 0);
  const head = new BitWriter();
  head.i16(0);
  head.i16(0);
  head.u32(profile);
  head.u32(declarationSize);
  head.u64(fileSize);
  head.u32(106); // UTF-8
  if (opts.units !== undefined) head.f64(opts.units);
  return concat([block(U3D_BLOCK.header, head.finish()), ...declarations, ...continuations]);
}

/** Indices of the faces using position p, largest first (the order the format lists them in). */
const facesUsing = (faces: number[][], p: number) => faces.map((f, i) => (f.includes(p) ? i : -1)).filter((i) => i >= 0).reverse();
const descending = (values: Iterable<number>) => [...new Set(values)].sort((a, b) => b - a);

type ValueWriter = Pick<BitWriter, 'compressedU8' | 'compressedU16' | 'compressedU32'>;

/** Under the "no compression" profile bit, compressed values are written as plain ones. */
const plainWriter = (w: BitWriter): ValueWriter => ({
  compressedU8: (_context, v) => w.u8(v),
  compressedU16: (_context, v) => w.u16(v),
  compressedU32: (_context, v) => w.u32(v),
});

/** Writes one resolution update (ECMA-363 9.6.1.3.4), working out what the decoder will predict from the mesh so far. */
function writeUpdate(w: ValueWriter, state: { positions: number[]; faces: number[][] }, u: WriteUpdate, quant: number, normals: boolean) {
  const C = CLOD_CONTEXT;
  const current = state.positions.length / 3;
  // With no positions yet the split index is written plain (context 0, "cZero").
  w.compressedU32(current === 0 ? 0 : rangeContext(current), u.split);
  for (const count of [C.newDiffuseColorsCount, C.newSpecularColorsCount, C.newTexCoordsCount]) w.compressedU16(count, 0);
  const splitFaces = facesUsing(state.faces, u.split);
  const around = descending(splitFaces.flatMap((f) => state.faces[f]!)).filter((p) => p !== u.split);
  w.compressedU32(C.numNewFaces, u.newFaces.length);
  const left = new Set<number>();
  const right = new Set<number>();
  const added: number[][] = [];
  for (const face of u.newFaces) {
    w.compressedU32(C.shadingId, 0);
    w.compressedU8(C.orientation, face.orientation === 'left' ? ORIENTATION.left : ORIENTATION.right);
    const local = around.indexOf(face.third);
    if (face.local) {
      if (local < 0) throw new Error('u3dWriter: a local third position must be around the split position');
      w.compressedU8(C.thirdIndexType, THIRD_INDEX.local);
      w.compressedU32(C.local3rdPosition, local);
    } else {
      w.compressedU8(C.thirdIndexType, THIRD_INDEX.global);
      w.compressedU32(rangeContext(current), face.third);
      if (local < 0) around.push(face.third), around.sort((a, b) => b - a);
    }
    (face.orientation === 'left' ? left : right).add(face.third);
    added.push(face.orientation === 'left' ? [u.split, current, face.third] : [current, u.split, face.third]);
  }
  const moves = new Set<number>();
  const stays = new Set<number>();
  for (const f of splitFaces) {
    const c = state.faces[f]!;
    const at = c.indexOf(u.split);
    const next = c[(at + 1) % 3]!;
    const after = c[(at + 2) % 3]!;
    let prediction: number = right.has(next) ? PREDICT.move : right.has(after) ? PREDICT.stay : left.has(next) ? PREDICT.stay : left.has(after) ? PREDICT.move : PREDICT.none;
    if (prediction === PREDICT.none && c.some((p) => moves.has(p))) prediction = PREDICT.move2;
    if (prediction === PREDICT.none && c.some((p) => stays.has(p))) prediction = PREDICT.stay2;
    const move = u.move.includes(f);
    w.compressedU8(C.stayMove + prediction, move ? MOVE : STAY);
    for (const p of c) if (p !== u.split) (move ? moves : stays).add(p);
  }
  state.faces.push(...added);
  // Positions of the faces that use the new position, before the moved faces change.
  const nearNew = descending(
    state.faces.flatMap((f, i) => (u.move.includes(i) || i >= state.faces.length - added.length ? f : [])),
  );
  // The new position is predicted at the split position (at the origin when there was none).
  const split = current === 0 ? [0, 0, 0] : state.positions.slice(u.split * 3, u.split * 3 + 3);
  let signs = 0;
  const magnitudes = u.position.map((v, k) => {
    const d = (v - split[k]!) / quant;
    if (Math.round(d) !== d) throw new Error('u3dWriter: update positions must be whole steps from the split position');
    if (d < 0) signs |= 1 << k;
    return Math.abs(d);
  });
  w.compressedU8(C.positionDiffSigns, signs);
  magnitudes.forEach((m, k) => w.compressedU32(C.positionDiffMagX + k, m));
  for (const f of u.move) state.faces[f] = state.faces[f]!.map((p) => (p === u.split ? current : p));
  state.positions.push(...u.position);
  if (normals) {
    // One normal (straight up, no difference) at each position near the new one, used by every face there.
    for (const p of nearNew) {
      w.compressedU32(C.numLocalNormals, 1);
      w.compressedU8(C.normalDiffSigns, 0);
      for (let k = 0; k < 3; k++) w.compressedU32(C.normalDiffMagX + k, 0);
      for (let i = 0; i < facesUsing(state.faces, p).length; i++) w.compressedU32(C.normalLocalIndex, 0);
    }
  }
}

/** An axis-aligned box from `min` to `max`: 8 corners, 12 triangles wound outwards. */
export function box(min: [number, number, number], max: [number, number, number]): { positions: number[]; triangles: number[] } {
  const positions: number[] = [];
  for (let i = 0; i < 8; i++) {
    positions.push(i & 1 ? max[0] : min[0], i & 2 ? max[1] : min[1], i & 4 ? max[2] : min[2]);
  }
  // prettier-ignore
  const triangles = [
    0, 2, 1, 1, 2, 3, // bottom (z = min)
    4, 5, 6, 5, 7, 6, // top
    0, 1, 4, 1, 5, 4, // front (y = min)
    2, 6, 3, 3, 6, 7, // back
    0, 4, 2, 2, 4, 6, // left (x = min)
    1, 3, 5, 3, 7, 5, // right
  ];
  return { positions, triangles };
}

/** A flat grid of n x n squares in z = 0 (2 n^2 triangles over (n + 1)^2 positions), for big index ranges. */
export function grid(n: number): { positions: number[]; triangles: number[] } {
  const positions: number[] = [];
  for (let y = 0; y <= n; y++) for (let x = 0; x <= n; x++) positions.push(x, y, 0);
  const triangles: number[] = [];
  const at = (x: number, y: number) => y * (n + 1) + x;
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) triangles.push(at(x, y), at(x + 1, y), at(x, y + 1), at(x + 1, y), at(x + 1, y + 1), at(x, y + 1));
  }
  return { positions, triangles };
}
