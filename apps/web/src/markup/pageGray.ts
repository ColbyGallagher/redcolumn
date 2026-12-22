import type { PdfDocument } from '@nb/pdf-core';
import { MAX_SCAN_PIXELS, toGray, type GrayImage, type ScanFillOptions } from '@nb/measure';

/** Smart Fill preferences for scanned pages (Preferences › Tools › Smart Fill). */
export interface ScanPrefs {
  fillSpeckSize: number;
  fillInkContrast: number;
  fillInkLevels: number;
}

/** scanFill's speck size and ink threshold for a page read at `k` pixels per point. */
export function scanFillPrefs(prefs: ScanPrefs, k: number): Pick<ScanFillOptions, 'minFeature' | 'ink'> {
  return { minFeature: Math.round(prefs.fillSpeckSize * k), ink: { contrast: prefs.fillInkContrast / 100, levels: prefs.fillInkLevels } };
}

/**
 * Pixels per point Smart Fill reads a scanned page at: `dpi`, at most `maxSide` pixels across
 * (Preferences › Tools › Smart Fill), and never so many that the page image has more than
 * MAX_SCAN_PIXELS pixels, so a huge sheet cannot exhaust memory.
 */
export function scanScale(width: number, height: number, dpi = 150, maxSide = 2400): number {
  // pageGray rounds each side up, and ceil(x) < x + 1: so (width k + 1)(height k + 1) <= MAX_SCAN_PIXELS, a
  // quadratic a k² + b k - c = 0 in k, bounds the rounded image too. (Solved in its stable form, 2c / (b + root).)
  const w = Math.max(width, 0);
  const h = Math.max(height, 0);
  const a = w * h;
  const b = w + h;
  const c = MAX_SCAN_PIXELS - 1;
  const byArea = ((2 * c) / (b + Math.sqrt(b * b + 4 * a * c))) * (1 - 1e-9);
  return Math.min(dpi / 72, maxSide / Math.max(width, height, 1), byArea);
}

/** A page drawn in grey at `k` pixels per point, on white. */
export async function pageGray(doc: Pick<PdfDocument, 'pages' | 'renderTile'>, pageIndex: number, k: number): Promise<GrayImage> {
  const size = doc.pages[pageIndex]!;
  const w = Math.ceil(size.width * k);
  const h = Math.ceil(size.height * k);
  if (!(w >= 1) || !(h >= 1) || w * h > MAX_SCAN_PIXELS) throw new Error('page image size out of range');
  const { bitmap } = await doc.renderTile(pageIndex, k, 0, 0, w, h);
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  return toGray(ctx.getImageData(0, 0, w, h).data, w, h);
}
