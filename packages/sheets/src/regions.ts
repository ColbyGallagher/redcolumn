import type { Word } from './types.ts';

/** A box on a page, in page space (points, top-left origin). */
export interface Region {
  x: number;
  y: number;
  w: number;
  h: number;
  /** The page it was drawn on: on other pages it lands at the same place relative to the page (see `regionOnPage`). */
  pageIndex?: number;
}

/** A page as a region sees it: its size, and how many quarter turns clockwise its drawing reads at. */
export interface RegionFrame {
  width: number;
  height: number;
  turn?: number;
}

/**
 * A box drawn on one page, placed on another: at the same place relative to the page box, so a
 * title block drawn on a 1224 × 792 sheet finds the one on a 1836 × 1188 scan. When the other page
 * is turned a quarter (portrait against landscape, its drawing read sideways), the box turns with it.
 */
export function regionOnPage(r: Region, from: RegionFrame, to: RegionFrame): Region {
  const landscape = (f: RegionFrame) => f.width >= f.height;
  let turn = ((((to.turn ?? 0) - (from.turn ?? 0)) % 4) + 4) % 4;
  // Only a quarter turn that the page shapes agree with is believed; otherwise the box only scales.
  if (turn % 2 !== Number(landscape(from) !== landscape(to))) turn = 0;
  const corners: [number, number][] = [
    [r.x / from.width, r.y / from.height],
    [(r.x + r.w) / from.width, (r.y + r.h) / from.height],
  ];
  // A quarter turn clockwise takes (u, v) to (1 - v, u), in shares of the page.
  const turned = corners.map(([u, v]) => {
    for (let k = 0; k < turn; k++) [u, v] = [1 - v, u];
    return [u * to.width, v * to.height];
  });
  const xs = turned.map((p) => p[0]!);
  const ys = turned.map((p) => p[1]!);
  const { pageIndex: _p, ...rest } = r;
  return { ...rest, x: Math.min(...xs), y: Math.min(...ys), w: Math.abs(xs[1]! - xs[0]!), h: Math.abs(ys[1]! - ys[0]!) };
}

/** How many quarter turns clockwise most of a page's text reads at: the turn of its drawing. */
export function pageTurn(words: readonly Word[]): number {
  const turns = [0, 0, 0, 0];
  for (const w of words) turns[((Math.round((w.angle || 0) / (Math.PI / 2)) % 4) + 4) % 4]! += w.text.length;
  return turns.indexOf(Math.max(...turns));
}

/**
 * The text inside a box on a page, in reading order. Words count when their centre is inside.
 * Title blocks often run sideways, so words are read along their own direction: rotated into
 * the dominant reading direction, grouped into lines, and read top to bottom, left to right.
 */
export function textInRegion(words: readonly Word[], r: Region): string {
  const inside = words.filter((w) => {
    const cx = (w.x0 + w.x1) / 2;
    const cy = (w.y0 + w.y1) / 2;
    return cx >= r.x && cx <= r.x + r.w && cy >= r.y && cy <= r.y + r.h && w.text.trim();
  });
  if (!inside.length) return '';
  // Dominant direction, snapped to quarter turns.
  const turns = new Map<number, number>();
  for (const w of inside) {
    const q = ((Math.round((w.angle || 0) / (Math.PI / 2)) % 4) + 4) % 4;
    turns.set(q, (turns.get(q) ?? 0) + w.text.length);
  }
  const q = [...turns].sort((a, b) => b[1] - a[1])[0]![0];
  const a = -q * (Math.PI / 2);
  const cos = Math.cos(a);
  const sin = Math.sin(a);
  const placed = inside
    .map((w) => {
      const cx = (w.x0 + w.x1) / 2;
      const cy = (w.y0 + w.y1) / 2;
      return { text: w.text.trim(), x: cx * cos - cy * sin, y: cx * sin + cy * cos, size: w.size || Math.min(w.x1 - w.x0, w.y1 - w.y0) || 8 };
    })
    .sort((m, n) => m.y - n.y);
  const lines: (typeof placed)[] = [];
  for (const w of placed) {
    const line = lines[lines.length - 1];
    if (line && Math.abs(line[0]!.y - w.y) <= Math.max(line[0]!.size, w.size) * 0.5) line.push(w);
    else lines.push([w]);
  }
  return lines
    .map((l) => l.sort((m, n) => m.x - n.x).map((w) => w.text).join(' '))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

