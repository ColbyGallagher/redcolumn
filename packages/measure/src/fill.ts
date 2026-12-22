import type { Pt } from './measure.ts';
import { pageLengthFor } from './measure.ts';
import { METERS_PER_UNIT, parseLength, type Scale } from './scale.ts';
import type { GrayImage } from './rasterSearch.ts';

/**
 * Most pixels (or grid cells) a fill works on. Each costs about 17 bytes while the fill runs, so a
 * larger page image or grid is refused (null) rather than exhausting memory; callers read scans
 * at a resolution that fits (see scanScale in the web app).
 */
export const MAX_SCAN_PIXELS = 10_000_000;

export interface FillOptions {
  /** Page size in points: the fill never leaves the page. */
  width: number;
  height: number;
  /** Grid cell edge in points; finer finds narrower spaces but costs more. Default: page / 1600. */
  cell?: number;
  /**
   * Openings up to this many points wide in the line work are closed (door openings, lines that
   * stop short of each other), across the middle of the opening. Default: 1.5 cells.
   */
  gap?: number;
  /** Outline simplification tolerance in points. Default: one cell. */
  tolerance?: number;
  /** Largest share of the page a fill may cover before it counts as not enclosed. Default 0.9. */
  maxShare?: number;
  /**
   * 1 for each segment flattened from a curve. Runs of them that look like a door swing (a quarter
   * turn or less, radius no more than `gap`) are left out, so the swing does not cut into the room.
   */
  curves?: ArrayLike<number>;
}

/**
 * Smart Fill: the region enclosed by line work around a point, as a polygon in page space, or
 * null when the point is on a line or the region leaks to the page edge.
 *
 * The line work (`segments`, flat [x1, y1, x2, y2, ...]) is drawn onto a grid and the region is
 * found with `fillGrid` (which closes openings up to `gap`); the filled cells' outline is traced
 * and simplified. The outline follows the inside faces of the boundary lines.
 */
export function dynamicFill(segments: ArrayLike<number>, at: Pt, options: FillOptions): Pt[] | null {
  const { width, height } = options;
  if (!(width > 0) || !(height > 0) || !Number.isFinite(width) || !Number.isFinite(height) || !Number.isFinite(at[0]) || !Number.isFinite(at[1])) return null;
  const cell = options.cell ?? Math.max(width, height) / 1600;
  const gap = options.gap ?? cell * 1.5;
  const cols = Math.ceil(width / cell);
  const rows = Math.ceil(height / cell);
  if (!(cols >= 3) || !(rows >= 3) || !(cols * rows <= MAX_SCAN_PIXELS)) return null;
  const wall = new Uint8Array(cols * rows);
  const skip = options.curves ? doorSwings(segments, options.curves, gap) : null;
  drawSegments(wall, cols, rows, segments, 1 / cell, skip);
  const filled = fillGrid(wall, cols, rows, Math.floor(at[0] / cell), Math.floor(at[1] / cell), gap / cell, options.maxShare ?? 0.9);
  if (!filled) return null;
  return outline(filled, cols, rows, cell, options.tolerance ?? cell);
}

export interface ScanFillOptions {
  /** Openings up to this many pixels wide are closed. Default 2 px. */
  gap?: number;
  /**
   * Ink marks whose bounding box is smaller than this many pixels each way are ignored: specks of
   * scanner noise, text, dimension ticks and short hatch strokes. Default 12 px; 0 keeps all.
   */
  minFeature?: number;
  /** Adaptive threshold window, in pixels. Default: 1/40 of the image's longer side (at least 15). */
  window?: number;
  /** How much darker than its surroundings a pixel must be to be ink. Default INK_THRESHOLD. */
  ink?: Partial<InkThreshold>;
  /** Extra line work (markups) in pixel coordinates, flat [x1, y1, x2, y2, ...]: always walls. */
  segments?: ArrayLike<number>;
  /** Outline simplification tolerance in pixels. Default 0.75 (keeps single-pixel steps). */
  tolerance?: number;
  /** Largest share of the image a fill may cover before it counts as not enclosed. Default 0.9. */
  maxShare?: number;
}

/**
 * Smart Fill on a scanned (raster) page: `image` is the page in grey, `at` a pixel inside a room.
 * The ink is found with a local threshold (so uneven lighting and grey paper do not matter), small
 * marks are dropped, and the region is found as for line work. Returns the outline in pixels.
 */
export function scanFill(image: GrayImage, at: Pt, options: ScanFillOptions = {}): Pt[] | null {
  const { width: cols, height: rows } = image;
  if (!(cols >= 3) || !(rows >= 3) || !Number.isInteger(cols) || !Number.isInteger(rows) || cols * rows > MAX_SCAN_PIXELS || image.data.length < cols * rows) return null;
  if (!Number.isFinite(at[0]) || !Number.isFinite(at[1])) return null;
  const wall = binarize(image, options.window, options.ink);
  const minFeature = options.minFeature ?? 12;
  if (minFeature > 0) removeSmallMarks(wall, cols, rows, minFeature);
  if (options.segments) drawSegments(wall, cols, rows, options.segments, 1, null);
  const filled = fillGrid(wall, cols, rows, Math.floor(at[0]), Math.floor(at[1]), options.gap ?? 2, options.maxShare ?? 0.9);
  if (!filled) return null;
  return outline(filled, cols, rows, 1, options.tolerance ?? 0.75);
}

/** A pixel is ink when darker than the mean around it by `contrast` (a fraction) and by `levels` grey levels. */
export interface InkThreshold {
  contrast: number;
  levels: number;
}

/** Bradley and Roth's 15 %, and 16 of 255 grey levels so faint paper noise is not ink. */
export const INK_THRESHOLD: InkThreshold = { contrast: 0.15, levels: 16 };

/**
 * Ink (1) and paper (0) by a local (Bradley) threshold: a pixel is ink when it is clearly darker
 * than the average of the `window` around it, both by `ink.contrast` and by `ink.levels` grey
 * levels, so a shadow or a gradient across the scan is still paper and grey paper noise is not
 * ink. Very dark pixels are always ink.
 */
export function binarize(image: GrayImage, window?: number, ink: Partial<InkThreshold> = {}): Uint8Array {
  const keep = 1 - (ink.contrast ?? INK_THRESHOLD.contrast);
  const levels = ink.levels ?? INK_THRESHOLD.levels;
  const { width: w, height: h, data } = image;
  const half = Math.max(7, Math.floor((window ?? Math.max(15, Math.max(w, h) / 40)) / 2));
  // Integral image (w + 1) × (h + 1).
  const W = w + 1;
  // Sums stay under 255 * MAX_SCAN_PIXELS, which a 32-bit integer holds: half the memory of a double.
  const sum: Uint32Array | Float64Array = w * h <= MAX_SCAN_PIXELS ? new Uint32Array(W * (h + 1)) : new Float64Array(W * (h + 1));
  for (let y = 0; y < h; y++) {
    let row = 0;
    for (let x = 0; x < w; x++) {
      row += data[y * w + x]!;
      sum[(y + 1) * W + x + 1] = sum[y * W + x + 1]! + row;
    }
  }
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - half);
    const y1 = Math.min(h, y + half + 1);
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - half);
      const x1 = Math.min(w, x + half + 1);
      const mean = (sum[y1 * W + x1]! - sum[y0 * W + x1]! - sum[y1 * W + x0]! + sum[y0 * W + x0]!) / ((x1 - x0) * (y1 - y0));
      const v = data[y * w + x]!;
      if (v < 40 || (v < mean * keep && mean - v >= levels)) out[y * w + x] = 1;
    }
  }
  return out;
}

/** Clears ink marks (8-connected) whose bounding box is under `minSize` cells both ways. */
export function removeSmallMarks(wall: Uint8Array, cols: number, rows: number, minSize: number): void {
  const seen = new Uint8Array(cols * rows);
  // A queue of the current mark's cells: every cell enters once, so one buffer is enough.
  const queue = new Int32Array(cols * rows);
  for (let start = 0; start < wall.length; start++) {
    if (!wall[start] || seen[start]) continue;
    let head = 0;
    let tail = 0;
    queue[tail++] = start;
    seen[start] = 1;
    let x0 = cols;
    let x1 = -1;
    let y0 = rows;
    let y1 = -1;
    while (head < tail) {
      const i = queue[head++]!;
      const x = i % cols;
      const y = (i - x) / cols;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= rows) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          if (nx < 0 || nx >= cols) continue;
          const j = ny * cols + nx;
          if (wall[j] && !seen[j]) {
            seen[j] = 1;
            queue[tail++] = j;
          }
        }
      }
    }
    if (x1 - x0 + 1 < minSize && y1 - y0 + 1 < minSize) for (let m = 0; m < tail; m++) wall[queue[m]!] = 0;
  }
}

/** Marks the cells each segment passes through; `scale` maps segment units to cells. */
export function drawSegments(wall: Uint8Array, cols: number, rows: number, segments: ArrayLike<number>, scale: number, skip: Set<number> | null): void {
  for (let i = 0; i + 3 < segments.length; i += 4) {
    if (skip?.has(i / 4)) continue;
    let x1 = segments[i]! * scale;
    let y1 = segments[i + 1]! * scale;
    let x2 = segments[i + 2]! * scale;
    let y2 = segments[i + 3]! * scale;
    const dx = x2 - x1;
    const dy = y2 - y1;
    // A malformed segment (NaN, Infinity) draws nothing.
    if (!Number.isFinite(dx) || !Number.isFinite(dy) || !Number.isFinite(x1) || !Number.isFinite(y1)) continue;
    // Clip to the grid first (Liang-Barsky), so a huge off-page segment costs no more than a page-wide one.
    let t0 = 0;
    let t1 = 1;
    let inside = true;
    for (const [p, q] of [[-dx, x1], [dx, cols - x1], [-dy, y1], [dy, rows - y1]] as const) {
      if (p === 0) {
        if (q < 0) inside = false;
      } else {
        const r = q / p;
        if (p < 0) t0 = Math.max(t0, r);
        else t1 = Math.min(t1, r);
      }
    }
    if (!inside || t0 > t1) continue;
    if (t0 > 0 || t1 < 1) {
      x2 = x1 + dx * t1;
      y2 = y1 + dy * t1;
      x1 += dx * t0;
      y1 += dy * t0;
    }
    const steps = Math.max(1, Math.ceil(Math.max(Math.abs(x2 - x1), Math.abs(y2 - y1)) * 2));
    for (let s = 0; s <= steps; s++) {
      const t = s / steps;
      const cx = Math.floor(x1 + (x2 - x1) * t);
      const cy = Math.floor(y1 + (y2 - y1) * t);
      if (cx >= 0 && cy >= 0 && cx < cols && cy < rows) wall[cy * cols + cx] = 1;
    }
  }
}

/**
 * Segments to leave out as door swings: runs of connected curve segments that turn a quarter turn
 * or less (and more than 30°) with a radius no more than `maxRadius`. A full circle (a column) or a
 * wide curved wall stays.
 */
export function doorSwings(segments: ArrayLike<number>, curves: ArrayLike<number>, maxRadius: number): Set<number> {
  const out = new Set<number>();
  const n = Math.floor(segments.length / 4);
  let i = 0;
  while (i < n) {
    if (curves[i] !== 1) {
      i++;
      continue;
    }
    let j = i;
    while (j + 1 < n && curves[j + 1] === 1 && Math.abs(segments[j * 4 + 2]! - segments[(j + 1) * 4]!) < 1e-3 && Math.abs(segments[j * 4 + 3]! - segments[(j + 1) * 4 + 1]!) < 1e-3) j++;
    let turn = 0;
    let length = 0;
    let prev: number | null = null;
    for (let k = i; k <= j; k++) {
      const dx = segments[k * 4 + 2]! - segments[k * 4]!;
      const dy = segments[k * 4 + 3]! - segments[k * 4 + 1]!;
      length += Math.hypot(dx, dy);
      const a = Math.atan2(dy, dx);
      if (prev !== null) {
        let d = a - prev;
        while (d > Math.PI) d -= 2 * Math.PI;
        while (d < -Math.PI) d += 2 * Math.PI;
        turn += d;
      }
      prev = a;
    }
    // The run's chords turn (k-1)/k of the arc's sweep; the radius is length / sweep.
    const count = j - i + 1;
    const sweep = count > 1 ? (Math.abs(turn) * count) / (count - 1) : 0;
    if (count > 1 && sweep > Math.PI / 6 && sweep <= Math.PI * 0.56 && length / sweep <= maxRadius * 1.05) for (let k = i; k <= j; k++) out.add(k);
    i = j + 1;
  }
  return out;
}

/**
 * The region around (sx, sy) on a grid of walls (1), closing openings up to `gap` cells wide.
 *
 * Walls are grown by half the gap; the open space left splits into pockets (the room, the corridor
 * past its door...). Every free cell then joins the pocket nearest to it along a path that does not
 * cross a wall, so an opening is shared between the two sides down its middle and a room keeps its
 * full size up to its walls' faces. Null when the point is on a wall, its pocket reaches the grid
 * edge or covers more than `maxShare` of it, or the space is narrower than the gap.
 */
export function fillGrid(wall: Uint8Array, cols: number, rows: number, sx: number, sy: number, gap: number, maxShare: number): Uint8Array | null {
  const n = cols * rows;
  if (!(n > 0) || n > MAX_SCAN_PIXELS || !Number.isInteger(sx) || !Number.isInteger(sy)) return null;
  if (sx < 0 || sy < 0 || sx >= cols || sy >= rows || wall[sy * cols + sx]) return null;
  // Chamfer (3-4) distances are in thirds of a cell; a gap wider than the grid is no wider than it. They are
  // held in 16 bits, so on a grid over 43 000 cells long the far distance saturates at 65 535; but such a grid
  // is under 230 cells across, and a gap that wide leaves no pocket anyway: grown over everything is right.
  const r3 = Math.min(Math.max(0, Number.isFinite(gap) ? gap : 0), Math.max(cols, rows)) / 2 * 3;
  const grown = new Uint8Array(n);
  if (r3 >= 1.5) {
    const d = chamfer(wall, cols, rows, Math.ceil(r3) + 4);
    for (let i = 0; i < n; i++) grown[i] = d[i]! <= r3 ? 1 : 0;
  } else grown.set(wall);

  // Pockets: 4-connected open cells of the grown grid.
  const pocket = new Int32Array(n).fill(-1);
  const stack = new Int32Array(n);
  // Pockets are never next to each other, so there are at most n / 2 + 1 of them.
  const touchesEdge = new Uint8Array((n >> 1) + 1);
  const size = new Int32Array((n >> 1) + 1);
  let pockets = 0;
  for (let start = 0; start < n; start++) {
    if (grown[start] || pocket[start]! >= 0) continue;
    const id = pockets++;
    let count = 0;
    let edge = false;
    let top = 0;
    stack[top++] = start;
    pocket[start] = id;
    while (top) {
      const i = stack[--top]!;
      count++;
      const x = i % cols;
      const y = (i - x) / cols;
      if (x === 0 || y === 0 || x === cols - 1 || y === rows - 1) edge = true;
      if (x > 0 && !grown[i - 1] && pocket[i - 1]! < 0) {
        pocket[i - 1] = id;
        stack[top++] = i - 1;
      }
      if (x < cols - 1 && !grown[i + 1] && pocket[i + 1]! < 0) {
        pocket[i + 1] = id;
        stack[top++] = i + 1;
      }
      if (y > 0 && !grown[i - cols] && pocket[i - cols]! < 0) {
        pocket[i - cols] = id;
        stack[top++] = i - cols;
      }
      if (y < rows - 1 && !grown[i + cols] && pocket[i + cols]! < 0) {
        pocket[i + cols] = id;
        stack[top++] = i + cols;
      }
    }
    size[id] = count;
    touchesEdge[id] = edge ? 1 : 0;
  }

  const seed = sy * cols + sx;
  const dist = labelBand(pocket, grown, wall, cols, rows, r3);
  // A seed farther from any pocket than the grown band is in a space narrower than the gap.
  if (pocket[seed]! < 0 || dist[seed]! > r3 * 1.5 + 3) return null;
  const id = pocket[seed]!;
  if (touchesEdge[id] || size[id]! > n * maxShare) return null;

  const filled = new Uint8Array(n);
  let count = 0;
  for (let i = 0; i < n; i++) {
    if (pocket[i] === id && !wall[i]) {
      filled[i] = 1;
      count++;
    }
  }
  return count > n * maxShare ? null : filled;
}

/** Chamfer (3-4) distance from each cell to the nearest wall cell, capped at `cap`. */
function chamfer(wall: Uint8Array, cols: number, rows: number, cap: number): Uint16Array {
  const d = new Uint16Array(cols * rows);
  const far = Math.min(65535, cap);
  for (let i = 0; i < d.length; i++) d[i] = wall[i] ? 0 : far;
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const i = y * cols + x;
      let v = d[i]!;
      if (!v) continue;
      if (x > 0) v = Math.min(v, d[i - 1]! + 3);
      if (y > 0) {
        v = Math.min(v, d[i - cols]! + 3);
        if (x > 0) v = Math.min(v, d[i - cols - 1]! + 4);
        if (x < cols - 1) v = Math.min(v, d[i - cols + 1]! + 4);
      }
      d[i] = v;
    }
  }
  for (let y = rows - 1; y >= 0; y--) {
    for (let x = cols - 1; x >= 0; x--) {
      const i = y * cols + x;
      let v = d[i]!;
      if (!v) continue;
      if (x < cols - 1) v = Math.min(v, d[i + 1]! + 3);
      if (y < rows - 1) {
        v = Math.min(v, d[i + cols]! + 3);
        if (x < cols - 1) v = Math.min(v, d[i + cols + 1]! + 4);
        if (x > 0) v = Math.min(v, d[i + cols - 1]! + 4);
      }
      d[i] = Math.min(far, v);
    }
  }
  return d;
}

/**
 * Labels the grown band's open cells with their nearest pocket, by chamfer (3-4) distance along
 * paths that do not cross a wall (a bucket queue). Returns each cell's distance (0 in a pocket).
 */
function labelBand(label: Int32Array, grown: Uint8Array, wall: Uint8Array, cols: number, rows: number, r3: number): Int32Array {
  const n = cols * rows;
  const dist = new Int32Array(n).fill(0x7fffffff);
  const buckets: number[][] = [[], [], [], [], []];
  let pending = 0;
  for (let i = 0; i < n; i++) {
    if (label[i]! < 0) continue;
    dist[i] = 0;
    const x = i % cols;
    // Only pocket cells bordering the band start the search.
    if ((x > 0 && grown[i - 1] && !wall[i - 1]) || (x < cols - 1 && grown[i + 1] && !wall[i + 1]) || (i >= cols && grown[i - cols] && !wall[i - cols]) || (i + cols < n && grown[i + cols] && !wall[i + cols])) {
      buckets[0]!.push(i);
      pending++;
    }
  }
  for (let d = 0; pending; d++) {
    const bucket = buckets[d % 5]!;
    while (bucket.length) {
      const i = bucket.pop()!;
      pending--;
      if (dist[i] !== d) continue;
      const x = i % cols;
      const y = (i - x) / cols;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= rows) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          if ((!dx && !dy) || nx < 0 || nx >= cols) continue;
          const j = ny * cols + nx;
          if (wall[j] || !grown[j]) continue;
          // A diagonal step may not slip between two wall cells.
          if (dx && dy && wall[y * cols + nx] && wall[ny * cols + x]) continue;
          const nd = d + (dx && dy ? 4 : 3);
          if (nd < dist[j]!) {
            dist[j] = nd;
            label[j] = label[i]!;
            buckets[nd % 5]!.push(j);
            pending++;
          }
        }
      }
    }
  }
  return dist;
}

/** The filled cells' outer outline, in units of `cell`, simplified to `tolerance`. */
function outline(filled: Uint8Array, cols: number, rows: number, cell: number, tolerance: number): Pt[] | null {
  const loop = outerBoundary(filled, cols, rows);
  if (!loop || loop.length < 3) return null;
  const pts = loop.map(([x, y]) => [x * cell, y * cell] as Pt);
  const simple = simplifyClosed(pts, tolerance);
  return simple.length >= 3 ? simple : null;
}

const PIXEL_GAP = /^(\d+(?:[.,]\d+)?)\s*(?:px)?$/i;

/** Whether `text` is a gap size in screen pixels (a bare number, or one followed by `px`); the toolbar checks with this. */
export function isPixelGap(text: string): boolean {
  return PIXEL_GAP.test(text.trim());
}

/**
 * Smart Fill's gap tolerance as typed, in page points: a bare number or `px` is screen pixels at
 * `zoom` (screen pixels per point); a length with a unit (3'6", 900 mm) is real size on the page's
 * `scale`, and needs a scaled page. Empty is `undefined` (automatic); anything unreadable, null.
 */
export function gapToPoints(text: string, zoom: number, scale: Scale | null): number | undefined | null {
  const t = text.trim();
  if (!t) return undefined;
  const px = PIXEL_GAP.exec(t);
  if (px) {
    const v = Number(px[1]!.replace(',', '.'));
    return zoom > 0 ? v / zoom : null;
  }
  if (!scale) return null;
  const v = parseLength(t, scale.unit);
  return v === null ? null : pageLengthFor(scale, v * METERS_PER_UNIT[scale.unit]);
}

/**
 * The outer outline of a filled region as grid-corner coordinates: the boundary edges between
 * filled and empty cells chained into loops, keeping the longest (the outside, not a hole).
 */
function outerBoundary(filled: Uint8Array, cols: number, rows: number): [number, number][] | null {
  // Directed edges with the filled cell on the right (clockwise on screen with y down): each
  // corner maps to the next corner. Keyed by corner index (cols + 1 wide).
  const W = cols + 1;
  const next = new Map<number, number[]>();
  const add = (ax: number, ay: number, bx: number, by: number) => {
    const k = ay * W + ax;
    const list = next.get(k);
    if (list) list.push(by * W + bx);
    else next.set(k, [by * W + bx]);
  };
  const at = (x: number, y: number) => x >= 0 && y >= 0 && x < cols && y < rows && filled[y * cols + x] === 1;
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      if (!at(x, y)) continue;
      if (!at(x, y - 1)) add(x, y, x + 1, y); // top edge, left to right
      if (!at(x + 1, y)) add(x + 1, y, x + 1, y + 1); // right edge, downward
      if (!at(x, y + 1)) add(x + 1, y + 1, x, y + 1); // bottom edge, right to left
      if (!at(x - 1, y)) add(x, y + 1, x, y); // left edge, upward
    }
  }
  let best: number[] | null = null;
  while (next.size) {
    const [start] = next.keys();
    const loop: number[] = [start!];
    let cur = start!;
    for (;;) {
      const list = next.get(cur);
      if (!list?.length) break;
      const n = list.pop()!;
      if (!list.length) next.delete(cur);
      if (n === start) break;
      loop.push(n);
      cur = n;
    }
    if (!best || loop.length > best.length) best = loop;
  }
  return best ? best.map((k) => [k % W, Math.floor(k / W)] as [number, number]) : null;
}

function distToSegment(p: Pt, a: Pt, b: Pt): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  const t = len2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2)) : 0;
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}

/** Douglas–Peucker on an open polyline. */
function simplifyOpen(pts: readonly Pt[], tol: number): Pt[] {
  if (pts.length < 3) return [...pts];
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack: [number, number][] = [[0, pts.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop()!;
    let far = -1;
    let dist = tol;
    for (let i = a + 1; i < b; i++) {
      const d = distToSegment(pts[i]!, pts[a]!, pts[b]!);
      if (d > dist) {
        dist = d;
        far = i;
      }
    }
    if (far >= 0) {
      keep[far] = 1;
      stack.push([a, far], [far, b]);
    }
  }
  return pts.filter((_, i) => keep[i]);
}

/** Douglas–Peucker on a closed loop: split at the two mutually farthest-ish points. */
export function simplifyClosed(pts: readonly Pt[], tol: number): Pt[] {
  if (pts.length < 4) return [...pts];
  // Farthest point from the first, then split the loop there.
  let far = 0;
  let best = -1;
  for (let i = 1; i < pts.length; i++) {
    const d = Math.hypot(pts[i]![0] - pts[0]![0], pts[i]![1] - pts[0]![1]);
    if (d > best) {
      best = d;
      far = i;
    }
  }
  const a = simplifyOpen(pts.slice(0, far + 1), tol);
  const b = simplifyOpen([...pts.slice(far), pts[0]!], tol);
  return [...a.slice(0, -1), ...b.slice(0, -1)];
}
