import type { PdfDocument } from '@nb/pdf-core';
import { toGray, type GrayImage } from '@nb/measure';

/** Pixels per point Smart Fill reads a scanned page at: 150 dpi, at most 2400 pixels across. */
export function scanScale(width: number, height: number): number {
  return Math.min(150 / 72, 2400 / Math.max(width, height, 1));
}

/** A page drawn in grey at `k` pixels per point, on white. */
export async function pageGray(doc: Pick<PdfDocument, 'pages' | 'renderTile'>, pageIndex: number, k: number): Promise<GrayImage> {
  const size = doc.pages[pageIndex]!;
  const w = Math.ceil(size.width * k);
  const h = Math.ceil(size.height * k);
  const { bitmap } = await doc.renderTile(pageIndex, k, 0, 0, w, h);
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  return toGray(ctx.getImageData(0, 0, w, h).data, w, h);
}
