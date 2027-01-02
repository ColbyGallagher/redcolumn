// A vector Snapshot's drawing and overlay with their colours changed, in the browser.
import { base64ToBytes, bytesToBase64, type VectorPicture } from '@nb/markup';
import { bakePicture } from './pictureBake';
import { CannotRecolour, recolourVectorPdf, type PixelChange } from './vectorRecolour';

async function decodeJpeg(bytes: Uint8Array, width: number, height: number): Promise<Uint8ClampedArray> {
  const bitmap = await createImageBitmap(new Blob([bytes as BlobPart], { type: 'image/jpeg' }));
  try {
    if (bitmap.width !== width || bitmap.height !== height) throw new CannotRecolour('a JPEG of another size');
    const g = new OffscreenCanvas(width, height).getContext('2d')!;
    g.drawImage(bitmap, 0, 0);
    return g.getImageData(0, 0, width, height).data;
  } finally {
    bitmap.close();
  }
}

/**
 * The vector picture with `change` made to its colours (and `background` put behind the drawing),
 * still vector; null when it cannot be, or would be over `maxBytes`, and only the raster picture
 * can be changed.
 */
export async function recolourSnapshot(v: VectorPicture, change: PixelChange, maxBytes: number, background?: string): Promise<VectorPicture | null> {
  try {
    const pdf = await recolourVectorPdf(base64ToBytes(v.pdf), { change, background, decodeJpeg });
    if (pdf.byteLength > maxBytes) return null;
    return { ...v, pdf: bytesToBase64(pdf), ...(v.overlay ? { overlay: await bakePicture(v.overlay, change) } : {}) };
  } catch (err) {
    if (!(err instanceof CannotRecolour)) console.error('Recolouring the vector Snapshot failed', err);
    return null;
  }
}
