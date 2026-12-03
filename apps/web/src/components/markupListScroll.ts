/**
 * Scroll position for a single selected row in the Markups list.
 *
 * Rows sit between a sticky header (`headHeight`) and an optional sticky totals footer
 * (`footHeight`). Selecting a markup from the page places its row at the top of the visible body
 * (directly under the header) so it is never hidden behind the footer. Clicking a row inside the
 * list leaves the scroll alone unless the row is clipped by the header or footer.
 */
export function selectedRowScroll(
  scrollTop: number,
  clientHeight: number,
  headHeight: number,
  footHeight: number,
  top: number,
  bottom: number,
  fromList: boolean,
): number {
  if (!fromList) return Math.max(0, top);
  const room = Math.max(0, clientHeight - headHeight - footHeight);
  if (top < scrollTop) return Math.max(0, top);
  if (bottom > scrollTop + room) return Math.max(0, Math.min(top, bottom - room));
  return scrollTop;
}
