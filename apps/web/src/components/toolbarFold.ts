/**
 * The one-row toolbar never wraps: items that do not fit fold, in order, into its More menu. Given
 * where each item ends (its inline-end edge, measured from the row's start) and the row's width,
 * returns how many items stay on the row. When anything folds, the More button needs `moreWidth`
 * of the row, so fewer items stay.
 */
export function itemsThatFit(ends: readonly number[], rowWidth: number, moreWidth: number): number {
  if (!ends.length || ends[ends.length - 1]! <= rowWidth) return ends.length;
  const room = rowWidth - moreWidth;
  let kept = 0;
  while (kept < ends.length && ends[kept]! <= room) kept++;
  return kept;
}
