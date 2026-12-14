/**
 * Evaluates PRC curves and surfaces (ISO 14739-1 sections 7.10 and 7.11) and tessellates B-rep
 * faces: each face's loops are traced in its surface's parameter space (from the coedges' UV
 * curves, or by projecting their 3D edges onto the surface), the region between the outer loop
 * and the holes is cut into triangles, and the triangles are split until they follow the
 * surface within a chordal tolerance.
 *
 * Surfaces drawn: plane, cylinder, cone, sphere, torus, NURBS, extrusion, revolution, ruled and
 * offset surfaces. Curves: line, circle, ellipse, parabola, hyperbola, NURBS, polyline,
 * composite, curve on surface and offset curve. Faces on anything else are reported as not drawn.
 */
import type { Curve, Face, Surface, UvParam } from './prcBrep.ts';
import type { Matrix4 } from './mesh.ts';

type V3 = [number, number, number];
type V2 = [number, number];

const apply = (m: Matrix4, p: number[]): V3 => {
  const [x, y, z] = [p[0] ?? 0, p[1] ?? 0, p[2] ?? 0];
  const w = m[3]! * x + m[7]! * y + m[11]! * z + m[15]! || 1;
  return [(m[0]! * x + m[4]! * y + m[8]! * z + m[12]!) / w, (m[1]! * x + m[5]! * y + m[9]! * z + m[13]!) / w, (m[2]! * x + m[6]! * y + m[10]! * z + m[14]!) / w];
};
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const scale = (a: V3, s: number): V3 => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const len = (a: V3) => Math.sqrt(dot(a, a));
const unit = (a: V3): V3 => {
  const l = len(a);
  return l > 0 ? scale(a, 1 / l) : a;
};

export class UnsupportedGeometry extends Error {}

// ---- B-splines ----------------------------------------------------------------------------------

/** The knot span holding t, for degree p over n control points. */
function span(knots: number[], p: number, n: number, t: number): number {
  if (t >= knots[n]!) return n - 1;
  if (t <= knots[p]!) return p;
  let lo = p;
  let hi = n;
  let mid = (lo + hi) >> 1;
  // Knots in order halve the range each time; out of order they could hold it still.
  for (let guard = 0; t < knots[mid]! || t >= knots[mid + 1]!; guard++) {
    if (guard > 64) throw new UnsupportedGeometry('knots out of order');
    if (t < knots[mid]!) hi = mid;
    else lo = mid;
    mid = (lo + hi) >> 1;
  }
  return mid;
}

/** The p + 1 non-zero basis functions at t in span s (The NURBS Book, A2.2). */
function basis(knots: number[], p: number, s: number, t: number): number[] {
  const N = [1];
  const left: number[] = [];
  const right: number[] = [];
  for (let j = 1; j <= p; j++) {
    left[j] = t - knots[s + 1 - j]!;
    right[j] = knots[s + j]! - t;
    let saved = 0;
    for (let r = 0; r < j; r++) {
      const denom = right[r + 1]! + left[j - r]!;
      const temp = denom === 0 ? 0 : N[r]! / denom;
      N[r] = saved + right[r + 1]! * temp;
      saved = left[j - r]! * temp;
    }
    N[j] = saved;
  }
  return N;
}

// ---- What a curve or surface costs to evaluate ---------------------------------------------------

/**
 * Above this many basic evaluations per point a curve or surface is not drawn. Offset and ruled
 * geometry evaluates what it is built on several times, so nesting them multiplies the work; and a
 * NURBS degree is only a number in the file. Real geometry costs a few hundred at most.
 */
export const MAX_EVAL_COST = 5000;
/** Above this many coedges, or traced boundary points, a face is not drawn. */
export const MAX_FACE_COEDGES = 4096;
export const MAX_FACE_POINTS = 20000;

/** Knots enough for degree p over n control points, finite and in order. */
function validKnots(knots: number[], p: number, n: number): boolean {
  if (!Number.isInteger(p) || p < 0 || n < p + 1 || knots.length < n + p + 1) return false;
  for (let i = 0; i < n + p + 1; i++) {
    if (!Number.isFinite(knots[i]!) || (i > 0 && knots[i]! < knots[i - 1]!)) return false;
  }
  return true;
}

const costs = new WeakMap<object, number>();

/** Basic evaluations per point of a curve or surface (Infinity: not drawable as stored). */
export function evalCost(g: Curve | Surface | null | undefined, depth = 0): number {
  if (!g) return 0;
  const known = costs.get(g);
  if (known !== undefined) return known;
  if (depth > 256) return Infinity;
  const c = (x: Curve | Surface | null | undefined) => evalCost(x, depth + 1);
  let cost: number;
  switch (g.kind) {
    case 'nurbs':
      if ('degree' in g) cost = validKnots(g.knots, g.degree, g.points.length) ? (g.degree + 1) ** 2 : Infinity;
      else cost = g.points.length === g.nu * g.nv && validKnots(g.ku, g.du, g.nu) && validKnots(g.kv, g.dv, g.nv) ? (g.du + 1) * (g.dv + 1) + (g.du + 1) ** 2 + (g.dv + 1) ** 2 : Infinity;
      break;
    case 'composite':
      cost = g.parts.length + Math.max(0, ...g.parts.map((p) => c(p.curve)));
      break;
    case 'onSurf':
      cost = 1 + c(g.uv) + c(g.surface);
      break;
    case 'offset':
      // A curve's offset evaluates it three times; a surface's five (the point and its normal).
      cost = 'normal' in g ? 1 + 3 * c(g.base) : 1 + 5 * c(g.base);
      break;
    case 'extrusion':
    case 'revolution':
      cost = 1 + c(g.base);
      break;
    case 'ruled':
      cost = 1 + c(g.first) + c(g.second);
      break;
    default:
      cost = 1;
  }
  costs.set(g, cost);
  return cost;
}

function checkCost(g: Curve | Surface | null | undefined) {
  if (!(evalCost(g) <= MAX_EVAL_COST)) throw new UnsupportedGeometry('geometry too costly to evaluate');
}

// ---- Curves -------------------------------------------------------------------------------------

/** The parameter range of a curve. */
export function curveRange(c: Curve): [number, number] {
  if (c.kind === 'nurbs') return [c.knots[c.degree]!, c.knots[c.points.length]!];
  if (c.kind === 'unsupported') return c.param ? [c.param.min, c.param.max] : [0, 1];
  return [c.param.min, c.param.max];
}

export function evalCurve(c: Curve, t: number): V3 {
  switch (c.kind) {
    case 'nurbs': {
      const p = c.degree;
      const n = c.points.length;
      const s = span(c.knots, p, n, t);
      const N = basis(c.knots, p, s, t);
      let x = 0;
      let y = 0;
      let z = 0;
      let w = 0;
      for (let i = 0; i <= p; i++) {
        const cp = c.points[s - p + i]!;
        const wi = cp[3]! * N[i]!;
        x += cp[0]! * wi;
        y += cp[1]! * wi;
        z += cp[2]! * wi;
        w += wi;
      }
      return w ? [x / w, y / w, z / w] : [x, y, z];
    }
    case 'unsupported':
      throw new UnsupportedGeometry(`curve ${c.type}`);
    default: {
      const s = c.param.a * t + c.param.b;
      return apply(c.m, canonicalCurve(c, s));
    }
  }
}

function canonicalCurve(c: Exclude<Curve, { kind: 'nurbs' } | { kind: 'unsupported' }>, s: number): V3 {
  switch (c.kind) {
    case 'line':
      return [s, 0, 0];
    case 'circle':
    case 'ellipse':
      return [c.r1 * Math.cos(s), c.r2 * Math.sin(s), 0];
    case 'parabola':
      return [(s * s) / (4 * c.r1), s, 0];
    case 'hyperbola':
      return [c.r1 * Math.cosh(s), c.r2 * Math.sinh(s), 0];
    case 'polyline': {
      // One unit of parameter per segment.
      const n = c.points.length;
      if (n === 0) return [0, 0, 0];
      const k = Math.max(0, Math.min(n - 2, Math.floor(s)));
      const f = Math.min(1, Math.max(0, s - k));
      const a = c.points[k]!;
      const b = c.points[Math.min(n - 1, k + 1)]!;
      return [a[0]! + (b[0]! - a[0]!) * f, a[1]! + (b[1]! - a[1]!) * f, a[2]! + (b[2]! - a[2]!) * f];
    }
    case 'composite': {
      // The parts' ranges laid end to end.
      let at = s;
      for (const [i, part] of c.parts.entries()) {
        if (!part.curve) continue;
        const [lo, hi] = curveRange(part.curve);
        const length = hi - lo;
        if (at <= length || i === c.parts.length - 1) return evalCurve(part.curve, part.sense ? lo + Math.min(at, length) : hi - Math.min(at, length));
        at -= length;
      }
      return [0, 0, 0];
    }
    case 'onSurf': {
      if (!c.uv || !c.surface) throw new UnsupportedGeometry('curve on surface without its parts');
      const p = evalCurve(c.uv, s);
      return evalSurface(c.surface, p[0], p[1]);
    }
    case 'offset': {
      if (!c.base) throw new UnsupportedGeometry('offset curve without its base');
      const p = evalCurve(c.base, s);
      const h = 1e-6 * Math.max(1, Math.abs(s));
      const tangent = sub(evalCurve(c.base, s + h), evalCurve(c.base, s - h));
      return add(p, scale(unit(cross(tangent, c.normal as V3)), c.distance));
    }
  }
}

// ---- Surfaces -----------------------------------------------------------------------------------

function implicitUv(uv: UvParam, u: number, v: number): V2 {
  return uv.swap ? [uv.va * v + uv.vb, uv.ua * u + uv.ub] : [uv.ua * u + uv.ub, uv.va * v + uv.vb];
}

/** The domain of a surface's parameters (before reparameterisation). */
export function surfaceDomain(s: Surface): { uMin: number; uMax: number; vMin: number; vMax: number } {
  if (s.kind === 'nurbs') return { uMin: s.ku[s.du]!, uMax: s.ku[s.nu]!, vMin: s.kv[s.dv]!, vMax: s.kv[s.nv]! };
  if (!s.uv) return { uMin: 0, uMax: 1, vMin: 0, vMax: 1 };
  return { uMin: s.uv.uMin, uMax: s.uv.uMax, vMin: s.uv.vMin, vMax: s.uv.vMax };
}

export function evalSurface(s: Surface, u: number, v: number): V3 {
  if (s.kind === 'nurbs') {
    const su = span(s.ku, s.du, s.nu, u);
    const sv = span(s.kv, s.dv, s.nv, v);
    const Nu = basis(s.ku, s.du, su, u);
    const Nv = basis(s.kv, s.dv, sv, v);
    let x = 0;
    let y = 0;
    let z = 0;
    let w = 0;
    for (let i = 0; i <= s.du; i++) {
      for (let j = 0; j <= s.dv; j++) {
        // Control points are stored u by u, each with its row of v.
        const cp = s.points[(su - s.du + i) * s.nv + (sv - s.dv + j)]!;
        const wi = cp[3]! * Nu[i]! * Nv[j]!;
        x += cp[0]! * wi;
        y += cp[1]! * wi;
        z += cp[2]! * wi;
        w += wi;
      }
    }
    return w ? [x / w, y / w, z / w] : [x, y, z];
  }
  if (s.kind === 'unsupported' || !s.uv) throw new UnsupportedGeometry(`surface ${s.kind === 'unsupported' ? s.type : s.kind}`);
  const [iu, iv] = implicitUv(s.uv, u, v);
  let p: V3;
  switch (s.kind) {
    case 'plane':
      p = [iu, iv, 0];
      break;
    case 'cylinder':
      p = [s.r1 * Math.cos(iu), s.r1 * Math.sin(iu), iv];
      break;
    case 'cone': {
      const radius = s.r1 + iv * Math.tan(s.r2);
      p = [radius * Math.cos(iu), radius * Math.sin(iu), iv];
      break;
    }
    case 'sphere':
      p = [s.r1 * Math.cos(iv) * Math.cos(iu), s.r1 * Math.cos(iv) * Math.sin(iu), s.r1 * Math.sin(iv)];
      break;
    case 'torus': {
      const radius = s.r1 + s.r2 * Math.cos(iv);
      p = [radius * Math.cos(iu), radius * Math.sin(iu), s.r2 * Math.sin(iv)];
      break;
    }
    case 'extrusion': {
      if (!s.base) throw new UnsupportedGeometry('extrusion without its curve');
      p = add(evalCurve(s.base, iu), scale(s.sweep as V3, iv));
      break;
    }
    case 'revolution': {
      if (!s.base) throw new UnsupportedGeometry('revolution without its curve');
      const base = evalCurve(s.base, iv);
      const o = s.origin as V3;
      const axis = unit(cross(s.x as V3, s.y as V3));
      const onAxis = add(o, scale(axis, dot(sub(base, o), axis)));
      const ax = sub(base, onAxis);
      const ay = cross(axis, ax);
      p = add(onAxis, add(scale(ax, Math.cos(iu)), scale(ay, Math.sin(iu))));
      break;
    }
    case 'ruled': {
      if (!s.first || !s.second) throw new UnsupportedGeometry('ruled surface without its curves');
      const a = evalCurve(s.first, iv);
      const b = evalCurve(s.second, iv);
      p = add(scale(a, 1 - iu), scale(b, iu));
      break;
    }
    case 'offset': {
      if (!s.base) throw new UnsupportedGeometry('offset surface without its base');
      p = add(evalSurface(s.base, iu, iv), scale(surfaceNormal(s.base, iu, iv), s.distance));
      break;
    }
  }
  return apply(s.m, p);
}

/** The unit normal (Su x Sv) at (u, v), by central differences. */
export function surfaceNormal(s: Surface, u: number, v: number): V3 {
  const d = surfaceDomain(s);
  const hu = 1e-6 * Math.max(1, Math.abs(d.uMax - d.uMin) < 1e6 ? Math.abs(d.uMax - d.uMin) : 1);
  const hv = 1e-6 * Math.max(1, Math.abs(d.vMax - d.vMin) < 1e6 ? Math.abs(d.vMax - d.vMin) : 1);
  const su = sub(evalSurface(s, u + hu, v), evalSurface(s, u - hu, v));
  const sv = sub(evalSurface(s, u, v + hv), evalSurface(s, u, v - hv));
  return unit(cross(su, sv));
}

/** The parameters of the point of s nearest p, starting from a guess (Newton on the squared distance). */
function project(s: Surface, p: V3, guess: V2): V2 {
  let [u, v] = guess;
  for (let i = 0; i < 30; i++) {
    const q = evalSurface(s, u, v);
    const h = 1e-6;
    const su = scale(sub(evalSurface(s, u + h, v), evalSurface(s, u - h, v)), 1 / (2 * h));
    const sv = scale(sub(evalSurface(s, u, v + h), evalSurface(s, u, v - h)), 1 / (2 * h));
    const r = sub(q, p);
    // Gauss-Newton step: solve [su.su su.sv; su.sv sv.sv] d = -[r.su; r.sv].
    const a = dot(su, su);
    const b = dot(su, sv);
    const c = dot(sv, sv);
    const det = a * c - b * b;
    if (!(Math.abs(det) > 1e-30)) break;
    const g1 = -dot(r, su);
    const g2 = -dot(r, sv);
    const du = (c * g1 - b * g2) / det;
    const dv = (a * g2 - b * g1) / det;
    u += du;
    v += dv;
    if (Math.abs(du) + Math.abs(dv) < 1e-12) break;
  }
  return [u, v];
}

// ---- Tracing loops ------------------------------------------------------------------------------

/** Samples of a curve over [t0, t1], finer where a straight chord strays from it by more than tol. */
function sampleCurve(at: (t: number) => V3, t0: number, t1: number, tol: number, depth = 0): number[] {
  const out = [t0];
  const rec = (a: number, b: number, pa: V3, pb: V3, d: number) => {
    const m = (a + b) / 2;
    const pm = at(m);
    const chord = scale(add(pa, pb), 0.5);
    if (d < 12 && (len(sub(pm, chord)) > tol || d < 3)) {
      rec(a, m, pa, pm, d + 1);
      rec(m, b, pm, pb, d + 1);
    } else out.push(b);
  };
  rec(t0, t1, at(t0), at(t1), depth);
  return out;
}

/** The periods of a surface's parameters (in the stored parameters), or 0 for none. */
function periods(s: Surface): V2 {
  if (s.kind === 'nurbs' || s.kind === 'unsupported' || !s.uv) return [0, 0];
  const turn = (k: 'u' | 'v') => {
    const a = k === 'u' ? (s.uv.swap ? s.uv.va : s.uv.ua) : s.uv.swap ? s.uv.ua : s.uv.va;
    return a ? Math.abs((2 * Math.PI) / a) : 0;
  };
  // Which implicit parameters are angles.
  const implicitU = ['cylinder', 'cone', 'sphere', 'torus', 'revolution'].includes(s.kind);
  const implicitV = s.kind === 'torus';
  const pu = implicitU ? turn('u') : 0;
  const pv = implicitV ? turn('v') : 0;
  return s.uv.swap ? [pv, pu] : [pu, pv];
}

interface Polyline {
  uv: V2[];
}

function traceLoop(face: Face, s: Surface, loop: Face['loops'][number], tol: number, guess: V2): Polyline | null {
  const pieces: V2[][] = [];
  for (const ce of loop.coedges) {
    if (ce.uvCurve && ce.uvCurve.kind !== 'unsupported') {
      const c = ce.uvCurve;
      const [t0, t1] = curveRange(c);
      const ts = sampleCurve((t) => {
        const p = evalCurve(c, t);
        return evalSurface(s, p[0], p[1]);
      }, t0, t1, tol);
      pieces.push(ts.map((t) => evalCurve(c, t)).map((p) => [p[0], p[1]] as V2));
      continue;
    }
    const edge = ce.edge;
    if (!edge?.curve || edge.curve.kind === 'unsupported') return null;
    const c = edge.curve;
    const [t0, t1] = edge.interval ? [edge.interval.min, edge.interval.max] : curveRange(c);
    const ts = sampleCurve((t) => evalCurve(c, t), t0, t1, tol);
    let g = pieces.length ? pieces[pieces.length - 1]![pieces[pieces.length - 1]!.length - 1]! : guess;
    const uv: V2[] = [];
    for (const t of ts) {
      g = project(s, evalCurve(c, t), g);
      uv.push(g);
    }
    pieces.push(uv);
  }
  if (!pieces.length) return null;
  // Chain the pieces end to start, turning a piece round when its far end is the nearer one.
  const [pu, pv] = periods(s);
  const near = (a: V2, b: V2) => {
    let du = b[0] - a[0];
    let dv = b[1] - a[1];
    if (pu) du -= Math.round(du / pu) * pu;
    if (pv) dv -= Math.round(dv / pv) * pv;
    return Math.hypot(du, dv);
  };
  const out: V2[] = [...pieces[0]!];
  const rest = pieces.slice(1);
  if (rest.length) {
    // The first piece may itself be turned round: whichever of its ends meets another piece.
    const end = out[out.length - 1]!;
    const start = out[0]!;
    const bestEnd = Math.min(...rest.map((p) => Math.min(near(end, p[0]!), near(end, p[p.length - 1]!))));
    const bestStart = Math.min(...rest.map((p) => Math.min(near(start, p[0]!), near(start, p[p.length - 1]!))));
    if (bestStart < bestEnd) out.reverse();
  }
  while (rest.length) {
    const end = out[out.length - 1]!;
    let best = 0;
    let reversed = false;
    let dist = Infinity;
    rest.forEach((p, i) => {
      const a = near(end, p[0]!);
      const b = near(end, p[p.length - 1]!);
      if (a < dist) [dist, best, reversed] = [a, i, false];
      if (b < dist) [dist, best, reversed] = [b, i, true];
    });
    const piece = rest.splice(best, 1)[0]!;
    if (reversed) piece.reverse();
    // Move the piece by whole periods so it carries on from where the loop is.
    let shiftU = 0;
    let shiftV = 0;
    if (pu) shiftU = Math.round((end[0] - piece[0]![0]) / pu) * pu;
    if (pv) shiftV = Math.round((end[1] - piece[0]![1]) / pv) * pv;
    for (const p of piece.slice(1)) out.push([p[0] + shiftU, p[1] + shiftV]);
  }
  return { uv: out };
}

// ---- Triangulating a polygon with holes (ear clipping) ------------------------------------------

const area2 = (pts: V2[]) => {
  let a = 0;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i]!;
    const q = pts[(i + 1) % pts.length]!;
    a += p[0] * q[1] - q[0] * p[1];
  }
  return a;
};

const orient = (a: V2, b: V2, c: V2) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);

function inTriangle(p: V2, a: V2, b: V2, c: V2) {
  return orient(a, b, p) >= 0 && orient(b, c, p) >= 0 && orient(c, a, p) >= 0;
}

function segmentsCross(a: V2, b: V2, c: V2, d: V2) {
  const d1 = orient(c, d, a);
  const d2 = orient(c, d, b);
  const d3 = orient(a, b, c);
  const d4 = orient(a, b, d);
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
}

/** Joins holes (clockwise) into the outer polygon (counter-clockwise) by bridges, rightmost hole first. */
function bridgeHoles(outer: number[], holes: number[][], pts: V2[]): number[] {
  let poly = [...outer];
  const sorted = [...holes].sort((a, b) => Math.max(...b.map((i) => pts[i]![0])) - Math.max(...a.map((i) => pts[i]![0])));
  for (const hole of sorted) {
    // The hole's rightmost vertex, joined to the nearest polygon vertex the segment to which crosses nothing.
    let hi = 0;
    hole.forEach((v, i) => {
      if (pts[v]![0] > pts[hole[hi]!]![0]) hi = i;
    });
    const hp = pts[hole[hi]!]!;
    const edges: [number, number][] = [];
    for (let i = 0; i < poly.length; i++) edges.push([poly[i]!, poly[(i + 1) % poly.length]!]);
    for (const h of holes) for (let i = 0; i < h.length; i++) edges.push([h[i]!, h[(i + 1) % h.length]!]);
    let best = -1;
    let bestDist = Infinity;
    poly.forEach((v, i) => {
      const p = pts[v]!;
      const d = Math.hypot(p[0] - hp[0], p[1] - hp[1]);
      if (d >= bestDist) return;
      const blocked = edges.some(([a, b]) => a !== v && b !== v && a !== hole[hi] && b !== hole[hi] && segmentsCross(hp, p, pts[a]!, pts[b]!));
      if (!blocked) {
        best = i;
        bestDist = d;
      }
    });
    if (best < 0) continue;
    const ring = [...hole.slice(hi), ...hole.slice(0, hi), hole[hi]!];
    poly = [...poly.slice(0, best + 1), ...ring, ...poly.slice(best)];
  }
  return poly;
}

/** Ear clipping of a simple (bridged) counter-clockwise polygon of point indices. */
function earClip(poly: number[], pts: V2[]): number[] {
  const out: number[] = [];
  const v = [...poly];
  let guard = 0;
  while (v.length > 3 && guard++ < 10 * poly.length * poly.length + 100) {
    let clipped = false;
    for (let i = 0; i < v.length; i++) {
      const a = v[(i + v.length - 1) % v.length]!;
      const b = v[i]!;
      const c = v[(i + 1) % v.length]!;
      const pa = pts[a]!;
      const pb = pts[b]!;
      const pc = pts[c]!;
      if (orient(pa, pb, pc) <= 0) continue;
      let ok = true;
      for (const w of v) {
        if (w === a || w === b || w === c) continue;
        const pw = pts[w]!;
        if ((pw[0] === pa[0] && pw[1] === pa[1]) || (pw[0] === pb[0] && pw[1] === pb[1]) || (pw[0] === pc[0] && pw[1] === pc[1])) continue;
        if (inTriangle(pw, pa, pb, pc)) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
      out.push(a, b, c);
      v.splice(i, 1);
      clipped = true;
      break;
    }
    if (!clipped) {
      // Degenerate leftovers (collinear runs): drop the flattest vertex.
      let flattest = 0;
      let least = Infinity;
      for (let i = 0; i < v.length; i++) {
        const o = Math.abs(orient(pts[v[(i + v.length - 1) % v.length]!]!, pts[v[i]!]!, pts[v[(i + 1) % v.length]!]!));
        if (o < least) [least, flattest] = [o, i];
      }
      v.splice(flattest, 1);
    }
  }
  if (v.length === 3 && orient(pts[v[0]!]!, pts[v[1]!]!, pts[v[2]!]!) > 0) out.push(v[0]!, v[1]!, v[2]!);
  return out;
}

// ---- Faces --------------------------------------------------------------------------------------

export interface FaceMesh {
  positions: number[];
  triangles: number[];
}

/**
 * Triangles for a face, wound so that their normals follow the surface's (Su x Sv), turned round
 * when `reversed`. The triangles stay within `relativeTolerance` times the face's size of the surface.
 */
export function tessellateFace(face: Face, reversed: boolean, relativeTolerance = 0.002): FaceMesh {
  const s = face.surface;
  if (!s) throw new UnsupportedGeometry('face without a surface');
  checkCost(s);
  let coedges = 0;
  for (const loop of face.loops) {
    coedges += loop.coedges.length;
    if (coedges > MAX_FACE_COEDGES) throw new UnsupportedGeometry('face with too many edges');
    for (const ce of loop.coedges) {
      checkCost(ce.uvCurve);
      checkCost(ce.edge?.curve);
    }
  }
  const dom = face.domain ?? surfaceDomain(s);
  const bounded = [dom.uMin, dom.uMax, dom.vMin, dom.vMax].every((x) => Number.isFinite(x) && Math.abs(x) < 1e7);
  const centre: V2 = bounded ? [(dom.uMin + dom.uMax) / 2, (dom.vMin + dom.vMax) / 2] : [0, 0];
  const trace = (tol: number) =>
    face.loops.map((loop) => {
      const traced = traceLoop(face, s, loop, tol, centre);
      if (!traced) throw new UnsupportedGeometry('loop with an edge that cannot be traced');
      return traced.uv;
    });
  // The face's size, from a coarse trace (or its domain), sets the tolerance.
  const rough = face.loops.length ? trace(Infinity).flat() : bounded ? [0, 0.5, 1].flatMap((a) => [0, 0.5, 1].map((b) => [dom.uMin + a * (dom.uMax - dom.uMin), dom.vMin + b * (dom.vMax - dom.vMin)] as V2)) : [];
  const lo: V3 = [Infinity, Infinity, Infinity];
  const hi: V3 = [-Infinity, -Infinity, -Infinity];
  for (const p of rough) {
    const q = evalSurface(s, p[0], p[1]);
    for (let k = 0; k < 3; k++) {
      lo[k] = Math.min(lo[k]!, q[k]!);
      hi[k] = Math.max(hi[k]!, q[k]!);
    }
  }
  const diag = rough.length ? len(sub(hi, lo)) : 0;
  const tolerance = diag > 0 ? diag * relativeTolerance : 1e-6;
  let rings: V2[][] = face.loops.length ? trace(tolerance) : [];
  if (rings.reduce((n, r) => n + r.length, 0) > MAX_FACE_POINTS) throw new UnsupportedGeometry('face boundary too detailed');
  const [pu, pv] = periods(s);
  if (!rings.length) {
    // No loops: the whole (bounded) domain.
    if (!bounded) throw new UnsupportedGeometry('unbounded face');
    rings = [
      [
        [dom.uMin, dom.vMin],
        [dom.uMax, dom.vMin],
        [dom.uMax, dom.vMax],
        [dom.uMin, dom.vMax],
      ],
    ];
  } else {
    // Loops that go once round a periodic direction without closing (a band between two circles on
    // a cylinder with no seam edge) make one ring between them.
    const open = rings.filter((r) => {
      const a = r[0]!;
      const b = r[r.length - 1]!;
      return Math.hypot(b[0] - a[0], b[1] - a[1]) > 1e-6 * (Math.abs(pu) + Math.abs(pv) + 1) && ((pu && Math.abs(Math.abs(b[0] - a[0]) - pu) < pu * 1e-3) || (pv && Math.abs(Math.abs(b[1] - a[1]) - pv) < pv * 1e-3));
    });
    if (open.length === 2) {
      const [a, b] = open as [V2[], V2[]];
      const along = pu ? 0 : 1;
      const aUp = a[a.length - 1]![along] > a[0]![along];
      const bUp = b[b.length - 1]![along] > b[0]![along];
      const band = [...a, ...(aUp === bUp ? [...b].reverse() : b)];
      rings = [band, ...rings.filter((r) => !open.includes(r))];
    }
  }
  // Drop closing duplicates and tiny steps; outer ring counter-clockwise, holes clockwise.
  const pts: V2[] = [];
  const indexRings = rings.map((ring) => {
    const out: number[] = [];
    for (const p of ring) {
      const last = out.length ? pts[out[out.length - 1]!]! : null;
      if (last && Math.hypot(p[0] - last[0], p[1] - last[1]) < 1e-12) continue;
      pts.push(p);
      out.push(pts.length - 1);
    }
    if (out.length > 1) {
      const f = pts[out[0]!]!;
      const l = pts[out[out.length - 1]!]!;
      if (Math.hypot(f[0] - l[0], f[1] - l[1]) < 1e-9) out.pop();
    }
    return out;
  });
  const areas = indexRings.map((r) => area2(r.map((i) => pts[i]!)));
  let outerIndex = face.outerLoop >= 0 && face.outerLoop < indexRings.length && face.loops.length === indexRings.length ? face.outerLoop : 0;
  // The ring with the largest area is the outer one whatever the file says, when they disagree.
  let largest = 0;
  areas.forEach((a, i) => {
    if (Math.abs(a) > Math.abs(areas[largest]!)) largest = i;
  });
  if (Math.abs(areas[outerIndex]!) < Math.abs(areas[largest]!) * 0.999) outerIndex = largest;
  const outer = areas[outerIndex]! >= 0 ? indexRings[outerIndex]! : [...indexRings[outerIndex]!].reverse();
  const holes = indexRings.flatMap((r, i) => (i === outerIndex || r.length < 3 ? [] : [areas[i]! <= 0 ? r : [...r].reverse()]));
  const tris = earClip(bridgeHoles(outer, holes, pts), pts);
  // Refine: split edges whose middle strays from the surface, until all follow it.
  const uv = pts.map((p) => [p[0], p[1]] as V2);
  let triangles = tris;
  const xyz = uv.map((p) => evalSurface(s, p[0], p[1]));
  for (let pass = 0; pass < 8; pass++) {
    const mids = new Map<string, number>();
    const key = (a: number, b: number) => (a < b ? `${a},${b}` : `${b},${a}`);
    const needs = (a: number, b: number) => {
      const k = key(a, b);
      if (mids.has(k)) return true;
      const m: V2 = [(uv[a]![0] + uv[b]![0]) / 2, (uv[a]![1] + uv[b]![1]) / 2];
      const pm = evalSurface(s, m[0], m[1]);
      const chord = scale(add(xyz[a]!, xyz[b]!), 0.5);
      if (len(sub(pm, chord)) <= tolerance) return false;
      uv.push(m);
      xyz.push(pm);
      mids.set(k, uv.length - 1);
      return true;
    };
    for (let t = 0; t < triangles.length; t += 3) {
      const [a, b, c] = [triangles[t]!, triangles[t + 1]!, triangles[t + 2]!];
      needs(a, b);
      needs(b, c);
      needs(c, a);
      // A flat-edged triangle may still bulge in the middle: then split its longest side.
      if (!mids.has(key(a, b)) && !mids.has(key(b, c)) && !mids.has(key(c, a))) {
        const cu: V2 = [(uv[a]![0] + uv[b]![0] + uv[c]![0]) / 3, (uv[a]![1] + uv[b]![1] + uv[c]![1]) / 3];
        const pc = evalSurface(s, cu[0], cu[1]);
        const flat = scale(add(add(xyz[a]!, xyz[b]!), xyz[c]!), 1 / 3);
        if (len(sub(pc, flat)) > tolerance) {
          const sides: [number, number][] = [
            [a, b],
            [b, c],
            [c, a],
          ];
          const [x, y] = sides.reduce((m, e) => (len(sub(xyz[e[0]]!, xyz[e[1]]!)) > len(sub(xyz[m[0]]!, xyz[m[1]]!)) ? e : m));
          const m: V2 = [(uv[x]![0] + uv[y]![0]) / 2, (uv[x]![1] + uv[y]![1]) / 2];
          uv.push(m);
          xyz.push(evalSurface(s, m[0], m[1]));
          mids.set(key(x, y), uv.length - 1);
        }
      }
    }
    if (!mids.size) break;
    const next: number[] = [];
    for (let t = 0; t < triangles.length; t += 3) {
      const [a, b, c] = [triangles[t]!, triangles[t + 1]!, triangles[t + 2]!];
      const ab = mids.get(key(a, b));
      const bc = mids.get(key(b, c));
      const ca = mids.get(key(c, a));
      const n = (ab !== undefined ? 1 : 0) + (bc !== undefined ? 1 : 0) + (ca !== undefined ? 1 : 0);
      if (n === 0) next.push(a, b, c);
      else if (n === 3) next.push(a, ab!, ca!, ab!, b, bc!, ca!, bc!, c, ab!, bc!, ca!);
      else {
        // Rotate so the first split side is a-b, then cut.
        let [p, q, r] = [a, b, c];
        while (mids.get(key(p, q)) === undefined) [p, q, r] = [q, r, p];
        const pq = mids.get(key(p, q))!;
        const qr = mids.get(key(q, r));
        const rp = mids.get(key(r, p));
        if (n === 1) next.push(p, pq, r, pq, q, r);
        else if (qr !== undefined) next.push(p, pq, r, pq, qr, r, pq, q, qr);
        else next.push(p, pq, rp!, pq, q, r, pq, r, rp!);
      }
    }
    triangles = next;
    if (triangles.length > 600000) break;
  }
  if (reversed) for (let t = 0; t < triangles.length; t += 3) [triangles[t + 1], triangles[t + 2]] = [triangles[t + 2]!, triangles[t + 1]!];
  return { positions: xyz.flat(), triangles };
}
