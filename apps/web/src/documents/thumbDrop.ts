/** A thumbnail's box on screen (a DOMRect will do). */
export interface ThumbBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** Whether thumbnails sit side by side: the neighbour starts on the same row. */
export function sideBySide(box: ThumbBox, neighbour: ThumbBox | null | undefined): boolean {
  return !!neighbour && Math.abs(neighbour.top - box.top) < 1;
}

/**
 * Where something dropped on thumbnail `page` goes, as a page index of the document before the
 * drop: the first half of the thumbnail drops before it (`page`), the second half after it
 * (`page + 1`). In one column the halves are top and bottom; side by side they are left and right,
 * the right half being "after" unless the panel reads right to left.
 */
export function thumbDropIndex(page: number, box: ThumbBox, x: number, y: number, layout: { sideBySide: boolean; rtl?: boolean }): number {
  const after = layout.sideBySide ? (x > box.left + box.width / 2) !== !!layout.rtl : y > box.top + box.height / 2;
  return after ? page + 1 : page;
}

/**
 * How far to scroll a list, per animation frame, while something is dragged at height `y` over it
 * (`top` and `bottom` are its visible edges): within `band` of an edge it scrolls towards that
 * edge, faster the closer the pointer, up to `max` at the edge or past it. Zero elsewhere.
 */
export function edgeScrollStep(y: number, top: number, bottom: number, band = 48, max = 18): number {
  const depth = (into: number) => Math.min(1, Math.max(0, (band - into) / band));
  // A list shorter than two bands: the nearer edge wins.
  if (y - top < bottom - y) return -Math.round(max * depth(y - top)) || 0; // never -0
  return Math.round(max * depth(bottom - y));
}
