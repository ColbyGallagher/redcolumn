/**
 * The pages a page command (Rotate, Delete) acts on: the thumbnails selected in the Pages panel,
 * in page order, or just the current page when none are selected.
 */
export function commandPages(thumbnailSelection: readonly number[], currentPage: number): number[] {
  return thumbnailSelection.length ? [...thumbnailSelection].sort((a, b) => a - b) : [currentPage];
}
