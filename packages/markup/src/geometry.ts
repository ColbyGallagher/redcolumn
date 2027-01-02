import { arcPoints } from './arc';
import { expandArcs } from '@nb/measure';
import { boxShapeOf, shapeVertices } from './boxShape';
import { calloutLanding, calloutLeaders } from './callout';
import { markupLines } from './textSelect';
import { wrapParagraph } from './textLists';
import { boundsOf, expandCurves, flowBar, flowRim, flowSlant, type CubicCurve, type FlowShapeKind, type Rect, outlinePoints, rotatePoint, rotationCentre, capSize, circleOf, cloudRadius, cloudBumps, cloudCorners, hookedCloudSpacing, mapGeometry, type Geometry, contentBox, manualBox, dimensionLine, flagTip, markerSize, markupBounds, unrotate, type CountShape, type BoxShape, type Markup, type Point } from './model';
import { TYPE_INFO } from './types';
import { resolveHatch, type HatchSpec } from './hatches';
import { lineEnds, type LineEnding } from './style';
import { tableCells, tableLines } from './table';
import type { LineArt } from './lineStyle';

/** Path commands in page space. `C` is a cubic Bézier: two control points, then the end point. */
export type PathCmd = ['M', number, number] | ['L', number, number] | ['C', number, number, number, number, number, number] | ['Z'];

export interface ShapePart {
  path: PathCmd[];
  stroke: boolean;
  /** Fill color, or null for none. */
  fill: string | null;
  /**
   * Line endings and other solid details: never dashed, and filled at the markup's opacity rather
   * than its fill opacity.
   */
  decoration?: boolean;
  /** Clip hatch (and any other fill of this part) to this path. */
  clip?: PathCmd[];
  /** Tile this hatch inside `clip`. The path stays empty so tiles are not expanded into commands. */
  hatch?: { id: string; scale: number; color: string; spec?: HatchSpec };
  /** Fill (or clip) with the even-odd rule, so inner rings are holes. */
  evenOdd?: boolean;
  /** A custom line style laid out along a stroke (see `styledParts`): strokes and fills in the line color, and text. */
  art?: LineArt;
  /** The path is a curve drawn as short straight pieces, so a line style finds no corners along it. */
  smooth?: boolean;
}

/**
 * How Revu ends and joins a markup's lines: ends cut off flat and corners run out to a point, except
 * that freehand ink and squiggles are rounded and a cloud's arcs meet roundly.
 */
export function strokeEnds(type: Markup['type']): { cap: 'butt' | 'round'; join: 'miter' | 'round' } {
  if (type === 'pen' || type === 'highlighter' || type === 'squiggly') return { cap: 'round', join: 'round' };
  return { cap: 'butt', join: type === 'cloud' || type === 'polygonCloud' ? 'round' : 'miter' };
}

/** Whether a preset line style has dots: zero-length dashes, which only round line ends show. */
export function hasDots({ dashArray, dash }: Markup['style']): boolean {
  if (dashArray) return dashArray.some((length, i) => i % 2 === 0 && length === 0);
  return dash === 'dotted' || dash === 'dashDot' || dash === 'dashDotDot';
}

/** Cubic Bézier constant for approximating a quarter circle. */
const KAPPA = 0.5522847498;

/** Vector shapes that draw a markup. Text content is laid out separately (see `layoutText`). */
export function markupShape(m: Markup): ShapePart[] {
  const parts = baseShape(m);
  if (resolveHatch(m.style.hatch, m.style.hatchSpec) && parts[0] && isClosed(m)) {
    const outline = parts[0];
    const hatch: ShapePart = {
      path: [],
      stroke: false,
      fill: null,
      clip: outline.path,
      evenOdd: outline.evenOdd,
      hatch: { id: m.style.hatch!, scale: m.style.hatchScale ?? 100, color: m.style.hatchColor ?? m.style.stroke, ...(m.style.hatchSpec ? { spec: m.style.hatchSpec } : {}) },
    };
    // As Revu draws it, the hatch goes over the fill but under the border, so it never runs into the
    // line: the outline's fill, then the hatch, then the outline's stroke.
    if (outline.stroke) parts.splice(0, 1, { ...outline, stroke: false }, hatch, { ...outline, fill: null });
    else parts.splice(1, 0, hatch);
  }
  const curve = m.type === 'arc' || m.type === 'ellipticalArc' || !!m.bulges?.some(Boolean) || !!m.curves?.some(Boolean);
  return curve && m.style.lineStyle ? parts.map((p) => (p.decoration ? p : { ...p, smooth: true })) : parts;
}

function isClosed(m: Markup): boolean {
  // Click-drawn outlines only enclose an area once they have three points.
  return TYPE_INFO[m.type].closed && (TYPE_INFO[m.type].draw !== 'click' || m.points.length > 2);
}

function baseShape(m: Markup): ShapePart[] {
  const { points, style } = m;
  switch (m.type) {
    // A manual quantity is its tag (drawn with the measurement label, over this); the dot at its
    // anchor only shows when the tag is hidden.
    case 'manual':
      return points.map(([x, y]) => ({ path: ellipsePath({ x: x - 2, y: y - 2, w: 4, h: 4 }), stroke: true, fill: style.stroke }));
    case 'elevation': {
      const p = points[0];
      if (!p) return [];
      const [x, y] = p;
      const s = Math.max(4, markerSize(m));
      const sym = style.elevationSymbol ?? 'triangle';
      const fillCol = style.fill ?? style.stroke;
      if (sym === 'target') {
        const r = s * 0.75;
        const k = r * KAPPA;
        // Top-right and bottom-left filled quadrants inside the target circle.
        const tr: PathCmd[] = [
          ['M', x, y],
          ['L', x, y - r],
          ['C', x + k, y - r, x + r, y - k, x + r, y],
          ['Z'],
        ];
        const bl: PathCmd[] = [
          ['M', x, y],
          ['L', x, y + r],
          ['C', x - k, y + r, x - r, y + k, x - r, y],
          ['Z'],
        ];
        return [
          { path: ellipsePath({ x: x - r, y: y - r, w: r * 2, h: r * 2 }), stroke: true, fill: null },
          { path: tr, stroke: false, fill: fillCol, decoration: true },
          { path: bl, stroke: false, fill: fillCol, decoration: true },
          { path: [['M', x - s * 1.2, y], ['L', x + s * 4.5, y]], stroke: true, fill: null },
          { path: [['M', x, y - s * 1.2], ['L', x, y + s * 1.2]], stroke: true, fill: null },
        ];
      }
      if (sym === 'arrow') {
        const lift = style.width * 0.5;
        return [
          { path: [['M', x - s * 0.85, y - s], ['L', x, y - lift], ['L', x + s * 0.85, y - s]], stroke: true, fill: null },
          { path: [['M', x, y - lift], ['L', x, y - s * 1.25], ['L', x + s * 4.2, y - s * 1.25]], stroke: true, fill: null },
        ];
      }
      if (sym === 'flag') {
        // Fill-only triangle + butt-capped diagonals meeting at (x, y) keep the apex flush on the baseline without miter spikes.
        return [
          { path: [['M', x, y], ['L', x - s, y - s], ['L', x + s, y - s], ['Z']], stroke: false, fill: fillCol, decoration: true },
          { path: [['M', x - s * 1.4, y], ['L', x + s * 1.4, y]], stroke: true, fill: null },
          { path: [['M', x - s, y - s], ['L', x, y]], stroke: true, fill: null },
          { path: [['M', x + s, y - s], ['L', x, y]], stroke: true, fill: null },
          { path: [['M', x - s, y - s], ['L', x + s * 4.5, y - s]], stroke: true, fill: null },
        ];
      }
      // Default: 'triangle' — ISO/Revit half-filled level triangle.
      // Separate fill-only right half and butt-capped segments at (x, y) prevent miter spikes from poking below the baseline.
      return [
        { path: [['M', x, y], ['L', x, y - s], ['L', x + s, y - s], ['Z']], stroke: false, fill: fillCol, decoration: true },
        { path: [['M', x - s * 1.4, y], ['L', x + s * 1.4, y]], stroke: true, fill: null },
        { path: [['M', x - s, y - s], ['L', x, y]], stroke: true, fill: null },
        { path: [['M', x + s, y - s], ['L', x, y]], stroke: true, fill: null },
        { path: [['M', x, y - s], ['L', x, y]], stroke: true, fill: null },
        { path: [['M', x - s, y - s], ['L', x + s * 4.5, y - s]], stroke: true, fill: null },
      ];
    }
    case 'line':
    case 'arrow':
      return withEnds(m, points.slice(0, 2));
    case 'polyline':
      return m.curves?.some(Boolean)
        ? withEnds(m, points, m.curves)
        : withEnds(m, m.bulges?.some(Boolean) ? expandArcs(points, m.bulges) : points);
    case 'arc':
      return withEnds(m, arcPoints(points));
    case 'ellipticalArc':
      return withEnds(m, ellipticalArcPoints(m));
    case 'connector':
      return withEnds(m, points);
    case 'flowShape':
      return flowShapeParts(m.flowShape ?? 'process', boundsOf(points), style.fill, style.width > 0);
    case 'flagLabel': {
      // A pennant: the text box with a point on its left.
      const b = boundsOf(points);
      const tip = flagTip(b);
      const path: PathCmd[] = [['M', b.x, b.y + b.h / 2], ['L', b.x + tip, b.y], ['L', b.x + b.w, b.y], ['L', b.x + b.w, b.y + b.h], ['L', b.x + tip, b.y + b.h], ['Z']];
      return [{ path, stroke: style.width > 0, fill: style.fill }];
    }
    case 'rect':
    case 'text':
    case 'typewriter':
    case 'image':
    case 'signature': {
      const b = boundsOf(points);
      const r = m.type === 'rect' ? Math.min(style.cornerRadius ?? 0, b.w / 2, b.h / 2) : 0;
      // A rectangle starts at its bottom-left corner and runs along the bottom first, as Revu draws
      // it, so its dashes and line style fall in the same places.
      const shape = boxShapeOf(m);
      const path: PathCmd[] = shape ? shapedPath(shape, b) : r > 0 ? roundedRect(b, r) : m.type === 'rect' ? [['M', b.x, b.y + b.h], ['L', b.x + b.w, b.y + b.h], ['L', b.x + b.w, b.y], ['L', b.x, b.y], ['Z']] : rectPath(b);
      const boxless = style.noBox && m.type === 'text';
      // Without a border the fill still draws.
      return [{ path, stroke: !boxless && !(style.borderless && m.type === 'text') && (m.type === 'rect' || style.width > 0), fill: style.fill }];
    }
    case 'polygon': {
      if (m.curves?.some(Boolean) && points.length > 2) return [{ path: curvedPath(points, m.curves, true), stroke: true, fill: style.fill }];
      if (m.bulges?.some(Boolean) && points.length > 2) return [{ path: [...polyline(expandArcs(points, m.bulges, true)), ['Z']], stroke: true, fill: style.fill }];
      if (style.cornerRadius && points.length > 2) return [{ path: roundedPolyline(points, style.cornerRadius, true), stroke: true, fill: style.fill }];
      return [{ path: points.length > 2 ? [...polyline(points), ['Z']] : polyline(points), stroke: true, fill: style.fill }];
    }
    case 'callout': {
      if (points.length < 4) return withEnds(m, points.slice(0, 2));
      const box = contentBox(m);
      const shape = boxShapeOf(m);
      const leaders = calloutLeaders(points).flatMap(([tip, knee]) => {
        const land = calloutLanding(knee, box, shape);
        return withEnds(m, [tip, land.knee, land.attach]);
      });
      const rect: PathCmd[] = shape ? shapedPath(shape, box) : [['M', box.x, box.y], ['L', box.x + box.w, box.y], ['L', box.x + box.w, box.y + box.h], ['L', box.x, box.y + box.h], ['Z']];
      return [{ path: rect, stroke: style.width > 0 && !style.noBox && !style.borderless, fill: style.fill }, ...leaders];
    }
    case 'note':
      if (m.image) return [{ path: rectPath(boundsOf(points)), stroke: false, fill: null }];
      return notePath(boundsOf(points), style.fill);
    case 'dimension':
      return offsetLine(m, points[0]!, points[points.length - 1]!);
    case 'attachment': {
      // Another tool's attachment draws its own appearance (`image`) in the box.
      if (!m.image) return attachmentPath(boundsOf(points), style.fill);
      const b = boundsOf(points);
      return [{ path: [['M', b.x, b.y], ['L', b.x + b.w, b.y], ['L', b.x + b.w, b.y + b.h], ['L', b.x, b.y + b.h], ['Z']], stroke: style.width > 0, fill: style.fill }];
    }
    case 'flag':
      return flagPath(boundsOf(points), style.fill);
    case 'replaceText': {
      // Struck through, with a caret under the end of the last line where the new text goes.
      const lines = markupLines(points);
      const strikes = lines.map((r) => ({ path: textLine('strikeout', r), stroke: true, fill: null }));
      const last = lines.at(-1);
      if (!last) return strikes;
      const s = Math.max(2, last.h * 0.35);
      const x = last.x + last.w;
      const y = last.y + last.h;
      return [...strikes, { path: [['M', x - s, y + s], ['L', x, y - s * 0.2], ['L', x + s, y + s]] as PathCmd[], stroke: true, fill: null, decoration: true }];
    }
    case 'stamp': {
      const b = boundsOf(points);
      const frame = m.stamp?.frame ?? 'rounded';
      const path = frame === 'rounded' ? roundedRect(b, Math.min(b.w, b.h) * 0.18) : rectPath(b);
      return [{ path, stroke: frame !== 'none', fill: style.fill }];
    }
    case 'hyperlink':
    case 'redaction':
      return [{ path: rectPath(boundsOf(points)), stroke: style.width > 0, fill: style.fill }];
    case 'legend':
      // The frame; rows and text are drawn from the markups it lists (see legend.ts).
      return [{ path: rectPath(boundsOf(points)), stroke: style.width > 0, fill: style.fill }];
    case 'table': {
      // The frame, then the lines between rows and columns; cell text is drawn from `table`.
      const b = boundsOf(points);
      const inner: PathCmd[] = tableLines(m).flatMap(([x1, y1, x2, y2]): PathCmd[] => [['M', x1, y1], ['L', x2, y2]]);
      const lines = inner.length && style.width > 0 ? [{ path: inner, stroke: true, fill: null }] : [];
      // Cells with a background of their own are filled over the table's, under the lines.
      const shaded = tableCells(m).filter((c) => c.fill);
      if (!shaded.length) return [{ path: rectPath(b), stroke: style.width > 0, fill: style.fill }, ...lines];
      return [
        ...(style.fill ? [{ path: rectPath(b), stroke: false, fill: style.fill }] : []),
        ...shaded.map((c) => ({ path: rectPath(c.rect), stroke: false, fill: c.fill! })),
        { path: rectPath(b), stroke: style.width > 0, fill: null },
        ...lines,
      ];
    }
    case 'textHighlight':
      return markupLines(points).map((r) => ({ path: rectPath(r), stroke: false, fill: style.stroke }));
    case 'underline':
    case 'strikeout':
    case 'squiggly': {
      const kind = m.type;
      return markupLines(points).map((r) => ({ path: textLine(kind, r), stroke: true, fill: null }));
    }
    case 'ellipse':
      return [{ path: ellipseFromBottom(boundsOf(points)), stroke: true, fill: style.fill }];
    case 'cloud':
      return [{ path: style.noCloud ? rectPath(boundsOf(points)) : style.cloudHooks ? hookedCloudPath(fromCorner(cloudCorners(points), points[0]!), cloudRadius(m), !!style.cloudInside) : cloudPath(boundsOf(points), cloudRadius(m), !!style.cloudInside), stroke: true, fill: style.fill }];
    case 'polygonCloud': {
      const closed = points.length > 2;
      const pts = m.curves?.some(Boolean)
        ? expandCurves(points, m.curves, closed)
        : m.bulges?.some(Boolean)
          ? expandArcs(points, m.bulges, closed)
          : points;
      return [
        {
          path: closed ? (style.noCloud ? [...polyline(pts), ['Z']] : (style.cloudHooks ? hookedCloudPath : cloudPolygonPath)(pts, cloudRadius(m), !!style.cloudInside)) : polyline(pts),
          stroke: true,
          fill: closed ? style.fill : null,
        },
      ];
    }
    case 'pen':
    case 'highlighter':
      return [{ path: polyline(points), stroke: true, fill: null }];
    case 'polylength':
      return m.curves?.some(Boolean)
        ? withEnds(m, points, m.curves)
        : withEnds(m, m.bulges?.some(Boolean) ? expandArcs(points, m.bulges) : points);
    case 'length':
      return offsetLine(m, points[0]!, points[points.length - 1]!);
    case 'area':
    case 'perimeter':
    case 'volume':
    case 'space': {
      const outline: PathCmd[] =
        m.type !== 'space' && m.curves?.some(Boolean) && points.length > 2
          ? curvedPath(points, m.curves, true)
          : (() => {
              const edge = m.type !== 'space' && m.bulges?.some(Boolean) && points.length > 2 ? expandArcs(points, m.bulges, true) : points;
              return edge.length > 2 ? [...polyline(edge), ['Z']] : polyline(edge);
            })();
      // Cutouts, with any curved edges traced along their cubic curves or arcs.
      const holePaths = (m.holes ?? [])
        .map((h, i): PathCmd[] | null => {
          if (h.length <= 2) return null;
          const hc = m.holeCurves?.[i];
          if (hc?.some(Boolean)) return curvedPath(h, hc, true);
          const b = m.holeBulges?.[i];
          const pts = b && b.length === h.length && b.some(Boolean) ? expandArcs(h, b, true) : h;
          return [...polyline(pts), ['Z']];
        })
        .filter((p): p is PathCmd[] => p !== null);
      if (!holePaths.length) return [{ path: outline, stroke: true, fill: style.fill }];
      return [{ path: [...outline, ...holePaths.flat()], stroke: true, fill: style.fill, evenOdd: true }];
    }
    case 'diameter':
    case 'radius': {
      const c = circleOf(m);
      if (!c || points.length < 2) return [{ path: polyline(points), stroke: true, fill: null }];
      if (m.type === 'radius' && points.length >= 3) {
        // A radius with an end point (Bluebeam's): the arc from its point round, counter-clockwise
        // as on paper, to the end, and both radii.
        const start = paperAngle(points[0]!, points[1]!);
        let end = paperAngle(points[0]!, points[2]!);
        if (end <= start + 1e-9) end += 360;
        const steps = Math.max(8, Math.ceil((end - start) / 5));
        const arc: Point[] = Array.from({ length: steps + 1 }, (_, i) => {
          const t = ((start + ((end - start) * i) / steps) * Math.PI) / 180;
          return [c.cx + c.r * Math.cos(t), c.cy - c.r * Math.sin(t)];
        });
        return [{ path: polyline(arc), stroke: true, fill: style.fill }, ...withEnds(m, points.slice(0, 2)), { path: polyline([points[0]!, points[2]!]), stroke: true, fill: null }];
      }
      return [{ path: ellipsePath({ x: c.cx - c.r, y: c.cy - c.r, w: c.r * 2, h: c.r * 2 }), stroke: true, fill: style.fill }, ...withEnds(m, points.slice(0, 2))];
    }
    case 'arcLength':
      return withEnds(m, arcPoints(points));
    case 'count': {
      // Custom count symbols are drawn directly in render.ts / export.ts.
      if (style.countSymbol) return [];
      const r = markerSize(m);
      const shape = style.countShape ?? 'circle';
      return points.map(([x, y]) => {
        if (shape === 'circle') return { path: ellipsePath({ x: x - r, y: y - r, w: r * 2, h: r * 2 }), stroke: true, fill: style.fill };
        const outline = countMarkerOutline(shape, x, y, r, m.markerRotation);
        // A check or cross is a solid glyph: filled with the fill colour, else the line colour.
        const solid = shape === 'check' || shape === 'cross';
        return { path: [...polyline(outline), ['Z']] as PathCmd[], stroke: !solid || style.width > 0, fill: solid ? (style.fill ?? style.stroke) : style.fill };
      });
    }
    case 'angle': {
      if (points.length < 3) return [{ path: polyline(points), stroke: true, fill: null }];
      const [a, v, c] = points as [Point, Point, Point];
      const r = markerSize(m) * 3;
      let a1 = Math.atan2(a[1] - v[1], a[0] - v[0]);
      let a2 = Math.atan2(c[1] - v[1], c[0] - v[0]);
      // Sweep the short way round.
      if (a2 - a1 > Math.PI) a1 += 2 * Math.PI;
      else if (a1 - a2 > Math.PI) a2 += 2 * Math.PI;
      const arc: Point[] = [];
      for (let i = 0; i <= 16; i++) {
        const t = a1 + ((a2 - a1) * i) / 16;
        arc.push([v[0] + Math.cos(t) * r, v[1] + Math.sin(t) * r]);
      }
      return [
        { path: polyline([a, v, c]), stroke: true, fill: null },
        { path: polyline(arc), stroke: true, fill: null },
      ];
    }
  }
}

/**
 * A flowchart shape filling box `b`: its outline (filled), then any inner lines it has (the bars of
 * a predefined process, the front of a cylinder's rim).
 */
export function flowShapeParts(kind: FlowShapeKind, b: Rect, fill: string | null, stroke = true): ShapePart[] {
  const { x, y, w, h } = b;
  const poly = (pts: Point[]): PathCmd[] => [...polyline(pts), ['Z']];
  const outline = (path: PathCmd[], ...inner: PathCmd[][]): ShapePart[] => [{ path, stroke, fill }, ...inner.map((p) => ({ path: p, stroke, fill: null }))];
  switch (kind) {
    case 'process':
      return outline(rectPath(b));
    case 'decision':
      return outline(poly([[x + w / 2, y], [x + w, y + h / 2], [x + w / 2, y + h], [x, y + h / 2]]));
    case 'terminator':
      return outline(roundedRect(b, Math.min(w, h) / 2));
    case 'data': {
      const s = flowSlant(b);
      return outline(poly([[x + s, y], [x + w, y], [x + w - s, y + h], [x, y + h]]));
    }
    case 'preparation': {
      const s = flowSlant(b);
      return outline(poly([[x + s, y], [x + w - s, y], [x + w, y + h / 2], [x + w - s, y + h], [x + s, y + h], [x, y + h / 2]]));
    }
    case 'manualInput':
      return outline(poly([[x, y + h * 0.3], [x + w, y], [x + w, y + h], [x, y + h]]));
    case 'document': {
      // A sheet with a wavy bottom edge.
      const bottom = y + h * 0.85;
      return outline([['M', x, y], ['L', x + w, y], ['L', x + w, bottom], ['C', x + w * 0.72, bottom - h * 0.17, x + w * 0.3, bottom + h * 0.2, x, bottom], ['Z']]);
    }
    case 'predefined': {
      const d = flowBar(b);
      return outline(rectPath(b), [['M', x + d, y], ['L', x + d, y + h]], [['M', x + w - d, y], ['L', x + w - d, y + h]]);
    }
    case 'database': {
      // A cylinder: an ellipse for its top, its front edge drawn again over the fill.
      const e = flowRim(b);
      const cx = x + w / 2;
      const rx = w / 2;
      const top = y + e;
      const base = y + h - e;
      const kx = rx * KAPPA;
      const ky = e * KAPPA;
      return outline(
        [
          ['M', x, top],
          ['C', x, top - ky, cx - kx, y, cx, y],
          ['C', cx + kx, y, x + w, top - ky, x + w, top],
          ['L', x + w, base],
          ['C', x + w, base + ky, cx + kx, y + h, cx, y + h],
          ['C', cx - kx, y + h, x, base + ky, x, base],
          ['Z'],
        ],
        [['M', x, top], ['C', x, top + ky, cx - kx, top + e, cx, top + e], ['C', cx + kx, top + e, x + w, top + ky, x + w, top]],
      );
    }
    case 'circle':
      return outline(ellipsePath(b));
  }
}

/** Count marker outlines around (0, 0) with radius 1, page space (y down). The check is Bluebeam's. */
const COUNT_SHAPES: Record<Exclude<CountShape, 'circle'>, Point[]> = {
  check: [[-1, 0.02], [-0.774, -0.206], [-0.272, 0.297], [0.773, -0.748], [1, -0.523], [-0.271, 0.749]],
  square: [[-1, -1], [1, -1], [1, 1], [-1, 1]],
  diamond: [[0, -1], [1, 0], [0, 1], [-1, 0]],
  triangle: [[0, -0.866], [1, 0.866], [-1, 0.866]],
  cross: [[-1, -0.7], [-0.7, -1], [0, -0.3], [0.7, -1], [1, -0.7], [0.3, 0], [1, 0.7], [0.7, 1], [0, 0.3], [-0.7, 1], [-1, 0.7], [-0.3, 0]],
};

/** Polygon outline of a count marker centred on (cx, cy) with radius `r` (page space, y down), turned `turn` degrees clockwise. */
export function countMarkerOutline(shape: CountShape, cx: number, cy: number, r: number, turn = 0): Point[] {
  const outline: Point[] =
    shape === 'circle'
      ? Array.from({ length: 24 }, (_, i) => [cx + Math.cos((i / 24) * 2 * Math.PI) * r, cy + Math.sin((i / 24) * 2 * Math.PI) * r] as Point)
      : COUNT_SHAPES[shape].map(([u, v]) => [cx + u * r, cy + v * r]);
  return turn ? outline.map((p) => rotatePoint(p, [cx, cy], turn)) : outline;
}

/**
 * The quarter turn (degrees clockwise) at which a marker of this shape has these vertices (page
 * space). 0 when it is upright, looks the same turned, or is not our outline at any quarter turn.
 */
export function countMarkerTurn(shape: CountShape, vertices: readonly Point[]): number {
  if (shape === 'circle' || vertices.length < 3) return 0;
  // Both outlines about the middle of their bounds, in half their longer side.
  const unit = (pts: readonly Point[]): Point[] => {
    const b = boundsOf([...pts]);
    const half = Math.max(b.w, b.h) / 2 || 1;
    return pts.map(([x, y]) => [(x - b.x - b.w / 2) / half, (y - b.y - b.h / 2) / half]);
  };
  const found = unit(vertices);
  // The furthest any vertex of one outline is from the other's nearest.
  const gap = (a: Point[], b: Point[]) => Math.max(...a.map((p) => Math.min(...b.map((q) => Math.hypot(p[0] - q[0], p[1] - q[1])))));
  let best = { turn: 0, error: 0.1 };
  for (const turn of [0, 90, 180, 270]) {
    const ours = unit(countMarkerOutline(shape, 0, 0, 1, turn));
    const error = Math.max(gap(found, ours), gap(ours, found));
    // A later turn must be clearly closer, so a symmetric shape stays upright.
    if (error < best.error - 1e-3) best = { turn, error };
  }
  return best.turn;
}

/** Direction from `c` to `p` in degrees counter-clockwise from east, as on paper (page y runs down). */
function paperAngle(c: Point, p: Point): number {
  return ((((Math.atan2(c[1] - p[1], p[0] - c[0]) * 180) / Math.PI) % 360) + 360) % 360;
}

/** An elliptical arc's path: its ellipse fills the box of its points, swept from start to end angle. */
export function ellipticalArcPoints(m: Pick<Markup, 'points' | 'arcAngles'>): Point[] {
  const b = boundsOf(m.points);
  const [a1, end] = m.arcAngles ?? [0, 180];
  let a2 = end;
  while (a2 <= a1) a2 += 360;
  const steps = Math.max(8, Math.ceil((a2 - a1) / 4));
  const cx = b.x + b.w / 2;
  const cy = b.y + b.h / 2;
  return Array.from({ length: steps + 1 }, (_, i) => {
    const t = ((a1 + ((a2 - a1) * i) / steps) * Math.PI) / 180;
    return [cx + (b.w / 2) * Math.cos(t), cy - (b.h / 2) * Math.sin(t)] as Point;
  });
}

/**
 * A line between two points with its line endings, or with a `leader` offset an offset dimension:
 * the line runs parallel to the measured points, joined to them by extension lines that start a
 * small gap off the object and run just past the line.
 */
function offsetLine(m: Markup, a: Point, b: Point): ShapePart[] {
  return [...leaderLines(m, a, b), ...textRunout(m)];
}

/** The dimension line run on past an end out to text slid beyond it. */
function textRunout(m: Markup): ShapePart[] {
  const line = dimensionLine(m);
  const along = m.style.labelOffset ?? 0;
  if (!line || Math.abs(along) <= Math.hypot(line.b[0] - line.a[0], line.b[1] - line.a[1]) / 2) return [];
  const end = along > 0 ? line.b : line.a;
  return [{ path: [['M', end[0], end[1]], ['L', line.text[0], line.text[1]]], stroke: true, fill: null }];
}

function leaderLines(m: Markup, a: Point, b: Point): ShapePart[] {
  const offset = m.style.leader ?? 0;
  if (!offset) return withEnds(m, [a, b]);
  const [nx, ny] = dimensionNormal(a, b);
  const sign = Math.sign(offset);
  const marker = m.type === 'length' ? markerSize(m) : Math.max(3, m.style.width * 3);
  const gap = Math.min(marker * 0.5, Math.abs(offset) / 2);
  const over = marker * 0.75;
  const ext = (p: Point): PathCmd[] => [
    ['M', p[0] + nx * gap * sign, p[1] + ny * gap * sign],
    ['L', p[0] + nx * (offset + over * sign), p[1] + ny * (offset + over * sign)],
  ];
  const shifted: Point[] = [a, b].map((p) => [p[0] + nx * offset, p[1] + ny * offset] as Point);
  return [...withEnds(m, shifted), { path: [...ext(a), ...ext(b)], stroke: true, fill: null, decoration: true }];
}

/** Unit normal of segment a→b; a length's positive `leader` offsets its dimension line this way. */
export function dimensionNormal(a: Point, b: Point): [number, number] {
  const d = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
  return [-(b[1] - a[1]) / d, (b[0] - a[0]) / d];
}

/**
 * Length and direction of segment a→b, the angle in degrees counter-clockwise from east as on
 * paper (page y runs down), in [0, 360).
 */
export function segmentPolar(a: Point, b: Point): { length: number; angle: number } {
  const dx = b[0] - a[0];
  const dy = a[1] - b[1];
  const angle = (Math.atan2(dy, dx) * 180) / Math.PI;
  return { length: Math.hypot(dx, dy), angle: angle < 0 ? angle + 360 : angle };
}

/** The point `length` from `from` at `angle` degrees counter-clockwise from east. */
export function polarPoint(from: Point, length: number, angle: number): Point {
  const r = (angle * Math.PI) / 180;
  return [from[0] + Math.cos(r) * length, from[1] - Math.sin(r) * length];
}

/**
 * Points with segment `i` (from point i to i + 1) set to `length` at `angle` degrees: point i + 1
 * and everything after it move together, so the rest of the path keeps its shape.
 */
export function withSegment(points: readonly Point[], i: number, length: number, angle: number): Point[] {
  const out = points.map((p): Point => [p[0], p[1]]);
  if (i < 0 || i + 1 >= out.length) return out;
  const end = polarPoint(out[i]!, length, angle);
  const dx = end[0] - out[i + 1]![0];
  const dy = end[1] - out[i + 1]![1];
  for (let j = i + 1; j < out.length; j++) out[j] = [out[j]![0] + dx, out[j]![1] + dy];
  return out;
}

/** The box of a circle: its corners `radius` either side of `centre`. */
export function circleBox(centre: Point, radius: number): Point[] {
  return [
    [centre[0] - radius, centre[1] - radius],
    [centre[0] + radius, centre[1] + radius],
  ];
}

/**
 * A two-point box `width` by `height`, growing away from its first corner (which stays where it
 * is on the page, even when the box is rotated).
 */
export function resizedBox(m: Pick<Markup, 'type' | 'points' | 'rotation'>, width: number, height: number): Point[] {
  const [p, q] = [m.points[0]!, m.points[1]!];
  const points: Point[] = [[p[0], p[1]], [p[0] + (q[0] < p[0] ? -width : width), p[1] + (q[1] < p[1] ? -height : height)]];
  if (!m.rotation) return points;
  const before = rotatePoint(p, rotationCentre(m), m.rotation);
  const after = rotatePoint(p, rotationCentre({ type: m.type, points }), m.rotation);
  const [dx, dy] = [before[0] - after[0], before[1] - after[1]];
  return points.map(([x, y]): Point => [x + dx, y + dy]);
}

/** Exact cubic Bézier path for a polyline or polygon with optional per-segment `[c1, c2]` handles. */
function curvedPath(points: readonly Point[], curves: readonly (CubicCurve | null)[], closed: boolean): PathCmd[] {
  const n = points.length;
  if (n === 0) return [];
  const path: PathCmd[] = [['M', points[0]![0], points[0]![1]]];
  const segs = closed ? n : n - 1;
  for (let i = 0; i < segs; i++) {
    const q = points[(i + 1) % n]!;
    const c = curves[i];
    if (c) path.push(['C', c[0][0], c[0][1], c[1][0], c[1][1], q[0], q[1]]);
    else path.push(['L', q[0], q[1]]);
  }
  if (closed && n > 2) path.push(['Z']);
  return path;
}

/** An open path with the markup's line endings; the shaft is trimmed so it ends at each ending's base. */
function withEnds(m: Markup, pts: readonly Point[], curves?: readonly (CubicCurve | null)[]): ShapePart[] {
  if (pts.length < 2) return [{ path: polyline(pts), stroke: true, fill: null }];
  const [startCap, endCap] = lineEnds(m);
  const size = capSize(m);
  const shaft = pts.map((p) => [p[0], p[1]] as Point);
  const n = shaft.length;
  const parts: ShapePart[] = [];
  const end = (tip: Point, from: Point, kind: LineEnding): number => {
    const dx = tip[0] - from[0];
    const dy = tip[1] - from[1];
    const d = Math.hypot(dx, dy) || 1;
    const cap = lineEnding(kind, tip, [dx / d, dy / d], size, m.style.fill ?? m.style.stroke);
    parts.push(...cap.parts);
    // Never trim a segment away entirely (short lines with big endings).
    return Math.min(cap.trim, d * (n === 2 ? 0.45 : 0.9));
  };
  const firstCurve = curves?.[0];
  const startRef = firstCurve && Math.hypot(firstCurve[0][0] - pts[0]![0], firstCurve[0][1] - pts[0]![1]) > 1e-4 ? firstCurve[0] : pts[1]!;
  const lastCurve = curves?.[n - 2];
  const endRef = lastCurve && Math.hypot(lastCurve[1][0] - pts[n - 1]![0], lastCurve[1][1] - pts[n - 1]![1]) > 1e-4 ? lastCurve[1] : pts[n - 2]!;
  const trimStart = end(pts[0]!, startRef, startCap);
  const trimEnd = end(pts[n - 1]!, endRef, endCap);
  moveToward(shaft[0]!, startRef, trimStart);
  moveToward(shaft[n - 1]!, endRef, trimEnd);
  if (curves?.some(Boolean)) return [{ path: curvedPath(shaft, curves, false), stroke: true, fill: null }, ...parts];
  const rounded = m.type === 'polyline' && m.style.cornerRadius && n > 2;
  return [{ path: rounded ? roundedPolyline(shaft, m.style.cornerRadius!, false) : polyline(shaft), stroke: true, fill: null }, ...parts];
}

function moveToward(p: Point, target: Point, dist: number) {
  if (!dist) return;
  const d = Math.hypot(target[0] - p[0], target[1] - p[1]) || 1;
  p[0] += ((target[0] - p[0]) / d) * dist;
  p[1] += ((target[1] - p[1]) / d) * dist;
}

/**
 * One line ending at `tip`, pointing along unit vector `u`, in Revu's proportions for `size` (the
 * length of an arrowhead's sides, which are 30° off the line). `trim` is how far the line itself
 * stops short of the tip so it does not show inside a hollow ending.
 */
function lineEnding(kind: LineEnding, tip: Point, [ux, uy]: [number, number], size: number, color: string): { parts: ShapePart[]; trim: number } {
  const at = (along: number, across: number): Point => [tip[0] + ux * along - uy * across, tip[1] + uy * along + ux * across];
  const shape = (pts: Point[], filled: boolean): ShapePart => ({ path: [...polyline(pts), ['Z']], stroke: true, fill: filled ? color : null, decoration: true });
  const back = size * Math.cos(Math.PI / 6);
  const half = size / 2;
  // How far a circle, square, diamond or butt reaches from the line's end.
  const r = size / 3;
  switch (kind) {
    case 'none':
      return { parts: [], trim: 0 };
    case 'openArrow':
      return { parts: [{ path: polyline([at(-back, half), tip, at(-back, -half)]), stroke: true, fill: null, decoration: true }], trim: 0 };
    case 'closedArrow':
      return { parts: [shape([tip, at(-back, half), at(-back, -half)], false)], trim: back };
    case 'filledArrow':
      // The line runs on under it, and its outline carries the point just past the line's end.
      return { parts: [shape([tip, at(-back, half), at(-back, -half)], true)], trim: 0 };
    // Reversed: the point stays on the line's end and the arrow opens out beyond it.
    case 'reverseOpenArrow':
      return { parts: [{ path: polyline([at(back, half), tip, at(back, -half)]), stroke: true, fill: null, decoration: true }], trim: 0 };
    case 'reverseClosedArrow':
      return { parts: [shape([tip, at(back, half), at(back, -half)], false)], trim: 0 };
    case 'filledReverseArrow':
      return { parts: [shape([tip, at(back, half), at(back, -half)], true)], trim: 0 };
    case 'circle':
    case 'filledCircle': {
      const path = ellipsePath({ x: tip[0] - r, y: tip[1] - r, w: r * 2, h: r * 2 });
      return { parts: [{ path, stroke: true, fill: kind === 'filledCircle' ? color : null, decoration: true }], trim: kind === 'circle' ? r : 0 };
    }
    case 'square':
    case 'filledSquare':
      return { parts: [shape([at(-r, -r), at(-r, r), at(r, r), at(r, -r)], kind === 'filledSquare')], trim: kind === 'square' ? r : 0 };
    case 'diamond':
    case 'filledDiamond':
      return { parts: [shape([at(-r, 0), at(0, r), at(r, 0), at(0, -r)], kind === 'filledDiamond')], trim: kind === 'diamond' ? r : 0 };
    case 'tick':
      return { parts: [{ path: polyline([at(0, -r), at(0, r)]), stroke: true, fill: null, decoration: true }], trim: 0 };
    case 'slash':
      // At 45°, leaning like "/" on a line running right.
      return { parts: [{ path: polyline([at(-half, half), at(half, -half)]), stroke: true, fill: null, decoration: true }], trim: 0 };
  }
}

/**
 * A polyline or polygon with its corners rounded: each corner is cut back by up to `r` along both
 * edges (no more than half an edge, so neighbouring corners never overlap) and joined by a curve.
 */
export function roundedPolyline(points: readonly Point[], r: number, closed: boolean): PathCmd[] {
  const n = points.length;
  const corner = (i: number) => {
    const p = points[i]!;
    const a = points[(i - 1 + n) % n]!;
    const b = points[(i + 1) % n]!;
    const la = Math.hypot(a[0] - p[0], a[1] - p[1]);
    const lb = Math.hypot(b[0] - p[0], b[1] - p[1]);
    const d = Math.min(r, la / 2, lb / 2);
    if (!(d > 0)) return null;
    const into: Point = [p[0] + ((a[0] - p[0]) * d) / la, p[1] + ((a[1] - p[1]) * d) / la];
    const out: Point = [p[0] + ((b[0] - p[0]) * d) / lb, p[1] + ((b[1] - p[1]) * d) / lb];
    // A quadratic curve with its control point at the corner, as a cubic.
    const c1: Point = [into[0] + ((p[0] - into[0]) * 2) / 3, into[1] + ((p[1] - into[1]) * 2) / 3];
    const c2: Point = [out[0] + ((p[0] - out[0]) * 2) / 3, out[1] + ((p[1] - out[1]) * 2) / 3];
    return { into, out, c1, c2 };
  };
  const path: PathCmd[] = [];
  const first = closed ? 0 : 1;
  const last = closed ? n - 1 : n - 2;
  if (!closed) path.push(['M', points[0]![0], points[0]![1]]);
  for (let i = first; i <= last; i++) {
    const c = corner(i);
    const p = points[i]!;
    if (!c) {
      path.push([path.length ? 'L' : 'M', p[0], p[1]]);
      continue;
    }
    path.push([path.length ? 'L' : 'M', c.into[0], c.into[1]], ['C', c.c1[0], c.c1[1], c.c2[0], c.c2[1], c.out[0], c.out[1]]);
  }
  if (closed) path.push(['Z']);
  else path.push(['L', points[n - 1]![0], points[n - 1]![1]]);
  return path;
}

/** A rectangle with quarter-circle corners of radius `r`. */
function roundedRect(b: { x: number; y: number; w: number; h: number }, r: number): PathCmd[] {
  const k = r * (1 - KAPPA);
  const [x0, y0, x1, y1] = [b.x, b.y, b.x + b.w, b.y + b.h];
  return [
    ['M', x0 + r, y0],
    ['L', x1 - r, y0],
    ['C', x1 - k, y0, x1, y0 + k, x1, y0 + r],
    ['L', x1, y1 - r],
    ['C', x1, y1 - k, x1 - k, y1, x1 - r, y1],
    ['L', x0 + r, y1],
    ['C', x0 + k, y1, x0, y1 - k, x0, y1 - r],
    ['L', x0, y0 + r],
    ['C', x0, y0 + k, x0 + k, y0, x0 + r, y0],
    ['Z'],
  ];
}

function rectPath(r: { x: number; y: number; w: number; h: number }): PathCmd[] {
  return [['M', r.x, r.y], ['L', r.x + r.w, r.y], ['L', r.x + r.w, r.y + r.h], ['L', r.x, r.y + r.h], ['Z']];
}

/** The line under (underline), through (strikeout) or wavy under (squiggly) one line of text. */
function textLine(type: 'underline' | 'strikeout' | 'squiggly', r: { x: number; y: number; w: number; h: number }): PathCmd[] {
  if (type === 'strikeout') return [['M', r.x, r.y + r.h * 0.55], ['L', r.x + r.w, r.y + r.h * 0.55]];
  const y = r.y + r.h * 0.95;
  if (type === 'underline') return [['M', r.x, y], ['L', r.x + r.w, y]];
  // Squiggly: a zigzag about a sixth of the line height tall.
  const amp = Math.max(0.5, r.h * 0.08);
  const step = amp * 2;
  const path: PathCmd[] = [['M', r.x, y]];
  for (let x = r.x + step, up = true; x <= r.x + r.w + 1e-6; x += step, up = !up) path.push(['L', Math.min(x, r.x + r.w), y + (up ? -amp : amp)]);
  return path;
}

/** A file attachment: a rounded tag with a paperclip. */
function attachmentPath(b: { x: number; y: number; w: number; h: number }, fill: string | null): ShapePart[] {
  const cx = b.x + b.w / 2;
  const w = b.w * 0.26;
  const top = b.y + b.h * 0.14;
  const bottom = b.y + b.h * 0.86;
  const k = 0.5523 * w;
  // The clip: an outer loop down the left and up the right, and an inner loop.
  const clip: PathCmd[] = [
    ['M', cx + w, b.y + b.h * 0.4],
    ['L', cx + w, bottom - w],
    ['C', cx + w, bottom - w + k, cx + k, bottom, cx, bottom],
    ['C', cx - k, bottom, cx - w, bottom - w + k, cx - w, bottom - w],
    ['L', cx - w, top + w * 0.7],
    ['C', cx - w, top + w * 0.7 - k * 0.7, cx - k * 0.7, top, cx, top],
    ['C', cx + k * 0.7, top, cx + w * 0.55, top + w * 0.7 - k * 0.7, cx + w * 0.55, top + w * 0.7],
    ['L', cx + w * 0.55, bottom - w * 1.1],
    ['C', cx + w * 0.55, bottom - w * 0.6, cx - w * 0.45, bottom - w * 0.6, cx - w * 0.45, bottom - w * 1.1],
    ['L', cx - w * 0.45, b.y + b.h * 0.4],
  ];
  return [
    { path: roundedRect(b, Math.min(b.w, b.h) * 0.2), stroke: true, fill },
    { path: clip, stroke: true, fill: null, decoration: true },
  ];
}

/** A flag on a pole. */
function flagPath(b: { x: number; y: number; w: number; h: number }, fill: string | null): ShapePart[] {
  const pole = b.x + b.w * 0.18;
  const cloth: PathCmd[] = [['M', pole, b.y + b.h * 0.06], ['L', b.x + b.w * 0.95, b.y + b.h * 0.3], ['L', pole, b.y + b.h * 0.55], ['Z']];
  return [
    { path: cloth, stroke: true, fill },
    { path: [['M', pole, b.y + b.h * 0.04], ['L', pole, b.y + b.h]], stroke: true, fill: null, decoration: true },
  ];
}

/** A sticky note: a page with a folded bottom-right corner and three lines of "writing". */
function notePath(b: { x: number; y: number; w: number; h: number }, fill: string | null): ShapePart[] {
  const fold = Math.min(b.w, b.h) * 0.3;
  const right = b.x + b.w;
  const bottom = b.y + b.h;
  const body: PathCmd[] = [['M', b.x, b.y], ['L', right, b.y], ['L', right, bottom - fold], ['L', right - fold, bottom], ['L', b.x, bottom], ['Z']];
  const flap: PathCmd[] = [['M', right, bottom - fold], ['L', right - fold, bottom - fold], ['L', right - fold, bottom]];
  const lines: PathCmd[] = [];
  for (const f of [0.28, 0.48, 0.68]) {
    const y = b.y + b.h * f;
    lines.push(['M', b.x + b.w * 0.2, y], ['L', b.x + b.w * (f > 0.6 ? 0.55 : 0.8), y]);
  }
  return [
    { path: body, stroke: true, fill },
    { path: [...flap, ...lines], stroke: true, fill: null, decoration: true },
  ];
}

export function pointInPolygon([px, py]: Point, poly: readonly Point[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i]!;
    const [xj, yj] = poly[j]!;
    if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function polyline(points: readonly Point[]): PathCmd[] {
  return points.map(([x, y], i) => [i === 0 ? 'M' : 'L', x, y] as PathCmd);
}

function ellipsePath(b: { x: number; y: number; w: number; h: number }): PathCmd[] {
  const rx = b.w / 2;
  const ry = b.h / 2;
  const cx = b.x + rx;
  const cy = b.y + ry;
  const ox = rx * KAPPA;
  const oy = ry * KAPPA;
  return [
    ['M', cx + rx, cy],
    ['C', cx + rx, cy + oy, cx + ox, cy + ry, cx, cy + ry],
    ['C', cx - ox, cy + ry, cx - rx, cy + oy, cx - rx, cy],
    ['C', cx - rx, cy - oy, cx - ox, cy - ry, cx, cy - ry],
    ['C', cx + ox, cy - ry, cx + rx, cy - oy, cx + rx, cy],
    ['Z'],
  ];
}

/** A text box's or callout's outline in `b`, other than a rectangle. */
function shapedPath(shape: BoxShape, b: { x: number; y: number; w: number; h: number }): PathCmd[] {
  return shape === 'ellipse' ? ellipsePath(b) : [...polyline(shapeVertices(shape, b)), ['Z']];
}

/** An ellipse starting at its bottom and running right first, where Revu starts its dashes. */
function ellipseFromBottom(b: { x: number; y: number; w: number; h: number }): PathCmd[] {
  const rx = b.w / 2;
  const ry = b.h / 2;
  const cx = b.x + rx;
  const cy = b.y + ry;
  const ox = rx * KAPPA;
  const oy = ry * KAPPA;
  return [
    ['M', cx, cy + ry],
    ['C', cx + ox, cy + ry, cx + rx, cy + oy, cx + rx, cy],
    ['C', cx + rx, cy - oy, cx + ox, cy - ry, cx, cy - ry],
    ['C', cx - ox, cy - ry, cx - rx, cy - oy, cx - rx, cy],
    ['C', cx - rx, cy + oy, cx - ox, cy + ry, cx, cy + ry],
    ['Z'],
  ];
}

/** Revision cloud: each edge of the box is split into semicircular bumps bulging outward. */
function cloudPath(b: { x: number; y: number; w: number; h: number }, radius: number, inside = false): PathCmd[] {
  return cloudPolygonPath(cloudCorners([[b.x, b.y], [b.x + b.w, b.y + b.h]]), radius, inside);
}

/** Arcs along each edge of a closed outline, bulging out of it (or into it with `inside`). */
function cloudPolygonPath(corners: readonly Point[], radius: number, inside = false): PathCmd[] {
  // Which side is out follows from the outline's winding (the shoelace sign).
  let twice = 0;
  for (let i = 0; i < corners.length; i++) {
    const p = corners[i]!;
    const q = corners[(i + 1) % corners.length]!;
    twice += p[0] * q[1] - q[0] * p[1];
  }
  const out = (twice >= 0 ? -1 : 1) * (inside ? -1 : 1);
  const path: PathCmd[] = [['M', corners[0]![0], corners[0]![1]]];
  for (let i = 0; i < corners.length; i++) {
    const p = corners[i]!;
    const q = corners[(i + 1) % corners.length]!;
    const len = Math.hypot(q[0] - p[0], q[1] - p[1]);
    if (len === 0) continue;
    const { n, r } = cloudBumps(len, radius);
    const ux = (q[0] - p[0]) / len;
    const uy = (q[1] - p[1]) / len;
    // Outward normal: perpendicular to the edge, on the outside of the outline.
    const nx = -uy * out;
    const ny = ux * out;
    for (let s = 0; s < n; s++) {
      const ax = p[0] + ux * r * 2 * s;
      const ay = p[1] + uy * r * 2 * s;
      const px = ax + ux * r + nx * r;
      const py = ay + uy * r + ny * r;
      const bx = ax + ux * r * 2;
      const by = ay + uy * r * 2;
      const k = KAPPA * r;
      path.push(['C', ax + nx * k, ay + ny * k, px - ux * k, py - uy * k, px, py]);
      path.push(['C', px + ux * k, py + uy * k, bx + nx * k, by + ny * k, bx, by]);
    }
  }
  path.push(['Z']);
  return path;
}

/** A box's corners, starting from the one at `first` (where a hooked cloud's scallops are counted from). */
function fromCorner(corners: Point[], first: Point): Point[] {
  const i = Math.max(0, corners.findIndex(([x, y]) => Math.abs(x - first[0]) < 1e-6 && Math.abs(y - first[1]) < 1e-6));
  return [...corners.slice(i), ...corners.slice(0, i)];
}

/** How far a hooked scallop runs past the point where the next one starts, before doubling back. */
const HOOK = (21.2 * Math.PI) / 180;

/**
 * Bluebeam's revision cloud: circles centred at equal steps round the outline, starting at the first
 * corner. Going clockwise on screen, each is drawn from where it crosses the circle before to where
 * it crosses the circle after, then on into that circle and back, which leaves the hook.
 */
function hookedCloudPath(corners: readonly Point[], radius: number, inside = false): PathCmd[] {
  // With y down, a positive shoelace sum is clockwise on screen. Going the other way round puts
  // the arcs on the inside.
  const twice = corners.reduce((sum, p, i) => {
    const q = corners[(i + 1) % corners.length]!;
    return sum + p[0] * q[1] - q[0] * p[1];
  }, 0);
  const loop = twice >= 0 !== inside ? [...corners] : [corners[0]!, ...corners.slice(1).reverse()];
  const { n, spacing, r } = hookedCloudSpacing(loop, radius);
  if (!(spacing > 0)) return polyline(loop);
  const centres: Point[] = [];
  let edge = 0;
  let before = 0;
  for (let k = 0; k < n; k++) {
    const at = k * spacing;
    let p = loop[edge]!;
    let q = loop[(edge + 1) % loop.length]!;
    let len = Math.hypot(q[0] - p[0], q[1] - p[1]);
    while (at > before + len && edge < loop.length - 1) {
      before += len;
      edge++;
      p = loop[edge]!;
      q = loop[(edge + 1) % loop.length]!;
      len = Math.hypot(q[0] - p[0], q[1] - p[1]);
    }
    const t = len ? (at - before) / len : 0;
    centres.push([p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t]);
  }
  const path: PathCmd[] = [];
  for (let k = 0; k < n; k++) {
    const c = centres[k]!;
    // The direction to a neighbour's centre, and the angle from it to where the two circles cross.
    const toward = (o: Point) => ({ angle: Math.atan2(o[1] - c[1], o[0] - c[0]), half: Math.acos(Math.min(1, Math.hypot(o[0] - c[0], o[1] - c[1]) / (2 * r))) });
    const prev = toward(centres[(k + n - 1) % n]!);
    const next = toward(centres[(k + 1) % n]!);
    const from = prev.angle + prev.half;
    const turn = (next.angle - prev.angle + 4 * Math.PI) % (2 * Math.PI);
    // Negative in a sharp inward corner, where the neighbours overlap past each other.
    const sweep = turn - prev.half - next.half;
    if (k === 0) path.push(['M', c[0] + r * Math.cos(from), c[1] + r * Math.sin(from)]);
    path.push(...arcCurves(c, r, from, sweep + HOOK), ...arcCurves(c, r, from + sweep + HOOK, -HOOK));
  }
  path.push(['Z']);
  return path;
}

/** A circular arc as Bézier curves of at most a quarter turn each, from the current point. */
function arcCurves([cx, cy]: Point, r: number, from: number, sweep: number): PathCmd[] {
  const n = Math.max(1, Math.ceil(Math.abs(sweep) / (Math.PI / 2) - 1e-9));
  const step = sweep / n;
  const k = (4 / 3) * Math.tan(step / 4) * r;
  return Array.from({ length: n }, (_, i): PathCmd => {
    const a = from + step * i;
    const b = a + step;
    return ['C', cx + r * Math.cos(a) - k * Math.sin(a), cy + r * Math.sin(a) + k * Math.cos(a), cx + r * Math.cos(b) + k * Math.sin(b), cy + r * Math.sin(b) - k * Math.cos(b), cx + r * Math.cos(b), cy + r * Math.sin(b)];
  });
}

/** Flattens a path into polylines (one per subpath) for hit testing. */
export function flatten(path: PathCmd[], steps = 8): Point[][] {
  const out: Point[][] = [];
  let cur: Point[] = [];
  let start: Point = [0, 0];
  let last: Point = [0, 0];
  for (const cmd of path) {
    switch (cmd[0]) {
      case 'M':
        if (cur.length > 1) out.push(cur);
        start = last = [cmd[1], cmd[2]];
        cur = [last];
        break;
      case 'L':
        last = [cmd[1], cmd[2]];
        cur.push(last);
        break;
      case 'C': {
        const [, x1, y1, x2, y2, x, y] = cmd;
        const [x0, y0] = last;
        for (let i = 1; i <= steps; i++) {
          const t = i / steps;
          const mt = 1 - t;
          cur.push([
            mt ** 3 * x0 + 3 * mt * mt * t * x1 + 3 * mt * t * t * x2 + t ** 3 * x,
            mt ** 3 * y0 + 3 * mt * mt * t * y1 + 3 * mt * t * t * y2 + t ** 3 * y,
          ]);
        }
        last = [x, y];
        break;
      }
      case 'Z':
        cur.push(start);
        last = start;
        break;
    }
  }
  if (cur.length > 1) out.push(cur);
  return out;
}

function distToSegment(p: Point, a: Point, b: Point): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  const t = len2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2)) : 0;
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}

/** True if `p` (page space) hits the markup within `tolerance` points. */
export function hitTest(m: Markup, p: Point, tolerance: number): boolean {
  if (m.rotation) {
    // Test in the markup's own frame.
    p = unrotate(m, p);
    m = { ...m, rotation: 0 };
  }
  const b = markupBounds(m);
  if (p[0] < b.x - tolerance || p[0] > b.x + b.w + tolerance || p[1] < b.y - tolerance || p[1] > b.y + b.h + tolerance) return false;
  if (m.type === 'area' || m.type === 'volume' || m.type === 'space' || (m.type === 'polygon' && (m.style.fill || resolveHatch(m.style.hatch, m.style.hatchSpec)))) {
    if (pointInPolygon(p, outlinePoints(m)) && !(m.holes ?? []).some((h) => h.length > 2 && pointInPolygon(p, h))) return true;
  } else if (m.type === 'count') {
    const r = markerSize(m) + tolerance;
    if (m.points.some(([x, y]) => Math.hypot(x - p[0], y - p[1]) <= r)) return true;
  } else if (m.type === 'elevation' && m.points.length) {
    const [x, y] = m.points[0]!;
    const s = Math.max(4, markerSize(m));
    if (p[0] >= x - s * 1.4 - tolerance && p[0] <= x + s * 4.5 + tolerance && p[1] >= y - s * 1.4 - tolerance && p[1] <= y + s * 1.2 + tolerance) return true;
  } else if (TYPE_INFO[m.type].draw === 'text') {
    // Text markups: anywhere on one of their lines.
    return markupLines(m.points).some((r) => p[0] >= r.x - tolerance && p[0] <= r.x + r.w + tolerance && p[1] >= r.y - tolerance && p[1] <= r.y + r.h + tolerance);
  } else if (TYPE_INFO[m.type].solid || m.style.fill || resolveHatch(m.style.hatch, m.style.hatchSpec)) {
    // Text boxes and filled shapes are grabbable anywhere inside.
    const inner = m.type === 'manual' ? manualBox(m) : contentBox(m);
    if (p[0] >= inner.x && p[0] <= inner.x + inner.w && p[1] >= inner.y && p[1] <= inner.y + inner.h) return true;
  }
  const tol = tolerance + m.style.width / 2;
  for (const part of markupShape(m)) {
    if (part.clip) continue;
    for (const line of flatten(part.path)) {
      for (let i = 1; i < line.length; i++) if (distToSegment(p, line[i - 1]!, line[i]!) <= tol) return true;
    }
  }
  return false;
}

/** `m`'s points moved by (dx, dy). */
export function translated(m: Markup, dx: number, dy: number): Point[] {
  return m.points.map(([x, y]) => [x + dx, y + dy] as Point);
}

/**
 * A markup's drawn lines as flat [x1, y1, x2, y2, ...] segments, e.g. to act as boundaries for
 * Smart Fill alongside the drawing's own line work.
 */
export function markupSegments(m: Markup): number[] {
  const out: number[] = [];
  for (const part of markupShape(m)) {
    if (part.clip || !part.stroke) continue;
    for (const line of flatten(part.path)) for (let i = 1; i < line.length; i++) out.push(line[i - 1]![0], line[i - 1]![1], line[i]![0], line[i]![1]);
  }
  return out;
}

/** A markup's points and cutouts moved by (dx, dy). */
export function moved(m: Geometry, dx: number, dy: number): Geometry {
  return mapGeometry(m, ([x, y]) => [x + dx, y + dy]);
}

export const TEXT_PADDING = 4;
export const TEXT_LINE_HEIGHT = 1.2;

/** A text style's inset between box edge and text: its own margin, or the default when unset. */
export const textPadding = (style: { textMargin?: number }): number => style.textMargin ?? TEXT_PADDING;

/** A text style's line spacing: its multiple of the font size, or the default when unset. */
export const textLineHeight = (style: { lineHeight?: number }): number => style.lineHeight ?? TEXT_LINE_HEIGHT;

/**
 * Greedy word wrap into lines no wider than `maxWidth`. `measure` returns the width of a string at
 * the markup's font size, so the same layout serves canvas and PDF output.
 */
export function layoutText(text: string, maxWidth: number, measure: (s: string) => number): string[] {
  return text.split('\n').flatMap((para) => wrapParagraph(para, maxWidth, measure));
}
