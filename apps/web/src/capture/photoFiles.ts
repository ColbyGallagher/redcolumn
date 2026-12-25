import { drawPhotoMarks, fitPhotoSize, MAX_PHOTO_TEXT, MAX_PHOTOS, photoName, withPhotos, type Markup, type MarkupDocument, type MarkupPhoto } from '@nb/markup';
import { desktop } from '../desktop/host';
import { mimeFor, ownedBytes } from '../desktop/tokens';
import { settings } from '../settings/settings';
import { fitPhotos } from './photoLimits';

/**
 * Capture in the browser: pictures from files, the clipboard or the camera become markup photos
 * (scaled down and stored as JPEG), and photos with their marks become JPEGs for reports.
 */

/** Preferences › Images › Photo Resolution: the longest side, in pixels, a photo is kept at. */
export const PHOTO_MAX_SIDE = { low: 1600, medium: 2400, high: 3600 } as const;

const IMAGE_TYPES = /^image\/(png|jpeg|gif|bmp|webp)$/;

/** Whether a file (picked, dropped or pasted) is a picture a photo can be made from. */
export const isPhotoFile = (f: { type: string; name: string }) => IMAGE_TYPES.test(f.type) || /\.(png|jpe?g|gif|bmp|webp)$/i.test(f.name);

/** A picture from a file as a markup photo: scaled to the Photo Resolution and stored as a JPEG. */
export async function photoFromFile(file: Blob, name: string, author: string, existing: readonly MarkupPhoto[] = []): Promise<MarkupPhoto> {
  const bitmap = await createImageBitmap(file);
  try {
    const { width, height } = fitPhotoSize(bitmap.width, bitmap.height, PHOTO_MAX_SIDE[settings.get().photoResolution]);
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const g = canvas.getContext('2d')!;
    // JPEG has no transparency: white behind a transparent picture.
    g.fillStyle = '#ffffff';
    g.fillRect(0, 0, width, height);
    g.drawImage(bitmap, 0, 0, width, height);
    const data = canvas.toDataURL('image/jpeg', 0.85);
    return { id: crypto.randomUUID(), data, name: name.trim().slice(0, MAX_PHOTO_TEXT) || photoName(existing, 'jpg'), width, height, author: author.slice(0, MAX_PHOTO_TEXT), addedAt: Date.now() };
  } finally {
    bitmap.close();
  }
}

/** Whether photos may be added to, taken from or marked up on this markup. */
export const mayChangePhotos = (store: MarkupDocument, m: Markup) => !store.readOnly && store.mayEdit(m) && !m.locked;

/**
 * Adds pictures to a markup as photos, in one undo step. Files that are not readable pictures are
 * counted in `skipped`; those past the markup's photo limits in `rejected`.
 */
export async function addPhotoFiles(store: MarkupDocument, id: string, files: readonly File[], author: string): Promise<{ added: number; skipped: number; rejected: number }> {
  const m = store.get(id);
  if (!m || !mayChangePhotos(store, m)) return { added: 0, skipped: 0, rejected: 0 };
  const made: MarkupPhoto[] = [];
  let skipped = 0;
  let over = 0;
  for (const f of files) {
    if (!isPhotoFile(f)) {
      skipped++;
      continue;
    }
    // A full markup's pictures are not decoded at all.
    if ((m.photos?.length ?? 0) + made.length >= MAX_PHOTOS) {
      over++;
      continue;
    }
    try {
      made.push(await photoFromFile(f, f.name && f.name !== 'image.png' ? f.name : '', author, [...(m.photos ?? []), ...made]));
    } catch {
      skipped++;
    }
  }
  const { added, rejected } = addPhotos(store, id, made);
  return { added, skipped, rejected: rejected + over };
}

/** Adds photos already made (the camera's) to a markup, in one undo step, as far as they fit. */
export function addPhotos(store: MarkupDocument, id: string, photos: readonly MarkupPhoto[]): { added: number; rejected: number } {
  // Read again: the markup may have changed while the pictures were being made.
  const now = store.get(id);
  if (!now || !mayChangePhotos(store, now)) return { added: 0, rejected: 0 };
  const { keep, rejected } = fitPhotos(now.photos ?? [], photos);
  if (keep.length) {
    store.checkpoint();
    store.update(id, { photos: withPhotos(now, keep) });
  }
  return { added: keep.length, rejected };
}

/** Asks for one or more picture files (the desktop's own dialog where there is one). Empty when cancelled. */
export async function pickPhotoFiles(): Promise<File[]> {
  const host = desktop();
  if (host?.nativeFiles) {
    try {
      const picked = (await host.pickOpen('image')) ?? [];
      const files: File[] = [];
      for (const item of picked) {
        const bytes = ownedBytes(await host.readToken(item.token));
        void host.forgetToken(item.token);
        files.push(new File([bytes], item.name, { type: mimeFor(item.name) }));
      }
      return files;
    } catch {
      // Fall back to a file input.
    }
  }
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.accept = 'image/png,image/jpeg,image/gif,image/bmp,image/webp';
    input.addEventListener('change', () => resolve([...(input.files ?? [])]));
    input.addEventListener('cancel', () => resolve([]));
    input.click();
  });
}

/** The files in a drop or a paste, pictures or not (`addPhotoFiles` counts those it cannot use). */
export function filesIn(data: DataTransfer | null): File[] {
  if (!data) return [];
  const files = [...data.files];
  if (!files.length) for (const item of data.items ?? []) if (item.kind === 'file') {
    const f = item.getAsFile();
    if (f) files.push(f);
  }
  return files;
}

/** A photo with its marks drawn on, as a JPEG (its longest side at most `maxSide`), for reports. */
export async function flattenPhoto(photo: MarkupPhoto, maxSide = 1200): Promise<Uint8Array> {
  const img = new Image();
  img.src = photo.data;
  await img.decode();
  const { width, height } = fitPhotoSize(img.naturalWidth, img.naturalHeight, maxSide);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const g = canvas.getContext('2d')!;
  g.fillStyle = '#ffffff';
  g.fillRect(0, 0, width, height);
  g.drawImage(img, 0, 0, width, height);
  if (photo.marks?.length) drawPhotoMarks(g, photo.marks, width, height);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.85));
  if (!blob) throw new Error('The photo could not be encoded.');
  return new Uint8Array(await blob.arrayBuffer());
}

/** Every photo of these markups, flattened, by markup id; a photo that will not decode is left out. */
export async function flattenPhotosOf(markups: readonly Markup[], maxSide?: number): Promise<Map<string, Uint8Array[]>> {
  const out = new Map<string, Uint8Array[]>();
  for (const m of markups) {
    if (!m.photos?.length) continue;
    const list: Uint8Array[] = [];
    for (const p of m.photos) list.push(...(await flattenPhoto(p, maxSide).then((b) => [b], () => [])));
    out.set(m.id, list);
  }
  return out;
}
