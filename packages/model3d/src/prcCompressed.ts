/**
 * PRC highly compressed tessellation (ISO 14739-1, PRC_TYPE_TESS_3D_Compressed): the fields as
 * stored (readCompressedTess), and the triangles rebuilt from them (rebuildCompressedMesh).
 *
 * The standard names the arrays but leaves out the traversal that wrote them. The rules here are
 * the ones the arrays fit when every slot, reference and point is used up exactly, as worked out
 * and documented by craft-prc (storytold/craft-libs, MIT OR Apache-2.0), whose reconstruction
 * this ports to TypeScript:
 *
 * - A component starts with a seed triangle of three slots; every later triangle takes one slot,
 *   its apex. A slot flagged in `isReference` takes the next reference (a vertex number); any
 *   other makes a new vertex from the next point triple.
 * - Triangle [A B C], entered across [A B], reads its edge status: bit 2 continues across [C B],
 *   bit 1 across [A C]; with both, [C B] is taken and [A C] pushed. With neither, pushed edges are
 *   popped, skipping any already shared by two triangles; an empty stack starts the next
 *   component. When the edge to continue across is already shared by two triangles and the other
 *   is open, the walk continues across the open one.
 * - A triangle folded back onto its parent (its apex in the parent's plane, on the parent's side)
 *   swaps its two continuations. A component that does not fit is walked again with the fold
 *   inverted at its second triangle.
 * - Seed: V0 = origin + d, V1 = V0 + d, V2 = mid(V0, V1) + d. Apex across [P Q], whose other vertex
 *   in the triangle it is entered from is W: O = (P + Q) / 2, X = unit(L - H) (L, H the lower- and
 *   higher-numbered of P and Q), Z = unit((W - O) x X), Y = unit(Z x X), and the apex is
 *   O + dx X - dy Y - dz Z, d being the stored triple times the tolerance.
 * - The encoder places each apex on the points it has already approximated, so the decoder has to
 *   repeat its floating point exactly: lengths are the standard's PrcPt::Length (the squared
 *   length rounded to 32 bits, then Newton's method), not an exact square root. With an exact
 *   square root the last-bit differences compound and real files come apart.
 */
import type { PrcBitReader } from './prcBits.ts';
import { readBools, readCompressedIndices, readCompressedIntegers, readFloatAsBytes, readValueArray } from './prcArrays.ts';

export interface CompressedTess {
  hasFaces: boolean;
  tolerance: number;
  /** The centre of the mesh's box (the seed is placed from it). */
  origin: [number, number, number];
  /** Quantised coordinates, three per stored point. */
  points: number[];
  /** Per triangle in walk order (then two unused entries each): 2 continue left, 1 continue right. */
  edgeStatus: number[];
  /** The face each triangle belongs to. */
  triangleFace: number[];
  /** Per slot (three per seed triangle, one per other triangle): whether it is a reference. */
  isReference: boolean[];
  references: number[];
  /** Style index + 1 (0: none) per face, or per triangle on faces with several. */
  lineAttributes: number[];
  multipleAttributesOnFace: boolean[] | null;
  faceCount: number;
  /** Per face, when normals are stored: whether it is flat. */
  planarFaces: boolean[];
}

export function readCompressedTess(r: PrcBitReader, authoring: number): CompressedTess {
  r.bit(); // calculated
  const hasFaces = r.bit();
  const tolerance = r.double();
  const origin: [number, number, number] = authoring >= 7031 ? [readFloatAsBytes(r), readFloatAsBytes(r), readFloatAsBytes(r)] : [0, 0, 0];
  const points = readCompressedIntegers(r);
  const edgeStatus = readValueArray(r, 2);
  const triangleFace = readCompressedIndices(r);
  const isReference = readBools(r, r.uint());
  const referenced = isReference.filter(Boolean).length;
  const references = readCompressedIndices(r, { compressed: referenced > 3 });
  if (references.length !== referenced) throw new Error('PRC compressed tessellation: reference count mismatch');
  let faceCount = 0;
  for (const f of triangleFace) if (f + 1 > faceCount) faceCount = f + 1;
  let planarFaces: boolean[] = [];
  if (r.bit()) {
    // Normals are to be recalculated: per triangle whether reversed, the crease angle, flags.
    readBools(r, triangleFace.length);
    r.double();
    r.char();
  } else {
    // Stored normals: bit field and angles (not used: the viewer shades from the triangles).
    const angleBits = r.char();
    readBools(r, r.uint());
    readValueArray(r, angleBits, { short: true });
    planarFaces = readBools(r, faceCount);
  }
  const facesOrOne = hasFaces ? faceCount : 1;
  if (r.bit()) {
    // Point colours.
    readBools(r, facesOrOne);
    readValueArray(r, 8);
  }
  const multipleAttributesOnFace = r.bit() ? readBools(r, facesOrOne) : null;
  const lineAttributes = readValueArray(r, 16, { short: true, signed: true });
  if (!r.bit()) {
    // Texture data: bit field, references, then UV parameters.
    const words = r.uint();
    for (let i = 0; i < words * 4; i++) r.char();
    r.uint();
    const refs = r.uint();
    for (let i = 0; i < refs; i++) r.bits(r.bits(5));
    r.double();
    const n = r.uint();
    for (let i = 0; i < n; i++) readFloatAsBytes(r);
    if (!r.bit()) readBools(r, faceCount);
  }
  if (r.bit()) readValueArray(r, 8); // behaviours
  return { hasFaces, tolerance, origin, points, edgeStatus, triangleFace, isReference, references, lineAttributes, multipleAttributesOnFace, faceCount, planarFaces };
}

/** The style index + 1 of each triangle (in walk order), from the faces' line attributes. */
export function triangleStyles(a: CompressedTess): number[] {
  const out: number[] = [];
  const perFace = new Map<number, number>();
  let k = 0;
  a.triangleFace.forEach((face, t) => {
    const f = a.hasFaces ? face : 0;
    if (a.multipleAttributesOnFace?.[f]) out[t] = a.lineAttributes[k++] ?? 0;
    else {
      // One per face, given when the walk first meets the face.
      if (!perFace.has(f)) perFace.set(f, a.lineAttributes[k++] ?? 0);
      out[t] = perFace.get(f)!;
    }
  });
  return out;
}

// ---- Rebuilding the mesh ------------------------------------------------------------------------

type V = [number, number, number];

const FLT_EPSILON = 1.1920928955078125e-7;
const f32 = new DataView(new ArrayBuffer(4));

/** PrcPt::Length of the standard: the squared length as a 32-bit float, then Newton steps until they settle. */
export function prcLength(a: V): number | null {
  const squared = Math.fround(a[0] * a[0] + a[1] * a[1] + a[2] * a[2]);
  f32.setFloat32(0, squared);
  const bits = f32.getUint32(0);
  const exponent = (bits >>> 23) & 0xff;
  let x = squared;
  if (exponent > 127) {
    // The first guess: the same float with its exponent halved.
    f32.setUint32(0, ((bits & ~(0xff << 23)) | ((((exponent - 127) >>> 1) + 127) << 23)) >>> 0);
    x = f32.getFloat32(0);
  }
  for (let i = 0; i < 100; i++) {
    const next = 0.5 * (x + squared / x);
    if (next === x) return next;
    x = next;
  }
  return null;
}

function unitize(a: V): V | null {
  const l = prcLength(a);
  if (l === null || !(l >= FLT_EPSILON)) return null;
  return [a[0] / l, a[1] / l, a[2] / l];
}

const add = (a: V, b: V): V => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub = (a: V, b: V): V => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const scale = (a: V, s: number): V => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a: V, b: V) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V, b: V): V => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

/** The frame an apex across [lo hi] (lo the lower-numbered vertex) is placed in, opposite w. */
export function apexFrame(lo: V, hi: V, w: V): { o: V; x: V; y: V; z: V } {
  const o = scale(add(lo, hi), 0.5);
  const raw = sub(lo, hi);
  const x = unitize(raw) ?? raw;
  const residue = cross(sub(w, o), x);
  let z = unitize(residue);
  let y = z ? unitize(cross(z, x)) : null;
  if (!z || !y) {
    // MakeOrthoRep: Z from X and the y axis (or the x axis), turned to agree with the residue.
    const xx = unitize(x);
    z = xx ? (unitize(cross(xx, [0, 1, 0])) ?? unitize(cross(xx, [1, 0, 0]))) : null;
    y = z ? unitize(cross(z, x)) : null;
    if (!z || !y) {
      z = [0, 0, 0];
      y = [0, 0, 0];
    } else if (dot(residue, z) < 0) {
      y = scale(y, -1);
      z = scale(z, -1);
    }
  }
  return { o, x, y, z };
}

/** The apex across [lo hi] opposite w, d already scaled by the tolerance: O + dx X - dy Y - dz Z. */
export function apex(lo: V, hi: V, w: V, d: V): V {
  const { o, x, y, z } = apexFrame(lo, hi, w);
  return sub(sub(add(o, scale(x, d[0])), scale(y, d[1])), scale(z, d[2]));
}

export interface RebuiltMesh {
  /** x, y, z per vertex. */
  positions: Float64Array;
  /** Three vertex numbers per triangle, in walk order (the order of triangleFace). */
  triangles: Uint32Array;
}

/** An edge to continue across: its two vertices, then the third vertex of the triangle it leaves. */
type Edge = [number, number, number];

class Walk {
  pos: V[] = [];
  tris: number[] = [];
  edges = new Map<number, number>();
  log: number[] = [];
  stack: Edge[] = [];
  next: Edge | null = null;
  slot = 0;
  ri = 0;
  pi = 0;
  private readonly a: CompressedTess;
  constructor(a: CompressedTess) {
    this.a = a;
  }
  private key(x: number, y: number) {
    return x < y ? x * 2 ** 26 + y : y * 2 ** 26 + x;
  }
  mark(tri: number) {
    return { tri, pos: this.pos.length, log: this.log.length, slot: this.slot, ri: this.ri, pi: this.pi };
  }
  rewind(m: ReturnType<Walk['mark']>) {
    for (const k of this.log.splice(m.log)) this.edges.set(k, Math.max(0, (this.edges.get(k) ?? 0) - 1));
    this.pos.length = m.pos;
    this.tris.length = m.tri * 3;
    this.stack = [];
    this.next = null;
    this.slot = m.slot;
    this.ri = m.ri;
    this.pi = m.pi;
  }
  private take(): number | null {
    if (this.slot >= this.a.isReference.length) throw new Error('slots run out');
    if (!this.a.isReference[this.slot++]) return null;
    const v = this.a.references[this.ri++];
    if (v === undefined) throw new Error('references run out');
    if (v >= this.pos.length) throw new Error('a triangle refers to a vertex not yet decoded');
    return v;
  }
  private point(): V {
    const p = this.a.points;
    if (this.pi + 3 > p.length) throw new Error('points run out');
    const t = this.a.tolerance;
    const d: V = [p[this.pi]! * t, p[this.pi + 1]! * t, p[this.pi + 2]! * t];
    this.pi += 3;
    return d;
  }
  private push(p: V): number {
    this.pos.push(p);
    return this.pos.length - 1;
  }
  private triangle(): { t: [number, number, number]; fold: boolean } {
    if (this.next) {
      const [p, q, w] = this.next;
      this.next = null;
      const r = this.take();
      if (r !== null) return { t: [p, q, r], fold: false };
      const pts = this.a.points;
      // An apex in the parent's plane on the parent's side folds back onto it.
      const fold = this.pi + 3 <= pts.length && pts[this.pi + 2] === 0 && pts[this.pi + 1]! > 0;
      const lo = this.pos[Math.min(p, q)]!;
      const hi = this.pos[Math.max(p, q)]!;
      return { t: [p, q, this.push(apex(lo, hi, this.pos[w]!, this.point()))], fold };
    }
    const v: number[] = [];
    for (let k = 0; k < 3; k++) {
      let id = this.take();
      if (id === null) {
        const d = this.point();
        const p = k === 0 ? add(this.a.origin, d) : k === 1 ? add(this.pos[v[0]!]!, d) : add(scale(add(this.pos[v[0]!]!, this.pos[v[1]!]!), 0.5), d);
        id = this.push(p);
      }
      v.push(id);
    }
    return { t: [v[0]!, v[1]!, v[2]!], fold: false };
  }
  private closed(e: Edge) {
    return (this.edges.get(this.key(e[0], e[1])) ?? 0) >= 2;
  }
  step(status: number, flip: boolean) {
    const { t, fold } = this.triangle();
    const [ta, tb, tc] = t;
    for (const [x, y] of [
      [ta, tb],
      [tb, tc],
      [tc, ta],
    ] as const) {
      const k = this.key(x, y);
      const n = (this.edges.get(k) ?? 0) + 1;
      this.edges.set(k, n);
      this.log.push(k);
      if (n > 2) throw new Error('an edge is shared by more than two triangles');
    }
    this.tris.push(ta, tb, tc);
    let left: Edge = [tc, tb, ta];
    let right: Edge = [ta, tc, tb];
    if (fold !== flip) [left, right] = [right, left];
    const [taken, other] = status & 2 ? [left, right] : [right, left];
    if (status & 3 && this.closed(taken) && !this.closed(other)) [left, right] = [right, left];
    if (status & 2 && status & 1) {
      this.next = left;
      this.stack.push(right);
    } else if (status & 2) this.next = left;
    else if (status & 1) this.next = right;
    while (!this.next && this.stack.length) {
      const e = this.stack.pop()!;
      if (!this.closed(e)) this.next = e;
    }
  }
}

/**
 * The triangles of a highly compressed tessellation; throws when the arrays do not fit the
 * traversal. Only the three-statuses-per-triangle form of the edge status is rebuilt.
 */
export function rebuildCompressedMesh(a: CompressedTess): RebuiltMesh {
  const n = a.triangleFace.length;
  if (a.edgeStatus.length !== n * 3) throw new Error('the one-status-per-triangle edge form is not rebuilt');
  const w = new Walk(a);
  let start = w.mark(0);
  let flipAt: number | null = null;
  for (let i = 0; i < n; ) {
    if (!w.next && !(flipAt !== null && i === start.tri)) {
      start = w.mark(i);
      flipAt = null;
    }
    try {
      w.step(a.edgeStatus[i]!, flipAt === i);
      i++;
    } catch (err) {
      // A component that does not fit is walked once more with the fold inverted at its second triangle.
      if (flipAt !== null || i === start.tri) throw err;
      w.rewind(start);
      flipAt = start.tri + 1;
      i = start.tri;
    }
  }
  if (w.slot !== a.isReference.length || w.ri !== a.references.length || w.pi !== a.points.length) {
    throw new Error('the rebuilt triangles do not use up the stored arrays');
  }
  return { positions: Float64Array.from(w.pos.flat()), triangles: Uint32Array.from(w.tris) };
}
