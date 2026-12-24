/**
 * U3D progressive mesh updates (ECMA-363 clause 9.6.1.3, the CLOD Progressive Mesh Continuation
 * block): each resolution update splits one position in two, adds faces between the split
 * position, the new one and a third, and moves some of the faces that used the split position to
 * the new one. Positions are coded as differences from the split position.
 *
 * Only geometry is rebuilt (positions and faces with their shading); colours, texture
 * coordinates and normals are read past, since the viewer colours faces by their shader. Which
 * value comes next, and which compression context it uses, depends on the mesh as rebuilt so
 * far (the faces around the split position, the stay-or-move predictions, the positions around
 * the new one), so the decoder keeps the same face sets the reference decoder does.
 *
 * Follows the decoder in the U3D reference software (Intel, Apache License 2.0; RTL/Component/
 * Importing/CIFXAuthorCLODDecoder_P.cpp), ported to TypeScript.
 */
import { rangeContext, type BitReader } from './u3dBits.ts';

/** Compression contexts of the progressive data, as the reference software numbers them. */
export const CLOD_CONTEXT = {
  numNewFaces: 1,
  orientation: 2,
  thirdIndexType: 3,
  local3rdPosition: 4,
  /** Plus the stay-or-move prediction (0..4). */
  stayMove: 15,
  positionDiffSigns: 20,
  positionDiffMagX: 21,
  positionDiffMagY: 22,
  positionDiffMagZ: 23,
  texCoordSplitType: 29,
  texCoordDiffMagU: 33,
  texCoordDupType: 39,
  numLocalNormals: 40,
  normalDiffSigns: 41,
  normalDiffMagX: 42,
  normalLocalIndex: 45,
  vertColorSplitType: 55,
  vertColorDupType: 56,
  vertexColorDiffMagR: 60,
  shadingId: 65,
  newDiffuseColorsCount: 99,
  diffuseColorSign: 100,
  newSpecularColorsCount: 101,
  specularColorSign: 102,
  texCoordSign: 103,
  diffuseKeepChange: 104,
  specularKeepChange: 109,
  texCoordKeepChange: 114,
  vertColorSplitIndexLocal: 119,
  vertColorSplitIndexGlobal: 120,
  texCoordSplitIndexLocal: 121,
  texCoordSplitIndexGlobal: 122,
  newTexCoordsCount: 123,
} as const;

export const ORIENTATION = { left: 1, right: 2 } as const;
export const THIRD_INDEX = { local: 1, global: 2 } as const;
export const PREDICT = { none: 0, move: 1, stay: 2, move2: 3, stay2: 4 } as const;
export const STAY = 0;
export const MOVE = 1;
/** Keep-or-change and the kinds of change index for colour and texture corners of moved faces. */
export const UPDATE = { change: 1, keep: 2, new: 1, local: 2, global: 3 } as const;
/** Duplicate flags for the corners of a new face's colours or texture coordinates. */
export const DUPLICATE = { split: 1, update: 2, third: 4 } as const;

export interface ShadingDescription {
  /** Bit 0: diffuse colours at the corners; bit 1: specular colours. */
  attributes: number;
  textureLayers: number;
}

/** A mesh being refined: x, y, z per position; shading ID then three position indices per face. */
/** The most numbers a mesh's positions (three per position) or faces (four per face) may hold. */
export const MAX_U3D_VALUES = 1 << 25;

export interface ClodMesh {
  positions: number[];
  faces: number[];
}

export interface ClodDeclaration {
  excludeNormals: boolean;
  shading: ShadingDescription[];
  positionInverseQuant: number;
}

/** A set of non-negative integers kept in descending order, as the format's local lists are. */
export class DescendingSet {
  readonly items: number[] = [];
  private find(v: number): number {
    let lo = 0;
    let hi = this.items.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.items[mid]! > v) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
  has(v: number): boolean {
    return this.items[this.find(v)] === v;
  }
  add(v: number): void {
    const at = this.find(v);
    if (this.items[at] !== v) this.items.splice(at, 0, v);
  }
  remove(v: number): void {
    const at = this.find(v);
    if (this.items[at] === v) this.items.splice(at, 1);
  }
  get size(): number {
    return this.items.length;
  }
  get(i: number): number {
    const v = this.items[i];
    if (v === undefined) throw new Error('U3D local index is out of range');
    return v;
  }
}

/** Faces using each position. */
class Adjacency {
  private sets: DescendingSet[] = [];
  faces(position: number): DescendingSet {
    return (this.sets[position] ??= new DescendingSet());
  }
  add(position: number, face: number) {
    this.faces(position).add(face);
  }
  remove(position: number, face: number) {
    this.faces(position).remove(face);
  }
}

const corner = (mesh: ClodMesh, face: number, k: number) => mesh.faces[face * 4 + 1 + k]!;

/** The positions the given faces use. */
function positionsOf(mesh: ClodMesh, faces: DescendingSet): DescendingSet {
  const out = new DescendingSet();
  for (const f of faces.items) for (let k = 0; k < 3; k++) out.add(corner(mesh, f, k));
  return out;
}

/** The colour or texture index of one corner of a new face: a duplicate, or a local or global index. */
function readCornerIndex(r: BitReader, flags: number, duplicate: number, type: number, local: number, global: number) {
  if (flags & duplicate) return;
  if (r.compressedU8(type) === UPDATE.local) r.compressedU32(local);
  else r.compressedU32(global);
}

/**
 * Applies the resolution updates of one continuation block (positions `start` to `end` - 1) to
 * `mesh`, which holds the mesh at resolution `start`.
 */
export function readResolutionUpdates(r: BitReader, mesh: ClodMesh, decl: ClodDeclaration, start: number, end: number): void {
  if (mesh.positions.length / 3 !== start) throw new Error('U3D progressive update does not follow on from the mesh');
  const adjacency = new Adjacency();
  for (let f = 0; f < mesh.faces.length / 4; f++) for (let k = 0; k < 3; k++) adjacency.add(corner(mesh, f, k), f);
  const shading = (face: number) => decl.shading[mesh.faces[face * 4]!] ?? { attributes: 0, textureLayers: 0 };
  const C = CLOD_CONTEXT;

  for (let current = start; current < end; current++) {
    // The split position: a static range of the current position count ("cZero", read plain, when there is none).
    const split = current === 0 ? r.compressedU32(0) : r.compressedU32(rangeContext(current));
    // With no positions yet there is nothing to split: the writers put 0 there. Past that, below the count so far.
    if (split >= Math.max(current, 1)) throw new Error('U3D split position is out of range');
    const splitFaces = adjacency.faces(split);
    const around = positionsOf(mesh, splitFaces);
    around.remove(split);

    // New diffuse colours, specular colours and texture coordinates: a count, then sign and magnitudes each.
    for (const [count, sign, magnitude] of [
      [C.newDiffuseColorsCount, C.diffuseColorSign, C.vertexColorDiffMagR],
      [C.newSpecularColorsCount, C.specularColorSign, C.vertexColorDiffMagR],
      [C.newTexCoordsCount, C.texCoordSign, C.texCoordDiffMagU],
    ] as const) {
      const n = r.compressedU16(count);
      for (let i = 0; i < n; i++) {
        r.compressedU8(sign);
        for (let k = 0; k < 4; k++) r.compressedU32(magnitude + k);
      }
    }

    // New faces: shading, orientation and third position.
    const newFaceCount = r.compressedU32(C.numNewFaces);
    const firstNewFace = mesh.faces.length / 4;
    const left = new DescendingSet();
    const right = new DescendingSet();
    if (mesh.faces.length + 4 * newFaceCount > MAX_U3D_VALUES || mesh.positions.length + 3 > MAX_U3D_VALUES) throw new Error('U3D mesh is too large');
    for (let j = 0; j < newFaceCount; j++) {
      const shadingId = r.compressedU32(C.shadingId);
      const orientation = r.compressedU8(C.orientation);
      const thirdType = r.compressedU8(C.thirdIndexType);
      let third: number;
      if (thirdType === THIRD_INDEX.local) third = around.get(r.compressedU32(C.local3rdPosition));
      else {
        third = r.compressedU32(rangeContext(current));
        if (third >= current) throw new Error('U3D third position is out of range');
        around.add(third);
      }
      if (orientation === ORIENTATION.left) {
        left.add(third);
        mesh.faces.push(shadingId, split, current, third);
      } else {
        right.add(third);
        mesh.faces.push(shadingId, current, split, third);
      }
    }

    // Each face around the split position stays or moves to the new position; the context depends
    // on a prediction from the new faces' third positions, then from faces already decided.
    const moved: number[] = [];
    const movePositions = new DescendingSet();
    const stayPositions = new DescendingSet();
    for (const face of [...splitFaces.items]) {
      const c = [corner(mesh, face, 0), corner(mesh, face, 1), corner(mesh, face, 2)];
      const at = c.indexOf(split);
      // The corner after the split position, and the one after that, in winding order.
      const next = c[(at + 1) % 3]!;
      const after = c[(at + 2) % 3]!;
      let prediction: number = PREDICT.none;
      if (right.has(next)) prediction = PREDICT.move;
      else if (right.has(after)) prediction = PREDICT.stay;
      else if (left.has(next)) prediction = PREDICT.stay;
      else if (left.has(after)) prediction = PREDICT.move;
      if (prediction === PREDICT.none && c.some((p) => movePositions.has(p))) prediction = PREDICT.move2;
      if (prediction === PREDICT.none && c.some((p) => stayPositions.has(p))) prediction = PREDICT.stay2;
      const target = r.compressedU8(C.stayMove + prediction) === MOVE ? movePositions : stayPositions;
      if (target === movePositions) moved.push(face);
      for (const p of c) target.add(p);
      target.remove(split);
    }

    // Moved faces: whether each colour and texture corner changes too.
    for (const face of moved) {
      const s = shading(face);
      const updates = [s.attributes & 1 ? C.diffuseKeepChange : -1, s.attributes & 2 ? C.specularKeepChange : -1];
      for (let layer = 0; layer < s.textureLayers; layer++) updates.push(C.texCoordKeepChange);
      for (const keepChange of updates) {
        if (keepChange < 0 || r.compressedU8(keepChange) !== UPDATE.change) continue;
        // Change type, then the index in the context for that type (new, local or global).
        const type = r.compressedU8(keepChange + 1);
        if (type !== UPDATE.new && type !== UPDATE.local && type !== UPDATE.global) throw new Error('U3D update kind is not new, local or global');
        r.compressedU32(keepChange + 1 + type);
      }
    }

    // New faces: their colour and texture coordinate corners.
    for (let j = 0; j < newFaceCount; j++) {
      const s = shading(firstNewFace + j);
      const colors = (s.attributes & 1 ? 1 : 0) + (s.attributes & 2 ? 1 : 0);
      for (let k = 0; k < colors; k++) {
        const flags = r.compressedU8(C.vertColorDupType);
        for (const d of [DUPLICATE.split, DUPLICATE.update, DUPLICATE.third]) readCornerIndex(r, flags, d, C.vertColorSplitType, C.vertColorSplitIndexLocal, C.vertColorSplitIndexGlobal);
      }
      for (let layer = 0; layer < s.textureLayers; layer++) {
        const flags = r.compressedU8(C.texCoordDupType);
        for (const d of [DUPLICATE.split, DUPLICATE.update, DUPLICATE.third]) readCornerIndex(r, flags, d, C.texCoordSplitType, C.texCoordSplitIndexLocal, C.texCoordSplitIndexGlobal);
      }
    }

    // The faces around the new position, and their positions, as they stand before the moves.
    for (const face of moved) {
      adjacency.remove(split, face);
      adjacency.add(current, face);
    }
    for (let f = firstNewFace; f < mesh.faces.length / 4; f++) for (let k = 0; k < 3; k++) adjacency.add(corner(mesh, f, k), f);
    const aroundNew = positionsOf(mesh, adjacency.faces(current));

    // The new position: the split position plus a quantized difference.
    const signs = r.compressedU8(C.positionDiffSigns);
    const base = current > 0 ? mesh.positions.slice(split * 3, split * 3 + 3) : [0, 0, 0];
    for (let k = 0; k < 3; k++) {
      const magnitude = r.compressedU32(C.positionDiffMagX + k);
      const d = Math.fround(decl.positionInverseQuant * magnitude);
      mesh.positions.push(Math.fround(base[k]! + (signs & (1 << k) ? -d : d)));
    }

    // Normals at each position around the new one: a count, the normals, and one local index per face.
    if (!decl.excludeNormals) {
      for (const p of aroundNew.items) {
        const n = r.compressedU32(C.numLocalNormals);
        for (let i = 0; i < n; i++) {
          r.compressedU8(C.normalDiffSigns);
          for (let k = 0; k < 3; k++) r.compressedU32(C.normalDiffMagX + k);
        }
        for (let i = 0; i < adjacency.faces(p).size; i++) r.compressedU32(C.normalLocalIndex);
      }
    }

    // The moved faces now use the new position.
    for (const face of moved) {
      const at = [0, 1, 2].find((k) => corner(mesh, face, k) === split)!;
      mesh.faces[face * 4 + 1 + at] = current;
    }
  }
}
