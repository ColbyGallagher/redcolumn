import { sanitizePhotos, type Markup } from '@nb/markup';

/**
 * Markups read back from JSON that came from outside (a tool pack, the recovery data in a
 * flattened PDF): their photos are checked as @nb/markup checks them on a PDF read, so a
 * hand-edited file cannot put anything but a small JPEG or PNG there.
 */

/** The markup with its photos checked; the field is gone when none is usable. */
export function withCheckedPhotos(m: Markup): Markup {
  if (!('photos' in m)) return m;
  const { photos, ...rest } = m;
  const checked = sanitizePhotos(photos);
  return checked ? { ...rest, photos: checked } : rest;
}

/** A JSON list of markups (the recovery data of a flattened PDF), each with its photos checked. */
export function markupsFromJson(json: string): Markup[] {
  const list: unknown = JSON.parse(json);
  if (!Array.isArray(list)) throw new Error('The recovery data is not a list of markups.');
  return (list as Markup[]).map(withCheckedPhotos);
}
