// On-screen dimensions of a selected shape drawn on a scaled page: what they read, where they sit,
// and the geometry each becomes when a new value is typed. Nothing here is saved with the markup.
import { formatLength, pageLengthFor, realLengthAlong, type Scale } from '@nb/measure';
import { circleBox, polarPoint, resizedBox, segmentPolar } from './geometry';
import { boundsOf, rotatePoint, rotationCentre, type Geometry, type Markup, type Point } from './model';

export type ShapeDimensionKind = 'length' | 'angle' | 'width' | 'height' | 'radius';

export interface ShapeDimension {
  /** Names the dimension on its markup, e.g. "angle:1". */
  key: string;
  kind: ShapeDimensionKind;
  /** The segment a length or angle belongs to (from point `segment` to the next). */
  segment: number;
  text: string;
  /** The value alone, as an editor starts with it. */
  value: string;
  /** The middle of the text, in page points. */
  at: Point;
  /** The text's box before it is turned, in page points. */
  w: number;
  h: number;
  /** Radians the text is turned on the page, to run along its dimension line. */
  rotate: number;
  /** The unit page direction a length runs along (a separate Y scale makes it matter). */
  dir: Point;
  /** Extension and dimension lines, in page points. */
  lines: [Point, Point][];
  /** An arrowhead at `tip`, pointing along the unit direction `to`. */
  arrows: { tip: Point; to: Point }[];
  /** An angle's dashed line, pointing right from its vertex: where it is measured from. */
  reference?: [Point, Point];
  /** An angle's arc, counter-clockwise from the reference line. */
  arc?: { centre: Point; radius: number; degrees: number };
}

/** Screen pixels. */
export const DIMENSION_FONT_PX = 12;
const CHAR_PX = 7;
const BOX_H_PX = 16;
/** How far a dimension line stands off its side. */
const OFFSET_PX = 28;
/** The space between the shape and an extension line, and the line's run past the dimension line. */
const GAP_PX = 4;
const OVERRUN_PX = 5;
const ARROW_PX = 8;
const ARC_PX = 26;
/** How far the dashed reference line runs past the arc. */
const REFERENCE_PX = 22;
/** Sides shorter than this on screen show no dimensions: they would cover the shape. */
const MIN_SIDE_PX = 40;

const SEGMENTED = new Set<Markup['type']>(['line', 'arrow', 'polyline', 'polygon']);

function lengthText(points: number, dir: Point, scale: Scale): string {
  return formatLength(realLengthAlong(scale, dir[0] * points, dir[1] * points), scale);
}

const plus = (p: Point, v: Point, by: number): Point => [p[0] + v[0] * by, p[1] + v[1] * by];

const textWidth = (text: string, zoom: number) => (text.length * CHAR_PX + 8) / zoom;

/** The turn that runs text along `v` without putting it upside down. */
function readable(v: Point): number {
  const a = Math.atan2(v[1], v[0]);
  if (a > Math.PI / 2 + 1e-9) return a - Math.PI;
  return a <= -Math.PI / 2 + 1e-9 ? a + Math.PI : a;
}

type Named = Pick<ShapeDimension, 'kind' | 'segment' | 'text' | 'value' | 'dir'>;

/** A drafting dimension of the side `a`-`b`, standing off it towards the unit direction `out`. */
function linear(d: Named, a: Point, b: Point, out: Point, zoom: number): ShapeDimension {
  const px = 1 / zoom;
  const from = plus(a, out, OFFSET_PX * px);
  const to = plus(b, out, OFFSET_PX * px);
  const length = Math.hypot(to[0] - from[0], to[1] - from[1]);
  const along: Point = [(to[0] - from[0]) / length, (to[1] - from[1]) / length];
  const w = textWidth(d.text, zoom);
  const h = BOX_H_PX * px;
  const middle: Point = [(from[0] + to[0]) / 2, (from[1] + to[1]) / 2];
  // Text too long to sit between the arrowheads goes just beyond the line.
  const at = w + 2 * ARROW_PX * px > length ? plus(middle, out, h) : middle;
  const extension = (p: Point): [Point, Point] => [plus(p, out, GAP_PX * px), plus(p, out, (OFFSET_PX + OVERRUN_PX) * px)];
  return {
    ...d,
    key: `${d.kind}:${d.segment}`,
    at,
    w,
    h,
    rotate: readable(along),
    lines: [extension(a), extension(b), [from, to]],
    arrows: [
      { tip: from, to: [-along[0], -along[1]] },
      { tip: to, to: along },
    ],
  };
}

/** Whether two texts' page boxes (the upright box round a turned one) cover each other. */
function overlaps(a: Pick<ShapeDimension, 'at' | 'w' | 'h' | 'rotate'>, b: ShapeDimension): boolean {
  const half = (d: typeof a): Point => {
    const [cos, sin] = [Math.abs(Math.cos(d.rotate)), Math.abs(Math.sin(d.rotate))];
    return [(cos * d.w + sin * d.h) / 2, (sin * d.w + cos * d.h) / 2];
  };
  const [p, q] = [half(a), half(b)];
  return Math.abs(a.at[0] - b.at[0]) < p[0] + q[0] && Math.abs(a.at[1] - b.at[1]) < p[1] + q[1];
}

/** An angle at `vertex`: a dashed line pointing right and an arc from it to the side, its text clear of `taken`. */
function angular(d: Named, vertex: Point, degrees: number, zoom: number, taken: readonly ShapeDimension[]): ShapeDimension {
  const px = 1 / zoom;
  const radius = ARC_PX * px;
  const w = textWidth(d.text, zoom);
  const h = BOX_H_PX * px;
  const on = (deg: number, r: number): Point => [vertex[0] + r * Math.cos((deg * Math.PI) / 180), vertex[1] - r * Math.sin((deg * Math.PI) / 180)];
  // The text sits halfway round the arc; a narrow arc has no room, so it goes under the reference line.
  const place = (deg: number, further: number): Point => {
    const rad = (deg * Math.PI) / 180;
    return on(deg, radius + (4 + further) * px + (Math.abs(Math.cos(rad)) * w + Math.abs(Math.sin(rad)) * h) / 2);
  };
  const middle = degrees < 40 ? -30 : degrees / 2;
  // Move round the arc, then further out, until the text is clear of the others.
  const spots = [0, 18, 36].flatMap((further) => (degrees < 40 ? [-30, -60] : [0.5, 0.3, 0.7, 0.15, 0.85].map((t) => t * degrees)).map((deg) => place(deg, further)));
  const at = spots.find((spot) => !taken.some((other) => overlaps({ at: spot, w, h, rotate: 0 }, other))) ?? place(middle, 0);
  const tangent: Point = [-Math.sin((degrees * Math.PI) / 180), -Math.cos((degrees * Math.PI) / 180)];
  // Arrowheads only where the arc is long enough to hold both.
  const arrows = (radius * degrees * Math.PI) / 180 > 2 * ARROW_PX * px ? [{ tip: on(0, radius), to: [0, 1] as Point }, { tip: on(degrees, radius), to: tangent }] : [];
  return {
    ...d,
    key: `${d.kind}:${d.segment}`,
    at,
    w,
    h,
    rotate: 0,
    lines: [],
    arrows,
    reference: [vertex, on(0, radius + REFERENCE_PX * px)],
    arc: { centre: vertex, radius, degrees },
  };
}

/** The dimensions a shape shows at `zoom`; none for other markup types. */
export function shapeDimensions(m: Markup, scale: Scale, zoom: number): ShapeDimension[] {
  if (m.points.length < 2) return [];
  if (m.type === 'rect' || m.type === 'ellipse') return boxDimensions(m, scale, zoom);
  if (!SEGMENTED.has(m.type)) return [];
  const n = m.points.length;
  const closed = m.type === 'polygon' && n > 2;
  const count = closed ? n : m.type === 'polyline' || m.type === 'polygon' ? n - 1 : 1;
  const middle: Point = [m.points.reduce((s, p) => s + p[0], 0) / n, m.points.reduce((s, p) => s + p[1], 0) / n];
  const out: ShapeDimension[] = [];
  const angles: { named: Named; vertex: Point; degrees: number }[] = [];
  for (let i = 0; i < count; i++) {
    // A curved side has no single length and direction.
    if (m.bulges?.[i] || m.curves?.[i]) continue;
    const a = m.points[i]!;
    const b = m.points[(i + 1) % n]!;
    const { length, angle } = segmentPolar(a, b);
    if (length * zoom < MIN_SIDE_PX) continue;
    const dir: Point = [(b[0] - a[0]) / length, (b[1] - a[1]) / length];
    // A lone line has its length above; a longer path has each length on the outside.
    let normal: Point = [dir[1], -dir[0]];
    const inward =
      count > 1
        ? normal[0] * ((a[0] + b[0]) / 2 - middle[0]) + normal[1] * ((a[1] + b[1]) / 2 - middle[1]) < 0
        : normal[1] > 1e-9 || (Math.abs(normal[1]) <= 1e-9 && normal[0] < 0);
    if (inward) normal = [-normal[0], -normal[1]];
    const value = lengthText(length, dir, scale);
    out.push(linear({ kind: 'length', segment: i, text: value, value, dir }, a, b, normal, zoom));
    const degrees = Number(angle.toFixed(2)) % 360;
    angles.push({ named: { kind: 'angle', segment: i, text: `${degrees}°`, value: String(degrees), dir }, vertex: a, degrees });
  }
  // Angles are placed once every length is, so their text can keep clear.
  for (const { named, vertex, degrees } of angles) out.push(angular(named, vertex, degrees, zoom, out));
  return out;
}

/** Width below and height to the left (the rotate grip is above), turning with the box; a circle's radius. */
function boxDimensions(m: Markup, scale: Scale, zoom: number): ShapeDimension[] {
  const box = boundsOf(m.points.slice(0, 2));
  const turn = m.rotation ?? 0;
  const centre = rotationCentre(m);
  const place = (p: Point): Point => (turn ? rotatePoint(p, centre, turn) : p);
  const axis = (v: Point): Point => (turn ? rotatePoint(v, [0, 0], turn) : v);
  const named = (kind: ShapeDimensionKind, points: number, dir: Point, prefix = ''): Named => {
    const value = lengthText(points, dir, scale);
    return { kind, segment: 0, text: prefix + value, value, dir };
  };
  const [cx, cy] = [box.x + box.w / 2, box.y + box.h / 2];
  const ellipse = m.type === 'ellipse';
  if (ellipse && Math.abs(box.w - box.h) <= 1e-6 * Math.max(box.w, box.h, 1)) {
    return box.w * zoom < MIN_SIDE_PX ? [] : [radial(named('radius', box.w / 2, axis([1, 0]), 'R '), place([cx, cy]), box.w / 2, axis([Math.SQRT1_2, -Math.SQRT1_2]), zoom)];
  }
  const right = box.x + box.w;
  const bottom = box.y + box.h;
  // An ellipse's extension lines start where it reaches furthest, not at the empty corners.
  const [widthY, heightX] = ellipse ? [cy, cx] : [bottom, box.x];
  const out: ShapeDimension[] = [];
  if (box.w * zoom >= MIN_SIDE_PX) {
    // The dimension line stands off the bottom of the box, however far up the extension lines start.
    const d = linear(named('width', box.w, axis([1, 0])), place([box.x, bottom]), place([right, bottom]), axis([0, 1]), zoom);
    d.lines[0]![0] = place([box.x, widthY + GAP_PX / zoom]);
    d.lines[1]![0] = place([right, widthY + GAP_PX / zoom]);
    out.push(d);
  }
  if (box.h * zoom >= MIN_SIDE_PX) {
    const d = linear(named('height', box.h, axis([0, 1])), place([box.x, box.y]), place([box.x, bottom]), axis([-1, 0]), zoom);
    d.lines[0]![0] = place([heightX - GAP_PX / zoom, box.y]);
    d.lines[1]![0] = place([heightX - GAP_PX / zoom, bottom]);
    out.push(d);
  }
  return out;
}

/** A radius: from the centre to an arrowhead on the circle. */
function radial(d: Named, centre: Point, radius: number, towards: Point, zoom: number): ShapeDimension {
  const edge = plus(centre, towards, radius);
  const w = textWidth(d.text, zoom);
  const h = BOX_H_PX / zoom;
  const inside = w + (2 * ARROW_PX) / zoom <= radius;
  return {
    ...d,
    key: `${d.kind}:${d.segment}`,
    at: inside ? plus(centre, towards, radius / 2) : plus(edge, towards, w / 2 + GAP_PX / zoom),
    w,
    h,
    rotate: readable(towards),
    lines: [[centre, edge]],
    arrows: [{ tip: edge, to: towards }],
  };
}

/** The dimension whose text holds `p` (within `tolerance` page points). */
export function shapeDimensionAt(dims: readonly ShapeDimension[], p: Point, tolerance = 0): ShapeDimension | null {
  return (
    dims.find((d) => {
      const [x, y] = [p[0] - d.at[0], p[1] - d.at[1]];
      const [cos, sin] = [Math.cos(d.rotate), Math.sin(d.rotate)];
      return Math.abs(x * cos + y * sin) <= d.w / 2 + tolerance && Math.abs(y * cos - x * sin) <= d.h / 2 + tolerance;
    }) ?? null
  );
}

/**
 * The geometry that gives `dim` a new value: meters for a length, degrees (counter-clockwise from
 * pointing right) for an angle. A line's start and a box's first corner stay put (a circle's
 * centre does). A polyline's later points move along; a polygon moves only the side's end corner.
 */
export function withShapeDimension(m: Markup, dim: Pick<ShapeDimension, 'kind' | 'segment' | 'dir'>, value: number, scale: Scale): Geometry | null {
  if (!Number.isFinite(value) || (dim.kind !== 'angle' && value <= 0)) return null;
  const target = dim.kind === 'angle' ? 0 : pageLengthFor(scale, value, dim.dir[0], dim.dir[1]);
  if (dim.kind !== 'angle' && !(Number.isFinite(target) && target > 0)) return null;
  if (dim.kind === 'width' || dim.kind === 'height') {
    const box = boundsOf(m.points.slice(0, 2));
    return { points: resizedBox(m, dim.kind === 'width' ? target : box.w, dim.kind === 'height' ? target : box.h) };
  }
  if (dim.kind === 'radius') {
    const box = boundsOf(m.points.slice(0, 2));
    return { points: circleBox([box.x + box.w / 2, box.y + box.h / 2], target) };
  }
  const n = m.points.length;
  const i = dim.segment;
  const j = (i + 1) % n;
  const a = m.points[i];
  const b = m.points[j];
  if (!a || !b) return null;
  const now = segmentPolar(a, b);
  const end = polarPoint(a, dim.kind === 'length' ? target : now.length, dim.kind === 'angle' ? value : now.angle);
  const [dx, dy] = [end[0] - b[0], end[1] - b[1]];
  const moves = (k: number) => (m.type === 'polyline' ? k >= j : k === j);
  const shift = (p: Point, k: number): Point => (moves(k) ? [p[0] + dx, p[1] + dy] : [p[0], p[1]]);
  const points = m.points.map(shift);
  if (!m.curves) return { points };
  // Each curve handle follows the end of its side it belongs to.
  return { points, curves: m.curves.map((c, k) => (c ? [shift(c[0], k), shift(c[1], (k + 1) % n)] : null)) };
}
