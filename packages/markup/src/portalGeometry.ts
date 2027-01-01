import { transformMarkup as transformAffine } from './cad';
import { TURNED_BY_POINTS, type CubicCurve, type Markup, type Point } from './model';

/**
 * Portal geometry: where a portal's drawing sits on each linked page (a similarity transform from
 * the portal's own coordinates to the page's), and clipping markups at the portal's edge.
 * Pure functions, no store.
 */

/** x' = a·x + c·y + e, y' = b·x + d·y + f (the PDF matrix order). */
export type PortalTransform = [a: number, b: number, c: number, d: number, e: number, f: number];

export const IDENTITY_TRANSFORM: PortalTransform = [1, 0, 0, 1, 0, 0];

export function isIdentity(t: readonly number[] | undefined | null): boolean {
  if (!t) return true;
  return Math.abs(t[0]! - 1) < 1e-12 && Math.abs(t[1]!) < 1e-12 && Math.abs(t[2]!) < 1e-12 && Math.abs(t[3]! - 1) < 1e-12 && Math.abs(t[4]!) < 1e-9 && Math.abs(t[5]!) < 1e-9;
}

export function applyTransform(t: readonly number[], [x, y]: Point): Point {
  return [t[0]! * x + t[2]! * y + t[4]!, t[1]! * x + t[3]! * y + t[5]!];
}

/** `outer` after `inner`: a point goes through `inner` first. */
export function composeTransforms(outer: readonly number[], inner: readonly number[]): PortalTransform {
  const [a, b, c, d, e, f] = outer as PortalTransform;
  const [a2, b2, c2, d2, e2, f2] = inner as PortalTransform;
  return [a * a2 + c * b2, b * a2 + d * b2, a * c2 + c * d2, b * c2 + d * d2, a * e2 + c * f2 + e, b * e2 + d * f2 + f];
}

/**
 * The smallest length scale a portal transform may have. A sheet ratio of 1:5000 drawn on a 1:1
 * sheet is 2e-4, so this leaves a margin of 200; below it the page collapses to a point and the
 * inverse cannot be told from float noise.
 */
export const MIN_TRANSFORM_SCALE = 1e-6;

/**
 * Whether a transform can place and unplace things: every entry finite, a finite scale (a matrix
 * of 1e200s is finite but its determinant overflows) and a scale from MIN_TRANSFORM_SCALE to its
 * reciprocal, so that the inverse of a usable transform is usable too.
 * One rule for twoPointTransform, invertTransform and transformMarkup.
 */
export function usableTransform(t: readonly number[]): boolean {
  if (t.length < 6 || !t.every(Number.isFinite)) return false;
  const k = transformScale(t);
  return k >= MIN_TRANSFORM_SCALE && k <= 1 / MIN_TRANSFORM_SCALE;
}

/** The transform that undoes `t`; null when `t` is not usable (see usableTransform): no inverse. */
export function invertTransform(t: readonly number[]): PortalTransform | null {
  if (!usableTransform(t)) return null;
  const [a, b, c, d, e, f] = t as PortalTransform;
  const det = a * d - b * c;
  const inv: PortalTransform = [d / det, -b / det, -c / det, a / det, (c * f - d * e) / det, (b * e - a * f) / det];
  return inv.every(Number.isFinite) ? inv : null;
}

/** How much the transform scales lengths (a similarity scales every direction alike). */
export function transformScale(t: readonly number[]): number {
  return Math.sqrt(Math.abs(t[0]! * t[3]! - t[1]! * t[2]!));
}

/** How far it turns, in degrees (clockwise on a page whose y runs down). */
export function transformTurn(t: readonly number[]): number {
  return (Math.atan2(t[1]!, t[0]!) * 180) / Math.PI;
}

/**
 * The move, turn and uniform scale that takes two reference points to two others (the same two
 * features picked on each sheet). Null when either pair is one point twice (or two that differ
 * only by float noise), a coordinate is not finite, or the result is not usable (see
 * usableTransform).
 */
export function twoPointTransform(from: readonly [Point, Point], to: readonly [Point, Point]): PortalTransform | null {
  const [p1, p2] = from;
  const [q1, q2] = to;
  if (![...p1, ...p2, ...q1, ...q2].every(Number.isFinite)) return null;
  const px = p2[0] - p1[0];
  const py = p2[1] - p1[1];
  const qx = q2[0] - q1[0];
  const qy = q2[1] - q1[1];
  const den = px * px + py * py;
  const qden = qx * qx + qy * qy;
  if (!Number.isFinite(den) || !Number.isFinite(qden) || den < 1e-12 || qden < 1e-12) return null;
  // As complex numbers: z' = k·z + m, k = (q2 − q1) / (p2 − p1).
  const kr = (qx * px + qy * py) / den;
  const ki = (qy * px - qx * py) / den;
  const e = q1[0] - (kr * p1[0] - ki * p1[1]);
  const f = q1[1] - (ki * p1[0] + kr * p1[1]);
  // `+ 0` turns a negative zero into 0.
  const out: PortalTransform = [kr + 0, ki + 0, 0 - ki, kr + 0, e + 0, f + 0];
  return usableTransform(out) ? out : null;
}

/** Box-shaped types: their two corners make an upright box, so a turn goes into `rotation`. */
const BOX_LIKE = (m: Pick<Markup, 'type'>) => !PATH_LIKE.has(m.type);

/** Types whose points are a path or a set of points, moved point by point. */
export const PATH_LIKE: ReadonlySet<string> = new Set([
  'line', 'arrow', 'polyline', 'arc', 'polygon', 'pen', 'highlighter', 'length', 'polylength', 'area', 'perimeter', 'volume', 'count', 'angle', 'arcLength', 'space', 'diameter', 'radius', 'polygonCloud', 'dimension', 'connector', 'callout',
]);

/**
 * The markup moved, turned and scaled by `t` (its points and cutouts; a box's or callout's turn
 * goes into its rotation, a three-point arc's into its `pointsTurn`; a scale of its own is adjusted
 * so it measures the same). Style is left as it is, dragged measurement labels (`labelShift`)
 * included: portals copy `style` as it is between pages, so turning it here alone would leave the
 * copies disagreeing after a style edit.
 * Null when the transform is not usable (see usableTransform): the caller must not keep the
 * markup, which would sit in the source page's coordinates on the target page.
 */
export function transformMarkup(m: Markup, t: readonly number[]): Markup | null {
  if (!usableTransform(t)) return null;
  if (isIdentity(t)) return m;
  const f = (p: Point) => applyTransform(t, p);
  const turn = transformTurn(t);
  const k = transformScale(t);
  const next: Markup = { ...m };
  if (m.type === 'callout' && Math.abs(turn) > 1e-9 && m.points.length >= 4) {
    // Its text box stays upright and its leader points are kept in the box's turned frame: as Rotate does.
    const [a, b, c, d, e, g] = t as PortalTransform;
    const { points, rotation } = transformAffine(m, { a, b, c, d, e, f: g });
    next.points = points!;
    if (rotation) next.rotation = rotation;
    else delete next.rotation;
  } else if (BOX_LIKE(m) && Math.abs(turn) > 1e-9 && m.points.length >= 2) {
    // An upright box stays upright: its middle moves and its size scales; the turn is its rotation.
    const xs = m.points.map((p) => p[0]);
    const ys = m.points.map((p) => p[1]);
    const cx = (Math.min(...xs) + Math.max(...xs)) / 2;
    const cy = (Math.min(...ys) + Math.max(...ys)) / 2;
    const [ncx, ncy] = f([cx, cy]);
    next.points = m.points.map(([x, y]) => [ncx + (x - cx) * k, ncy + (y - cy) * k] as Point);
    const r = ((m.rotation ?? 0) + turn) % 360;
    next.rotation = Math.round(r * 1e6) / 1e6 || undefined;
    if (next.rotation === undefined) delete next.rotation;
  } else {
    next.points = m.points.map(f);
    // A turned arc's frame turns with it, so its rotate grip and selection box stay with it.
    if (TURNED_BY_POINTS.has(m.type)) {
      const sum = Math.round(((m.pointsTurn ?? 0) + turn) * 1e6) / 1e6;
      const pointsTurn = ((sum % 360) + 360) % 360;
      if (pointsTurn) next.pointsTurn = pointsTurn;
      else delete next.pointsTurn;
    }
  }
  if (m.holes) next.holes = m.holes.map((h) => h.map(f));
  // Cubic control points move like any other point.
  // Invariant: canClip refuses a markup with curves, so curves are only ever moved here, never cut.
  const mapCurves = (list: readonly (CubicCurve | null)[]) => list.map((c): CubicCurve | null => (c ? [f(c[0]), f(c[1])] : null));
  if (m.curves) next.curves = mapCurves(m.curves);
  if (m.holeCurves) next.holeCurves = m.holeCurves.map((h) => (h ? mapCurves(h) : null));
  if (m.measureScale && Math.abs(k - 1) > 1e-12) {
    const s = m.measureScale;
    next.measureScale = { ...s, metersPerPoint: s.metersPerPoint / k, ...(s.yMetersPerPoint !== undefined ? { yMetersPerPoint: s.yMetersPerPoint / k } : {}) };
  }
  return next;
}

// ---- Clipping -------------------------------------------------------------------------------

/** Types cut at a portal's edge as a path: the pieces inside are kept. */
const CLIP_AS_PATH: ReadonlySet<string> = new Set(['line', 'polyline', 'pen', 'highlighter', 'length', 'polylength']);
/** Types cut at a portal's edge as an area: the parts of the shape inside are kept. */
const CLIP_AS_AREA: ReadonlySet<string> = new Set(['polygon', 'area', 'volume', 'space']);

/**
 * Whether a markup crossing a portal's edge can be cut there: paths, areas and counts with
 * straight sides. Boxes, text, arcs and curved sides cannot (they would no longer be the same kind
 * of markup), so those stay on their own page.
 */
export function canClip(m: Pick<Markup, 'type'> & Partial<Pick<Markup, 'bulges' | 'holeBulges' | 'curves' | 'holeCurves'>>): boolean {
  if (m.bulges?.some(Boolean) || m.holeBulges?.some((h) => h?.some(Boolean))) return false;
  if (m.curves?.some(Boolean) || m.holeCurves?.some((h) => h?.some(Boolean))) return false;
  return CLIP_AS_PATH.has(m.type) || CLIP_AS_AREA.has(m.type) || m.type === 'count';
}

/** Even-odd test, the same as geometry.ts's pointInPolygon. */
function inside([px, py]: Point, poly: readonly Point[]): boolean {
  let r = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i]!;
    const [xj, yj] = poly[j]!;
    if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) r = !r;
  }
  return r;
}

/** Signed area (positive when the points run clockwise on a page whose y runs down... either way, abs for size). */
export function polygonArea(poly: readonly Point[]): number {
  let s = 0;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) s += poly[j]![0] * poly[i]![1] - poly[i]![0] * poly[j]![1];
  return s / 2;
}

/** Where segment a→b crosses each edge of `poly`, as fractions along a→b (0 and 1 excluded). */
function crossings(a: Point, b: Point, poly: readonly Point[]): number[] {
  const out: number[] = [];
  const rx = b[0] - a[0];
  const ry = b[1] - a[1];
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const c = poly[j]!;
    const d = poly[i]!;
    const sx = d[0] - c[0];
    const sy = d[1] - c[1];
    const den = rx * sy - ry * sx;
    if (Math.abs(den) < 1e-15) continue;
    const t = ((c[0] - a[0]) * sy - (c[1] - a[1]) * sx) / den;
    const u = ((c[0] - a[0]) * ry - (c[1] - a[1]) * rx) / den;
    if (t > 1e-12 && t < 1 - 1e-12 && u >= -1e-12 && u <= 1 + 1e-12) out.push(t);
  }
  return out.sort((x, y) => x - y);
}

/**
 * The parts of a path inside a polygon, in order along the path. A path running along the edge
 * counts as inside. Each piece has two points or more.
 */
export function clipPath(points: readonly Point[], outline: readonly Point[]): Point[][] {
  // An outline of fewer than 3 points encloses nothing (as in clipPolygon), so nothing is inside it.
  if (outline.length < 3) return [];
  const pieces: Point[][] = [];
  let cur: Point[] | null = null;
  const lerp = (a: Point, b: Point, t: number): Point => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  const onEdgeOrIn = (p: Point) => inside(p, outline) || onBoundary(p, outline);
  for (let i = 0; i + 1 < points.length; i++) {
    const a = points[i]!;
    const b = points[i + 1]!;
    const ts = [0, ...crossings(a, b, outline), 1];
    for (let k = 0; k + 1 < ts.length; k++) {
      const t0 = ts[k]!;
      const t1 = ts[k + 1]!;
      if (t1 - t0 < 1e-12) continue;
      const mid = lerp(a, b, (t0 + t1) / 2);
      if (onEdgeOrIn(mid)) {
        const p0 = lerp(a, b, t0);
        const p1 = lerp(a, b, t1);
        if (!cur) {
          cur = [p0];
          pieces.push(cur);
        }
        cur.push(p1);
      } else cur = null;
    }
  }
  return pieces.filter((p) => p.length >= 2);
}

function onBoundary(p: Point, poly: readonly Point[], eps = 1e-9): boolean {
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[j]!;
    const b = poly[i]!;
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len2 = dx * dx + dy * dy;
    if (!len2) continue;
    const t = ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2;
    if (t < -eps || t > 1 + eps) continue;
    const ex = a[0] + dx * t - p[0];
    const ey = a[1] + dy * t - p[1];
    if (ex * ex + ey * ey <= eps * eps * Math.max(1, len2)) return true;
  }
  return false;
}

interface Node {
  p: Point;
  next: Node;
  prev: Node;
  cross: boolean;
  entry: boolean;
  other: Node | null;
  seen: boolean;
}

/** Greiner–Hormann: null when a corner of one lies on an edge of the other (the caller nudges and retries). */
function greinerHormann(subject: readonly Point[], clip: readonly Point[], eps: number): Point[][] | null {
  const sEdges: { t: number; node: Node }[][] = subject.map(() => []);
  const cEdges: { t: number; node: Node }[][] = clip.map(() => []);
  const mk = (p: Point, cross: boolean): Node => {
    const n = { p, cross, entry: false, other: null, seen: false } as unknown as Node;
    n.next = n;
    n.prev = n;
    return n;
  };
  for (let i = 0; i < subject.length; i++) {
    const a = subject[i]!;
    const b = subject[(i + 1) % subject.length]!;
    for (let j = 0; j < clip.length; j++) {
      const c = clip[j]!;
      const d = clip[(j + 1) % clip.length]!;
      const rx = b[0] - a[0];
      const ry = b[1] - a[1];
      const sx = d[0] - c[0];
      const sy = d[1] - c[1];
      const den = rx * sy - ry * sx;
      const qx = c[0] - a[0];
      const qy = c[1] - a[1];
      if (Math.abs(den) < eps * eps) {
        // Parallel: degenerate only when the two edges lie on one line and overlap.
        if (Math.abs(qx * ry - qy * rx) < eps * Math.hypot(rx, ry)) {
          const len2 = rx * rx + ry * ry;
          const t0 = (qx * rx + qy * ry) / len2;
          const t1 = ((d[0] - a[0]) * rx + (d[1] - a[1]) * ry) / len2;
          if (Math.max(t0, t1) >= -1e-9 && Math.min(t0, t1) <= 1 + 1e-9) return null;
        }
        continue;
      }
      const t = (qx * sy - qy * sx) / den;
      const u = (qx * ry - qy * rx) / den;
      const tol = 1e-10;
      if (t < -tol || t > 1 + tol || u < -tol || u > 1 + tol) continue;
      // Touching at a corner, or a corner on an edge.
      if (t < tol || t > 1 - tol || u < tol || u > 1 - tol) return null;
      const p: Point = [a[0] + rx * t, a[1] + ry * t];
      const ns = mk(p, true);
      const nc = mk(p, true);
      ns.other = nc;
      nc.other = ns;
      sEdges[i]!.push({ t, node: ns });
      cEdges[j]!.push({ t: u, node: nc });
    }
  }
  const ring = (pts: readonly Point[], edges: { t: number; node: Node }[][]): Node[] => {
    const nodes: Node[] = [];
    pts.forEach((p, i) => {
      nodes.push(mk(p, false));
      for (const e of edges[i]!.sort((x, y) => x.t - y.t)) nodes.push(e.node);
    });
    nodes.forEach((n, i) => {
      n.next = nodes[(i + 1) % nodes.length]!;
      n.prev = nodes[(i - 1 + nodes.length) % nodes.length]!;
    });
    return nodes;
  };
  const sNodes = ring(subject, sEdges);
  const cNodes = ring(clip, cEdges);
  const crossingsFound = sNodes.filter((n) => n.cross);
  if (!crossingsFound.length) {
    if (subject.every((p) => inside(p, clip))) return [subject.map((p) => [p[0], p[1]] as Point)];
    if (clip.every((p) => inside(p, subject))) return [clip.map((p) => [p[0], p[1]] as Point)];
    return [];
  }
  let entry = !inside(subject[0]!, clip);
  for (const n of sNodes)
    if (n.cross) {
      n.entry = entry;
      entry = !entry;
    }
  entry = !inside(clip[0]!, subject);
  for (const n of cNodes)
    if (n.cross) {
      n.entry = entry;
      entry = !entry;
    }
  const out: Point[][] = [];
  for (const start of crossingsFound) {
    if (start.seen) continue;
    const poly: Point[] = [];
    let cur: Node = start;
    for (let guard = 0; guard < 4 * (sNodes.length + cNodes.length); guard++) {
      cur.seen = true;
      cur.other!.seen = true;
      poly.push(cur.p);
      const forward = cur.entry;
      do {
        cur = forward ? cur.next : cur.prev;
        if (!cur.cross) poly.push(cur.p);
      } while (!cur.cross);
      cur = cur.other!;
      if (cur.seen) break;
    }
    if (poly.length >= 3) out.push(poly);
  }
  return out;
}

/**
 * The parts of a polygon inside another (both simple polygons, either may be concave): one ring per
 * part. A corner lying exactly on the other's edge is handled by nudging the shape a hair's width
 * (a hundred-millionth of the sheet's size) and putting the corners back afterwards.
 */
export function clipPolygon(subject: readonly Point[], outline: readonly Point[]): Point[][] {
  if (subject.length < 3 || outline.length < 3) return [];
  // A loop, not Math.max(...): a spread of a hundred thousand points overflows the stack.
  let span = 1;
  for (const poly of [subject, outline])
    for (const p of poly) {
      if (!Number.isFinite(p[0]) || !Number.isFinite(p[1])) return [];
      span = Math.max(span, Math.abs(p[0]), Math.abs(p[1]));
    }
  // Crossing tests multiply two edge vectors (each up to 2·span), so keep 8·span² in range.
  if (!Number.isFinite(8 * span * span)) return [];
  const rings = clipPolygonChecked(subject, outline, span);
  // Never hand back a point that is not a number (an overflow inside the clip): give nothing at all.
  return rings.every((r) => r.every((p) => Number.isFinite(p[0]) && Number.isFinite(p[1]))) ? rings : [];
}

function clipPolygonChecked(subject: readonly Point[], outline: readonly Point[], span: number): Point[][] {
  const eps = span * 1e-12;
  const nudges: Point[] = [[0, 0], [1, 0.618], [-0.707, 1], [0.31, -1], [-1, -0.4], [0.9, 0.9]];
  for (const [nx, ny] of nudges) {
    const h = span * 1e-8;
    const moved = nx || ny ? subject.map(([x, y]) => [x + nx * h, y + ny * h] as Point) : subject;
    const rings = greinerHormann(moved, outline, eps);
    if (!rings) continue;
    if (!nx && !ny) return rings;
    // Put back what the nudge moved: the shape's own corners, and points on the outline's edge.
    const snap = (p: Point): Point => {
      for (const q of subject) if (Math.abs(q[0] + nx * h - p[0]) < 4 * h && Math.abs(q[1] + ny * h - p[1]) < 4 * h) return [q[0], q[1]];
      for (const q of outline) if (Math.abs(q[0] - p[0]) < 4 * h && Math.abs(q[1] - p[1]) < 4 * h) return [q[0], q[1]];
      return p;
    };
    return rings.map((r) => dedupe(r.map(snap))).filter((r) => r.length >= 3 && Math.abs(polygonArea(r)) > h);
  }
  return [];
}

function dedupe(r: Point[]): Point[] {
  const out: Point[] = [];
  for (const p of r) {
    const last = out[out.length - 1];
    if (!last || last[0] !== p[0] || last[1] !== p[1]) out.push(p);
  }
  while (out.length > 1 && out[0]![0] === out[out.length - 1]![0] && out[0]![1] === out[out.length - 1]![1]) out.pop();
  return out;
}

/** A point inside a ring (not on its edge): the middle of the widest run of a horizontal line through it. */
function interiorPoint(r: readonly Point[]): Point {
  const ys = r.map((p) => p[1]).sort((a, b) => a - b);
  let best: Point = r[0]!;
  let bestW = -1;
  for (let k = 0; k + 1 < ys.length; k++) {
    const y = (ys[k]! + ys[k + 1]!) / 2;
    if (ys[k + 1]! - ys[k]! < 1e-12) continue;
    const xs: number[] = [];
    for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
      const a = r[j]!;
      const b = r[i]!;
      if (a[1] > y !== b[1] > y) xs.push(a[0] + ((y - a[1]) * (b[0] - a[0])) / (b[1] - a[1]));
    }
    xs.sort((a, b) => a - b);
    for (let i = 0; i + 1 < xs.length; i += 2)
      if (xs[i + 1]! - xs[i]! > bestW) {
        bestW = xs[i + 1]! - xs[i]!;
        best = [(xs[i]! + xs[i + 1]!) / 2, y];
      }
  }
  return best;
}

/** One piece of a markup cut at a portal's edge: its points, and cutouts for an area. */
export interface ClipPiece {
  points: Point[];
  holes?: Point[][];
}

/**
 * The pieces of a markup inside a portal's outline (same coordinates): paths are cut into the
 * runs inside, areas into the parts inside (their cutouts cut too), counts keep the items inside.
 * Null when the markup cannot be cut (see `canClip`); empty when nothing of it is inside.
 */
export function clipMarkup(m: Pick<Markup, 'type' | 'points'> & Partial<Pick<Markup, 'holes' | 'bulges' | 'holeBulges' | 'curves' | 'holeCurves'>>, outline: readonly Point[]): ClipPiece[] | null {
  if (!canClip(m)) return null;
  if (m.type === 'count') {
    if (outline.length < 3) return [];
    const kept = m.points.filter((p) => inside(p, outline) || onBoundary(p, outline));
    return kept.length ? [{ points: kept }] : [];
  }
  if (CLIP_AS_PATH.has(m.type)) return clipPath(m.points, outline).map((points) => ({ points }));
  const rings = clipPolygon(m.points, outline);
  if (!m.holes?.length) return rings.map((points) => ({ points }));
  const pieces: ClipPiece[] = rings.map((points) => ({ points }));
  for (const hole of m.holes)
    for (const h of clipPolygon(hole, outline)) {
      const at = interiorPoint(h);
      // A cutout beside every piece belongs to none of them: dropped, not given to the first.
      const home = pieces.find((p) => inside(at, p.points));
      if (home) (home.holes ??= []).push(h);
    }
  return pieces;
}

