import { pathBox, type Box, type Cmd, type P } from './geom';
import type { Prim, StrokePrim } from './render';
import { primsBox } from './sheets';

/**
 * Cuts what a viewport draws down to its boundary. A viewport draws the whole model, and a PDF
 * clip only hides what falls outside: the line work is still in the page, where the measure
 * tools would snap to it and Smart Fill would see it. Lines are cut where they cross the
 * boundary, curves are split until each piece is inside or outside (a piece still crossing it
 * after many halvings stays, hidden by the clip), and anything else wholly outside is dropped.
 */

/** Halvings of a curve that crosses the boundary: pieces are then 1/256 of it. */
const CURVE_DEPTH = 8;

export function cropToBoundary(prims: readonly Prim[], clip: readonly Cmd[]): Prim[] {
  const ring = ringOf(clip);
  if (ring.length < 3) return [...prims];
  const box = pathBox(clip as Cmd[]);
  const edges = ring.map((p, i): [P, P] => [p, ring[(i + 1) % ring.length]!]);
  const rect = isAxisRect(ring);
  const b: Bounds = { ring, box, edges, rect };
  return cropPrims(prims, b);
}

interface Bounds {
  ring: P[];
  box: Box;
  edges: [P, P][];
  /** The boundary is an axis-aligned rectangle (a plain viewport): fills can be cut exactly. */
  rect: boolean;
}

function cropPrims(prims: readonly Prim[], b: Bounds): Prim[] {
  const out: Prim[] = [];
  for (const p of prims) {
    if (p.k === 'clip') {
      if (!overlaps(pathBox(p.clip), b.box)) continue;
      const inner = cropPrims(p.prims, b);
      if (inner.length) out.push({ ...p, prims: inner });
    } else if (p.k === 'stroke') {
      out.push(...cropStroke(p, b));
    } else if (p.k === 'fill') {
      if (!overlaps(pathBox(p.d), b.box)) continue;
      const d = b.rect && p.d.every((c) => c[0] !== 'C') ? clipRings(p.d, b.box) : p.d;
      if (d.length) out.push({ ...p, d });
    } else if (p.k === 'hatch') {
      if (!overlaps(pathBox(p.clip), b.box)) continue;
      // The pattern lines are drawn through the hatch's own boundary as a clip; cut them too.
      const lines: Cmd[] = [];
      for (const run of cropPath(p.lines, b)) lines.push(...run.d);
      if (lines.length) out.push({ ...p, lines });
    } else if (overlaps(primsBox([p]), b.box)) {
      out.push(p);
    }
  }
  return out;
}

// ---- strokes ---------------------------------------------------------------------------------

/** A visible run of a path and how far along its subpath it starts (for the dash phase). */
interface Run {
  d: Cmd[];
  start: number;
}

function cropStroke(p: StrokePrim, b: Bounds): StrokePrim[] {
  const pb = pathBox(p.d);
  if (!overlaps(pb, b.box)) return [];
  if (inside(pb, b)) return [p];
  const runs = cropPath(p.d, b);
  if (!runs.length) return [];
  // A dashed line keeps its pattern where it was: each run starts at its own phase.
  if (p.dash) return runs.map((r) => ({ ...p, d: r.d, ...(r.start ? { phase: (p.phase ?? 0) + r.start } : {}) }));
  return [{ ...p, d: runs.flatMap((r) => r.d) }];
}

/** Every visible run of a path's subpaths. */
function cropPath(d: readonly Cmd[], b: Bounds): Run[] {
  const runs: Run[] = [];
  let start: P = [0, 0];
  let at: P = [0, 0];
  let along = 0;
  let subpath: Cmd[] = [];
  let subpathInside = true;
  // Pending pieces of the current subpath, kept until we know whether all of it was inside.
  let pieces: Run[] = [];
  const keep = (piece: Cmd[], from: P, s: number) => {
    const last = pieces[pieces.length - 1];
    const end = last ? lastPoint(last.d) : null;
    if (last && end && end[0] === from[0] && end[1] === from[1]) last.d.push(...piece);
    else pieces.push({ d: [['M', from[0], from[1]], ...piece], start: s });
  };
  const segment = (to: Cmd) => {
    if (to[0] === 'L') {
      const q: P = [to[1], to[2]];
      const len = Math.hypot(q[0] - at[0], q[1] - at[1]);
      const spans = lineSpans(at, q, b);
      if (spans.length !== 1 || spans[0]![0] > 0 || spans[0]![1] < 1) subpathInside = false;
      for (const [t0, t1] of spans) keep([['L', lerp(at, q, t1)[0], lerp(at, q, t1)[1]]], lerp(at, q, t0), along + t0 * len);
      along += len;
      at = q;
    } else if (to[0] === 'C') {
      const c: Bez = [at, [to[1], to[2]], [to[3], to[4]], [to[5], to[6]]];
      const len = bezLength(c);
      let s = along;
      for (const [piece, isIn] of bezPieces(c, b, 0)) {
        const l = bezLength(piece);
        if (isIn) keep([['C', piece[1][0], piece[1][1], piece[2][0], piece[2][1], piece[3][0], piece[3][1]]], piece[0], s);
        else subpathInside = false;
        s += l;
      }
      along += len;
      at = c[3];
    }
  };
  for (const c of d) {
    if (c[0] === 'M') {
      finish();
      at = start = [c[1], c[2]];
      along = 0;
      subpath = [c];
    } else if (c[0] === 'Z') {
      subpath.push(c);
      segment(['L', start[0], start[1]]);
      finish();
      at = start;
      along = 0;
      subpath = [['M', start[0], start[1]]];
    } else {
      subpath.push(c);
      segment(c);
    }
  }
  finish();
  return runs;

  /** A subpath wholly inside is kept as drawn (with its closing Z and joins), else its pieces. */
  function finish() {
    if (subpath.length > 1 && subpathInside) runs.push({ d: subpath, start: 0 });
    else runs.push(...pieces);
    pieces = [];
    subpath = [];
    subpathInside = true;
  }
}

const lastPoint = (d: readonly Cmd[]): P | null => {
  const c = d[d.length - 1];
  if (!c || c[0] === 'Z') return null;
  return c[0] === 'C' ? [c[5], c[6]] : [c[1], c[2]];
};

const lerp = (a: P, b: P, t: number): P => (t === 0 ? a : t === 1 ? b : [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);

/** The parts (as [t0, t1] along it) of segment a-b inside the boundary. */
function lineSpans(a: P, q: P, b: Bounds): [number, number][] {
  const lo = Math.min(a[0], q[0]);
  const hi = Math.max(a[0], q[0]);
  const lo2 = Math.min(a[1], q[1]);
  const hi2 = Math.max(a[1], q[1]);
  if (hi < b.box.x0 || lo > b.box.x1 || hi2 < b.box.y0 || lo2 > b.box.y1) return [];
  const ts = [0, 1];
  for (const [e0, e1] of b.edges) {
    const t = crossAt(a, q, e0, e1);
    if (t !== null) ts.push(t);
  }
  ts.sort((x, y) => x - y);
  const spans: [number, number][] = [];
  for (let i = 0; i + 1 < ts.length; i++) {
    const t0 = ts[i]!;
    const t1 = ts[i + 1]!;
    if (t1 - t0 < 1e-12) continue;
    if (!pointIn(lerp(a, q, (t0 + t1) / 2), b.ring)) continue;
    const prev = spans[spans.length - 1];
    if (prev && Math.abs(prev[1] - t0) < 1e-12) prev[1] = t1;
    else spans.push([t0, t1]);
  }
  return spans;
}

/** Where along a-b it crosses the edge e0-e1 (strictly between a and b), or null. */
function crossAt(a: P, b: P, e0: P, e1: P): number | null {
  const rx = b[0] - a[0];
  const ry = b[1] - a[1];
  const sx = e1[0] - e0[0];
  const sy = e1[1] - e0[1];
  const den = rx * sy - ry * sx;
  if (Math.abs(den) < 1e-15) return null;
  const qx = e0[0] - a[0];
  const qy = e0[1] - a[1];
  const t = (qx * sy - qy * sx) / den;
  const u = (qx * ry - qy * rx) / den;
  return t > 0 && t < 1 && u >= 0 && u <= 1 ? t : null;
}

/** Even-odd point in polygon. */
function pointIn([x, y]: P, ring: readonly P[]): boolean {
  let hit = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i]!;
    const [xj, yj] = ring[j]!;
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) hit = !hit;
  }
  return hit;
}

// ---- curves ----------------------------------------------------------------------------------

type Bez = [P, P, P, P];

/** A curve as pieces, each wholly inside (true) or outside (false); deep crossings count as inside. */
function bezPieces(c: Bez, b: Bounds, depth: number): [Bez, boolean][] {
  const box = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
  for (const p of c) {
    box.x0 = Math.min(box.x0, p[0]);
    box.y0 = Math.min(box.y0, p[1]);
    box.x1 = Math.max(box.x1, p[0]);
    box.y1 = Math.max(box.y1, p[1]);
  }
  if (!overlaps(box, b.box)) return [[c, false]];
  // A curve of no extent is a point: nothing to subdivide.
  if (box.x0 === box.x1 && box.y0 === box.y1) return [[c, pointIn(c[0], b.ring)]];
  const hull: [P, P][] = [
    [c[0], c[1]],
    [c[1], c[2]],
    [c[2], c[3]],
    [c[0], c[2]],
    [c[1], c[3]],
    [c[0], c[3]],
  ];
  const crosses = hull.some(([p, q]) => b.edges.some(([e0, e1]) => crossAt(p, q, e0, e1) !== null)) || b.ring.some((v) => inHull(v, c));
  if (!crosses) {
    // The control hull neither meets the boundary nor holds a corner of it: the curve is all on one side.
    // A curve that only touches the boundary at an end (c[0] on an edge) is judged by its middle, not c[0].
    return [[c, pointIn(halve(c)[0][3], b.ring)]];
  }
  if (depth >= CURVE_DEPTH) return [[c, true]];
  const [l, r] = halve(c);
  return [...bezPieces(l, b, depth + 1), ...bezPieces(r, b, depth + 1)];
}

/** Whether a point is in the convex hull of the four control points (the union of its four triangles). */
function inHull(p: P, c: Bez): boolean {
  const side = (a: P, q: P) => (q[0] - a[0]) * (p[1] - a[1]) - (q[1] - a[1]) * (p[0] - a[0]);
  const tri = (a: P, q: P, r: P) => {
    // A flat triangle holds only the points of its own box, not the whole line through it.
    if (
      p[0] < Math.min(a[0], q[0], r[0]) || p[0] > Math.max(a[0], q[0], r[0]) ||
      p[1] < Math.min(a[1], q[1], r[1]) || p[1] > Math.max(a[1], q[1], r[1])
    ) return false;
    const s = [side(a, q), side(q, r), side(r, a)];
    return s.every((v) => v >= 0) || s.every((v) => v <= 0);
  };
  return tri(c[0], c[1], c[2]) || tri(c[0], c[1], c[3]) || tri(c[0], c[2], c[3]) || tri(c[1], c[2], c[3]);
}

function halve([p0, p1, p2, p3]: Bez): [Bez, Bez] {
  const m = (a: P, q: P): P => [(a[0] + q[0]) / 2, (a[1] + q[1]) / 2];
  const a = m(p0, p1);
  const bb = m(p1, p2);
  const c = m(p2, p3);
  const d = m(a, bb);
  const e = m(bb, c);
  const f = m(d, e);
  return [
    [p0, a, d, f],
    [f, e, c, p3],
  ];
}

/** Arc length, to well under a dash's precision. */
function bezLength([p0, p1, p2, p3]: Bez): number {
  let len = 0;
  let prev = p0;
  for (let i = 1; i <= 16; i++) {
    const t = i / 16;
    const u = 1 - t;
    const q: P = [
      u * u * u * p0[0] + 3 * u * u * t * p1[0] + 3 * u * t * t * p2[0] + t * t * t * p3[0],
      u * u * u * p0[1] + 3 * u * u * t * p1[1] + 3 * u * t * t * p2[1] + t * t * t * p3[1],
    ];
    len += Math.hypot(q[0] - prev[0], q[1] - prev[1]);
    prev = q;
  }
  return len;
}

// ---- fills -----------------------------------------------------------------------------------

/** Each ring of a straight-sided path cut to a rectangle (Sutherland-Hodgman; even-odd holes stay holes). */
function clipRings(d: readonly Cmd[], r: Box): Cmd[] {
  const rings: P[][] = [];
  for (const c of d) {
    if (c[0] === 'M') rings.push([[c[1], c[2]]]);
    else if (c[0] === 'L') rings[rings.length - 1]?.push([c[1], c[2]]);
  }
  const out: Cmd[] = [];
  for (const ring of rings) {
    let pts = ring;
    for (const [axis, bound, keepAbove] of [
      [0, r.x0, true],
      [0, r.x1, false],
      [1, r.y0, true],
      [1, r.y1, false],
    ] as const) {
      const ins = (p: P) => (keepAbove ? p[axis] >= bound : p[axis] <= bound);
      const next: P[] = [];
      for (let i = 0; i < pts.length; i++) {
        const cur = pts[i]!;
        const prev = pts[(i + pts.length - 1) % pts.length]!;
        if (ins(cur)) {
          if (!ins(prev)) next.push(cut(prev, cur, axis, bound));
          next.push(cur);
        } else if (ins(prev)) next.push(cut(prev, cur, axis, bound));
      }
      pts = next;
      if (!pts.length) break;
    }
    if (pts.length >= 3) {
      out.push(['M', pts[0]![0], pts[0]![1]]);
      for (const p of pts.slice(1)) out.push(['L', p[0], p[1]]);
      out.push(['Z']);
    }
  }
  return out;
}

function cut(a: P, b: P, axis: 0 | 1, bound: number): P {
  const t = (bound - a[axis]) / (b[axis] - a[axis]);
  return axis === 0 ? [bound, a[1] + (b[1] - a[1]) * t] : [a[0] + (b[0] - a[0]) * t, bound];
}

// ---- boxes and boundaries --------------------------------------------------------------------

function ringOf(clip: readonly Cmd[]): P[] {
  const ring: P[] = [];
  for (const c of clip) {
    if (c[0] === 'M' && ring.length) break;
    if (c[0] === 'M' || c[0] === 'L') ring.push([c[1], c[2]]);
    else if (c[0] === 'C') return [];
  }
  return ring;
}

function isAxisRect(ring: readonly P[]): boolean {
  if (ring.length !== 4) return false;
  return ring.every((p, i) => {
    const q = ring[(i + 1) % 4]!;
    return Math.abs(p[0] - q[0]) < 1e-9 || Math.abs(p[1] - q[1]) < 1e-9;
  });
}

const overlaps = (a: Box, b: Box) => a.x0 <= b.x1 && a.x1 >= b.x0 && a.y0 <= b.y1 && a.y1 >= b.y0;

/** The box lies inside the boundary (only decided for rectangles; otherwise no). */
function inside(a: Box, b: Bounds): boolean {
  return b.rect && a.x0 >= b.box.x0 && a.x1 <= b.box.x1 && a.y0 >= b.box.y0 && a.y1 <= b.box.y1;
}
