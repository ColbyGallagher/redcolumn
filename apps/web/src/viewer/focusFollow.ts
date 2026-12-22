/**
 * With several pages on screen the focused page follows the middle of the screen, so scrolling moves
 * it on. When the whole document is on screen there is nothing to scroll: the middle is wherever the
 * layout centres the pages, so the focus stays on the page it was put on (by Go to Page, or by
 * switching to side-by-side while on page 1) instead of jumping to whichever page lands there.
 */
export function focusFollowsCentre(bounds: { w: number; h: number }, zoom: number, viewport: { width: number; height: number }): boolean {
  return bounds.w * zoom > viewport.width || bounds.h * zoom > viewport.height;
}
