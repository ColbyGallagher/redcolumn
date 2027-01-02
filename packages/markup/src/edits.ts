import { isMeasureKind, MIN_POINTS, pageLengthFor, planValue, slopeApplies, slopeFactor, type MeasureKind, type Scale, type Slope } from '@nb/measure';
import { boundsOf, contentBox, flagTip, isTextType, mapGeometry, measureProps, rotatePoint, rotationCentre, segmentCount, type CubicCurve, type Geometry, type Markup, type MarkupStyle, type Point } from './model';
import { layoutParagraphs } from './textLists';
import { baseTextStyle, layoutRuns, lineSize, spansOf, styleRuns, type StyledMeasure } from './textSpans';
import { boxForTextArea, textArea } from './boxShape';
import { textLineHeight, textPadding } from './geometry';
import { TYPE_INFO } from './types';

// ---- Change Colours -------------------------------------------------------------------------------

/** The colours markups are drawn in (line, fill and text), each once, as lower-case hex. */
export function markupColours(ms: readonly Markup[]): string[] {
  const out = new Set<string>();
  for (const m of ms) for (const c of [m.style.stroke, m.style.fill, m.style.textColor]) if (c) out.add(c.toLowerCase());
  return [...out];
}

/** A style with each colour in `map` (lower-case hex → new colour) replaced, or null when none applies. */
export function recolouredStyle(style: MarkupStyle, map: Readonly<Record<string, string>>): MarkupStyle | null {
  const swap = (c: string | null | undefined) => (c ? map[c.toLowerCase()] : undefined);
  const stroke = swap(style.stroke);
  const fill = swap(style.fill);
  const text = swap(style.textColor);
  if (!stroke && !fill && !text) return null;
  return { ...style, ...(stroke ? { stroke } : {}), ...(fill ? { fill } : {}), ...(text ? { textColor: text } : {}) };
}

// ---- Round All Corners ----------------------------------------------------------------------------

/** Markups whose corners can be rounded. */
export function canRoundCorners(m: Pick<Markup, 'type'>): boolean {
  return m.type === 'rect' || m.type === 'polygon' || m.type === 'polyline';
}

/** A corner radius that suits a markup: a tenth of its smaller side, within 2 to 24 points. */
export function defaultCornerRadius(m: Pick<Markup, 'points'>): number {
  const b = boundsOf(m.points);
  return Math.round(Math.max(2, Math.min(24, Math.min(b.w, b.h) / 10)) * 10) / 10;
}

// ---- Auto-size Text Box ---------------------------------------------------------------------------

/** Text boxes that Auto-size can fit to their text. */
export function canAutoSize(m: Pick<Markup, 'type' | 'text'>): boolean {
  // A flowchart shape keeps its size: the text is laid out in it.
  return isTextType(m.type) && m.type !== 'typewriter' && m.type !== 'flowShape' && !!m.text;
}

/**
 * The points of a text box resized to fit its text: the text keeps the line breaks it has at the
 * box's current width, and the box shrinks to the widest of those lines and their height, with the
 * usual padding. It never grows wider than it is (unless one unbreakable word already overflows
 * it), so fitting twice changes nothing. The box keeps its top-left corner on the page, turned
 * with it when rotated (a callout keeps its leader). `measure` gives a string's width at the
 * markup's font size. Null when the markup cannot be auto-sized.
 */
export function autoSizedPoints(m: Markup, measure: (s: string) => number, styled?: StyledMeasure): Point[] | null {
  if (!canAutoSize(m) || TYPE_INFO[m.type].content !== 'text') return null;
  const size = m.style.fontSize ?? 12;
  const pad = textPadding(m.style);
  const box = textArea(m);
  const spans = styled ? spansOf(m) : [];
  const lines: { text: string; indent: number; width?: number; start?: number; end?: number }[] = styled && spans.length ? layoutRuns(m.text ?? '', spans, baseTextStyle(m), box.w - pad * 2, styled) : layoutParagraphs(m.text ?? '', box.w - pad * 2, measure);
  const textW = Math.max(0, ...lines.map((l) => l.indent + (l.width ?? measure(l.text.trimEnd()))));
  // Slack scaled to the font: the exported PDF measures text with its own font tables, a hair off the canvas.
  let w = Math.ceil(textW + pad * 2 + Math.max(1, size * 0.15));
  if (textW <= box.w - pad * 2) w = Math.min(w, box.w);
  const runs = styleRuns(m.text ?? '', spans, baseTextStyle(m));
  const sizes = lines.map((l) => (l.start !== undefined && l.end !== undefined ? lineSize(runs, l.start, l.end, size) : size));
  const h = Math.ceil(sizes.reduce((sum, s) => sum + s * textLineHeight(m.style), 0) + pad * 2);
  // The box around the fitted text area keeps its top-left corner.
  const outer = contentBox(m);
  const fitted = boxForTextArea(m, w, h);
  let pts: Point[];
  if (m.type === 'callout') {
    if (m.points.length < 4) return null;
    pts = m.points.map((p) => [p[0], p[1]] as Point);
    pts[2] = [outer.x, outer.y];
    pts[3] = [outer.x + fitted.w, outer.y + fitted.h];
  } else if (m.type === 'flagLabel') {
    // The pointed end grows with the box's height; solve for the outer width that leaves `w` for text.
    const b = boundsOf(m.points);
    let outer = w + h / 2;
    for (let i = 0; i < 4; i++) outer = w + flagTip({ x: 0, y: 0, w: outer, h });
    pts = [[b.x, b.y], [b.x + outer, b.y + h]];
  } else {
    pts = [[outer.x, outer.y], [outer.x + fitted.w, outer.y + fitted.h]];
  }
  if (!m.rotation) return pts;
  // Turned about its centre, a smaller box would swing its corner away: slide it back.
  const corner = contentBox(m);
  const before = rotatePoint([corner.x, corner.y], rotationCentre(m), m.rotation);
  const after = rotatePoint([contentBox({ type: m.type, points: pts }).x, contentBox({ type: m.type, points: pts }).y], rotationCentre({ type: m.type, points: pts }), m.rotation);
  const [dx, dy] = [before[0] - after[0], before[1] - after[1]];
  return pts.map((p) => [p[0] + dx, p[1] + dy] as Point);
}

// ---- Resize Measurement ---------------------------------------------------------------------------

/** Length measurement kinds that can be resized to an exact typed length. */
const RESIZABLE_LENGTH_TYPES: ReadonlySet<MeasureKind> = new Set([
  'length',
  'diameter',
  'radius',
  'polylength',
  'perimeter',
  'arcLength',
]);

/** Converts a sloped target length (meters) into its plan length, or null if impossible. */
function planTargetForSlope(type: MeasureKind, targetMeters: number, slope: Slope | undefined): number | null {
  if (!slope || !slopeApplies(type, slope)) return targetMeters;
  if (slope.kind === 'elevation') {
    const dh = Math.abs((Number.isFinite(slope.to) ? slope.to : 0) - (Number.isFinite(slope.from) ? slope.from : 0));
    if (targetMeters <= dh) return null;
    return Math.sqrt(targetMeters * targetMeters - dh * dh);
  }
  const factor = slopeFactor(slope);
  if (!(factor > 0)) return null;
  return targetMeters / factor;
}

/** Unit direction from `a` to `b`, defaulting rightward when they coincide. */
function rayDir(a: Point, b: Point): Point {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len = Math.hypot(dx, dy);
  return len < 1e-9 ? [1, 0] : [dx / len, dy / len];
}

/** Whether a markup is a length measurement with enough points to resize to a typed length. */
export function canResizeLength(m: Pick<Markup, 'type' | 'points'>): boolean {
  return isMeasureKind(m.type) && RESIZABLE_LENGTH_TYPES.has(m.type) && m.points.length >= MIN_POINTS[m.type];
}

/** Whether a segment of `m` (a polylength or perimeter edge) can be resized by its length. */
export function canResizeSegment(m: Pick<Markup, 'type' | 'points'>, segment: number): boolean {
  return (m.type === 'polylength' || m.type === 'perimeter') && segment >= 0 && segment < segmentCount(m);
}

/** Whether a markup is an angle measurement with enough points to edit its angle. */
export function canResizeAngle(m: Pick<Markup, 'type' | 'points'>): boolean {
  return m.type === 'angle' && m.points.length >= 3;
}

/**
 * Geometry patch that resizes a length measurement so its measured value (including any slope and
 * separate vertical scale) equals `targetMeters`. The first point stays put: two-point straight
 * measurements extend or shorten along their line, and multi-segment or curved ones scale uniformly
 * about their start point. Returns null when the markup cannot be resized or the length is
 * impossible (for example, shorter than an elevation slope's rise).
 */
export function resizedMeasurement(m: Markup, targetMeters: number, scale: Scale): Geometry | null {
  if (!canResizeLength(m) || !isMeasureKind(m.type)) return null;
  if (!Number.isFinite(targetMeters) || targetMeters <= 0) return null;
  const props = measureProps(m);
  const targetPlan = planTargetForSlope(m.type, targetMeters, props.slope);
  if (targetPlan === null) return null;
  const straightTwoPoint =
    m.points.length === 2 &&
    (m.type === 'length' || m.type === 'diameter' || m.type === 'radius' || (m.type === 'polylength' && !m.bulges?.some(Boolean) && !m.curves?.some(Boolean)));
  if (straightTwoPoint) {
    const a = m.points[0]!;
    const [dx, dy] = rayDir(a, m.points[1]!);
    const pts = pageLengthFor(scale, targetPlan, dx, dy);
    if (!Number.isFinite(pts) || pts <= 0) return null;
    return { points: [[a[0], a[1]], [a[0] + dx * pts, a[1] + dy * pts]] };
  }
  const currentPlan = planValue(m.type, m.points, scale.metersPerPoint, props, scale.yMetersPerPoint);
  if (!(currentPlan > 0)) return null;
  const factor = targetPlan / currentPlan;
  if (!Number.isFinite(factor) || factor <= 0) return null;
  const [bx, by] = m.points[0]!;
  return mapGeometry(m, ([x, y]) => [bx + (x - bx) * factor, by + (y - by) * factor]);
}

/**
 * Geometry patch that sets segment `segmentIndex` of a polylength or perimeter to `targetMeters`
 * (including any slope and separate vertical scale). On a polylength, vertices after the segment
 * shift along with its end so every other segment keeps its length and angle (matching
 * `withSegment`). On a closed perimeter, the segment's end vertex moves along its edge so all other
 * vertices stay put.
 */
export function resizedSegment(m: Markup, segmentIndex: number, targetMeters: number, scale: Scale): Geometry | null {
  if (!canResizeSegment(m, segmentIndex) || !Number.isFinite(targetMeters) || targetMeters <= 0) return null;
  const n = m.points.length;
  const j = (segmentIndex + 1) % n;
  const a = m.points[segmentIndex]!;
  const b = m.points[j]!;
  const targetPlan = planTargetForSlope('polylength', targetMeters, m.slope);
  if (targetPlan === null) return null;

  const bulge = m.bulges?.[segmentIndex] ?? 0;
  const curve = m.curves?.[segmentIndex] ?? null;
  let newB: Point;
  let segCurve: CubicCurve | null = null;
  if (bulge || curve) {
    const currentPlan = planValue(
      'polylength',
      [a, b],
      scale.metersPerPoint,
      { bulges: [bulge], ...(curve ? { curves: [curve] } : {}) },
      scale.yMetersPerPoint,
    );
    if (!(currentPlan > 0)) return null;
    const factor = targetPlan / currentPlan;
    if (!Number.isFinite(factor) || factor <= 0) return null;
    const scalePt = (p: Point): Point => [a[0] + (p[0] - a[0]) * factor, a[1] + (p[1] - a[1]) * factor];
    newB = scalePt(b);
    if (curve) segCurve = [scalePt(curve[0]), scalePt(curve[1])];
  } else {
    const [dx, dy] = rayDir(a, b);
    const pts = pageLengthFor(scale, targetPlan, dx, dy);
    if (!Number.isFinite(pts) || pts <= 0) return null;
    newB = [a[0] + dx * pts, a[1] + dy * pts];
  }

  const sx = newB[0] - b[0];
  const sy = newB[1] - b[1];
  const points = m.points.map((p, k): Point => {
    if (m.type === 'polylength') return k > segmentIndex ? [p[0] + sx, p[1] + sy] : [p[0], p[1]];
    return k === j ? newB : [p[0], p[1]];
  });

  if (!m.curves) return { points };
  const curves = m.curves.map((c, k): CubicCurve | null => {
    if (!c) return null;
    if (k === segmentIndex) return segCurve ?? [c[0], c[1]];
    if (m.type === 'polylength' && k > segmentIndex) return [[c[0][0] + sx, c[0][1] + sy], [c[1][0] + sx, c[1][1] + sy]];
    return [c[0], c[1]];
  });
  return { points, curves };
}

/**
 * Geometry patch that sets an angle measurement to `degrees` (0–180). The first ray (`points[0]`)
 * and vertex (`points[1]`) stay put; `points[2]` turns about the vertex keeping its length and
 * side. Accounts for a separate vertical scale when provided.
 */
export function resizedAngle(m: Markup, degrees: number, scale?: Pick<Scale, 'metersPerPoint' | 'yMetersPerPoint'>): Geometry | null {
  if (!canResizeAngle(m) || !Number.isFinite(degrees) || degrees < 0 || degrees > 180) return null;
  const s =
    scale && scale.yMetersPerPoint !== undefined && scale.yMetersPerPoint > 0 && scale.metersPerPoint > 0
      ? scale.yMetersPerPoint / scale.metersPerPoint
      : 1;
  const [a, b, c] = m.points as [Point, Point, Point];
  const ax = a[0] - b[0];
  const ay = (a[1] - b[1]) * s;
  const cx = c[0] - b[0];
  const cy = (c[1] - b[1]) * s;
  const theta1 = Math.atan2(ay, ax);
  const theta2 = Math.atan2(cy, cx);
  const len2 = Math.hypot(cx, cy) || 50;
  let diff = theta2 - theta1;
  while (diff <= -Math.PI) diff += Math.PI * 2;
  while (diff > Math.PI) diff -= Math.PI * 2;
  const sign = diff < 0 ? -1 : 1;
  const nextTheta = theta1 + sign * ((degrees * Math.PI) / 180);
  const nextC: Point = [b[0] + Math.cos(nextTheta) * len2, b[1] + (Math.sin(nextTheta) * len2) / s];
  return { points: [[a[0], a[1]], [b[0], b[1]], nextC] };
}
