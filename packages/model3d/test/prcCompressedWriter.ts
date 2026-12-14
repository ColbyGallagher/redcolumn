/**
 * Encodes a closed or open triangle mesh as a PRC highly compressed tessellation
 * (PRC_TYPE_TESS_3D_Compressed), walking it the way rebuildCompressedMesh reads it back: seed
 * triangles, left before right with a stack, each apex quantised in the frame of the points
 * already approximated. For the reader's tests and fixtures; meshes are expected not to fold
 * back onto themselves (no triangle lies on its neighbour), which the fold rule would read.
 */
import { PrcBitWriter } from '../src/prcBits.ts';
import { apexFrame } from '../src/prcCompressed.ts';
import { writeCompressedIndices, writeCompressedIntegers, writeFloatAsBytes, writeValueArray } from '../src/prcArrays.ts';

type V = [number, number, number];

export interface CompressedMesh {
  /** x, y, z per vertex. */
  coordinates: number[];
  /** Vertex numbers per triangle, wound outwards. */
  triangles: [number, number, number][];
  /** The face of each triangle. */
  faces: number[];
  tolerance: number;
  /** Style index per face (or none). */
  faceStyles?: (number | null)[];
}

/** The walk's output: the arrays of the record, and the vertices as the reader will place them. */
export function encodeCompressed(m: CompressedMesh) {
  const vertex = (i: number): V => [m.coordinates[i * 3]!, m.coordinates[i * 3 + 1]!, m.coordinates[i * 3 + 2]!];
  const n = m.triangles.length;
  const min: V = [Infinity, Infinity, Infinity];
  const max: V = [-Infinity, -Infinity, -Infinity];
  for (const t of m.triangles) for (const v of t) for (let k = 0; k < 3; k++) {
    min[k] = Math.min(min[k]!, vertex(v)[k]!);
    max[k] = Math.max(max[k]!, vertex(v)[k]!);
  }
  const origin = [0, 1, 2].map((k) => Math.fround((min[k]! + max[k]!) / 2)) as V;
  // The triangle across each directed edge.
  const across = new Map<string, number>();
  m.triangles.forEach((t, i) => {
    for (let k = 0; k < 3; k++) across.set(`${t[k]},${t[(k + 1) % 3]}`, i);
  });
  const treated = new Array<boolean>(n).fill(false);
  const decoded = new Map<number, number>(); // mesh vertex -> reader's vertex number
  const approx: V[] = []; // reader's positions
  const meshOf: number[] = []; // reader's vertex -> mesh vertex
  const points: number[] = [];
  const isReference: boolean[] = [];
  const references: number[] = [];
  const edgeStatus: number[] = [];
  const triangleFace: number[] = [];
  const order: number[] = [];
  const q = (v: number) => Math.round(v / m.tolerance);
  const add = (a: V, b: V): V => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
  const sub = (a: V, b: V): V => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const dot = (a: V, b: V) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const scale = (a: V, s: number): V => [a[0] * s, a[1] * s, a[2] * s];
  const newVertex = (mesh: number, p: V) => {
    decoded.set(mesh, approx.length);
    meshOf.push(mesh);
    approx.push(p);
    return approx.length - 1;
  };
  /** A slot for mesh vertex v: a reference if the reader has it, else a point from `place`. */
  const slot = (v: number, place: () => V) => {
    const known = decoded.get(v);
    isReference.push(known !== undefined);
    if (known !== undefined) {
      references.push(known);
      return known;
    }
    return newVertex(v, place());
  };
  type Edge = [number, number, number]; // reader's vertices: p, q, third
  const stack: Edge[] = [];
  let next: Edge | null = null;
  const meshEdgeTriangle = (e: Edge) => across.get(`${meshOf[e[0]]},${meshOf[e[1]]}`);
  // The reader winds each triangle [p q r] as entered across [p q]; the mesh triangle it enters
  // contains [p q] in that direction, so its apex is the vertex after q.
  while (order.length < n) {
    let t: number;
    let rv: [number, number, number];
    if (next) {
      const e: Edge = next;
      next = null;
      t = meshEdgeTriangle(e)!;
      const tri = m.triangles[t]!;
      const k = tri.indexOf(meshOf[e[0]]!);
      const apexMesh = tri[(k + 2) % 3]!;
      const r = slot(apexMesh, () => {
        const lo = approx[Math.min(e[0], e[1])]!;
        const hi = approx[Math.max(e[0], e[1])]!;
        const f = apexFrame(lo, hi, approx[e[2]]!);
        const rel = sub(vertex(apexMesh), f.o);
        const d: V = [q(dot(rel, f.x)), -q(dot(rel, f.y)), -q(dot(rel, f.z))];
        points.push(...d);
        const dd = scale(d, m.tolerance);
        return sub(sub(add(f.o, scale(f.x, dd[0])), scale(f.y, dd[1])), scale(f.z, dd[2]));
      });
      rv = [e[0], e[1], r];
    } else {
      t = treated.indexOf(false);
      const tri = m.triangles[t]!;
      const ids: number[] = [];
      for (let k = 0; k < 3; k++) {
        ids.push(
          slot(tri[k]!, () => {
            const target = vertex(tri[k]!);
            const base = k === 0 ? origin : k === 1 ? approx[ids[0]!]! : scale(add(approx[ids[0]!]!, approx[ids[1]!]!), 0.5);
            const d = sub(target, base).map(q) as V;
            points.push(...d);
            return add(base, scale(d, m.tolerance));
          }),
        );
      }
      rv = [ids[0]!, ids[1]!, ids[2]!];
    }
    treated[t] = true;
    order.push(t);
    triangleFace.push(m.faces[t]!);
    const [a, b, c] = rv;
    const left: Edge = [c, b, a];
    const right: Edge = [a, c, b];
    const open = (e: Edge) => {
      const o = meshEdgeTriangle(e);
      return o !== undefined && !treated[o];
    };
    const status = (open(left) ? 2 : 0) | (open(right) ? 1 : 0);
    edgeStatus.push(status);
    if (status === 3) {
      next = left;
      stack.push(right);
    } else if (status === 2) next = left;
    else if (status === 1) next = right;
    while (!next && stack.length) {
      const e = stack.pop()!;
      if (open(e)) next = e;
    }
  }
  return { origin, points, edgeStatus: [...edgeStatus, ...new Array<number>(2 * n).fill(0)], triangleFace, isReference, references, approx, order };
}

/** Writes the record (after its type), normals to be recalculated, no colours or textures. */
export function writeCompressedTess(w: PrcBitWriter, m: CompressedMesh) {
  const e = encodeCompressed(m);
  w.bit(0).bit(1).double(m.tolerance);
  for (const v of e.origin) writeFloatAsBytes(w, v);
  writeCompressedIntegers(w, e.points);
  writeValueArray(w, e.edgeStatus, 2);
  writeCompressedIndices(w, e.triangleFace);
  w.uint(e.isReference.length);
  for (const b of e.isReference) w.bit(b);
  writeCompressedIndices(w, e.references, { compressed: e.references.length > 3 });
  w.bit(1); // normals recalculated
  for (let i = 0; i < m.triangles.length; i++) w.bit(0);
  w.double(30).char(0);
  w.bit(0); // no point colours
  w.bit(0); // one line attribute per face
  const faceCount = Math.max(...m.faces) + 1;
  // One style (+1) per face, in the order the walk first meets the faces.
  const seen = new Set<number>();
  const attributes: number[] = [];
  for (const f of e.triangleFace) {
    if (seen.has(f)) continue;
    seen.add(f);
    const s = m.faceStyles?.[f];
    attributes.push(s === null || s === undefined ? 0 : s + 1);
  }
  void faceCount;
  writeValueArray(w, attributes, 16, { short: true });
  w.bit(1); // no texture
  w.bit(0); // no behaviours
  return e;
}
