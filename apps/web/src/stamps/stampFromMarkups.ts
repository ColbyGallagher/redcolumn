import { msg } from '@nb/i18n';
import { boundsOf, drawMarkup, imageFrame, isImageType, loadMarkupImages, markupBounds, MAX_STAMP_IMAGE_SIDE, type LegendSource, type Markup, type StampDef } from '@nb/markup';
import type { Scale } from '@nb/measure';
import { stampFromDataUrl } from './pictureStamp';

/** The box of the pixels that are not fully see-through, or null when there are none. */
function inkBox(data: Uint8ClampedArray, width: number, height: number) {
  let x0 = width;
  let y0 = height;
  let x1 = -1;
  let y1 = -1;
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++)
      if (data[(y * width + x) * 4 + 3]) {
        x0 = Math.min(x0, x);
        x1 = Math.max(x1, x);
        y0 = Math.min(y0, y);
        y1 = Math.max(y1, y);
      }
  return x1 < 0 ? null : { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

/**
 * Markups (a Snapshot, picture or signature, or a whole group) drawn together into one see-through
 * picture, as a picture stamp. Drawn as on the page; one picture keeps its own resolution.
 */
export async function stampFromMarkups(markups: readonly Markup[], name: string, scaleOf: (m: Markup) => Scale | undefined, legends: LegendSource): Promise<StampDef> {
  // A vector Snapshot renders its page in tiles as they are asked for: its picture is drawn instead,
  // with the markups that were over it.
  const drawn = markups.map((m) => (m.vector ? { ...m, vector: undefined } : m));
  await loadMarkupImages(drawn);
  const b = boundsOf(
    drawn.flatMap((m) => {
      const r = markupBounds(m);
      return [[r.x, r.y], [r.x + r.w, r.y + r.h]] as [number, number][];
    }),
  );
  if (!(b.w > 0 && b.h > 0)) throw new Error(msg('there is nothing to draw'));
  let scale = MAX_STAMP_IMAGE_SIDE / Math.max(b.w, b.h);
  const only = drawn.length === 1 ? drawn[0]! : null;
  if (only && isImageType(only.type) && only.image) {
    const img = new Image();
    img.src = only.image;
    await img.decode();
    const { full } = imageFrame(only);
    scale = Math.min(scale, Math.max(img.naturalWidth / full.w, img.naturalHeight / full.h));
  }
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(b.w * scale));
  canvas.height = Math.max(1, Math.round(b.h * scale));
  const g = canvas.getContext('2d', { willReadFrequently: true })!;
  g.scale(scale, scale);
  g.translate(-b.x, -b.y);
  for (const m of drawn) drawMarkup(g, m, scale, scaleOf(m), legends);
  // Cut to what was drawn: bounds leave room for line widths, which would be empty margin.
  const ink = inkBox(g.getImageData(0, 0, canvas.width, canvas.height).data, canvas.width, canvas.height);
  if (!ink) throw new Error(msg('there is nothing to draw'));
  const cut = document.createElement('canvas');
  cut.width = ink.w;
  cut.height = ink.h;
  cut.getContext('2d')!.drawImage(canvas, ink.x, ink.y, ink.w, ink.h, 0, 0, ink.w, ink.h);
  const stamp = await stampFromDataUrl(cut.toDataURL('image/png'), 'picture', undefined);
  return { ...stamp, name, lines: [name] };
}
