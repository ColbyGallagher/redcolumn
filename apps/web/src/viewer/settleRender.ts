/**
 * The "sharp" render once the view settles (issue 538). Pages are drawn at zoom levels a half power
 * of two apart, so tiles are reused across small zoom changes; a level is up to 1.41 times larger than
 * the screen needs, and the canvas shrinking it turns hairlines grey. Once the view has been still for
 * a moment, the visible part of a page is rendered once more at exactly the screen's scale and drawn
 * pixel for pixel over the level's images. These are the decisions about that render, kept out of the
 * viewer so they can be tested.
 */

/** How long the view must be still before a sharp render is asked for, in ms. */
export const SETTLE_MS = 200;

/** Relative difference between the level's scale and the screen's below which no sharp render is worth it. */
export const SCALE_TOLERANCE = 0.002;

/** A rectangle of a page image, in whole device pixels from the page's corner at some scale. */
export interface DeviceRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** A sharp render that has arrived: the part of the page it covers, and how it was drawn. */
export interface SharpImage extends DeviceRect {
  scale: number;
  thinLines: boolean;
}

/** What decides whether a page gets a sharp render. */
export interface SharpCandidate {
  /** Device px per point of the zoom level the page is drawn at. */
  ladder: number;
  /** Device px per point the screen shows the page at. */
  exact: number;
  /** The page is costly to draw (every render walks all its objects). */
  heavy: boolean;
  /** The page's edges run along the screen axes. */
  axisAligned: boolean;
  /** Sheets stitched together keep the view's pan, so their images do not land on whole device pixels. */
  stitched: boolean;
}

/** Whether a sharp render would show the page better than its zoom level does, and is safe to ask for. */
export function sharpWanted(c: SharpCandidate): boolean {
  if (c.heavy || !c.axisAligned || c.stitched) return false;
  if (!(c.exact > 0) || !Number.isFinite(c.exact)) return false;
  return Math.abs(c.ladder / c.exact - 1) > SCALE_TOLERANCE;
}

/** Milliseconds still to wait before the view counts as settled; 0 once it has. */
export function settleWait(now: number, changedAt: number, ms = SETTLE_MS): number {
  return Math.max(0, changedAt + ms - now);
}

/**
 * The visible part of a page, `[x0, y0]` to `[x1, y1]` in points, as whole device pixels of the page
 * image at `scale`: widened out to whole pixels and cut to the image, which PDFium makes
 * ceil(width × scale) by ceil(height × scale). Null when nothing of the page shows.
 */
export function sharpRect(x0: number, y0: number, x1: number, y1: number, page: { width: number; height: number }, scale: number): DeviceRect | null {
  const pw = Math.ceil(page.width * scale);
  const ph = Math.ceil(page.height * scale);
  const left = Math.max(0, Math.floor(x0 * scale));
  const top = Math.max(0, Math.floor(y0 * scale));
  const right = Math.min(pw, Math.ceil(x1 * scale));
  const bottom = Math.min(ph, Math.ceil(y1 * scale));
  if (right <= left || bottom <= top) return null;
  return { x: left, y: top, w: right - left, h: bottom - top };
}

/** Whether an image rendered at `scale` with these line settings can be drawn now, pixel for pixel. */
export function sharpMatches(img: SharpImage, scale: number, thinLines: boolean): boolean {
  return img.thinLines === thinLines && Math.abs(img.scale / scale - 1) < 1e-9;
}

/** Whether `img` covers all of `want` (both in device pixels at the same scale). */
export function sharpCovers(img: DeviceRect, want: DeviceRect): boolean {
  return img.x <= want.x && img.y <= want.y && img.x + img.w >= want.x + want.w && img.y + img.h >= want.y + want.h;
}
