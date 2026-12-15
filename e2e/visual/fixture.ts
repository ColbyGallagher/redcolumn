// Builds the PDF the Bluebeam visual check compares: annotation dictionaries and appearance streams
// written by hand, in the shape Bluebeam Revu saves them. All names and text are made up.
//
// It must stay independent of @nb/markup. Chrome draws the appearance streams written here, while
// redcolumn reads the dictionaries and draws its own version; if redcolumn's code wrote either side,
// the check would only compare redcolumn with itself.
import { deflateSync } from 'node:zlib';
import { PDFDocument, PDFHexString, PDFName, PDFString, StandardFonts, degrees, type PDFFont, type PDFRef } from 'pdf-lib';

type P = [number, number];
type Rect = [number, number, number, number];

/** Every page holds the same markups, turned by these. */
export const ROTATIONS = [0, 90, 180, 270] as const;

/**
 * Both sides are whole multiples of the 18 pt hatch tile. Revu starts the tiles at the page's PDF
 * origin and redcolumn at the displayed page's top left corner, and only on such a page are the two
 * the same at every rotation (see accepted.ts).
 */
const PAGE: P = [612, 864];
const RED = [1, 0, 0];
const ORANGE = [1, 0.6, 0];
const BLUE = [0, 0, 1];
/** Millimetres on site per PDF point at the fixture's scale, "1 mm = 20 mm". */
const MM = 7.055555;

const n = (v: number) => String(Math.round(v * 10000) / 10000);
const at = ([x, y]: P) => `${n(x)} ${n(y)}`;
const path = (points: P[]) => points.map((p, i) => `${at(p)} ${i ? 'l' : 'm'}`).join(' ');
const rgb = (c: number[], op: 'RG' | 'rg') => `${c.map(n).join(' ')} ${op}`;
const add = ([x, y]: P, [dx, dy]: P, k = 1): P => [x + dx * k, y + dy * k];
const unit = ([ax, ay]: P, [bx, by]: P): P => {
  const d = Math.hypot(bx - ax, by - ay);
  return [(bx - ax) / d, (by - ay) / d];
};
const dist = (a: P, b: P) => Math.hypot(b[0] - a[0], b[1] - a[1]);
const length = (points: P[]) => points.slice(1).reduce((s, p, i) => s + dist(points[i]!, p), 0);
const area = (points: P[]) => Math.abs(points.reduce((s, p, i) => s + p[0] * points[(i + 1) % points.length]![1] - points[(i + 1) % points.length]![0] * p[1], 0)) / 2;
const bounds = (points: P[], pad: number): Rect => {
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]);
  return [Math.min(...xs) - pad, Math.min(...ys) - pad, Math.max(...xs) + pad, Math.max(...ys) + pad];
};
const grouped = (v: number) => v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** Circular arc as Béziers of at most 30° each, from the current point; angles in radians. */
function arc([cx, cy]: P, r: number, from: number, sweep: number): string {
  const steps = Math.max(1, Math.ceil(Math.abs(sweep) / (Math.PI / 6)));
  const step = sweep / steps;
  const k = (4 / 3) * Math.tan(step / 4) * r;
  return Array.from({ length: steps }, (_, i) => {
    const a = from + step * i;
    const b = a + step;
    return `${at([cx + r * Math.cos(a) - k * Math.sin(a), cy + r * Math.sin(a) + k * Math.cos(a)])} ${at([cx + r * Math.cos(b) + k * Math.sin(b), cy + r * Math.sin(b) - k * Math.cos(b)])} ${at([cx + r * Math.cos(b), cy + r * Math.sin(b)])} c`;
  }).join(' ');
}
const onCircle = ([cx, cy]: P, r: number, a: number): P => [cx + r * Math.cos(a), cy + r * Math.sin(a)];
const ellipse = (c: P, rx: number, ry: number) => {
  const k = 0.5523;
  const [x, y] = c;
  return [
    `${at([x + rx, y])} m`,
    `${at([x + rx, y + ry * k])} ${at([x + rx * k, y + ry])} ${at([x, y + ry])} c`,
    `${at([x - rx * k, y + ry])} ${at([x - rx, y + ry * k])} ${at([x - rx, y])} c`,
    `${at([x - rx, y - ry * k])} ${at([x - rx * k, y - ry])} ${at([x, y - ry])} c`,
    `${at([x + rx * k, y - ry])} ${at([x + rx, y - ry * k])} ${at([x + rx, y])} c h`,
  ].join(' ');
};

/**
 * A Revu revision cloud: circles centred at equal steps round the outline (about 14.27 pt apart for
 * /I 2, radius 0.6 of the step), drawn clockwise, each running 21° into the next and curving back,
 * which leaves a little hook at every join. `corners` must be clockwise (y up).
 */
function cloudStream(corners: P[]): { ops: string; radius: number } {
  const loop = [...corners, corners[0]!];
  const perimeter = length(loop);
  const count = Math.round(perimeter / 14.2747);
  const step = perimeter / count;
  const radius = 0.6 * step;
  const centres = Array.from({ length: count }, (_, i): P => {
    let left = i * step;
    let edge = 0;
    for (; edge < corners.length - 1 && left > dist(loop[edge]!, loop[edge + 1]!); edge++) left -= dist(loop[edge]!, loop[edge + 1]!);
    return add(loop[edge]!, unit(loop[edge]!, loop[edge + 1]!), left);
  });
  const hook = (21.2 * Math.PI) / 180;
  let ops = '';
  for (let i = 0; i < count; i++) {
    const c = centres[i]!;
    // Where this circle crosses a neighbour, on the outside of the outline.
    const cross = (o: P, side: 1 | -1) => Math.atan2(o[1] - c[1], o[0] - c[0]) + side * Math.acos(Math.min(1, dist(c, o) / (2 * radius)));
    const from = cross(centres[(i + count - 1) % count]!, -1);
    const to = cross(centres[(i + 1) % count]!, 1);
    let sweep = to - from;
    while (sweep > 0) sweep -= 2 * Math.PI;
    while (sweep <= -2 * Math.PI) sweep += 2 * Math.PI;
    const join = onCircle(c, radius, from + sweep);
    if (i === 0) ops += `${at(onCircle(c, radius, from))} m `;
    ops += `${arc(c, radius, from, sweep - hook)} `;
    // The hook doubles back to the join, slightly inside the arc it came by.
    const mid = onCircle(c, radius - 0.35, from + sweep - hook / 2);
    ops += `${at(mid)} ${at(mid)} ${at(join)} c `;
  }
  return { ops, radius };
}

/** Revu's hatch tiles, 18 pt square, as the content of a tiling pattern. */
function hatchTiles(): [string, string][] {
  const lines = (list: number[][]) => `${list.map(([a, b, c, d]) => `${n(a!)} ${n(b!)} m ${n(c!)} ${n(d!)} l`).join(' ')} S`;
  const dots = (cells: number) => {
    const step = 18 / cells;
    let out = '';
    for (const offset of [0, step / 2])
      for (let x = offset; x <= 18; x += step) for (let y = offset; y <= 18; y += step) out += `${at([x + 0.5, y])} m ${arc([x, y], 0.5, 0, 2 * Math.PI)} h `;
    return `${out}1 0 0 rg f`;
  };
  const across = [[-1, 13.5, 19, 13.5], [-1, 4.5, 19, 4.5]];
  const upright = [[4.5, 19, 4.5, -1], [13.5, 19, 13.5, -1]];
  return [
    ['Brick', lines([[-1, 18, 19, 18], [9, 18, 9, 9], [-1, 9, 19, 9], [0, 9, 0, 0], [-1, 0, 19, 0], [18, 0, 18, 9]])],
    ['Diagonal Brick', lines([[-1, -1, 19, 19], [9, 9, 0, 18], [-1, 17, 1, 19], [17, -1, 19, 1]])],
    ['Horizontal', lines(across)],
    ['Vertical', lines(upright)],
    ['Diagonal Down', lines([[-1, 19, 19, -1], [-1, 1, 1, -1], [17, 19, 19, 17]])],
    ['Diagonal Up', lines([[-1, 17, 1, 19], [-1, -1, 19, 19], [17, -1, 19, 1]])],
    ['Grid', lines([...upright, ...across])],
    ['Weave', lines([[-1, 19, 4.5, 13.5], [-1, 8, 10, 19], [8, 19, 19, 8], [17, 19, 19, 17], [-1, -1, 13.5, 13.5], [4.5, 4.5, 10, -1], [9, 9, 19, -1], [18, 9, 13.5, 4.5]])],
    ['10% Dots', dots(4)],
    ['20% Dots', dots(6)],
    ['30% Dots', dots(7)],
  ];
}

export interface Fixture {
  bytes: Uint8Array;
  /** The name the report uses for each markup, by the annotation's /NM. */
  names: Map<string, string>;
}

export async function makeFixture(): Promise<Fixture> {
  const doc = await PDFDocument.create();
  const ctx = doc.context;
  const font: PDFFont = await doc.embedFont(StandardFonts.Helvetica);
  const names = new Map<string, string>();
  const str = (s: string) => (/^[\x20-\x7e]*$/.test(s) ? PDFString.of(s) : PDFHexString.fromText(s));

  for (const [pageIndex, rotation] of ROTATIONS.entries()) {
    const page = doc.addPage(PAGE);
    page.setRotation(degrees(rotation));
    const annots: PDFRef[] = [];
    let pageMeasure: Record<string, unknown>;

    // Three columns of cells, filled left to right from the top. Each cell is 204 x 68 pt.
    let cell = 0;
    const origin = (): P => {
      const i = cell++;
      return [(i % 3) * 204 + 16, PAGE[1] - 70 - Math.floor(i / 3) * 68];
    };
    /** 16 capital letters, as Revu names annotations; unique and stable. */
    let serial = 0;
    const newName = () => {
      let v = pageIndex * 1000 + ++serial;
      let s = '';
      for (let i = 0; i < 6; i++, v = Math.floor(v / 26)) s = String.fromCharCode(65 + (v % 26)) + s;
      return `RCFIXTUREQ${s}`;
    };
    const form = (rect: Rect, content: string, resources: Record<string, unknown> = {}, matrix?: number[], bbox: Rect = rect) =>
      ctx.register(
        ctx.stream(content, {
          Type: 'XObject',
          Subtype: 'Form',
          FormType: 1,
          BBox: bbox,
          Matrix: matrix ?? [1, 0, 0, 1, -bbox[0], -bbox[1]],
          Resources: { ProcSet: ['PDF', 'Text'], Font: { Helv: font.ref }, ...resources } as never,
        }),
      );
    const annot = (name: string, subtype: string, subj: string, rect: Rect, ap: PDFRef, extra: Record<string, unknown> = {}, nm = newName()) => {
      const ref = ctx.register(
        ctx.obj({
          Type: 'Annot',
          Subtype: subtype,
          Subj: str(subj),
          T: str('Sam Fixture'),
          M: str("D:20260102030405+00'00'"),
          CreationDate: str("D:20260102030405+00'00'"),
          F: 4,
          C: RED,
          NM: str(nm),
          Rect: rect,
          AP: { N: ap },
          ...extra,
        } as never),
      );
      annots.push(ref);
      names.set(nm, name);
      return ref;
    };

    const text = (s: string, x: number, y: number, colour = RED) => `BT ${rgb(colour, 'rg')} /Helv 12 Tf 1 0 0 1 ${at([x, y])} Tm (${[...s].map((c) => (c === '°' ? '\\260' : '()\\'.includes(c) ? `\\${c}` : c)).join('')}) Tj ET`;
    const width = (s: string) => font.widthOfTextAtSize(s, 12);
    /** Text centred on `c`, its baseline `lift` above it, turned to read along `angle`. */
    const label = (lines: string[], c: P, angle = 0, lift = -4) => {
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);
      const body = lines.map((s, i) => text(s, c[0] - width(s) / 2, c[1] + lift + (lines.length - 1 - i) * 13.8)).join(' ');
      return `q ${[cos, sin, -sin, cos, c[0] - cos * c[0] + sin * c[1], c[1] - sin * c[0] - cos * c[1]].map(n).join(' ')} cm ${body} Q`;
    };

    const numberFormat = (u: string, c: number) => [{ Type: 'NumberFormat', U: str(u), C: c, D: 100, SS: str('') }];
    const measure = {
      Type: 'Measure',
      Subtype: 'RL',
      R: str('1 mm = 20 mm'),
      X: numberFormat('mm', MM),
      D: numberFormat('mm', 1),
      A: numberFormat('sq m', 0.000001),
      V: numberFormat('cu m', 0.000000001),
      TargetUnitConversion: 0.3527778,
    };
    pageMeasure = measure;
    const style = 'font: Helvetica 12pt; text-align:center; line-height:13.8pt; color:#FF0000';
    const rich = (lines: string[], css = style) =>
      str(`<?xml version="1.0"?><body xmlns:xfa="http://www.xfa.org/schema/xfa-data/1.0/" xfa:contentType="text/html" xfa:APIVersion="BluebeamPDFRevu:2018" xfa:spec="2.2.0" style="${css}" xmlns="http://www.w3.org/1999/xhtml">${lines.map((l) => `<p>${l}</p>`).join('')}</body>`);
    const measured = (lines: string[], intent: string, types: number) => ({ IT: intent, Measure: measure, MeasurementTypes: types, DS: str(style), RC: rich(lines), Contents: str(lines.join('\r')) });

    // ── The eleven hatches ──────────────────────────────────────────────────────────────────────
    for (const [pattern, tile] of hatchTiles()) {
      const [x, y] = origin();
      const rect: Rect = [x, y, x + 152, y + 48];
      const paint = ctx.register(
        ctx.flateStream(`1 0 0 RG 1 w ${tile}`, { Type: 'Pattern', PatternType: 1, PaintType: 1, TilingType: 1, BBox: [0, 0, 18, 18], XStep: 18, YStep: 18, Matrix: [1, 0, 0, 1, 0, 0], Resources: {} }),
      );
      // Revu anchors the tile to the page, so the appearance matrix leaves user space as it is.
      const ap = form(rect, `1 0 0 RG 1 w /Pattern cs /BBP scn ${n(x + 1)} ${n(y + 1)} 150 46 re B`, { Pattern: { BBP: paint } });
      annot(`hatch ${pattern}`, 'Square', 'Rectangle', rect, ap, { RD: [0.5, 0.5, 0.5, 0.5], Pattern: paint, PatternName: str(pattern), PatternColor: RED });
    }

    // ── Revision clouds ─────────────────────────────────────────────────────────────────────────
    for (const [name, shape] of [
      ['cloud rectangle', [[0, 40], [110, 40], [110, 8], [0, 8]]],
      ['cloud polygon', [[0, 12], [40, 42], [118, 36], [96, 4]]],
    ] as [string, P[]][]) {
      const [x, y] = origin();
      const corners = shape.map((p) => add(p, [x + 14, y]));
      const cloud = cloudStream(corners);
      const rect = bounds(corners, cloud.radius + 1.5);
      annot(name, 'Polygon', 'Cloud', rect, form(rect, `1 0 0 RG 1 w 1 j ${cloud.ops}S`), { IT: 'PolygonCloud', BE: { S: 'C', I: 2 }, Vertices: corners.flat() });
    }

    // ── Measurements ────────────────────────────────────────────────────────────────────────────
    for (const [name, caption] of [['length measurement', ''], ['length measurement with label', 'North wall']] as const) {
      const [x, y] = origin();
      const a: P = [x + 10, y + 6];
      const b: P = [x + 150, y + 18];
      const u = unit(a, b);
      const up: P = [-u[1], u[0]];
      const [da, db] = [add(a, up, 10), add(b, up, 10)];
      const head = (tip: P, d: 1 | -1) => `${path([add(add(tip, u, 8.4 * d), up, -4.5), tip, add(add(tip, u, 8.4 * d), up, 4.5)])} b`;
      const value = `${grouped(dist(a, b) * MM)} mm`;
      const lines = caption ? [caption, value] : [value];
      const half = Math.max(...lines.map(width)) / 2 + 3;
      const mid = add(da, u, dist(da, db) / 2);
      const rect = bounds([a, b, add(a, up, 34), add(b, up, 34)], 6);
      const ops = `1 0 0 RG 1 0 0 rg 1 w ${path([a, add(a, up, 12)])} S ${path([b, add(b, up, 12)])} S ${path([da, add(mid, u, -half)])} S ${path([db, add(mid, u, half)])} S ${head(da, 1)} ${head(db, -1)} ${label(lines, mid, Math.atan2(u[1], u[0]), caption ? -9 : -4)}`;
      annot(name, 'Line', 'Length Measurement', rect, form(rect, ops), { ...measured(lines, 'LineDimension', 130), BS: { W: 1, S: 'S' }, LE: ['ClosedArrow', 'ClosedArrow'], IC: RED, LL: 10, LLE: 2, Cap: true, L: [...a, ...b], Label: str(caption) });
    }
    {
      const [x, y] = origin();
      const points: P[] = [[x + 8, y + 4], [x + 60, y + 6], [x + 52, y + 40], [x + 110, y + 44], [x + 160, y + 10]];
      const value = `${grouped(length(points) * MM)} mm`;
      const [a, b] = [points[3]!, points[4]!];
      const u = unit(a, b);
      const mid: P = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
      const rect = bounds(points, 13);
      annot('perimeter measurement', 'PolyLine', 'Perimeter Measurement', rect, form(rect, `1 0 0 RG 1 w ${path(points)} S ${label([value], mid, Math.atan2(u[1], u[0]), 3)}`), { ...measured([value], 'PolyLineDimension', 130), IC: RED, Cap: true, AlignOnSegment: true, Vertices: points.flat(), Label: str('') });
    }
    {
      const [x, y] = origin();
      const points: P[] = [[x + 8, y + 10], [x + 30, y + 48], [x + 100, y + 44], [x + 150, y + 6], [x + 50, y + 2]];
      const value = `${grouped((area(points) * MM * MM) / 1e6)} sq m`;
      const rect = bounds(points, 5.5);
      annot('area measurement', 'Polygon', 'Area Measurement', rect, form(rect, `1 0 0 RG 1 w ${path(points)} s ${label([value], [x + 72, y + 24])}`), { ...measured([value], 'PolygonDimension', 129), FillOpacity: 1, Cap: true, AlignOnSegment: true, Vertices: points.flat(), Label: str('') });
    }
    {
      const [x, y] = origin();
      const corner: P = [x + 20, y + 6];
      const first: P = [x + 130, y + 12];
      const second: P = [x + 80, y + 50];
      const from = Math.atan2(first[1] - corner[1], first[0] - corner[0]);
      const to = Math.atan2(second[1] - corner[1], second[0] - corner[0]);
      const value = `${grouped(((to - from) * 180) / Math.PI)}°`;
      const rect = bounds([corner, first, second], 6);
      const mid = onCircle(corner, 40, (from + to) / 2);
      const ops = `1 0 0 RG 1 0 0 rg 1 w ${path([first, corner, second])} S ${at(onCircle(corner, 18, to))} m ${arc(corner, 18, to, from - to)} S ${label([value], mid)}`;
      annot('angle measurement', 'PolyLine', 'Angle Measurement', rect, form(rect, ops), { ...measured([value], 'PolyLineAngle', 1152), IC: RED, Cap: true, Vertices: [...first, ...corner, ...second], Label: str('') });
    }
    {
      const [x, y] = origin();
      const centre: P = [x + 60, y + 25];
      const r = 24;
      const from = 0.45;
      const to = from + 5.5;
      const rim = onCircle(centre, r, from);
      const value = `${grouped(r * MM)} mm`;
      const rect: Rect = [x + 28, y - 6, x + 112, y + 56];
      const along: P = [(centre[0] + rim[0]) / 2, (centre[1] + rim[1]) / 2];
      const ops = `1 0 0 RG 1 w ${path([centre, rim])} ${arc(centre, r, from, to - from)} s ${label([value], along, from, 3)}`;
      annot('radius measurement', 'Polygon', 'Radius Measurement', rect, form(rect, ops), { ...measured([value], 'PolygonRadius', 130), Cap: true, Vertices: [...rim, ...centre, ...onCircle(centre, r, to)], Label: str('') });
    }

    // ── Sketch to Scale: a measured value in /Contents, but no label on the drawing ─────────────
    for (const [name, intent, shape] of [
      ['sketch to scale polygon (no label)', 'PolygonSketchToScale', [[10, 6], [40, 48], [120, 40], [90, 4]]],
      ['sketch to scale rectangle (no label)', 'RectangleSketchToScale', [[10, 6], [130, 6], [130, 44], [10, 44]]],
    ] as [string, string, P[]][]) {
      const [x, y] = origin();
      const points = shape.map((p) => add(p, [x, y]));
      const value = `${grouped((area(points) * MM * MM) / 1e6)} sq m`;
      const rect = bounds(points, 5.5);
      annot(name, 'Polygon', 'Sketch to Scale', rect, form(rect, `1 0.6 0 RG 1 w ${path(points)} s`), { ...measured([value], intent, 129), C: ORANGE, FillOpacity: 1, AlignOnSegment: true, Vertices: points.flat(), Label: str('') });
    }

    // ── Count: one annotation per tick, grouped under the first ─────────────────────────────────
    {
      const [x, y] = origin();
      const tick: P[] = [[0, 0], [2, 2], [6.6, -2.5], [16, 6.9], [18, 4.9], [6.6, -6.5]];
      const members = [newName(), newName(), newName()];
      let leader: PDFRef | null = null;
      members.forEach((nm, i) => {
        const points = tick.map((p) => add(p, [x + 14 + i * 42, y + 20 + (i % 2) * 10]));
        const rect = bounds(points, 4.5);
        const ref = annot(`count marker ${i + 1}`, 'Polygon', 'Count Measurement', rect, form(rect, `1 0 0 RG 0 w 1 0 0 rg ${path(points)} h f`), {
          IT: 'PolygonCount',
          Vertices: points.flat(),
          CountStyle: 'Checkmark',
          IC: RED,
          BS: { W: 0, S: 'S' },
          Version: 1,
          MeasurementTypes: 128,
          BBMeasure: measure,
          NumCounts: members.length,
          Contents: str(String(members.length)),
          ...(leader ? { IRT: leader, RT: 'Group' } : { GroupNesting: [str('Count Measurement'), ...members.map((m) => PDFName.of(m))] }),
        }, nm);
        leader ??= ref;
      });
    }

    // ── Image markup ────────────────────────────────────────────────────────────────────────────
    {
      const [x, y] = origin();
      const size = 64;
      const pixels = Buffer.alloc(size * size * 3);
      for (let row = 0; row < size; row++)
        for (let col = 0; col < size; col++) {
          const edge = row % 32 < 2 || col % 40 < 2 || row >= size - 2 || col >= size - 2;
          const colour = edge ? [0, 0, 0] : row < 32 ? [255, 210, 0] : col < 40 ? [0, 70, 175] : [230, 0, 0];
          pixels.set(colour, (row * size + col) * 3);
        }
      const image = ctx.register(ctx.stream(deflateSync(pixels), { Type: 'XObject', Subtype: 'Image', Width: size, Height: size, ColorSpace: 'DeviceRGB', BitsPerComponent: 8, Filter: 'FlateDecode' }));
      const rect: Rect = [x + 10, y, x + 106, y + 52];
      annot('image', 'Square', 'Image', rect, form(rect, `q 96 0 0 52 ${at([rect[0], rect[1]])} cm /Image Do Q`, { XObject: { Image: image } }), { IT: 'SquareImage', Image: image, BS: { W: 0, S: 'S' }, RD: [0, 0, 0, 0] });
    }

    // ── Dashed lines ────────────────────────────────────────────────────────────────────────────
    for (const [name, dash] of [['dashed line 2 2', [2, 2]], ['dashed line 8 4', [8, 4]]] as const) {
      const [x, y] = origin();
      const a: P = [x + 10, y + 14];
      const b: P = [x + 160, y + 34];
      const rect = bounds([a, b], 6);
      annot(name, 'Line', 'Line', rect, form(rect, `1 0 0 RG 1.5 w [${dash.join(' ')}] 0 d ${path([a, b])} S`), { BS: { W: 1.5, S: 'D', D: [...dash] }, L: [...a, ...b] });
    }

    // ── Text boxes ──────────────────────────────────────────────────────────────────────────────
    const textStyle = 'font: Helvetica 12pt; text-align:left; margin:3pt; line-height:13.8pt; color:#FF0000';
    const textbox = (value: string) => ({ DA: str('1 0 0 rg /Helv 12 Tf'), DS: str(textStyle), RC: rich([value], textStyle), Contents: str(value) });
    {
      const [x, y] = origin();
      const rect: Rect = [x + 10, y + 14, x + 130, y + 34];
      annot('text box', 'FreeText', 'Text Box', rect, form(rect, text('ALDER PIER', rect[0] + 4, rect[1] + 6.7)), { ...textbox('ALDER PIER'), C: [], BS: { W: 0, S: 'S' } });
    }
    {
      const [x, y] = origin();
      const rect: Rect = [x + 10, y + 12, x + 130, y + 36];
      const ops = `1 0 0 RG 1 w ${n(rect[0] + 0.5)} ${n(rect[1] + 0.5)} 119 23 re S ${text('BAY 4 ONLY', rect[0] + 5, rect[3] - 14.3)}`;
      annot('text box with border', 'FreeText', 'Text Box', rect, form(rect, ops), { ...textbox('BAY 4 ONLY'), C: [], BS: { W: 1, S: 'S' } });
    }
    {
      const [x, y] = origin();
      // A 90 x 20 box turned 20° anticlockwise, which Revu writes as /Rotation 340 (clockwise);
      // /Rect is the upright box round the turned one.
      const [w, h, turn] = [90, 20, (20 * Math.PI) / 180];
      const [cos, sin] = [Math.cos(turn), Math.sin(turn)];
      const [bw, bh] = [w * cos + h * sin, w * sin + h * cos];
      const c: P = [x + 70, y + 24];
      const rect: Rect = [c[0] - bw / 2, c[1] - bh / 2, c[0] + bw / 2, c[1] + bh / 2];
      const box: Rect = [c[0] - w / 2, c[1] - h / 2, c[0] + w / 2, c[1] + h / 2];
      annot('turned text box', 'FreeText', 'Text Box', rect, form(rect, text('TILTED', box[0] + 4, box[1] + 6.7), {}, [cos, sin, -sin, cos, 0, 0], box), { ...textbox('TILTED'), C: [], BS: { W: 0, S: 'S' }, Rotation: 340 });
    }

    // ── Plain shapes ────────────────────────────────────────────────────────────────────────────
    {
      const [x, y] = origin();
      const rect: Rect = [x + 10, y + 4, x + 130, y + 48];
      annot('rectangle with fill', 'Square', 'Rectangle', rect, form(rect, `0 0 1 RG 1 0.82 0 rg 2 w ${n(rect[0] + 1)} ${n(rect[1] + 1)} 118 42 re B`), { C: BLUE, IC: [1, 0.82, 0], BS: { W: 2, S: 'S' }, RD: [1, 1, 1, 1] });
    }
    {
      const [x, y] = origin();
      const rect: Rect = [x + 10, y + 4, x + 130, y + 48];
      annot('ellipse', 'Circle', 'Ellipse', rect, form(rect, `1 0 0 RG 1 w ${ellipse([x + 70, y + 26], 59.5, 21.5)} S`), { BS: { W: 1, S: 'S' }, RD: [0.5, 0.5, 0.5, 0.5] });
    }
    {
      const [x, y] = origin();
      const points: P[] = [[x + 10, y + 8], [x + 40, y + 46], [x + 90, y + 28], [x + 140, y + 44], [x + 120, y + 4]];
      const rect = bounds(points, 5.5);
      annot('polygon', 'Polygon', 'Polygon', rect, form(rect, `1 0 0 RG 1 w ${path(points)} s`), { BS: { W: 1, S: 'S' }, Vertices: points.flat() });
    }
    {
      const [x, y] = origin();
      const points: P[] = [[x + 10, y + 8], [x + 45, y + 42], [x + 70, y + 8], [x + 105, y + 46], [x + 150, y + 14]];
      const rect = bounds(points, 6);
      annot('polyline', 'PolyLine', 'PolyLine', rect, form(rect, `1 0 0 RG 1.5 w ${path(points)} S`), { BS: { W: 1.5, S: 'S' }, Vertices: points.flat() });
    }
    {
      const [x, y] = origin();
      const a: P = [x + 10, y + 12];
      const b: P = [x + 150, y + 38];
      const u = unit(a, b);
      const side: P = [-u[1], u[0]];
      // Revu's closed arrowhead on a 1 pt line: 7.8 pt long and 9 pt across.
      const base = add(b, u, -7.8);
      const rect = bounds([a, b], 9);
      annot('arrow', 'Line', 'Arrow', rect, form(rect, `1 0 0 RG 1 0 0 rg 1 w ${path([a, base])} S ${path([add(base, side, 4.5), b, add(base, side, -4.5)])} b`), { IT: 'LineArrow', BS: { W: 1, S: 'S' }, LE: ['None', 'ClosedArrow'], IC: RED, L: [...a, ...b] });
    }
    {
      const [x, y] = origin();
      const points: P[] = Array.from({ length: 29 }, (_, i): P => [x + 10 + i * 5, y + 26 + 14 * Math.sin(i / 3)]);
      const rect = bounds(points, 6);
      annot('pen', 'Ink', 'Pen', rect, form(rect, `1 0 0 RG 2 w 1 J 1 j ${path(points)} S`), { BS: { W: 2, S: 'S' }, InkList: [points.flat()] });
    }
    {
      const [x, y] = origin();
      const points: P[] = [[x + 20, y + 26], [x + 70, y + 26], [x + 140, y + 26]];
      const rect = bounds(points, 12.5);
      const gs = ctx.register(ctx.obj({ Type: 'ExtGState', BM: 'Multiply' }));
      annot('highlight', 'Ink', 'Highlight', rect, form(rect, `/R0 gs 1 1 0 RG 12 w 1 J 1 j ${path(points)} S`, { ExtGState: { R0: gs } }), { C: [1, 1, 0], BM: 'Multiply', BS: { W: 12, S: 'S' }, InkList: [points.flat()] });
    }

    page.node.set(PDFName.of('Annots'), ctx.obj(annots));
    // The page's calibrated scale, as Revu keeps it.
    page.node.set(PDFName.of('VP'), ctx.obj([{ Type: 'Viewport', BBox: [0, 0, ...PAGE], Name: str('Untitled'), Measure: pageMeasure! }] as never));
  }
  return { bytes: await doc.save(), names };
}
