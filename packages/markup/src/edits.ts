import { boundsOf, contentBox, flagTip, isTextType, rotatePoint, rotationCentre, type Markup, type MarkupStyle, type Point } from './model';
import { layoutParagraphs } from './textLists';
import { baseTextStyle, layoutRuns, lineSize, spansOf, styleRuns, type StyledMeasure } from './textSpans';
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
  const box = contentBox(m);
  const spans = styled ? spansOf(m) : [];
  const lines: { text: string; indent: number; width?: number; start?: number; end?: number }[] = styled && spans.length ? layoutRuns(m.text ?? '', spans, baseTextStyle(m), box.w - pad * 2, styled) : layoutParagraphs(m.text ?? '', box.w - pad * 2, measure);
  const textW = Math.max(0, ...lines.map((l) => l.indent + (l.width ?? measure(l.text.trimEnd()))));
  // Slack scaled to the font: the exported PDF measures text with its own font tables, a hair off the canvas.
  let w = Math.ceil(textW + pad * 2 + Math.max(1, size * 0.15));
  if (textW <= box.w - pad * 2) w = Math.min(w, box.w);
  const runs = styleRuns(m.text ?? '', spans, baseTextStyle(m));
  const sizes = lines.map((l) => (l.start !== undefined && l.end !== undefined ? lineSize(runs, l.start, l.end, size) : size));
  const h = Math.ceil(sizes.reduce((sum, s) => sum + s * textLineHeight(m.style), 0) + pad * 2);
  let pts: Point[];
  if (m.type === 'callout') {
    if (m.points.length < 4) return null;
    pts = m.points.map((p) => [p[0], p[1]] as Point);
    pts[2] = [box.x, box.y];
    pts[3] = [box.x + w, box.y + h];
  } else if (m.type === 'flagLabel') {
    // The pointed end grows with the box's height; solve for the outer width that leaves `w` for text.
    const b = boundsOf(m.points);
    let outer = w + h / 2;
    for (let i = 0; i < 4; i++) outer = w + flagTip({ x: 0, y: 0, w: outer, h });
    pts = [[b.x, b.y], [b.x + outer, b.y + h]];
  } else {
    pts = [[box.x, box.y], [box.x + w, box.y + h]];
  }
  if (!m.rotation) return pts;
  // Turned about its centre, a smaller box would swing its corner away: slide it back.
  const corner = contentBox(m);
  const before = rotatePoint([corner.x, corner.y], rotationCentre(m), m.rotation);
  const after = rotatePoint([contentBox({ type: m.type, points: pts }).x, contentBox({ type: m.type, points: pts }).y], rotationCentre({ type: m.type, points: pts }), m.rotation);
  const [dx, dy] = [before[0] - after[0], before[1] - after[1]];
  return pts.map((p) => [p[0] + dx, p[1] + dy] as Point);
}
