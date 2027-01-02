/** How an imported Bluebeam measurement (or dimension) looks, from what its annotation stores. */
import { DEFAULT_SCALE, labelAnchor, measureLabel, type Scale } from '@nb/measure';
import { arr, dict, nameOf, num, nums, parseDefaultStyle, scaleFromMeasure, str, type PdfDictValue } from './bluebeam';
import { bulgeMidpoint } from './cad';
import { capSize, dimensionLine, isMeasureKind, measureProps, type Markup, type MarkupStyle, type MarkupType, type Point } from './model';

interface Shape {
  type: MarkupType;
  points: Point[];
  style: Partial<MarkupStyle>;
  extra?: Partial<Markup>;
}

/** Kinds whose label runs along their last segment. */
const ALONG = new Set<MarkupType>(['length', 'dimension', 'radius', 'diameter', 'polylength']);

const round = (n: number) => Math.round(n * 100) / 100 + 0;

/** An angle in degrees as -180 (exclusive) to 180. */
const wrap = (deg: number) => 180 - ((((180 - deg) % 360) + 360) % 360);

const degreesOf = (from: Point, to: Point) => (Math.atan2(to[1] - from[1], to[0] - from[0]) * 180) / Math.PI;

/** Bluebeam signs its rich text and writes keys of its own on every measurement. */
function fromBluebeam(r: PdfDictValue): boolean {
  return r.MeasurementTypes !== undefined || r.BSIColumnData !== undefined || /Bluebeam/.test(str(r.RC) ?? '');
}

/**
 * Our own polylength's or area's style with the labels Revu's Show Caption now gives it, where its flags
 * no longer say what we saved from `/NBData`'s style; null where they still agree. No value ticked (128)
 * hides the total and leaves the segment lengths only if Show Segment Values is on; a value ticked shows
 * the total. /Cap turns the whole label off or on.
 */
export function editedCaption(m: Pick<Markup, 'type' | 'style'>, r: PdfDictValue): MarkupStyle | null {
  if ((m.type !== 'polylength' && m.type !== 'area' && m.type !== 'perimeter') || typeof r.MeasurementTypes !== 'number') return null;
  const { showLabel, showTotalLabel, ...rest } = m.style;
  if (r.Cap === false) return showLabel === false ? null : { ...m.style, showLabel: false };
  // We save a hidden label as /Cap false: true means it was turned on since.
  const turnedOn = showLabel === false && r.Cap === true;
  const label = showLabel === undefined || turnedOn ? {} : { showLabel };
  if (r.MeasurementTypes !== 128) return turnedOn || showTotalLabel === false ? { ...rest, ...label } : null;
  const segments = r.Segments === true;
  const ourSegments = m.type === 'polylength' ? m.style.showSegmentLabels !== false : m.style.showSegmentLabels === true;
  if (!turnedOn && showTotalLabel === false && segments === ourSegments) return null;
  return { ...rest, ...label, showTotalLabel: false, showSegmentLabels: segments };
}

/**
 * The style that draws an imported measurement as Bluebeam does: plain text with nothing behind it,
 * and (from `/APDraw`, what its appearance draws) the labels it shows, where they sit and which way
 * they read, and the size of its arrowheads and angle arc. Empty for other markups and other tools.
 */
export function bluebeamLabelLook(shape: Shape, r: PdfDictValue, toPage: (x: number, y: number) => Point): Partial<MarkupStyle> {
  const { type, points } = shape;
  if (!(isMeasureKind(type) || type === 'dimension') || type === 'count' || points.length < 2 || !fromBluebeam(r)) return {};
  const ds = str(r.DS);
  const font = ds ? parseDefaultStyle(ds) : {};
  const look: Partial<MarkupStyle> = { bold: font.bold ?? false, labelBackground: null };
  // No /LE: Bluebeam draws a diameter or radius as a bare line.
  if ((type === 'diameter' || type === 'radius') && r.LE === undefined) Object.assign(look, { startCap: 'none', endCap: 'none' });
  // Show Caption's choices are /MeasurementTypes bits over 128, so 128 alone ticks no value; /Cap false
  // turns the caption off. Either way no label shows (but 128 with Show Segment Values on keeps showing).
  if (r.Cap === false || (r.MeasurementTypes === 128 && r.Segments !== true)) look.showLabel = false;
  // A polylength's own Show Segment Values switch.
  const ownSegments = type === 'polylength' && typeof r.Segments === 'boolean' ? r.Segments : undefined;
  if (ownSegments === false) look.showSegmentLabels = false;
  // No value ticked but Show Segment Values on: a polylength shows its segments' lengths, an area or
  // perimeter its edges', without the total.
  const noTotal = (type === 'polylength' || type === 'area' || type === 'perimeter') && r.Cap !== false && r.MeasurementTypes === 128 && r.Segments === true;
  if (noTotal) look.showTotalLabel = false;
  if (noTotal && (type === 'area' || type === 'perimeter')) look.showSegmentLabels = true;
  const draw = dict(r.APDraw);
  if (!draw) return look;
  const texts = arr(draw.Texts).map((t) => {
    const [text, x, y, dx, dy] = arr(t);
    const at = toPage(num(x) ?? 0, num(y) ?? 0);
    const ahead = toPage((num(x) ?? 0) + (num(dx) ?? 1), (num(y) ?? 0) + (num(dy) ?? 0));
    return { text: str(text) ?? '', at, angle: degreesOf(at, ahead) };
  });
  const style = { ...shape.style, ...look };
  const size = style.fontSize ?? 10;
  const width = style.width ?? 1;

  if (type === 'angle') {
    const start = nums(arr(draw.Curves)[0]);
    if (start.length === 2 && points[1]) {
      const p = toPage(start[0]!, start[1]!);
      // The arc is drawn at three marker sizes from the corner.
      look.arcRadius = round(Math.hypot(p[0] - points[1][0], p[1] - points[1][1]) / 3);
    }
  }
  const head = nums(arr(draw.Arrows)[0]);
  if (head.length === 2 && (type === 'length' || type === 'dimension')) {
    // The same area as Bluebeam's head, whose proportions can differ a little from ours (30° sides).
    const usual = capSize({ type, style: { ...style, width, capScale: 1 } } as Markup);
    look.capScale = round(Math.sqrt((head[0]! * head[1]!) / (usual * usual * Math.cos(Math.PI / 6) * 0.5)));
  }

  // No caption flag and no text drawn (Sketch to Scale): Bluebeam shows no label.
  if (!texts.length) return r.Cap === true ? look : { ...look, showLabel: false };

  const captionLines = (str(r.Contents) ?? '').split(/\r\n?|\n/).map((l) => l.trim());
  const value = captionLines.at(-1)!;
  // With the total off, every text drawn is a segment's (or a label line).
  if (noTotal) {
    const labels = captionLines.slice(0, -1).filter(Boolean);
    const closed = type === 'area';
    look.segmentLabelShifts = segmentShifts(shape, texts.filter((t) => !labels.includes(t.text.trim())), closed ? points.length : points.length - 1, closed) ?? undefined;
    if (!look.segmentLabelShifts) delete look.segmentLabelShifts;
    return look;
  }
  const main = texts.find((t) => value && t.text.endsWith(value)) ?? texts[0]!;
  const last = points.length - 1;
  const [from, to] = type === 'polylength' ? [points[last - 1]!, points[last]!] : type === 'radius' ? [points[0]!, points[last]!] : [points[0]!, points[1]!];
  const along = ALONG.has(type) && Math.abs(Math.sin(((main.angle - degreesOf(from, to)) * Math.PI) / 180)) < 0.035;
  // The way the sheet's own x axis runs on the page: each of a path's segment labels reads that way.
  const level = degreesOf(toPage(0, 0), toPage(1, 0));
  if (along) look.labelAlong = round(wrap(type === 'polylength' ? level : main.angle));
  else if (Math.abs(wrap(main.angle)) > 0.01) look.labelRotation = round(wrap(main.angle));

  if (type === 'length' || type === 'dimension') {
    const line = dimensionLine({ type, points, style: style as MarkupStyle })!;
    const d: Point = [main.at[0] - line.text[0], main.at[1] - line.text[1]];
    // On the line: Bluebeam breaks the line around the text.
    if (Math.abs(d[0] * line.normal[0] + d[1] * line.normal[1]) < size * 0.5) {
      look.labelInline = true;
      const slid = d[0] * line.dir[0] + d[1] * line.dir[1];
      if (Math.abs(slid) > 1) look.labelOffset = round(slid);
    }
    return look;
  }
  const home = labelAnchor(type as Exclude<MarkupType, 'dimension'> & Parameters<typeof labelAnchor>[0], points);
  look.labelShift = [round(main.at[0] - home[0]), round(main.at[1] - home[1])];
  // An area or volume shows its sides' lengths only where Bluebeam's own switch is on.
  const sided = (type === 'area' || type === 'volume') && r.Segments === true;
  if ((type === 'polylength' && points.length > 2) || sided) {
    // The caption's other lines (a label, a subject) are not segment values.
    const labels = captionLines.slice(0, -1).filter(Boolean);
    const segments = texts.filter((t) => t !== main && !labels.includes(t.text.trim()));
    const count = sided ? points.length : last;
    if (sided && segments.length) look.showSegmentLabels = true;
    if (!segments.length || ownSegments === false) look.showSegmentLabels = false;
    else {
      const shifts = segmentShifts(shape, segments, count, sided);
      if (shifts) look.segmentLabelShifts = shifts;
    }
  }
  return look;
}

/** Each segment's drawn text as its offset from the segment's middle, where there is one text per segment; else null. */
function segmentShifts(shape: Shape, segments: { at: Point }[], count: number, closed: boolean): [number, number][] | null {
  const { points } = shape;
  if (segments.length !== count) return null;
  return segments.map((t, i) => {
    const [a, b] = [points[i]!, points[closed ? (i + 1) % points.length : i + 1]!];
    const bulge = shape.extra?.bulges?.[i] ?? 0;
    const mid = bulge ? bulgeMidpoint(a, b, bulge) : [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    return [round(t.at[0] - mid[0]!), round(t.at[1] - mid[1]!)];
  });
}

/** A formatted value's number, unit and the size of its last decimal place. */
function parts(s: string) {
  let i = 0;
  if (s[i] === '-') i++;
  let hasDigit = false;
  let seenDot = false;
  while (i < s.length) {
    const ch = s[i]!;
    if (ch >= '0' && ch <= '9') {
      hasDigit = true;
      i++;
    } else if (ch === ',' && !seenDot) {
      i++;
    } else if (ch === '.' && !seenDot) {
      seenDot = true;
      i++;
    } else {
      break;
    }
  }
  if (!hasDigit) return null;
  const digits = s.slice(0, i).replace(/,/g, '');
  const n = Number(digits);
  if (!Number.isFinite(n)) return null;
  return { n, unit: s.slice(i).trim(), step: 10 ** -(digits.split('.')[1]?.length ?? 0) };
}

/**
 * The scale of a Bluebeam measurement's own /Measure, where `scale` (the one it would otherwise be
 * read at) does not give the value Bluebeam saved: on a page with no scale, or one whose units differ.
 */
export function ownMeasureScale(m: Markup, r: PdfDictValue, scale: Scale): Scale | null {
  const { type, points } = m;
  if (!isMeasureKind(type) || type === 'count' || type === 'manual' || r.NBData !== undefined || !fromBluebeam(r)) return null;
  const own = scaleFromMeasure(dict(r.Measure));
  if (!own) return null;
  if (scale === DEFAULT_SCALE) return own;
  if (Math.abs(own.metersPerPoint / scale.metersPerPoint - 1) > 1e-6) return null;
  const saved = (str(r.Contents) ?? '').split(/\r\n?|\n/).at(-1)!.trim();
  const read = (s: Scale) => measureLabel(type, points, s, measureProps(m));
  return read(own) === saved && !sameReading(read(scale), saved) ? own : null;
}

/** Whether two readings are one value, give or take the last digit. */
function sameReading(x: string, y: string): boolean {
  const [a, b] = [parts(x), parts(y)];
  return x === y || (!!a && !!b && a.unit === b.unit && Math.abs(a.n - b.n) <= a.step * 1.001);
}

/**
 * Where Bluebeam saved a measurement's value written a little differently than we format it (its
 * precision, or the last digit rounded the other way): ours and theirs. Theirs is shown for as long
 * as the geometry and scale still give ours.
 */
export function savedValueText(m: Markup, r: PdfDictValue): { computed: string; saved: string } | null {
  const { type, points } = m;
  if (!isMeasureKind(type) || type === 'count' || type === 'manual' || nameOf(r.IT) === null || !fromBluebeam(r)) return null;
  const scale = scaleFromMeasure(dict(r.Measure));
  const saved = (str(r.Contents) ?? '').split(/\r\n?|\n/).at(-1)!.trim();
  if (!scale || !saved) return null;
  const computed = measureLabel(type, points, scale, measureProps(m));
  if (computed === saved) return null;
  return sameReading(computed, saved) ? { computed, saved } : null;
}
