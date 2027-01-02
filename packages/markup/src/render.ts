import { isAiDraft } from './aiReview';
import { DEFAULT_SCALE, labelAnchor, measureLabel, polygonCentroid, type Scale } from '@nb/measure';
import { spaceName } from './spaces';
import { layoutParagraphs } from './textLists';
import { adjustedRunWidth, baseTextStyle, layoutRuns, lineSize, runsWithin, spansOf, styleRuns, type StyledMeasure } from './textSpans';
import { textArea } from './boxShape';
import { hasDots, markupShape, strokeEnds, TEXT_LINE_HEIGHT, textLineHeight, textPadding, type PathCmd, type ShapePart } from './geometry';
import { bulgeMidpoint } from './cad';
import { boundsOf, contentBox, curveHandles, dimensionLine, MITER_LIMIT, isImageType, isMeasureKind, isTextType, markerSize, markupBounds, markupLabel, measureProps, pointsInOwnFrame, rotatePoint, rotationCentre, ROTATABLE, segmentCount, TURNED_BY_POINTS, type Markup, type Point } from './model';
import { COUNT_SYMBOL_REF, countSymbolImageBox } from './countSymbol';
import { TYPE_INFO } from './types';
import { legendLayout, legendRows, legendSymbol } from './legend';
import { tableCells, tableCellText } from './table';
import { stampLayout, stampTick } from './stamp';
import { imageFrame } from './imageCrop';
import { hasVector, pictureMatrix, type Matrix } from './vectorPicture';
import type { VectorPicture } from './model';
import { hatchDraw, paintHatchCell, type HatchDraw, type HatchSpec } from './hatches';
import { BLEND_MODES, blendsFillOnly, cssFont, dashPattern, effectiveBlendMode, FONT_FAMILIES, labelStyle, textColor } from './style';
import { fontKeyword } from './fonts';
import { standardMeasure } from './standardMetrics';
import { styledParts, type ArtText, type LineArt, type TextMeasure } from './lineStyle';
import { connectorLabel } from './flowchart';

export const TEXT_FONT_FAMILY = 'Helvetica, Arial, sans-serif';

/** Decoded markup images by data URL; drawing is synchronous, so images load once and redraw. */
const images = new Map<string, HTMLImageElement>();
const imageListeners = new Set<() => void>();

/** Calls `listener` whenever a markup image finishes loading (so the view can redraw). */
export function onImageLoad(listener: () => void): () => void {
  imageListeners.add(listener);
  return () => imageListeners.delete(listener);
}

/**
 * Draws a vector Snapshot's page (`Markup.vector`): `place` maps its shown space (points, y down)
 * into the context's current space. Drawing is synchronous, so the painter draws what it has
 * rendered and renders the rest in the background (then calls the `onImageLoad` listeners); when
 * what it has does not cover the part in view it calls `fallback` first, which draws the picture.
 */
export type VectorPainter = (ctx: CanvasRenderingContext2D, picture: VectorPicture, place: Matrix, fallback: () => void) => void;

let vectorPainter: VectorPainter | null = null;

/** Sets how vector Snapshots are drawn (the app renders their PDF); without one they draw as their picture. */
export function setVectorPainter(painter: VectorPainter | null) {
  vectorPainter = painter;
}

/** Tells everything drawing markups to redraw: a picture or a vector Snapshot's rendering is ready. */
export function notifyImagesChanged() {
  imageListeners.forEach((l) => l());
}

function markupImage(src: string): HTMLImageElement | null {
  let img = images.get(src);
  if (!img) {
    img = new Image();
    img.onload = () => imageListeners.forEach((l) => l());
    img.src = src;
    images.set(src, img);
  }
  return img.complete && img.naturalWidth ? img : null;
}

/** Loads the pictures the markups draw, so a one-off drawing (`drawMarkup` is synchronous) has them. */
export async function loadMarkupImages(markups: readonly Markup[]): Promise<void> {
  const sources = (m: Markup): (string | undefined)[] => [m.image, m.stamp?.art?.image, m.style.countSymbol?.image, ...(m.style.countSymbol?.markups?.flatMap(sources) ?? [])];
  await Promise.all(
    [...new Set(markups.flatMap(sources))].map(async (src) => {
      if (!src || markupImage(src)) return;
      // A picture that cannot be decoded is left out of the drawing, as it is on the page.
      await images.get(src)!.decode().catch(() => {});
    }),
  );
}

function tracePath(ctx: CanvasRenderingContext2D, path: PathCmd[]) {
  ctx.beginPath();
  for (const c of path) {
    if (c[0] === 'M') ctx.moveTo(c[1], c[2]);
    else if (c[0] === 'L') ctx.lineTo(c[1], c[2]);
    else if (c[0] === 'C') ctx.bezierCurveTo(c[1], c[2], c[3], c[4], c[5], c[6]);
    else ctx.closePath();
  }
}

/** The one scratch canvas translucent shapes are put together on. */
let layer: OffscreenCanvas | null = null;

/**
 * Paints a path's translucent fill and border as PDF paints fill-and-stroke: the border takes the
 * fill's place where they overlap rather than darkening it, and the two go on the page once. They
 * are put together on a scratch canvas the size of the shape. False where there is none to use.
 */
function paintFillAndBorder(ctx: CanvasRenderingContext2D, path: PathCmd[], fill: string, rule: CanvasFillRule, fillAlpha: number, strokeAlpha: number): boolean {
  if (typeof OffscreenCanvas === 'undefined' || !ctx.getTransform) return false;
  const t = ctx.getTransform();
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const c of path) {
    for (let i = 1; i + 1 < c.length; i += 2) {
      const [px, py] = [c[i] as number, c[i + 1] as number];
      const x = t.a * px + t.c * py + t.e;
      const y = t.b * px + t.d * py + t.f;
      x0 = Math.min(x0, x);
      y0 = Math.min(y0, y);
      x1 = Math.max(x1, x);
      y1 = Math.max(y1, y);
    }
  }
  // Room for the border's pointed corners and its antialiasing, cut to what the page canvas shows.
  const reach = ctx.lineWidth * (MITER_LIMIT / 2) * Math.max(Math.hypot(t.a, t.b), Math.hypot(t.c, t.d)) + 2;
  x0 = Math.max(0, Math.floor(x0 - reach));
  y0 = Math.max(0, Math.floor(y0 - reach));
  x1 = Math.min(ctx.canvas.width, Math.ceil(x1 + reach));
  y1 = Math.min(ctx.canvas.height, Math.ceil(y1 + reach));
  if (!(x1 > x0 && y1 > y0)) return true;
  layer ??= new OffscreenCanvas(1, 1);
  // Setting the size also clears it.
  layer.width = x1 - x0;
  layer.height = y1 - y0;
  const g = layer.getContext('2d') as unknown as CanvasRenderingContext2D | null;
  if (!g) return false;
  g.setTransform(t.a, t.b, t.c, t.d, t.e - x0, t.f - y0);
  g.lineWidth = ctx.lineWidth;
  g.lineJoin = ctx.lineJoin;
  g.lineCap = ctx.lineCap;
  g.miterLimit = ctx.miterLimit;
  g.strokeStyle = ctx.strokeStyle;
  g.fillStyle = fill;
  tracePath(g, path);
  g.globalAlpha = fillAlpha;
  g.fill(rule);
  g.setLineDash(ctx.getLineDash());
  // Clear the fill from under the border, then add the border there ('lighter', so that the two
  // shares of an antialiased edge pixel sum to a whole one and leave no pale seam).
  g.globalCompositeOperation = 'destination-out';
  g.globalAlpha = 1;
  g.strokeStyle = '#000000';
  g.stroke();
  g.strokeStyle = ctx.strokeStyle;
  g.globalCompositeOperation = 'lighter';
  g.globalAlpha = strokeAlpha;
  g.stroke();
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = 1;
  ctx.drawImage(layer, x0, y0);
  ctx.restore();
  return true;
}

/** CSS font for a line style's text. */
function artFont(t: Pick<ArtText, 'font' | 'bold' | 'italic' | 'size'>): string {
  const family = FONT_FAMILIES.find((f) => f.value === t.font) ?? FONT_FAMILIES[0]!;
  return `${t.italic ? 'italic ' : ''}${t.bold ? 'bold ' : ''}${t.size}px ${family.css}`;
}

const canvasMeasure = (ctx: CanvasRenderingContext2D): TextMeasure => (text, font, bold, italic, size) => {
  ctx.save();
  ctx.font = artFont({ font, bold, italic, size });
  const w = ctx.measureText(text).width;
  ctx.restore();
  return w;
};

/** A custom line style's laid out strokes, fills and text, in the stroke color. */
function paintArt(ctx: CanvasRenderingContext2D, art: LineArt) {
  ctx.setLineDash([]);
  if (art.dots) ctx.lineCap = 'round';
  if (art.fill.length) {
    tracePath(ctx, art.fill);
    ctx.fillStyle = ctx.strokeStyle;
    ctx.fill();
  }
  if (art.stroke.length) {
    tracePath(ctx, art.stroke);
    ctx.stroke();
  }
  if (art.texts.length) {
    ctx.fillStyle = ctx.strokeStyle;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (const t of art.texts) {
      ctx.save();
      ctx.translate(t.x, t.y);
      ctx.rotate(t.angle);
      ctx.font = artFont(t);
      ctx.fillText(t.text, 0, 0);
      ctx.restore();
    }
  }
}

const hatchTiles = new Map<string, CanvasImageSource>();

/** A repeating bitmap of one tile, or null where no canvas can be built (unit tests). */
function hatchTile(draw: HatchDraw, color: string, zoom: number): CanvasImageSource | null {
  const z = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  const pxW = Math.max(1, Math.min(512, Math.round(draw.metrics.cellW * z)));
  const pxH = Math.max(1, Math.min(512, Math.round(draw.metrics.cellH * z)));
  // An imported hatch can change under the same id (the set imported again), so its geometry is in the key.
  const shape = draw.id.startsWith('set:') ? `|${draw.lines.length}.${draw.dots.length}.${draw.lines.reduce((n, l) => n + l.x1 + 3 * l.y1 + 5 * l.x2 + 7 * l.y2, 0).toFixed(3)}.${draw.dots.reduce((n, d) => n + d.x + 3 * d.y, 0).toFixed(3)}` : '';
  const key = `${draw.id}${shape}|${color}|${pxW}x${pxH}|${draw.metrics.lineWidth.toFixed(3)}`;
  const cached = hatchTiles.get(key);
  if (cached) return cached;
  try {
    if (typeof document === 'undefined') return null;
    const canvas = document.createElement('canvas');
    canvas.width = pxW;
    canvas.height = pxH;
    const tile = canvas.getContext('2d');
    if (!tile) return null;
    tile.scale(pxW / draw.metrics.cellW, pxH / draw.metrics.cellH);
    tile.beginPath();
    tile.rect(0, 0, draw.metrics.cellW, draw.metrics.cellH);
    tile.clip();
    paintHatchCell(tile, draw, color);
    hatchTiles.set(key, canvas);
    if (hatchTiles.size > 48) {
      const first = hatchTiles.keys().next().value;
      if (first) hatchTiles.delete(first);
    }
    return canvas;
  } catch {
    return null;
  }
}

function pathBounds(path: PathCmd[]): { x: number; y: number; w: number; h: number } {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const c of path) {
    for (let i = 1; i + 1 < c.length; i += 2) {
      const x = c[i] as number;
      const y = c[i + 1] as number;
      x0 = Math.min(x0, x);
      y0 = Math.min(y0, y);
      x1 = Math.max(x1, x);
      y1 = Math.max(y1, y);
    }
  }
  if (!Number.isFinite(x0)) return { x: 0, y: 0, w: 0, h: 0 };
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** Fills `clip` with a hatch. A bitmap pattern when a canvas exists; otherwise the tiles that cover the clip. */
function paintHatch(ctx: CanvasRenderingContext2D, clip: PathCmd[], evenOdd: boolean | undefined, hatch: { id: string; scale: number; color: string; spec?: HatchSpec }, alpha: number, zoom: number) {
  const draw = hatchDraw(hatch.id, hatch.scale, hatch.spec);
  if (!draw) return;
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.setLineDash([]);
  tracePath(ctx, clip);
  ctx.clip(evenOdd ? 'evenodd' : 'nonzero');
  const tile = hatchTile(draw, hatch.color, zoom);
  const pattern = tile ? ctx.createPattern(tile, 'repeat') : null;
  if (pattern) {
    const source = tile as { width?: number; height?: number };
    const sx = draw.metrics.cellW / (source.width || draw.metrics.cellW);
    const sy = draw.metrics.cellH / (source.height || draw.metrics.cellH);
    try {
      pattern.setTransform(new DOMMatrix([sx, 0, 0, sy, 0, 0]));
    } catch {
      /* Pattern still repeats; a missing matrix leaves it in pixel space. */
    }
    ctx.fillStyle = pattern;
    tracePath(ctx, clip);
    ctx.fill(evenOdd ? 'evenodd' : 'nonzero');
  } else {
    const b = pathBounds(clip);
    const { cellW, cellH } = draw.metrics;
    if (cellW > 0 && cellH > 0) {
      const i0 = Math.floor(b.x / cellW) - 1;
      const i1 = Math.ceil((b.x + b.w) / cellW) + 1;
      const j0 = Math.floor(b.y / cellH) - 1;
      const j1 = Math.ceil((b.y + b.h) / cellH) + 1;
      const maxTiles = 2000;
      let tiles = 0;
      for (let i = i0; i <= i1 && tiles < maxTiles; i++) {
        for (let j = j0; j <= j1 && tiles < maxTiles; j++) {
          tiles++;
          ctx.save();
          ctx.translate(i * cellW, j * cellH);
          paintHatchCell(ctx, draw, hatch.color);
          ctx.restore();
        }
      }
    }
  }
  ctx.restore();
}

/**
 * Text and position of a measurement's value label, or null for other markups or hidden labels.
 * `angle` is its turn in radians, clockwise in page space (a Length's text can be turned).
 */
export interface MeasureLabel {
  text: string;
  /** The text's lines, top to bottom: the markup's Label (not on a count), then `text`. */
  lines: string[];
  at: [number, number];
  angle: number;
  /** Drawn as a tag: filled, with a dashed border (a typed quantity, not a drawn one). */
  boxed?: boolean;
}

/**
 * The turn (radians, -90° to 90° either side of `level` degrees) of text running along the line
 * from `a` to `b`.
 */
function readingAngle(a: Point, b: Point, level = 0): number {
  const base = (level * Math.PI) / 180;
  const raw = Math.atan2(b[1] - a[1], b[0] - a[0]);
  // How far the line is from level, as -90° to 90°.
  let off = raw - base - Math.PI * Math.round((raw - base) / Math.PI);
  if (off < -Math.PI / 2) off += Math.PI;
  const angle = base + off;
  return Math.atan2(Math.sin(angle), Math.cos(angle));
}

/**
 * A side label's turn: along the side, turned over if that would read upside down. On an upright side
 * it reads the way the side runs, as Revu has it: down one side of an area and up the other.
 */
function sideAngle(a: Point, b: Point, level = 0): number {
  const base = (level * Math.PI) / 180;
  const run = Math.atan2(b[1] - a[1], b[0] - a[0]) - base;
  let off = Math.atan2(Math.sin(run), Math.cos(run));
  if (Math.abs(off) > Math.PI / 2 + 1e-3) off -= Math.sign(off) * Math.PI;
  return Math.atan2(Math.sin(base + off), Math.cos(base + off));
}

export function measurementLabel(m: Markup, scale: Scale = DEFAULT_SCALE): MeasureLabel | null {
  if (!isMeasureKind(m.type) || m.points.length === 0 || m.style.showLabel === false) return null;
  const line = dimensionLine(m);
  const shift = line ? undefined : m.style.labelShift;
  let home: [number, number];
  if (line) {
    home = line.text;
  } else if (m.type === 'elevation') {
    const [x, y] = m.points[0]!;
    const s = Math.max(4, markerSize(m));
    const fontSize = labelStyle(m).size;
    const sym = m.style.elevationSymbol ?? 'triangle';
    if (sym === 'target') home = [x + s * 2.85, y - fontSize * 0.65];
    else if (sym === 'arrow') home = [x + s * 2.2, y - s * 1.25 - fontSize * 0.65];
    else home = [x + s * 2.75, y - s - fontSize * 0.65];
  } else {
    home = labelAnchor(m.type, m.points);
  }
  const at: [number, number] = shift ? [home[0] + shift[0], home[1] + shift[1]] : [home[0], home[1]];
  const computed = measureLabel(m.type, m.points, scale, measureProps(m, scale));
  const shown = m.pdfAnnot?.shownValue;
  const value = shown?.computed === computed ? shown.saved : computed;
  if (m.type === 'manual') {
    const label = markupLabel(m);
    const text = `${m.subject?.trim() || 'Manual'} · ${value}`;
    return { text, lines: label ? [label, text] : [text], at: [m.points[0]![0], m.points[0]![1]], angle: 0, boxed: true };
  }
  const label = m.type === 'count' ? '' : markupLabel(m);
  const turn = ((m.style.labelRotation ?? 0) * Math.PI) / 180;
  const along = m.style.labelAlong;
  // Along its line: the measured one, a radius's last, or a path's last segment.
  const n = m.points.length;
  const from = m.points[m.type === 'polylength' ? n - 2 : 0];
  const to = m.points[m.type === 'polylength' || m.type === 'radius' ? n - 1 : 1];
  const angle = along !== undefined && from && to ? readingAngle(from, to, along) + turn : turn;
  return { text: value, lines: label ? [label, value] : [value], at, angle };
}

/**
 * Each segment's length on the segment, turned along it: a Polylength's unless turned off, an area's,
 * volume's or perimeter's edges where turned on. (The whole's is `measurementLabel`.)
 */
export function segmentLabels(m: Markup, scale: Scale = DEFAULT_SCALE): MeasureLabel[] {
  const sided = (m.type === 'area' || m.type === 'volume' || m.type === 'perimeter') && m.style.showSegmentLabels === true;
  if (!(sided || (m.type === 'polylength' && m.style.showSegmentLabels !== false)) || m.points.length < 3 || m.style.showLabel === false) return [];
  const count = segmentCount(m);
  // Dragged labels, one entry per segment (left over from another shape of the path, they are ignored).
  const shifts = m.style.segmentLabelShifts?.length === count ? m.style.segmentLabelShifts : undefined;
  return m.points.slice(0, count).map((a, i) => {
    const b = m.points[(i + 1) % m.points.length]!;
    const angle = sideAngle(a, b, m.style.labelAlong);
    // A curved segment shows its arc length, on the middle of the arc (whose tangent there runs parallel to the chord).
    const bulge = m.bulges?.[i] ?? 0;
    const curve = m.curves?.[i];
    const text = measureLabel('polylength', [a, b], scale, { ...measureProps(m), bulges: [bulge], ...(curve ? { curves: [curve] } : { curves: undefined }) });
    const mid: [number, number] = bulge ? bulgeMidpoint(a, b, bulge) : [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    const shift = shifts?.[i];
    const at: [number, number] = shift ? [mid[0] + shift[0], mid[1] + shift[1]] : mid;
    return { text, lines: [text], at, angle };
  });
}

/** False for a Polylength, Area or Perimeter whose total is turned off (`showTotalLabel`); its segment or edge lengths can still show. */
export function totalShown(m: Pick<Markup, 'type' | 'style'>): boolean {
  return !((m.type === 'polylength' || m.type === 'area' || m.type === 'perimeter') && m.style.showTotalLabel === false);
}

/** The labels drawn on a measurement: its total (unless turned off) and its segments' lengths. None while its label is hidden. */
export function drawnLabels(m: Markup, scale: Scale = DEFAULT_SCALE): MeasureLabel[] {
  const whole = measurementLabel(m, scale);
  return whole ? [...(totalShown(m) ? [whole] : []), ...segmentLabels(m, scale)] : [];
}

/** A measurement label line's width, from the label font's standard metrics (as export measures it). */
export function labelWidthOf(m: Markup): (s: string) => number {
  const { size } = labelStyle(m);
  const rough = (s: string) => s.length * size * 0.6;
  return standardMeasure(m.style.fontFamily, m.style.bold ?? true, !!m.style.italic, size, rough) ?? rough;
}

function inLabelBox(p: Point, at: readonly number[], angle: number, w: number, h: number, tolerance: number): boolean {
  const [gx, gy] = [p[0] - at[0]!, p[1] - at[1]!];
  const [cos, sin] = [Math.cos(angle), Math.sin(angle)];
  return Math.abs(gx * cos + gy * sin) <= w / 2 + tolerance && Math.abs(-gx * sin + gy * cos) <= h / 2 + tolerance;
}

/**
 * The index of the segment label box containing `p` (within `tolerance`), or -1 when `p` is not
 * on any drawn segment label.
 */
export function segmentLabelHit(m: Markup, p: Point, scale: Scale | undefined, tolerance: number, widthOf: (s: string) => number = labelWidthOf(m)): number {
  const { size } = labelStyle(m);
  const segs = segmentLabels(m, scale);
  for (let i = 0; i < segs.length; i++) {
    const l = segs[i]!;
    const { w, h } = labelBox(l.lines, size, widthOf);
    if (inLabelBox(p, l.at, l.angle, w, h, tolerance)) return i;
  }
  return -1;
}

/**
 * True if `p` is on one of the labels a markup draws: a measurement's total and segment lengths
 * (each label's box, turned with it), or a Dimension's text; within `tolerance`. A label moved off
 * the line is still part of its markup, so clicking it picks the markup.
 */
export function labelHit(m: Markup, p: Point, scale: Scale | undefined, tolerance: number, widthOf: (s: string) => number = labelWidthOf(m)): boolean {
  const { size } = labelStyle(m);
  if (drawnLabels(m, scale).some((l) => {
    const { w, h } = labelBox(l.lines, size, widthOf);
    return inLabelBox(p, l.at, l.angle, w, h, tolerance);
  })) return true;
  const dim = dimensionText(m);
  // Its text is set at its own size: the label's widths scaled to it.
  return !!dim && inLabelBox(p, dim.at, dim.angle, (widthOf(dim.text) * dim.size) / size, dim.size * 1.2, tolerance);
}

/**
 * Where the knob that drags a measurement's label (its total) sits: just under the text. None for a
 * Length or Dimension (their text has its own knobs, see `labelHandles`), a manual quantity (its tag is
 * the markup), a locked markup, or a hidden label.
 */
export function labelMoveKnob(m: Markup): Point | null {
  if (m.locked || m.type === 'manual' || dimensionLine(m) || !totalShown(m)) return null;
  const label = measurementLabel(m);
  if (!label) return null;
  const size = m.style.fontSize ?? 10;
  return [label.at[0], label.at[1] + (label.lines.length * size * 1.2) / 2 + size * 0.6];
}

/** The box a label's lines fill, and each line's centre height from the label's centre; `widthOf` measures a line. */
export function labelBox(lines: readonly string[], size: number, widthOf: (s: string) => number): { w: number; h: number; ys: number[] } {
  const lineH = size * 1.2;
  return {
    w: Math.max(...lines.map(widthOf)) + size * 0.6,
    h: lines.length * lineH + size * 0.2,
    ys: lines.map((_, i) => (i - (lines.length - 1) / 2) * lineH),
  };
}

/**
 * A dimension's text: centred on its line, just above it, turned to run along it (kept reading
 * left to right). `angle` is in radians, clockwise in page space.
 */
export function dimensionText(m: Markup): { text: string; at: [number, number]; angle: number; size: number; inline?: boolean } | null {
  if (m.type !== 'dimension' || !m.text || m.points.length < 2) return null;
  const angle = readingAngle(m.points[0]!, m.points[1]!, m.style.labelAlong);
  const turned = angle + ((m.style.labelRotation ?? 0) * Math.PI) / 180;
  const size = m.style.fontSize ?? 10;
  // On the dimension line (moved off its points by any leader offset, slid along by any label offset).
  const [mx, my] = dimensionLine(m)!.text;
  // In a gap in the line: `at` is the text's middle.
  if (m.style.labelInline) return { text: m.text, at: [mx, my], angle: turned, size, inline: true };
  // Above the line: the left-hand normal of the reading direction. A turned text turns about there.
  const off = size * 0.35 + m.style.width;
  return { text: m.text, at: [mx + Math.sin(angle) * off, my - Math.cos(angle) * off], angle: turned, size };
}

/**
 * The box a Length or Dimension's line is broken around when its text sits on it (four corners), or
 * null. `widthOf` measures a line of the text.
 */
export function lineGap(m: Markup, scale: Scale | undefined, widthOf: (s: string) => number): Point[] | null {
  if (!m.style.labelInline) return null;
  const dim = dimensionText(m);
  const label = dim ? { lines: [dim.text], at: dim.at, angle: dim.angle } : measurementLabel(m, scale);
  if (!label) return null;
  const size = m.style.fontSize ?? 10;
  const w = Math.max(...label.lines.map(widthOf)) / 2 + size / 6;
  const line = dimensionLine(m);
  const lineAngle = line ? Math.atan2(line.dir[1], line.dir[0]) : label.angle;
  const h = Math.max((label.lines.length * size * 1.2) / 2, w * Math.abs(Math.sin(lineAngle - label.angle)) + size * 0.5);
  const [cos, sin] = [Math.cos(label.angle), Math.sin(label.angle)];
  return ([[-w, -h], [w, -h], [w, h], [-w, h]] as const).map(([x, y]): Point => [label.at[0] + x * cos - y * sin, label.at[1] + x * sin + y * cos]);
}

/**
 * A markup's parts with its line broken around each side label that sits on a straight side long
 * enough to hold it, as Revu draws them; a label wider than its side has the line run through it.
 * A dashed line is drawn from each end of a broken side towards the label, so its dashes start at
 * the corners. `widthOf` measures a line of label text.
 */
export function brokenAroundLabels(parts: ShapePart[], m: Markup, scale: Scale | undefined, widthOf: (s: string) => number, dashed: boolean): ShapePart[] {
  const labels = segmentLabels(m, scale);
  if (!labels.length) return parts;
  const { size } = labelStyle(m);
  /** The stretch of the side from `a` to `b` a label takes, as distances from `a`, or null. */
  const gapOn = (a: Point, b: Point): [number, number] | null => {
    const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (!length) return null;
    const [ux, uy] = [(b[0] - a[0]) / length, (b[1] - a[1]) / length];
    for (const label of labels) {
      const [dx, dy] = [label.at[0] - a[0], label.at[1] - a[1]];
      // On this side and running along it.
      if (Math.abs(dx * uy - dy * ux) > size / 2 || Math.abs(Math.sin(label.angle) * ux - Math.cos(label.angle) * uy) > 0.05) continue;
      const half = Math.max(...label.lines.map(widthOf)) / 2 + size / 6;
      const along = dx * ux + dy * uy;
      if (along - half > 0 && along + half < length) return [along - half, along + half];
    }
    return null;
  };
  return parts.flatMap((part): ShapePart[] => {
    if (!part.stroke || part.decoration || part.hatch) return [part];
    const path: PathCmd[] = [];
    let at: Point = [0, 0];
    let start: Point = at;
    let broken = false;
    for (const c of part.path) {
      if (c[0] === 'M') {
        at = start = [c[1], c[2]];
        path.push(c);
        continue;
      }
      if (c[0] === 'C') {
        if (dashed) path.push(['M', at[0], at[1]]);
        at = [c[5], c[6]];
        path.push(c);
        continue;
      }
      const a = at;
      const b: Point = c[0] === 'L' ? [c[1], c[2]] : start;
      at = b;
      if (dashed) path.push(['M', a[0], a[1]]);
      const gap = gapOn(a, b);
      if (!gap) {
        path.push(['L', b[0], b[1]]);
        continue;
      }
      broken = true;
      const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
      const point = (d: number): Point => [a[0] + ((b[0] - a[0]) * d) / length, a[1] + ((b[1] - a[1]) * d) / length];
      const [near, far] = [point(gap[0]), point(gap[1])];
      path.push(['L', near[0], near[1]]);
      if (dashed) path.push(['M', b[0], b[1]], ['L', far[0], far[1]]);
      else path.push(['M', far[0], far[1]], ['L', b[0], b[1]]);
    }
    if (!broken) return [part];
    // The fill keeps the whole outline.
    return [...(part.fill ? [{ ...part, stroke: false }] : []), { ...part, path, fill: null }];
  });
}

/**
 * Standard-font metrics in em units: `ascent` is the baseline's distance below the line's top,
 * `cap` the capital height and `descent` the descender depth below the baseline. They place the
 * visible text block for middle and bottom vertical alignment.
 */
export const TEXT_INK_METRICS = {
  sans: { ascent: 0.931, cap: 0.718, descent: 0.207 }, // Helvetica
  serif: { ascent: 0.891, cap: 0.662, descent: 0.216 }, // Times
  mono: { ascent: 0.805, cap: 0.562, descent: 0.186 }, // Courier
} as const;

/**
 * How far below a line's top its baseline sits, in page units. Canvas, PDF appearance and the CSS
 * editor all put the baseline here, so a line's ink lands in the same place in each.
 */
export function textBaselineOffset(style: { fontFamily?: string; fontSize?: number }): number {
  return TEXT_INK_METRICS[fontKeyword(style.fontFamily)].ascent * (style.fontSize ?? 12);
}

/** One run of a laid-out line: its own font, colour and decoration, at its own position. */
export interface LineRun {
  text: string;
  /** Left edge in page space, with the line's justification gaps up to it. */
  x: number;
  /** Width, including the gaps inside it. */
  width: number;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strikethrough: boolean;
  color: string;
  /** Set only where it differs from the box's own. */
  size?: number;
  font?: string;
  /** Non-zero baseline shift in points (positive up, negative down). */
  rise?: number;
  /** Non-zero extra character spacing in points (`Tc`). */
  charSpacing?: number;
  /** Non-zero extra word spacing in points (`Tw`). */
  wordSpacing?: number;
  /** Horizontal scaling in percent (`Tz`), set only when not 100. */
  scaleX?: number;
}

export interface TextLine {
  text: string;
  x: number;
  y: number;
  width: number;
  gap: number;
  /** The line's largest font size, where it is not the box's: its baseline sits by this. */
  size?: number;
  /** Only where the text has styled parts (and a styled measure was given): the line cut into its runs. */
  runs?: LineRun[];
}

/** How far past a text box's inner width a line may run before it wraps, in points (see `textBoxLines`). */
const WRAP_SLACK = 0.001;

/**
 * The widths text markups are wrapped and sized by: those the saved PDF uses (`standardMeasure`),
 * or `ctx`'s for an installed font. Drawing a box and fitting one to its text must both use this,
 * or a box fitted to a line can wrap it.
 */
export function textMeasurer(ctx: Pick<CanvasRenderingContext2D, 'font' | 'measureText'>, style: Markup['style']): StyledMeasure {
  return (t, bold, italic, size = style.fontSize ?? 12, font = style.fontFamily) => {
    const canvas = (s: string) => {
      ctx.font = cssFont({ ...style, bold, italic, fontFamily: font }, size);
      return ctx.measureText(s).width;
    };
    return (standardMeasure(font, bold, italic, size, canvas) ?? canvas)(t);
  };
}

/**
 * Where each line of a text box goes: `x` is the line's left edge, `y` its top, both in page
 * space, for the box's alignment. `measure` gives a string's width at the box's font size. Where
 * the text has styled parts, `styled` (a width in a given weight and slant) lays it out run by
 * run: each line then lists its `runs`.
 */
export function textBoxLines(m: Markup, measure: (s: string) => number, styled?: StyledMeasure): TextLine[] {
  const b = textArea(m);
  const pad = textPadding(m.style);
  const size = m.style.fontSize ?? 12;
  const inner = b.w - pad * 2;
  // A line may run past the box by a thousandth of a point before it wraps: Bluebeam sizes a box
  // to its words exactly (their standard font widths) and stores it to about 1e-4 pt, so a line
  // that fits can measure a hair wider than its box.
  const wrapAt = inner + WRAP_SLACK;
  const spans = styled ? spansOf(m) : [];
  const base = baseTextStyle(m);
  const runLines = styled && spans.length ? layoutRuns(m.text ?? '', spans, base, wrapAt, styled, m.paragraphs) : null;
  const runs = runLines ? styleRuns(m.text ?? '', spans, base) : [];
  const lines: { text: string; indent: number; last: boolean; paraIndex?: number; start?: number; end?: number; width?: number }[] =
    runLines ?? layoutParagraphs(m.text ?? '', wrapAt, measure, m.paragraphs);
  // A line with smaller or larger parts is as tall as its largest one.
  const sizes = lines.map(({ start, end }) => (runLines && start !== undefined && end !== undefined ? lineSize(runs, start, end, size) : size));
  const first = sizes[0] ?? size;
  const last = sizes[sizes.length - 1] ?? size;
  const baseLh = textLineHeight(m.style);
  const lineLh = (i: number) => {
    const pi = lines[i]?.paraIndex;
    return (pi !== undefined ? m.paragraphs?.[pi]?.lineHeight : undefined) ?? baseLh;
  };
  // Glyphs sit at the top of their line; CSS (the editor, other tools' rich text) splits the extra leading above and below, so shift by half of it. Zero at the default.
  const lead = ((lineLh(0) - TEXT_LINE_HEIGHT) * first) / 2;
  const valign = m.style.verticalAlign ?? 'top';
  // Middle and bottom place the visible ink, not the line boxes, which carry empty space below the glyphs.
  // Middle centres the first line's cap top to the last baseline, so capitals and digits have equal gaps above and below (descenders hang into the lower gap). Bottom keeps descenders on the padding.
  // An installed font uses the metrics of the standard family it falls back to.
  const fm = TEXT_INK_METRICS[fontKeyword(m.style.fontFamily)];
  const inkTopOffset = (fm.ascent - fm.cap) * first + lead;
  // Each baseline drops by at least the box's base line height (CSS / Bluebeam paragraph strut),
  // expanding when a line has a span larger than the box's base size.
  const drops: number[] = [];
  sizes.forEach((s, i) => drops.push(i ? drops[i - 1]! + Math.max(s, size) * lineLh(i) : 0));
  const inkH = (drops[drops.length - 1] ?? 0) + fm.cap * first + (valign === 'middle' ? 0 : fm.descent * last);
  const top =
    valign === 'middle'
      ? b.y + (b.h - inkH) / 2 - inkTopOffset
      : valign === 'bottom'
        ? b.y + b.h - pad - inkH - inkTopOffset
        : b.y + pad;
  return lines.map(({ text, indent, last, paraIndex, start, end, width: measured }, i) => {
    let width = measured ?? measure(text);
    // A wrapped list line hangs in from its first line; aligned text treats the indent as part of the line.
    const full = indent + width;
    const align = (paraIndex !== undefined ? m.paragraphs?.[paraIndex]?.textAlign : undefined) ?? m.style.textAlign ?? 'left';
    const x = (align === 'center' ? b.x + (b.w - full) / 2 : align === 'right' ? b.x + b.w - pad - full : b.x + pad) + indent;
    // Justified: spread the slack over the spaces of every line but a paragraph's last.
    let gap = 0;
    const spaces = (text.match(/ /g) ?? []).length;
    if (align === 'justify' && !last && spaces > 0 && inner - full > 0) {
      gap = (inner - full) / spaces;
      width += gap * spaces;
    }
    // `y` is the top the line would have were all of it its own size, so its baseline is where it belongs.
    const own = sizes[i]!;
    const line: TextLine = { text, x, y: top + lead + drops[i]! + fm.ascent * (first - own), width, gap, ...(own !== size ? { size: own } : {}) };
    if (runLines && styled && start !== undefined && end !== undefined) {
      let at = x;
      line.runs = runsWithin(runs, start, end).map((r) => {
        const w = adjustedRunWidth(styled(r.text, r.bold, r.italic, r.size, r.font), r.text, r) + gap * (r.text.match(/ /g) ?? []).length;
        const run: LineRun = {
          text: r.text,
          x: at,
          width: w,
          bold: r.bold,
          italic: r.italic,
          underline: r.underline,
          strikethrough: r.strikethrough,
          color: r.color,
          ...(r.size !== undefined ? { size: r.size } : {}),
          ...(r.font !== undefined ? { font: r.font } : {}),
          ...(r.rise ? { rise: r.rise } : {}),
          ...(r.charSpacing ? { charSpacing: r.charSpacing } : {}),
          ...(r.wordSpacing ? { wordSpacing: r.wordSpacing } : {}),
          ...(r.scaleX ? { scaleX: r.scaleX } : {}),
        };
        at += w;
        return run;
      });
    }
    return line;
  });
}

/**
 * How far below a top-aligned text its first line sits for the box's vertical alignment, in page
 * units (0 for top; can be negative when the text overflows). The in-place editor adds it to its
 * top padding so typing starts where the rendered text sits.
 */
export function textBlockShift(m: Markup, measure: (s: string) => number, styled?: StyledMeasure): number {
  if ((m.style.verticalAlign ?? 'top') === 'top') return 0;
  const aligned = textBoxLines(m, measure, styled)[0];
  const top = textBoxLines({ ...m, style: { ...m.style, verticalAlign: 'top' } }, measure, styled)[0];
  return aligned && top ? aligned.y - top.y : 0;
}

/** Draws one run, applying character spacing (`Tc`), word spacing (`Tw`) and horizontal scaling (`Tz`). */
function drawStyledRun(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, gap: number, charSpacing = 0, wordSpacing = 0, scaleX = 100) {
  const sx = scaleX / 100;
  const effGap = sx !== 1 ? gap / sx + wordSpacing : gap + wordSpacing;
  const paint = (px: number) => {
    if (!charSpacing) {
      drawJustified(ctx, { text, x: px, y, gap: effGap });
      return;
    }
    let cx = px;
    for (const ch of text) {
      ctx.fillText(ch, cx, y);
      cx += ctx.measureText(ch).width + charSpacing + (ch === ' ' ? effGap : 0);
    }
  };
  if (sx === 1) {
    paint(x);
    return;
  }
  ctx.save();
  ctx.translate(x, 0);
  ctx.scale(sx, 1);
  paint(0);
  ctx.restore();
}

/** Draws one laid-out line, widening its word gaps when the line is justified. */
function drawJustified(ctx: CanvasRenderingContext2D, line: { text: string; x: number; y: number; gap: number }) {
  if (!line.gap) {
    ctx.fillText(line.text, line.x, line.y);
    return;
  }
  // Word by word, so it works where canvas wordSpacing is missing.
  let x = line.x;
  const space = ctx.measureText(' ').width + line.gap;
  for (const word of line.text.split(' ')) {
    ctx.fillText(word, x, line.y);
    x += ctx.measureText(word).width + space;
  }
}

/**
 * Draws a markup. `ctx` must already map page space (points) to the canvas. `zoom` (CSS px per
 * point) keeps strokes at least one pixel wide so thin markups stay visible when zoomed out.
 * `scale` is the page's drawing scale, used for measurement labels.
 */
/** What drawing a legend needs besides the legend itself: the markups it lists and their scales. */
export interface LegendSource {
  all: () => readonly Markup[];
  scaleFor: (pageIndex: number) => Scale;
  /** The scale each markup is measured at (its viewport's); its page's when unset. */
  scaleOf?: (m: Markup) => Scale;
}

export function drawMarkup(ctx: CanvasRenderingContext2D, m: Markup, zoom = Infinity, scale?: Scale, legends?: LegendSource) {
  if (m.hidden) return;
  const { style } = m;
  ctx.save();
  if (m.rotation) {
    const [cx, cy] = rotationCentre(m);
    ctx.translate(cx, cy);
    ctx.rotate((m.rotation * Math.PI) / 180);
    ctx.translate(-cx, -cy);
  }
  const strokeAlpha = style.opacity * (style.strokeOpacity ?? 1);
  ctx.globalAlpha = style.opacity;
  // Highlighters multiply by default so drawing detail stays visible underneath.
  const blend = BLEND_MODES.find((b) => b.value === effectiveBlendMode(m))!.canvas;
  // A filled shape blends its fill and hatch only; its border and text draw normally.
  const fillOnly = blendsFillOnly(m);
  ctx.globalCompositeOperation = fillOnly ? 'source-over' : blend;
  const lineWidth = Math.max(style.width, 1 / zoom);
  ctx.lineWidth = lineWidth;
  ctx.strokeStyle = style.stroke;
  const ends = strokeEnds(m.type);
  ctx.lineJoin = ends.join;
  ctx.lineCap = ends.cap;
  ctx.miterLimit = MITER_LIMIT;
  // An AI draft no person has approved yet is drawn dashed, whatever its own line, so it reads as a proposal.
  const draftDash = isAiDraft(m) ? Math.max(lineWidth, 2 / (Number.isFinite(zoom) ? zoom : 1)) : 0;
  const dash = draftDash ? [draftDash * 5, draftDash * 3] : (style.dashArray ?? dashPattern(style.dash, lineWidth));
  const dots = !draftDash && hasDots(style);
  const gap = lineGap(m, scale, (s) => {
    ctx.font = cssFont(style, style.fontSize ?? 10, isMeasureKind(m.type));
    return ctx.measureText(s).width;
  });
  if (gap) {
    // Everything but the text's box.
    ctx.save();
    ctx.beginPath();
    ctx.rect(-1e5, -1e5, 2e5, 2e5);
    gap.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    ctx.closePath();
    ctx.clip('evenodd');
  }
  const outline = brokenAroundLabels(
    markupShape(m),
    m,
    scale,
    (s) => {
      ctx.font = cssFont(style, labelStyle(m).size, true);
      return ctx.measureText(s).width;
    },
    dash.length > 0,
  );
  for (const part of styledParts(outline, style.lineStyle, style.width, style.lineStyle ? canvasMeasure(ctx) : () => 0)) {
    if (part.art) {
      ctx.save();
      ctx.globalAlpha = strokeAlpha;
      paintArt(ctx, part.art);
      ctx.restore();
      continue;
    }
    if (part.hatch && part.clip) {
      ctx.save();
      if (fillOnly) ctx.globalCompositeOperation = blend;
      // Hatch lines draw at stroke opacity (PDF /CA), while fillOpacity (/ca) only fades the background fill.
      paintHatch(ctx, part.clip, part.evenOdd, part.hatch, strokeAlpha, zoom);
      ctx.restore();
      continue;
    }
    const fillAlpha = style.opacity * (style.fillOpacity ?? 1);
    if (part.fill && part.stroke && !part.decoration && !fillOnly && strokeAlpha < 1 && fillAlpha > 0) {
      ctx.save();
      ctx.setLineDash(dash);
      if (dots) ctx.lineCap = 'round';
      const done = paintFillAndBorder(ctx, part.path, part.fill, part.evenOdd ? 'evenodd' : 'nonzero', fillAlpha, strokeAlpha);
      ctx.restore();
      if (done) continue;
    }
    tracePath(ctx, part.path);
    if (part.fill) {
      ctx.save();
      if (fillOnly && !part.decoration) ctx.globalCompositeOperation = blend;
      ctx.globalAlpha = part.decoration ? strokeAlpha : style.opacity * (style.fillOpacity ?? 1);
      ctx.fillStyle = part.fill;
      ctx.fill(part.evenOdd ? 'evenodd' : 'nonzero');
      ctx.restore();
    }
    if (part.stroke) {
      ctx.save();
      ctx.globalAlpha = strokeAlpha;
      ctx.setLineDash(part.decoration ? [] : dash);
      if (dots && !part.decoration) ctx.lineCap = 'round';
      ctx.stroke();
      ctx.restore();
    }
  }
  if (gap) ctx.restore();
  ctx.setLineDash([]);
  if (m.type === 'count' && style.countSymbol) {
    const sym = style.countSymbol;
    const r = markerSize(m);
    if (sym.image) {
      const img = markupImage(sym.image);
      if (img) {
        const { w, h } = countSymbolImageBox(sym.aspect ?? img.naturalWidth / Math.max(1, img.naturalHeight), r);
        for (const [x, y] of m.points) ctx.drawImage(img, x - w / 2, y - h / 2, w, h);
      }
    } else if (sym.markups?.length) {
      const k = r / COUNT_SYMBOL_REF;
      for (const [x, y] of m.points) {
        ctx.save();
        ctx.translate(x, y);
        ctx.scale(k, k);
        for (const sub of sym.markups) {
          drawMarkup(ctx, { ...sub, style: { ...sub.style, opacity: sub.style.opacity * style.opacity, showLabel: false } }, zoom * k);
        }
        ctx.restore();
      }
    }
  }
  for (const label of drawnLabels(m, scale)) {
    const { size, background } = labelStyle(m);
    ctx.font = cssFont(style, size, true);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const { w, h, ys } = labelBox(label.lines, size, (s) => ctx.measureText(s).width);
    let [x, y] = label.at;
    ctx.save();
    if (label.angle) {
      ctx.translate(x, y);
      ctx.rotate(label.angle);
      x = y = 0;
    }
    if (label.boxed) {
      ctx.globalAlpha = style.opacity;
      ctx.fillStyle = style.fill ?? '#ffffff';
      ctx.fillRect(x - w / 2, y - h / 2, w, h);
      ctx.globalAlpha = strokeAlpha;
      ctx.strokeStyle = style.stroke;
      ctx.setLineDash(dash.length ? dash : [style.width * 3, style.width * 2]);
      ctx.strokeRect(x - w / 2, y - h / 2, w, h);
      ctx.setLineDash([]);
    } else if (background) {
      ctx.globalAlpha = (style.labelBackgroundOpacity ?? 0.85) * style.opacity;
      ctx.fillStyle = background;
      ctx.fillRect(x - w / 2, y - h / 2, w, h);
    }
    ctx.globalAlpha = style.opacity;
    ctx.fillStyle = textColor(style);
    // Canvas textBaseline='middle' sits slightly above Helvetica's cap-centre; inline Revu labels sit slightly lower.
    const inlineDrop = m.style.labelInline ? size * (label.lines.length > 1 ? 0.06 : 0.1) : 0;
    label.lines.forEach((line, i) => {
      ctx.fillText(line, x, y + ys[i]! + inlineDrop);
      const lw = ctx.measureText(line).width;
      if (style.underline) underline(ctx, x - lw / 2, y + ys[i]! + inlineDrop + size * 0.45, lw, size);
      if (style.strikethrough) underline(ctx, x - lw / 2, y + ys[i]! + inlineDrop, lw, size);
    });
    ctx.restore();
  }
  const dim = dimensionText(m);
  if (dim) {
    ctx.save();
    ctx.translate(dim.at[0], dim.at[1]);
    ctx.rotate(dim.angle);
    ctx.font = cssFont(style, dim.size);
    ctx.fillStyle = textColor(style);
    ctx.textAlign = 'center';
    ctx.textBaseline = dim.inline ? 'middle' : 'bottom';
    ctx.fillText(dim.text, 0, dim.inline ? dim.size * 0.1 : 0);
    ctx.restore();
  }
  const flow = connectorLabel(m);
  if (flow) {
    // On a background, so the line does not run through it.
    ctx.font = cssFont(style, flow.size);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const w = ctx.measureText(flow.text).width + flow.size * 0.6;
    const h = flow.size * 1.4;
    const background = labelStyle(m).background;
    if (background) {
      ctx.fillStyle = background;
      ctx.fillRect(flow.at[0] - w / 2, flow.at[1] - h / 2, w, h);
    }
    ctx.fillStyle = textColor(style);
    ctx.fillText(flow.text, flow.at[0], flow.at[1]);
  }
  if (hasVector(m) && vectorPainter) {
    const img = m.image ? markupImage(m.image) : null;
    const { clip, full } = imageFrame(m);
    const place = pictureMatrix(m);
    ctx.save();
    ctx.beginPath();
    ctx.rect(clip.x, clip.y, clip.w, clip.h);
    ctx.clip();
    vectorPainter(ctx, m.vector, place, () => {
      if (img) ctx.drawImage(img, full.x, full.y, full.w, full.h);
    });
    const overlay = m.vector.overlay ? markupImage(m.vector.overlay) : null;
    if (overlay) {
      ctx.transform(...place);
      ctx.drawImage(overlay, 0, 0, m.vector.width, m.vector.height);
    }
    ctx.restore();
  } else if ((isImageType(m.type) || m.type === 'attachment' || m.type === 'note') && m.image) {
    const img = markupImage(m.image);
    if (img) {
      const { clip, full } = imageFrame(m);
      ctx.save();
      ctx.beginPath();
      ctx.rect(clip.x, clip.y, clip.w, clip.h);
      ctx.clip();
      ctx.drawImage(img, full.x, full.y, full.w, full.h);
      ctx.restore();
    }
  }
  if (isTextType(m.type) && m.text) {
    const b = contentBox(m);
    const size = style.fontSize ?? 12;
    ctx.font = cssFont(style, size);
    ctx.fillStyle = textColor(style);
    ctx.strokeStyle = textColor(style);
    ctx.textBaseline = 'alphabetic';
    ctx.textAlign = 'left';
    ctx.beginPath();
    ctx.rect(b.x, b.y, b.w, b.h);
    ctx.clip();
    const base = textBaselineOffset(style);
    const saved = textMeasurer(ctx, style);
    // Typewriter text has no width to wrap in: its box is fitted to its lines, and one fitted by the
    // screen font's widths (as earlier versions did) must not wrap by a hair, so the narrower counts.
    const styledMeasure: StyledMeasure =
      m.type !== 'typewriter'
        ? saved
        : (t, bold, italic, runSize = size, font = style.fontFamily) => {
            const width = saved(t, bold, italic, runSize, font);
            ctx.font = cssFont({ ...style, bold, italic, fontFamily: font }, runSize);
            return Math.min(width, ctx.measureText(t).width);
          };
    const lines = textBoxLines(m, (s) => styledMeasure(s, !!style.bold, !!style.italic), styledMeasure);
    ctx.font = cssFont(style, size);
    for (const line of lines) {
      if (line.runs) {
        // Styled parts: each run in its own font and colour, with its own underline and strikethrough.
        const baseline = line.y + textBaselineOffset({ ...style, fontSize: line.size ?? size });
        for (const run of line.runs) {
          const runSize = run.size ?? size;
          const rise = run.rise ?? 0;
          ctx.font = cssFont({ ...style, bold: run.bold, italic: run.italic, fontFamily: run.font ?? style.fontFamily }, runSize);
          ctx.fillStyle = run.color;
          drawStyledRun(ctx, run.text, run.x, baseline - rise, line.gap, run.charSpacing, run.wordSpacing, run.scaleX);
          if (/^\s*$/.test(run.text)) continue;
          // Decorations hang from the top this run would have on the shared baseline.
          const top = baseline - rise - textBaselineOffset({ ...style, fontSize: runSize });
          if (run.underline) underline(ctx, run.x, top + runSize * 0.98, run.width, runSize);
          if (run.strikethrough) underline(ctx, run.x, top + runSize * 0.55, run.width, runSize);
        }
        continue;
      }
      drawJustified(ctx, { ...line, y: line.y + base });
      if (style.underline && line.text) underline(ctx, line.x, line.y + size * 0.98, line.width, size);
      if (style.strikethrough && line.text) underline(ctx, line.x, line.y + size * 0.55, line.width, size);
    }
  }
  if (m.type === 'legend') drawLegend(ctx, m, zoom, legends);
  if (m.type === 'table') drawTable(ctx, m);
  if (m.type === 'space' && m.points.length > 2) {
    const [x, y] = polygonCentroid(m.points);
    ctx.font = cssFont(style, style.fontSize ?? 14, true);
    ctx.fillStyle = style.stroke;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(spaceName(m), x, y);
  }
  if (m.type === 'stamp' && m.stamp?.art) {
    // A picture with its text over it, the text placed by fractions of the box.
    const b = boundsOf(m.points);
    const img = markupImage(m.stamp.art.image);
    if (img) ctx.drawImage(img, b.x, b.y, b.w, b.h);
    for (const t of m.stamp.art.texts) {
      ctx.font = `${t.italic ? 'italic ' : ''}${t.bold ? 'bold ' : ''}${t.size * b.h}px ${TEXT_FONT_FAMILY}`;
      ctx.fillStyle = t.color;
      ctx.textBaseline = 'middle';
      ctx.textAlign = t.align;
      const x = b.x + (t.align === 'left' ? t.x : t.align === 'right' ? t.x + t.w : t.x + t.w / 2) * b.w;
      ctx.fillText(t.text, x, b.y + (t.y + t.h / 2) * b.h, Math.max(1, t.w * b.w));
    }
  } else if (m.type === 'stamp' && m.stamp) {
    const b = boundsOf(m.points);
    const measure = (text: string, bold: boolean) => {
      ctx.font = `${bold ? 'bold ' : ''}100px ${TEXT_FONT_FAMILY}`;
      return ctx.measureText(text).width / 100;
    };
    ctx.fillStyle = style.stroke;
    ctx.strokeStyle = style.stroke;
    ctx.textBaseline = 'middle';
    for (const line of stampLayout(b, m.stamp, measure)) {
      ctx.font = `${line.bold ? 'bold ' : ''}${line.size}px ${TEXT_FONT_FAMILY}`;
      ctx.textAlign = line.align;
      ctx.fillText(line.text, line.x, line.y);
      if (line.box) {
        const { x, y, size, ticked } = line.box;
        ctx.setLineDash([]);
        ctx.lineWidth = size * 0.1;
        ctx.strokeRect(x, y, size, size);
        if (ticked) {
          ctx.lineWidth = size * 0.16;
          ctx.beginPath();
          for (const [i, [px, py]] of stampTick(line.box).entries()) i ? ctx.lineTo(px, py) : ctx.moveTo(px, py);
          ctx.stroke();
        }
      }
    }
  }
  ctx.restore();
}

/** A table's cell text, each cell's lines laid out and clipped like a text box. */
function drawTable(ctx: CanvasRenderingContext2D, m: Markup) {
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'left';
  for (const cell of tableCells(m)) {
    if (!cell.text) continue;
    // Each cell has the table's text style, with what it sets of its own.
    const size = cell.style.fontSize ?? 12;
    ctx.font = cssFont(cell.style, size);
    ctx.fillStyle = textColor(cell.style);
    ctx.save();
    ctx.beginPath();
    ctx.rect(cell.rect.x, cell.rect.y, cell.rect.w, cell.rect.h);
    ctx.clip();
    const canvasWidth = (s: string) => ctx.measureText(s).width;
    const cellMeasure = standardMeasure(cell.style.fontFamily, !!cell.style.bold, !!cell.style.italic, size, canvasWidth) ?? canvasWidth;
    for (const line of textBoxLines(tableCellText(m, cell), cellMeasure)) {
      drawJustified(ctx, { ...line, y: line.y + textBaselineOffset({ ...cell.style, fontSize: size }) });
      if (cell.style.underline && line.text) underline(ctx, line.x, line.y + size * 0.98, line.width, size);
    }
    ctx.restore();
  }
}

/** A legend's title and rows: symbol, description, quantity and measurement total. */
function drawLegend(ctx: CanvasRenderingContext2D, m: Markup, zoom: number, source?: LegendSource) {
  const rows = source ? legendRows(m, source.all(), source.scaleFor, source.scaleOf) : [];
  const L = legendLayout(m, Math.max(rows.length, 1));
  const size = L.fontSize;
  ctx.save();
  ctx.beginPath();
  ctx.rect(L.box.x, L.box.y, L.box.w, L.box.h);
  ctx.clip();
  ctx.fillStyle = textColor(m.style);
  ctx.textBaseline = 'middle';
  ctx.font = cssFont(m.style, size * 1.1, true);
  ctx.textAlign = 'left';
  ctx.fillText('Legend', L.title.x, L.title.y);
  ctx.font = cssFont(m.style, size);
  if (!rows.length) {
    ctx.globalAlpha *= 0.6;
    ctx.fillText('No markups yet', L.rows[0]!.labelX, L.rows[0]!.y + L.rows[0]!.h / 2);
  }
  rows.forEach((row, i) => {
    const r = L.rows[i]!;
    // Band separators, then the symbol drawn as a small copy of the markup.
    ctx.save();
    ctx.globalAlpha = 0.25;
    ctx.strokeStyle = m.style.stroke;
    ctx.lineWidth = Math.max(0.5, 1 / zoom);
    ctx.beginPath();
    ctx.moveTo(L.box.x, r.y);
    ctx.lineTo(L.box.x + L.box.w, r.y);
    ctx.stroke();
    ctx.restore();
    drawMarkup(ctx, legendSymbol(row.sample, r.symbol), zoom);
    const cy = r.y + r.h / 2;
    ctx.fillStyle = textColor(m.style);
    ctx.textAlign = 'left';
    ctx.fillText(row.label, r.labelX, cy);
    ctx.textAlign = 'right';
    ctx.fillText(String(row.count), r.countX, cy);
    if (row.measure) ctx.fillText(row.measure, r.measureX, cy);
  });
  ctx.restore();
}

function underline(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, size: number) {
  ctx.save();
  ctx.strokeStyle = ctx.fillStyle;
  ctx.lineWidth = Math.max(size * 0.06, 0.25);
  ctx.lineCap = 'butt';
  ctx.beginPath();
  ctx.moveTo(x, y);
  ctx.lineTo(x + w, y);
  ctx.stroke();
  ctx.restore();
}

/**
 * Dashed bounds plus corner handles (none for locked markups, drawn with a solid outline);
 * `zoom` (CSS px per point) keeps them constant on screen.
 */
/** `handlePx` is the handles' size on screen (larger for fingers). */
export function drawSelection(ctx: CanvasRenderingContext2D, m: Markup, zoom: number, handlePx = 6) {
  const px = 1 / zoom;
  ctx.save();
  if (m.rotation) {
    // The box and handles turn with the markup; a round handle above it turns it.
    const [cx, cy] = rotationCentre(m);
    ctx.translate(cx, cy);
    ctx.rotate((m.rotation * Math.PI) / 180);
    ctx.translate(-cx, -cy);
  }
  const b = markupBounds({ ...m, rotation: 0 });
  ctx.lineWidth = px;
  ctx.strokeStyle = '#3b82f6';
  ctx.setLineDash(m.locked ? [] : [4 * px, 3 * px]);
  const pointsTurn = TURNED_BY_POINTS.has(m.type) ? (m.pointsTurn ?? 0) : 0;
  if (pointsTurn) {
    // A turned three-point arc's box turns with it, about its own middle; its point handles stay on its points.
    const [cx, cy] = rotationCentre(m);
    const own = markupBounds({ ...m, points: pointsInOwnFrame(m), pointsTurn: undefined, rotation: 0 });
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate((pointsTurn * Math.PI) / 180);
    ctx.translate(-cx, -cy);
    ctx.strokeRect(own.x, own.y, own.w, own.h);
    ctx.restore();
  } else ctx.strokeRect(b.x, b.y, b.w, b.h);
  ctx.setLineDash([]);
  if (m.locked) {
    ctx.restore();
    return;
  }
  ctx.fillStyle = '#fff';
  const h = handlePx * px;
  const box = TYPE_INFO[m.type].handles === 'box';
  const calloutBox = m.type === 'callout' && m.points.length >= 4;
  const n = m.points.length;
  const bezier = curveHandles(m);
  if (bezier.length) {
    // Bluebeam-style cubic Bézier handles: thin dashed blue tangent lines + yellow-gold circular knobs.
    ctx.save();
    ctx.strokeStyle = '#3b82f6';
    ctx.lineWidth = px;
    ctx.setLineDash([3 * px, 2 * px]);
    for (const c of bezier) {
      ctx.beginPath();
      ctx.moveTo(c.anchor[0], c.anchor[1]);
      ctx.lineTo(c.at[0], c.at[1]);
      ctx.stroke();
    }
    ctx.setLineDash([]);
    ctx.fillStyle = '#d4a017';
    ctx.strokeStyle = '#3f3f46';
    for (const c of bezier) {
      ctx.beginPath();
      ctx.arc(c.at[0], c.at[1], h / 2, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
    ctx.restore();
  }
  handlePositions({ ...m, rotation: 0 }).forEach(([x, y], i) => {
    // A box's corners are round and the middles of its edges square, as in Bluebeam.
    // Vertices on a curved path are yellow-gold circles matching Bluebeam's Bézier UI.
    if (bezier.length && TYPE_INFO[m.type].handles === 'vertices') {
      ctx.save();
      ctx.fillStyle = '#d4a017';
      ctx.strokeStyle = '#3f3f46';
      ctx.beginPath();
      ctx.arc(x, y, h / 2, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.restore();
      return;
    }
    const isCorner = (box && BOX_CORNERS.includes(i)) || (calloutBox && (i === 2 || i === 3 || i === n || i === n + 1));
    if (isCorner) {
      ctx.beginPath();
      ctx.arc(x, y, h / 2, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      return;
    }
    ctx.fillRect(x - h / 2, y - h / 2, h, h);
    ctx.strokeRect(x - h / 2, y - h / 2, h, h);
  });
  ctx.restore();
  const text = labelHandles(m, zoom);
  if (text) {
    // The text's own knobs: a round one on it to drag it, and one beyond it to turn it.
    ctx.save();
    ctx.lineWidth = px;
    ctx.strokeStyle = '#3b82f6';
    ctx.beginPath();
    ctx.moveTo(text.rotate.stem[0], text.rotate.stem[1]);
    ctx.lineTo(text.rotate.at[0], text.rotate.at[1]);
    ctx.stroke();
    ctx.fillStyle = '#facc15';
    ctx.beginPath();
    ctx.arc(text.move[0], text.move[1], h / 2 + px, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = '#fff';
    ctx.beginPath();
    ctx.arc(text.rotate.at[0], text.rotate.at[1], 4 * px, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }
  // Another measurement's label: a round knob under it to drag it.
  const labelKnob = labelMoveKnob(m);
  if (labelKnob) {
    ctx.save();
    ctx.lineWidth = px;
    ctx.strokeStyle = '#3b82f6';
    ctx.fillStyle = '#facc15';
    ctx.beginPath();
    ctx.arc(labelKnob[0], labelKnob[1], h / 2 + px, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }
  const knob = rotateHandle(m, zoom);
  if (knob) {
    ctx.save();
    ctx.lineWidth = px;
    ctx.strokeStyle = '#3b82f6';
    ctx.fillStyle = '#fff';
    ctx.beginPath();
    ctx.moveTo(knob.stem[0], knob.stem[1]);
    ctx.lineTo(knob.at[0], knob.at[1]);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(knob.at[0], knob.at[1], 4 * px, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }
}

/** The rotate handle of a selected, rotatable markup: above the top of its box, turned with it. */
export function rotateHandle(m: Markup, zoom: number): { at: [number, number]; stem: [number, number] } | null {
  const byPoints = TURNED_BY_POINTS.has(m.type);
  if (m.locked || !(ROTATABLE.has(m.type) || byPoints)) return null;
  // A callout's knob sits above its text box, which is what turns (its leaders reach elsewhere). A turned
  // three-point arc's knob sits above it in its own frame, turned with it (`pointsTurn`).
  const b =
    m.type === 'callout' && m.points.length >= 4
      ? contentBox(m)
      : markupBounds(byPoints ? { ...m, points: pointsInOwnFrame(m), pointsTurn: undefined, rotation: 0 } : { ...m, rotation: 0 });
  const c = rotationCentre(m);
  const turn = byPoints ? (m.pointsTurn ?? 0) : (m.rotation ?? 0);
  // A three-point arc's middle need not be its drawn box's: its knob sits straight above the middle it
  // turns about, so grabbing it does not turn it.
  const x = byPoints ? c[0] : b.x + b.w / 2;
  const top: [number, number] = [x, b.y];
  const at: [number, number] = [x, b.y - 18 / zoom];
  return { stem: rotatePoint(top, c, turn), at: rotatePoint(at, c, turn) };
}

/**
 * A selected Length or Dimension's text knobs: `move` on the text (drag it along or off the line)
 * and `rotate` beyond its top (turn it), with the text's current turn in degrees clockwise.
 */
export function labelHandles(m: Markup, zoom: number): { move: Point; rotate: { at: Point; stem: Point }; angle: number } | null {
  if (m.locked) return null;
  const line = dimensionLine(m);
  if (!line || (m.type === 'length' ? m.style.showLabel === false : !m.text)) return null;
  const dim = dimensionText(m);
  const angle = dim ? dim.angle : ((m.style.labelRotation ?? 0) * Math.PI) / 180;
  const size = m.style.fontSize ?? 10;
  // Up the text: its left-hand normal in page space (y down).
  const up: Point = [Math.sin(angle), -Math.cos(angle)];
  const move: Point = dim && !dim.inline ? [dim.at[0] + up[0] * size * 0.4, dim.at[1] + up[1] * size * 0.4] : (dim?.at ?? line.text);
  const reach = size * (dim ? 0.8 : 0.7);
  const stem: Point = [move[0] + up[0] * reach, move[1] + up[1] * reach];
  const at: Point = [stem[0] + up[0] * (14 / zoom), stem[1] + up[1] * (14 / zoom)];
  return { move, rotate: { at, stem }, angle: (angle * 180) / Math.PI };
}

/** A box's handles by index: its two defining corners, the other two corners, then the middles of its four edges. */
export const BOX_CORNERS: readonly number[] = [0, 1, 2, 3];

/** The handle across the box from each box handle (the one that stays put while it is dragged). */
export const BOX_OPPOSITE: readonly number[] = [1, 0, 3, 2, 5, 4, 7, 6];

/**
 * Draggable handles. Lines expose their end points, boxes their corners and edge middles (the two
 * points they are defined by first), measurements and click-drawn shapes every vertex; pen strokes
 * and notes are move-only. Index i < 2 corresponds to `m.points[i]`.
 */
export function handlePositions(m: Markup): [number, number][] {
  const handles = TYPE_INFO[m.type].handles;
  // A connector's bends are routed for it: only its two ends are handles.
  const ends = m.type === 'connector' && m.points.length > 1 ? [m.points[0]!, m.points[m.points.length - 1]!] : m.points.slice(0, 2);
  // A callout exposes its leader vertices (tip, knee, ...) plus all 8 handles of its text box (points 2-3 are the first two corners).
  const pts =
    m.type === 'callout' && m.points.length >= 4
      ? [...m.points, ...boxHandles(m.points.slice(2, 4)).slice(2)]
      : handles === 'none'
        ? []
        : handles === 'vertices'
          ? m.holes?.length
            ? [...m.points, ...m.holes.flat()]
            : m.points
          : handles === 'box'
            ? boxHandles(m.points)
            : ends;
  if (!m.rotation) return pts;
  const c = rotationCentre(m);
  return pts.map((p) => rotatePoint(p, c, m.rotation!));
}

/** Handle positions of a box given by two opposite corners (see `BOX_CORNERS`). */
function boxHandles(points: readonly Point[]): Point[] {
  const [a, b] = [points[0]!, points[1] ?? points[0]!];
  return [a, b, [b[0], a[1]], [a[0], b[1]], [(a[0] + b[0]) / 2, a[1]], [(a[0] + b[0]) / 2, b[1]], [a[0], (a[1] + b[1]) / 2], [b[0], (a[1] + b[1]) / 2]];
}
