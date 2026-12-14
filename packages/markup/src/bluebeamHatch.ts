/**
 * Reads a Bluebeam shape's hatch: /PatternName, /PatternColor and the /Pattern tiling stream. The
 * stream is what other viewers show, so it decides the geometry; the name decides what we call it.
 * It is authored in PDF user space (y up), so it turns with the sheet.
 */
import { PDFArray, PDFDict, PDFName, PDFNumber, PDFRawStream, type PDFContext, type PDFObject } from 'pdf-lib';
import { colorHex, dict, nameOf, nums, num, str, type PdfDictValue } from './bluebeam';
import { customHatchId, HATCH_PATTERNS, resolveHatch, type HatchElement, type HatchPattern, type HatchSpec } from './hatches';
import type { MarkupStyle, Point } from './model';
import { decodePdfStream } from './inflateBounded.ts';

/** The key `readPatternTile`'s result is kept under, beside the annotation's own values. */
export const PATTERN_TILE = 'PatternTile';

/** Far above any real hatch tile (a dense dot pattern is some 25 kB). */
const MAX_CONTENT = 200_000;

/** An annotation's /Pattern stream as plain values, or null when it has no coloured or uncoloured tiling pattern. */
export function readPatternTile(ctx: PDFContext, annot: PDFObject | undefined): PdfDictValue | null {
  try {
    const d = ctx.lookup(annot);
    if (!(d instanceof PDFDict)) return null;
    const stream = d.lookup(PDFName.of('Pattern'));
    if (!(stream instanceof PDFRawStream)) return null;
    const numbers = (key: string): number[] => {
      const v = stream.dict.lookup(PDFName.of(key));
      const list = v instanceof PDFArray ? v.asArray().map((x) => ctx.lookup(x)) : [v];
      return list.flatMap((x) => (x instanceof PDFNumber ? [x.asNumber()] : []));
    };
    if (numbers('PatternType')[0] !== 1) return null;
    const bytes = decodePdfStream(stream);
    if (bytes.length > MAX_CONTENT) return null;
    let content = '';
    for (const b of bytes) content += String.fromCharCode(b);
    return patternTileValue(numbers, content);
  } catch {
    return null;
  }
}

/**
 * A tiling pattern as `readPatternTile` keeps it, from its dictionary's numbers (`numbers(key)`, empty
 * when missing) and its decoded content as Latin-1; null for any other pattern. For patterns read
 * from somewhere other than a PDF's objects, such as a tool set's resources.
 */
export function patternTileValue(numbers: (key: string) => number[], content: string): PdfDictValue | null {
  if (numbers('PatternType')[0] !== 1 || content.length > MAX_CONTENT) return null;
  return { BBox: numbers('BBox'), XStep: numbers('XStep')[0] ?? 0, YStep: numbers('YStep')[0] ?? 0, Matrix: numbers('Matrix'), Content: content };
}

interface Tile {
  /** Cell size in pattern units. */
  w: number;
  h: number;
  lineWidth: number;
  lines: [Point, Point][];
  dots: { at: Point; r: number }[];
}

interface SubPath {
  points: Point[];
  curved: boolean;
}

/** Paint and state operators that do not change a tile's geometry. */
const IGNORED = new Set(['J', 'j', 'M', 'd', 'i', 'ri', 'gs', 'RG', 'rg', 'G', 'g', 'K', 'k', 'CS', 'cs', 'SC', 'sc', 'SCN', 'scn', 'W', 'W*', 'q', 'Q']);

/** The lines and dots a tile's content stream draws, or null when it draws anything else. */
function parseTile(content: string): Omit<Tile, 'w' | 'h'> | null {
  const lines: [Point, Point][] = [];
  const dots: Tile['dots'] = [];
  let lineWidth: number | null = null;
  let width = 1;
  let args: number[] = [];
  let path: SubPath[] = [];
  let at: Point = [0, 0];
  const current = () => path[path.length - 1] ?? (path.push({ points: [at], curved: false }), path[0]!);
  const close = (s: SubPath) => {
    const [first, last] = [s.points[0]!, s.points[s.points.length - 1]!];
    if (first[0] !== last[0] || first[1] !== last[1]) s.points.push(first);
  };
  const stroke = () => {
    lineWidth ??= width;
    for (const s of path) for (let i = 1; i < s.points.length; i++) lines.push([s.points[i - 1]!, s.points[i]!]);
  };
  /** Only round dots can be filled. */
  const fill = (): boolean => {
    for (const s of path) {
      const xs = s.points.map((p) => p[0]);
      const ys = s.points.map((p) => p[1]);
      const w = Math.max(...xs) - Math.min(...xs);
      const h = Math.max(...ys) - Math.min(...ys);
      if (!s.curved || !(w > 0) || Math.abs(w - h) > w * 0.05) return false;
      dots.push({ at: [(Math.max(...xs) + Math.min(...xs)) / 2, (Math.max(...ys) + Math.min(...ys)) / 2], r: w / 2 });
    }
    return true;
  };
  for (const token of content.split(/\s+/)) {
    if (!token || token.startsWith('/')) continue;
    const n = Number(token);
    if (Number.isFinite(n)) {
      args.push(n);
      continue;
    }
    const v = args;
    args = [];
    if (token === 'w') width = v[0] ?? width;
    else if (token === 'm') {
      at = [v[0]!, v[1]!];
      path.push({ points: [at], curved: false });
    } else if (token === 'l') {
      const s = current();
      at = [v[0]!, v[1]!];
      s.points.push(at);
    } else if (token === 'c' || token === 'v' || token === 'y') {
      const s = current();
      const p0 = at;
      const p1: Point = token === 'v' ? p0 : [v[0]!, v[1]!];
      const p3: Point = [v[v.length - 2]!, v[v.length - 1]!];
      const p2: Point = token === 'c' ? [v[2]!, v[3]!] : token === 'v' ? [v[0]!, v[1]!] : p3;
      for (let k = 1; k <= 8; k++) {
        const t = k / 8;
        const u = 1 - t;
        s.points.push([0, 1].map((i) => u * u * u * p0[i]! + 3 * u * u * t * p1[i]! + 3 * u * t * t * p2[i]! + t * t * t * p3[i]!) as unknown as Point);
      }
      s.curved = true;
      at = p3;
    } else if (token === 'h') {
      if (path.length) close(current());
    } else if (token === 're') {
      const [x, y, w, h] = v as [number, number, number, number];
      path.push({ points: [[x, y], [x + w, y], [x + w, y + h], [x, y + h], [x, y]], curved: false });
    } else if (['S', 's', 'f', 'F', 'f*', 'B', 'B*', 'b', 'b*', 'n'].includes(token)) {
      if (token === 's' || token === 'b' || token === 'b*') path.forEach(close);
      if (token === 'S' || token === 's') stroke();
      else if (token !== 'n' && !fill()) return null;
      path = [];
    } else if (!IGNORED.has(token)) return null;
    if (lines.length + dots.length > 2000) return null;
  }
  if (!lines.length && !dots.length) return null;
  return { lineWidth: lineWidth ?? dots[0]!.r * 2, lines, dots };
}

function tileOf(raw: PdfDictValue | null): { tile: Tile; matrix: number[] } | null {
  if (!raw) return null;
  const parsed = parseTile(str(raw.Content) ?? '');
  const box = nums(raw.BBox);
  const w = Math.abs(num(raw.XStep) ?? 0);
  const h = Math.abs(num(raw.YStep) ?? 0);
  if (!parsed || !(w > 0 && h > 0)) return null;
  const [x0, y0] = [Math.min(box[0] ?? 0, box[2] ?? 0), Math.min(box[1] ?? 0, box[3] ?? 0)];
  const shift = ([x, y]: Point): Point => [x - x0, y - y0];
  const m = nums(raw.Matrix);
  return {
    tile: { w, h, lineWidth: parsed.lineWidth, lines: parsed.lines.map(([p, q]) => [shift(p), shift(q)]), dots: parsed.dots.map((d) => ({ at: shift(d.at), r: d.r })) },
    matrix: m.length === 6 ? m : [1, 0, 0, 1, 0, 0],
  };
}

/** One of our own Standard tiles in pattern units: for a shape that names it but whose stream cannot be read. */
function standardTile(id: string): { tile: Tile; matrix: number[] } {
  const def = resolveHatch(id)!;
  const s = def.size;
  return {
    tile: {
      w: s,
      h: s,
      lineWidth: def.lineWidth,
      lines: def.elements.flatMap((e): Tile['lines'] => (e.type === 'line' ? [[[e.x1 * s, e.y1 * s], [e.x2 * s, e.y2 * s]]] : [])),
      dots: def.elements.flatMap((e) => (e.type === 'dot' ? [{ at: [e.x * s, e.y * s] as Point, r: def.lineWidth / 2 }] : [])),
    },
    matrix: [1, 0, 0, 1, 0, 0],
  };
}

/**
 * The tile as a hatch spec as seen on the page. `toPage` turns a pattern-space vector into a page
 * one (y down). Null unless the result is still an upright tile (turns of 90°, mirroring, scaling).
 */
function specOf(tile: Tile, matrix: number[], toPage: (x: number, y: number) => Point): HatchSpec | null {
  const [a, b, c, d] = matrix as [number, number, number, number];
  const turn = ([x, y]: Point): Point => toPage(a * x + c * y, b * x + d * y);
  const ex = turn([1, 0]);
  const ey = turn([0, 1]);
  const upright = (v: Point) => Math.min(Math.abs(v[0]), Math.abs(v[1])) < 1e-6 * Math.max(Math.abs(v[0]), Math.abs(v[1]));
  if (!upright(ex) || !upright(ey)) return null;
  const corners = ([[0, 0], [tile.w, 0], [0, tile.h], [tile.w, tile.h]] as Point[]).map(turn);
  const x0 = Math.min(...corners.map((p) => p[0]));
  const y0 = Math.min(...corners.map((p) => p[1]));
  const w = Math.max(...corners.map((p) => p[0])) - x0;
  const h = Math.max(...corners.map((p) => p[1])) - y0;
  if (!(w > 0.5 && h > 0.5)) return null;
  const scale = Math.sqrt(Math.abs(a * d - b * c));
  const lineWidth = tile.lineWidth * scale;
  const r6 = (n: number) => Math.round(n * 1e6) / 1e6;
  /** Into the unit cell, y up. */
  const unit = (p: Point): Point => {
    const q = turn(p);
    return [r6((q[0] - x0) / w), r6(1 - (q[1] - y0) / h)];
  };
  const elements: HatchElement[] = [
    ...tile.lines.map(([p, q]): HatchElement => {
      const [x1, y1] = unit(p);
      const [x2, y2] = unit(q);
      return { type: 'line', x1, y1, x2, y2 };
    }),
    ...tile.dots.map((dot): HatchElement => {
      const [x, y] = unit(dot.at);
      return { type: 'dot', x, y, size: dot.r > tile.lineWidth * 0.75 ? 'large' : 'small' };
    }),
  ];
  return { scaleX: 1, scaleY: r6(h / w), size: r6(w), lineWidth: r6(lineWidth), elements };
}

const near = (a: number, b: number) => Math.abs(a - b) < 1e-3;

function sameElement(a: HatchElement, b: HatchElement): boolean {
  if (a.type === 'dot') return b.type === 'dot' && a.size === b.size && near(a.x, b.x) && near(a.y, b.y);
  if (b.type !== 'line') return false;
  return (
    (near(a.x1, b.x1) && near(a.y1, b.y1) && near(a.x2, b.x2) && near(a.y2, b.y2)) ||
    (near(a.x1, b.x2) && near(a.y1, b.y2) && near(a.x2, b.x1) && near(a.y2, b.y1))
  );
}

/** The scale (percent) at which the built-in hatch `id` draws exactly `spec`, or null. */
function scaleAs(id: string, spec: HatchSpec): number | null {
  const def = resolveHatch(id)!;
  const k = spec.size / def.size;
  if (k < 0.5 || k > 2 || !near(spec.scaleY, 1) || !near(spec.lineWidth, def.lineWidth * k)) return null;
  if (spec.elements.length !== def.elements.length) return null;
  const left = [...def.elements];
  for (const e of spec.elements) {
    const i = left.findIndex((x) => sameElement(e, x));
    if (i < 0) return null;
    left.splice(i, 1);
  }
  return Math.round(k * 1e5) / 1e3;
}

/**
 * The hatch style of an annotation with Bluebeam's pattern keys, or null. `toPage` turns a user
 * space vector into a page one: the sheet's turn, or a plain y flip for a shape whose own turn the
 * markup already carries. A built-in hatch is used where it draws the same tile under the same name;
 * anything else keeps its own pattern on the markup.
 */
export function importHatch(r: PdfDictValue, toPage: (x: number, y: number) => Point): Pick<MarkupStyle, 'hatch' | 'hatchSpec' | 'hatchScale' | 'hatchColor'> | null {
  const name = str(r.PatternName) ?? nameOf(r.PatternName) ?? '';
  const standard = HATCH_PATTERNS.find((p) => p.value !== 'none' && p.label.toLowerCase() === name.toLowerCase())?.value as HatchPattern | undefined;
  const own = tileOf(dict(r[PATTERN_TILE]));
  const source = own ?? (standard ? standardTile(standard) : null);
  const spec = source && specOf(source.tile, source.matrix, toPage);
  if (!spec) return null;
  const color = colorHex(r.PatternColor);
  const tint = color ? { hatchColor: color } : {};
  const scale = standard ? scaleAs(standard, spec) : null;
  if (standard && scale !== null) return { hatch: standard, ...(scale !== 100 ? { hatchScale: scale } : {}), ...tint };
  return { hatch: customHatchId('Bluebeam', name || 'Pattern'), hatchSpec: spec, ...tint };
}
