import { MAX_PEN_POINTS, MAX_PHOTO_DATA, MAX_PHOTO_MARKS, MAX_PHOTO_TEXT, MAX_PHOTOS, MAX_TOTAL_PHOTO_DATA, type MarkupPhoto, type PhotoMark } from '@nb/markup';

/**
 * The limits a saved file is read back with (see `@nb/markup` photos), applied while adding, so
 * that nothing added is silently dropped when the document is opened again.
 */

/** The photos of `add` that still fit on a markup holding `existing`, and how many do not. */
export function fitPhotos(existing: readonly MarkupPhoto[], add: readonly MarkupPhoto[]): { keep: MarkupPhoto[]; rejected: number } {
  const have = new Set(existing.map((p) => p.id));
  let total = existing.reduce((sum, p) => sum + p.data.length, 0);
  const keep: MarkupPhoto[] = [];
  let rejected = 0;
  for (const p of add) {
    if (have.has(p.id)) continue;
    if (existing.length + keep.length >= MAX_PHOTOS || p.data.length > MAX_PHOTO_DATA || total + p.data.length > MAX_TOTAL_PHOTO_DATA) {
      rejected++;
      continue;
    }
    have.add(p.id);
    total += p.data.length;
    keep.push(p);
  }
  return { keep, rejected };
}

/** The marks with one more, cut to what is kept; null when the photo has all the marks it can. */
export function addMark(marks: readonly PhotoMark[], mark: PhotoMark): PhotoMark[] | null {
  if (marks.length >= MAX_PHOTO_MARKS) return null;
  if (mark.kind === 'text') return [...marks, { ...mark, text: mark.text.slice(0, MAX_PHOTO_TEXT) }];
  if (mark.kind === 'pen') return [...marks, { ...mark, points: mark.points.slice(0, MAX_PEN_POINTS) }];
  return [...marks, mark];
}
