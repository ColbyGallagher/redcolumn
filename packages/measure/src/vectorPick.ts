import type { Pt } from './measure.ts';
import { segmentDistance, type SnapIndex } from './snap.ts';

export type VectorPickKind = 'single' | 'chain' | 'loop';

export interface VectorPickCandidate {
  kind: VectorPickKind;
  /**
   * Ordered vertices in page space. When `closed` is true, the closing segment connects
   * `points[points.length - 1]` back to `points[0]` (the first point is not duplicated at the end).
   */
  points: Pt[];
  /** True when the end of the path meets the start within endpoint tolerance. */
  closed: boolean;
  /** Number of raw PDF segments combined into this candidate. */
  segmentCount: number;
}

export interface VectorPickResult {
  /** Index of the closest visible PDF segment under the cursor. */
  seed: number;
  /** Distinct candidates in Tab-cycle order: single -> chain -> loop. */
  candidates: VectorPickCandidate[];
}

export interface VectorPickOptions {
  /** Endpoint connection tolerance in page points. Default: 0.5 pt. */
  endpointTol?: number;
  /** Maximum turn angle (degrees) treated as straight-through across a junction. Default: 15°. */
  collinearDeg?: number;
  /** Tolerance in points for collapsing redundant collinear vertices. Default: 0.1 pt. */
  simplifyTol?: number;
  /** Upper bound on segments walked in a chain or loop (guards dense hatches). Default: 500. */
  maxSegments?: number;
}

interface DirectedSeg {
  seg: number;
  ax: number;
  ay: number;
  bx: number;
  by: number;
  dx: number;
  dy: number;
  len: number;
  curve: boolean;
}

const MIN_SEG_LEN = 0.25;
const TWO_PI = Math.PI * 2;
/** Maximum length (pt) of an individual segment to be treated as part of a baked dashed line. */
const MAX_DASH_LEN = 40;
/** Maximum gap (pt) bridged between consecutive collinear dashes. */
const MAX_DASH_GAP = 24;
/** Maximum perpendicular offset (pt) for a dash to be considered collinear with the line axis. */
const DASH_LATERAL_TOL = 0.6;
/** Cosine of 5°: strict angular alignment for bridging collinear dashes. */
const COS_DASH_COLLINEAR = Math.cos((5 * Math.PI) / 180);

function segCoords(s: Float32Array, i: number): [number, number, number, number] {
  const o = i * 4;
  return [s[o]!, s[o + 1]!, s[o + 2]!, s[o + 3]!];
}

function makeDirected(s: Float32Array, curves: Uint8Array | undefined, seg: number, reverse: boolean): DirectedSeg | null {
  const [x1, y1, x2, y2] = segCoords(s, seg);
  const ax = reverse ? x2 : x1;
  const ay = reverse ? y2 : y1;
  const bx = reverse ? x1 : x2;
  const by = reverse ? y1 : y2;
  const len = Math.hypot(bx - ax, by - ay);
  if (len < MIN_SEG_LEN) return null;
  return { seg, ax, ay, bx, by, dx: (bx - ax) / len, dy: (by - ay) / len, len, curve: curves?.[seg] === 1 };
}

function reverseDirected(d: DirectedSeg): DirectedSeg {
  return { seg: d.seg, ax: d.bx, ay: d.by, bx: d.ax, by: d.ay, dx: -d.dx, dy: -d.dy, len: d.len, curve: d.curve };
}

function samePoint(ax: number, ay: number, bx: number, by: number, eps: number): boolean {
  return Math.hypot(ax - bx, ay - by) <= eps;
}

function sameSegment(a: DirectedSeg, b: DirectedSeg, eps: number): boolean {
  return (
    (samePoint(a.ax, a.ay, b.ax, b.ay, eps) && samePoint(a.bx, a.by, b.bx, b.by, eps)) ||
    (samePoint(a.ax, a.ay, b.bx, b.by, eps) && samePoint(a.bx, a.by, b.ax, b.ay, eps))
  );
}

/**
 * Finds all non-visited, non-degenerate visible segments that start at `(px, py)` within `eps`,
 * deduplicating coincident overlapping segments so double-drawn CAD lines do not look like branches.
 */
function outgoingFrom(
  index: SnapIndex,
  px: number,
  py: number,
  eps: number,
  visited: ReadonlySet<number>,
  excludeSegs?: readonly DirectedSeg[],
): DirectedSeg[] {
  const s = index.segments;
  const curves = index.curves;
  const near = index.segmentsInBox(px - eps, py - eps, px + eps, py + eps, true);
  const out: DirectedSeg[] = [];
  for (const j of near) {
    if (visited.has(j)) continue;
    const [x1, y1, x2, y2] = segCoords(s, j);
    const d1 = Math.hypot(x1 - px, y1 - py);
    const d2 = Math.hypot(x2 - px, y2 - py);
    if (d1 > eps && d2 > eps) continue;
    const dir = makeDirected(s, curves, j, d2 < d1);
    if (!dir) continue;
    if (excludeSegs?.some((e) => sameSegment(e, dir, eps))) continue;
    // Deduplicate coincident overlapping outgoing segments, keeping the longer one if endpoints match.
    const dupIdx = out.findIndex((o) => sameSegment(o, dir, eps));
    if (dupIdx >= 0) {
      if (dir.len > out[dupIdx]!.len) out[dupIdx] = dir;
      continue;
    }
    out.push(dir);
  }
  return out;
}

/** Marks `seg` and any coincident duplicate segments at its endpoints as visited. */
function markWithDuplicates(index: SnapIndex, d: DirectedSeg, eps: number, visited: Set<number>) {
  visited.add(d.seg);
  const s = index.segments;
  const curves = index.curves;
  for (const j of index.segmentsInBox(d.ax - eps, d.ay - eps, d.ax + eps, d.ay + eps, true)) {
    if (visited.has(j)) continue;
    const other = makeDirected(s, curves, j, false);
    if (other && sameSegment(d, other, eps)) visited.add(j);
  }
}

/** Expands a curve segment into its full contiguous flattened Bézier run (matching `SnapIndex.fitCircles`). */
function expandCurveRun(index: SnapIndex, seed: number): DirectedSeg[] {
  const s = index.segments;
  const curves = index.curves!;
  const n = index.size;
  let first = seed;
  while (
    first > 0 &&
    curves[first - 1] === 1 &&
    index.paper?.[first - 1] !== 1 &&
    Math.abs(s[(first - 1) * 4 + 2]! - s[first * 4]!) < 1e-2 &&
    Math.abs(s[(first - 1) * 4 + 3]! - s[first * 4 + 1]!) < 1e-2
  ) {
    first--;
  }
  let last = seed;
  while (
    last + 1 < n &&
    curves[last + 1] === 1 &&
    index.paper?.[last + 1] !== 1 &&
    Math.abs(s[last * 4 + 2]! - s[(last + 1) * 4]!) < 1e-2 &&
    Math.abs(s[last * 4 + 3]! - s[(last + 1) * 4 + 1]!) < 1e-2
  ) {
    last++;
  }
  const run: DirectedSeg[] = [];
  for (let k = first; k <= last; k++) {
    const d = makeDirected(s, curves, k, false);
    if (d) run.push(d);
  }
  return run;
}

/** Converts an ordered list of directed segments into a cleaned `VectorPickCandidate`. */
function buildCandidate(
  kind: VectorPickKind,
  segs: readonly DirectedSeg[],
  eps: number,
  simplifyTol: number,
): VectorPickCandidate {
  const first = segs[0]!;
  const last = segs[segs.length - 1]!;
  const closed = segs.length >= 2 && samePoint(first.ax, first.ay, last.bx, last.by, eps);
  const raw: Pt[] = [[first.ax, first.ay]];
  const isCurveVertex: boolean[] = [first.curve];
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i]!;
    if (closed && i === segs.length - 1) break;
    raw.push([seg.bx, seg.by]);
    isCurveVertex.push(seg.curve || (i + 1 < segs.length && segs[i + 1]!.curve));
  }
  const points = collapseCollinear(raw, isCurveVertex, closed, simplifyTol);
  return { kind, points, closed: closed && points.length >= 3, segmentCount: segs.length };
}

/** Drops intermediate straight-line vertices that lie within `tol` of the chord between their neighbors. */
function collapseCollinear(pts: readonly Pt[], keepCurve: readonly boolean[], closed: boolean, tol: number): Pt[] {
  if (pts.length <= 2) return [...pts];
  const out: Pt[] = [];
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    if (!closed && (i === 0 || i === n - 1)) {
      out.push(pts[i]!);
      continue;
    }
    if (keepCurve[i]) {
      out.push(pts[i]!);
      continue;
    }
    const prev = out.length > 0 ? out[out.length - 1]! : pts[(i - 1 + n) % n]!;
    const cur = pts[i]!;
    const next = pts[(i + 1) % n]!;
    const { d } = segmentDistance(cur, prev[0], prev[1], next[0], next[1]);
    if (d > tol) out.push(cur);
  }
  // If closed, also check if the first vertex became collinear between the last and second kept vertices.
  if (closed && out.length >= 4 && !keepCurve[0]) {
    const { d } = segmentDistance(out[0]!, out[out.length - 1]![0], out[out.length - 1]![1], out[1]![0], out[1]![1]);
    if (d <= tol) out.shift();
  }
  return out.length >= 2 ? out : [...pts];
}

/** Line-line intersection of two infinite lines defined by directed segments, or null if parallel. */
function intersectLines(a: DirectedSeg, b: DirectedSeg): Pt | null {
  const den = a.dx * b.dy - a.dy * b.dx;
  if (Math.abs(den) < 1e-6) return null;
  const rx = b.ax - a.ax;
  const ry = b.ay - a.ay;
  const t = (rx * b.dy - ry * b.dx) / den;
  return [a.ax + t * a.dx, a.ay + t * a.dy];
}

/**
 * Finds the immediately next collinear dash ahead of `(px, py)` along unit direction `(dx, dy)`
 * with forward gap in `[minGap, maxGap]` and lateral offset within `DASH_LATERAL_TOL`.
 */
function nextCollinearDash(
  index: SnapIndex,
  px: number,
  py: number,
  dx: number,
  dy: number,
  minGap: number,
  maxGap: number,
  visited: ReadonlySet<number>,
): { seg: DirectedSeg; gap: number } | null {
  const s = index.segments;
  const curves = index.curves;
  const ex = px + dx * maxGap;
  const ey = py + dy * maxGap;
  const pad = DASH_LATERAL_TOL + 1;
  const near = index.segmentsInBox(
    Math.min(px, ex) - pad,
    Math.min(py, ey) - pad,
    Math.max(px, ex) + pad,
    Math.max(py, ey) + pad,
    true,
  );
  let best: { seg: DirectedSeg; gap: number } | null = null;
  for (const j of near) {
    if (visited.has(j) || curves?.[j] === 1) continue;
    const raw = makeDirected(s, curves, j, false);
    if (!raw || raw.len > MAX_DASH_LEN) continue;
    const dot = raw.dx * dx + raw.dy * dy;
    if (Math.abs(dot) < COS_DASH_COLLINEAR) continue;
    const oriented = dot >= 0 ? raw : reverseDirected(raw);
    const tA = (oriented.ax - px) * dx + (oriented.ay - py) * dy;
    const tB = (oriented.bx - px) * dx + (oriented.by - py) * dy;
    if (tA < minGap || tA > maxGap || tB <= tA) continue;
    const perpA = Math.abs((oriented.ax - px) * -dy + (oriented.ay - py) * dx);
    const perpB = Math.abs((oriented.bx - px) * -dy + (oriented.by - py) * dx);
    if (perpA > DASH_LATERAL_TOL || perpB > DASH_LATERAL_TOL) continue;
    if (!best || tA < best.gap) best = { seg: oriented, gap: tA };
  }
  return best;
}

/**
 * Bridges a baked straight dashed line (e.g. CAD-exported dashes or dash-dot centerlines)
 * extending outward from `start` in one or both directions. Returns null if the evidence does
 * not look like a repeating dashed line (so solid walls across a doorway are never bridged).
 */
function bridgeDashedRun(
  index: SnapIndex,
  start: DirectedSeg,
  eps: number,
  maxSegments: number,
  baseVisited?: ReadonlySet<number>,
  bothDirections = true,
): { segs: DirectedSeg[]; dashGap: number } | null {
  if (start.curve || start.len > MAX_DASH_LEN) return null;
  const visited = new Set<number>(baseVisited);
  markWithDuplicates(index, start, eps, visited);
  const segs: DirectedSeg[] = [start];
  const gaps: number[] = [];

  const avgGap = () => gaps.reduce((sum, g) => sum + g, 0) / gaps.length;

  const extend = (forward: boolean) => {
    while (segs.length < maxSegments) {
      const tip = forward ? segs[segs.length - 1]! : segs[0]!;
      const px = forward ? tip.bx : tip.ax;
      const py = forward ? tip.by : tip.ay;
      const dx = forward ? tip.dx : -tip.dx;
      const dy = forward ? tip.dy : -tip.dy;

      // If a touching collinear segment exists, absorb it directly without counting a gap.
      const touching = outgoingFrom(index, px, py, eps, visited, [tip]);
      if (touching.length === 1 && !touching[0]!.curve && touching[0]!.len <= MAX_DASH_LEN && dx * touching[0]!.dx + dy * touching[0]!.dy >= COS_DASH_COLLINEAR) {
        markWithDuplicates(index, touching[0]!, eps, visited);
        if (forward) segs.push(touching[0]!);
        else segs.unshift(reverseDirected(touching[0]!));
        continue;
      }

      const ref = gaps.length > 0 ? avgGap() : null;
      const minGap = ref !== null ? Math.max(eps, ref * 0.3) : eps;
      const maxGap = ref !== null
        ? Math.min(MAX_DASH_GAP, ref * 2.5 + 1.5)
        : Math.min(MAX_DASH_GAP, Math.max(8, start.len * 2.5));
      const hit = nextCollinearDash(index, px, py, dx, dy, minGap, maxGap, visited);
      if (!hit) break;
      gaps.push(hit.gap);
      markWithDuplicates(index, hit.seg, eps, visited);
      if (forward) segs.push(hit.seg);
      else segs.unshift(reverseDirected(hit.seg));
    }
  };

  extend(true);
  if (bothDirections) extend(false);

  if (gaps.length === 0) return null;
  // Require at least 3 dashes, or 2 short dashes with a tight gap (guards against bridging doorways).
  if (segs.length === 2) {
    const [a, b] = segs as [DirectedSeg, DirectedSeg];
    const g = gaps[0]!;
    if (a.len > 24 || b.len > 24 || g > Math.max(6, Math.min(a.len, b.len) * 1.5)) return null;
  }
  return { segs, dashGap: avgGap() };
}

/** Collapses a straight collinear run of dashes into one clean directed segment from start to end. */
function collapseStraightRun(segs: readonly DirectedSeg[]): DirectedSeg {
  const first = segs[0]!;
  const last = segs[segs.length - 1]!;
  const len = Math.hypot(last.bx - first.ax, last.by - first.ay) || 1;
  return {
    seg: first.seg,
    ax: first.ax,
    ay: first.ay,
    bx: last.bx,
    by: last.by,
    dx: (last.bx - first.ax) / len,
    dy: (last.by - first.ay) / len,
    len,
    curve: false,
  };
}

/** Step 1: single segment (or contiguous curve run, unbranched collinear split, or baked dashed line). */
function pickSingleSegments(
  index: SnapIndex,
  seed: number,
  eps: number,
  cosCollinear: number,
  maxSegments: number,
): { segs: DirectedSeg[]; rawSegIds: number[]; dashGap: number } {
  if (index.curves?.[seed] === 1) {
    const run = expandCurveRun(index, seed);
    if (run.length > 0) return { segs: run, rawSegIds: run.map((r) => r.seg), dashGap: 0 };
  }
  const start = makeDirected(index.segments, index.curves, seed, false);
  if (!start) return { segs: [], rawSegIds: [], dashGap: 0 };
  const visited = new Set<number>();
  markWithDuplicates(index, start, eps, visited);
  const segs: DirectedSeg[] = [start];

  const extend = (forward: boolean) => {
    while (segs.length < maxSegments) {
      const tip = forward ? segs[segs.length - 1]! : segs[0]!;
      const px = forward ? tip.bx : tip.ax;
      const py = forward ? tip.by : tip.ay;
      const inDx = forward ? tip.dx : -tip.dx;
      const inDy = forward ? tip.dy : -tip.dy;
      const nexts = outgoingFrom(index, px, py, eps, visited, [tip]);
      // Only merge unbranched collinear splits in single-line mode.
      if (nexts.length !== 1) break;
      const cand = nexts[0]!;
      if (cand.curve) break;
      if (inDx * cand.dx + inDy * cand.dy < cosCollinear) break;
      markWithDuplicates(index, cand, eps, visited);
      if (forward) segs.push(cand);
      else segs.unshift(reverseDirected(cand));
    }
  };

  extend(true);
  extend(false);

  // If the hovered segment is a short straight segment, check whether it belongs to a baked dashed line.
  if (segs.length === 1 && start.len <= MAX_DASH_LEN) {
    const dashed = bridgeDashedRun(index, start, eps, maxSegments);
    if (dashed) {
      return {
        segs: [collapseStraightRun(dashed.segs)],
        rawSegIds: dashed.segs.map((d) => d.seg),
        dashGap: dashed.dashGap,
      };
    }
  }

  return { segs, rawSegIds: segs.map((d) => d.seg), dashGap: 0 };
}

/** Finds a non-collinear dashed corner continuation near `(px, py)` within `cornerRadius`. */
function findDashedCorner(
  index: SnapIndex,
  tip: DirectedSeg,
  forward: boolean,
  cornerRadius: number,
  cosCollinear: number,
  eps: number,
  visited: ReadonlySet<number>,
): { corner: Pt; nextSeed: DirectedSeg } | null {
  const px = forward ? tip.bx : tip.ax;
  const py = forward ? tip.by : tip.ay;
  const inDx = forward ? tip.dx : -tip.dx;
  const inDy = forward ? tip.dy : -tip.dy;
  const s = index.segments;
  const curves = index.curves;
  const near = index.segmentsInBox(px - cornerRadius, py - cornerRadius, px + cornerRadius, py + cornerRadius, true);
  let best: { corner: Pt; nextSeed: DirectedSeg; score: number } | null = null;
  for (const j of near) {
    if (visited.has(j) || curves?.[j] === 1) continue;
    const cand = makeDirected(s, curves, j, false);
    if (!cand || cand.len > MAX_DASH_LEN) continue;
    if (Math.abs(inDx * cand.dx + inDy * cand.dy) >= cosCollinear) continue;
    const corner = intersectLines(tip, cand);
    if (!corner) continue;
    // Corner must lie near the tip (slightly behind or ahead along the tip's line).
    const tipDist = Math.hypot(corner[0] - px, corner[1] - py);
    if (tipDist > cornerRadius) continue;
    const tipAhead = (corner[0] - px) * inDx + (corner[1] - py) * inDy;
    if (tipAhead < -eps) continue;
    // Orient `cand` so it points AWAY from `corner`, and its start is within `cornerRadius` of `corner`.
    const d1 = Math.hypot(cand.ax - corner[0], cand.ay - corner[1]);
    const d2 = Math.hypot(cand.bx - corner[0], cand.by - corner[1]);
    const oriented = d2 < d1 ? reverseDirected(cand) : cand;
    const startDist = Math.min(d1, d2);
    if (startDist > cornerRadius) continue;
    const awayDot = (oriented.bx - corner[0]) * oriented.dx + (oriented.by - corner[1]) * oriented.dy;
    if (awayDot <= 0) continue;
    const score = tipDist + startDist;
    if (!best || score < best.score) best = { corner, nextSeed: oriented, score };
  }
  return best ? { corner: best.corner, nextSeed: best.nextSeed } : null;
}

/** Replaces the start or end point of a directed segment (used to miter dashed corners). */
function withEndpoint(d: DirectedSeg, end: 'a' | 'b', p: Pt): DirectedSeg {
  const ax = end === 'a' ? p[0] : d.ax;
  const ay = end === 'a' ? p[1] : d.ay;
  const bx = end === 'b' ? p[0] : d.bx;
  const by = end === 'b' ? p[1] : d.by;
  const len = Math.hypot(bx - ax, by - ay) || 1;
  return { ...d, ax, ay, bx, by, dx: (bx - ax) / len, dy: (by - ay) / len, len };
}

/** Step 2: connected chain walking both ends; continues straight through T/X-junctions when unambiguous. */
function pickChainSegments(
  index: SnapIndex,
  base: readonly DirectedSeg[],
  baseRawIds: readonly number[],
  dashGap: number,
  eps: number,
  cosCollinear: number,
  maxSegments: number,
): DirectedSeg[] {
  const segs: DirectedSeg[] = [...base];
  const visited = new Set<number>(baseRawIds);
  for (const d of segs) markWithDuplicates(index, d, eps, visited);
  const cornerRadius = dashGap > 0 ? Math.min(MAX_DASH_GAP, dashGap * 2 + 2) : 0;

  const isClosedNow = () => segs.length >= 2 && samePoint(segs[0]!.ax, segs[0]!.ay, segs[segs.length - 1]!.bx, segs[segs.length - 1]!.by, eps);

  const walk = (forward: boolean) => {
    while (segs.length < maxSegments && !isClosedNow()) {
      const tip = forward ? segs[segs.length - 1]! : segs[0]!;
      const px = forward ? tip.bx : tip.ax;
      const py = forward ? tip.by : tip.ay;
      const inDx = forward ? tip.dx : -tip.dx;
      const inDy = forward ? tip.dy : -tip.dy;
      const nexts = outgoingFrom(index, px, py, eps, visited, [tip]);

      if (nexts.length === 0) {
        if (cornerRadius <= 0) break;
        // Check if this dashed leg closes back onto the opposite end of the chain.
        if (segs.length >= 3) {
          const other = forward ? segs[0]! : segs[segs.length - 1]!;
          const c = intersectLines(tip, other);
          if (c) {
            const ox = forward ? other.ax : other.bx;
            const oy = forward ? other.ay : other.by;
            if (Math.hypot(c[0] - px, c[1] - py) <= cornerRadius && Math.hypot(c[0] - ox, c[1] - oy) <= cornerRadius) {
              if (forward) {
                segs[segs.length - 1] = withEndpoint(tip, 'b', c);
                segs[0] = withEndpoint(other, 'a', c);
              } else {
                segs[0] = withEndpoint(tip, 'a', c);
                segs[segs.length - 1] = withEndpoint(other, 'b', c);
              }
              break;
            }
          }
        }
        // Otherwise look for a dashed corner turning onto a new dashed leg.
        const turn = findDashedCorner(index, tip, forward, cornerRadius, cosCollinear, eps, visited);
        if (!turn) break;
        const bridged = bridgeDashedRun(index, turn.nextSeed, eps, maxSegments - segs.length, visited, false);
        const legSegs = bridged ? bridged.segs : [turn.nextSeed];
        for (const d of legSegs) markWithDuplicates(index, d, eps, visited);
        const collapsed = withEndpoint(collapseStraightRun(legSegs), 'a', turn.corner);
        if (forward) {
          segs[segs.length - 1] = withEndpoint(tip, 'b', turn.corner);
          segs.push(collapsed);
        } else {
          segs[0] = withEndpoint(tip, 'a', turn.corner);
          segs.unshift(reverseDirected(collapsed));
        }
        continue;
      }

      let chosen: DirectedSeg | null = null;
      if (nexts.length === 1) {
        chosen = nexts[0]!;
      } else {
        // At a T-junction or X-crossing, follow a unique straight-through continuation.
        let bestDot = -Infinity;
        let secondDot = -Infinity;
        let best: DirectedSeg | null = null;
        for (const c of nexts) {
          const dot = inDx * c.dx + inDy * c.dy;
          if (dot > bestDot) {
            secondDot = bestDot;
            bestDot = dot;
            best = c;
          } else if (dot > secondDot) {
            secondDot = dot;
          }
        }
        if (best && bestDot >= cosCollinear && bestDot - secondDot > 0.01) {
          chosen = best;
        }
      }

      if (!chosen) break;
      markWithDuplicates(index, chosen, eps, visited);
      if (forward) segs.push(chosen);
      else segs.unshift(reverseDirected(chosen));
    }
  };

  walk(true);
  if (!isClosedNow()) walk(false);
  return segs;
}

/**
 * Step 3: planar wall-follower loop trace. Starting from `seed`, turns consistently sharpest-left
 * or sharpest-right at every junction to trace a closed room/face boundary around the seed edge.
 */
function traceFaceLoop(
  index: SnapIndex,
  seedSeg: DirectedSeg,
  turn: 'left' | 'right',
  eps: number,
  maxSegments: number,
): DirectedSeg[] | null {
  const segs: DirectedSeg[] = [seedSeg];
  const visited = new Set<number>();
  markWithDuplicates(index, seedSeg, eps, visited);
  const startX = seedSeg.ax;
  const startY = seedSeg.ay;

  while (segs.length < maxSegments) {
    const cur = segs[segs.length - 1]!;
    if (segs.length >= 3 && samePoint(cur.bx, cur.by, startX, startY, eps)) {
      return segs;
    }
    const nexts = outgoingFrom(index, cur.bx, cur.by, eps, visited, [cur]);
    if (nexts.length === 0) return null;

    let chosen: DirectedSeg;
    if (nexts.length === 1) {
      chosen = nexts[0]!;
    } else {
      // Measure angle swept clockwise from the reverse of the incoming direction.
      // Smallest positive cw angle = sharpest right turn (clockwise face in y-down page space);
      // largest cw angle = sharpest left turn (counter-clockwise face).
      const backAngle = Math.atan2(-cur.dy, -cur.dx);
      let best = nexts[0]!;
      let bestScore = turn === 'right' ? Infinity : -Infinity;
      for (const c of nexts) {
        const outAngle = Math.atan2(c.dy, c.dx);
        let cw = (outAngle - backAngle) % TWO_PI;
        if (cw <= 1e-6) cw += TWO_PI;
        if (turn === 'right' ? cw < bestScore : cw > bestScore) {
          bestScore = cw;
          best = c;
        }
      }
      chosen = best;
    }
    markWithDuplicates(index, chosen, eps, visited);
    segs.push(chosen);
  }
  return null;
}

function polygonArea(pts: readonly Pt[]): number {
  let sum = 0;
  for (let i = 0; i < pts.length; i++) {
    const [x1, y1] = pts[i]!;
    const [x2, y2] = pts[(i + 1) % pts.length]!;
    sum += x1 * y2 - x2 * y1;
  }
  return Math.abs(sum) / 2;
}

/** Checks whether two candidates represent the same path (up to reversal or closed-loop rotation). */
function sameCandidate(a: VectorPickCandidate, b: VectorPickCandidate, eps: number): boolean {
  if (a.closed !== b.closed || a.points.length !== b.points.length) return false;
  const n = a.points.length;
  if (n === 0) return true;
  if (!a.closed) {
    const forward = a.points.every((p, i) => samePoint(p[0], p[1], b.points[i]![0], b.points[i]![1], eps));
    if (forward) return true;
    return a.points.every((p, i) => samePoint(p[0], p[1], b.points[n - 1 - i]![0], b.points[n - 1 - i]![1], eps));
  }
  for (let shift = 0; shift < n; shift++) {
    if (!samePoint(a.points[0]![0], a.points[0]![1], b.points[shift]![0], b.points[shift]![1], eps)) continue;
    const fwd = a.points.every((p, i) => {
      const q = b.points[(shift + i) % n]!;
      return samePoint(p[0], p[1], q[0], q[1], eps);
    });
    if (fwd) return true;
    const rev = a.points.every((p, i) => {
      const q = b.points[(shift - i + n) % n]!;
      return samePoint(p[0], p[1], q[0], q[1], eps);
    });
    if (rev) return true;
  }
  return false;
}

/**
 * Picks the visible vector line under `at` (within `radius` page points) and returns up to three
 * distinct Tab-cycle candidates:
 * 1. `single` — the hovered segment (or contiguous curve / unbranched collinear split)
 * 2. `chain`  — connected polyline walking both ends (continuing straight through T-junctions)
 * 3. `loop`   — minimal closed room/face loop around the hovered edge at T-junctions
 */
export function pickVectorCandidates(
  index: SnapIndex,
  at: Pt,
  radius: number,
  options: VectorPickOptions = {},
): VectorPickResult | null {
  if (index.size === 0) return null;
  const eps = options.endpointTol ?? 0.5;
  const cosCollinear = Math.cos(((options.collinearDeg ?? 15) * Math.PI) / 180);
  const simplifyTol = options.simplifyTol ?? 0.1;
  const maxSegments = options.maxSegments ?? 500;

  // Find the closest visible, non-degenerate segment within `radius`.
  const s = index.segments;
  const near = index.segmentsInBox(at[0] - radius, at[1] - radius, at[0] + radius, at[1] + radius, true);
  let seed = -1;
  let bestDist = radius;
  for (const i of near) {
    const [x1, y1, x2, y2] = segCoords(s, i);
    if (Math.hypot(x2 - x1, y2 - y1) < MIN_SEG_LEN) continue;
    const { d } = segmentDistance(at, x1, y1, x2, y2);
    if (d <= bestDist) {
      bestDist = d;
      seed = i;
    }
  }
  if (seed < 0) return null;

  const { segs: singleSegs, rawSegIds, dashGap } = pickSingleSegments(index, seed, eps, cosCollinear, maxSegments);
  if (singleSegs.length === 0) return null;
  const single = buildCandidate('single', singleSegs, eps, simplifyTol);
  const candidates: VectorPickCandidate[] = [single];

  const chainSegs = pickChainSegments(index, singleSegs, rawSegIds, dashGap, eps, cosCollinear, maxSegments);
  const chain = buildCandidate('chain', chainSegs, eps, simplifyTol);
  if (!sameCandidate(chain, single, eps)) {
    candidates.push(chain);
  }

  // Try tracing a closed room/face loop on both sides of the seed segment; prefer the smaller
  // distinct closed loop (an enclosed room rather than the outer building perimeter).
  const seedDir = makeDirected(s, index.curves, seed, false);
  if (seedDir) {
    const loopOptions: { candidate: VectorPickCandidate; area: number }[] = [];
    for (const turn of ['left', 'right'] as const) {
      const loopSegs = traceFaceLoop(index, seedDir, turn, eps, maxSegments);
      if (!loopSegs) continue;
      const cand = buildCandidate('loop', loopSegs, eps, simplifyTol);
      if (!cand.closed || cand.points.length < 3) continue;
      if (candidates.some((existing) => sameCandidate(existing, cand, eps))) continue;
      const area = polygonArea(cand.points);
      if (area > 1) loopOptions.push({ candidate: cand, area });
    }
    if (loopOptions.length > 0) {
      loopOptions.sort((a, b) => a.area - b.area);
      candidates.push(loopOptions[0]!.candidate);
    }
  }

  return { seed, candidates };
}
