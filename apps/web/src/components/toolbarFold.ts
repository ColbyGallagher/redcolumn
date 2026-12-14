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

/**
 * The row's width with nothing folded, and the room the More button takes, measured the same way
 * whether the button is on the bar or not, so what folds does not flip back and forth as the button
 * comes and goes. `rowWidth` is the row as laid out now; `button` is the More button's width while it
 * is on the bar (0 when CSS hides it: a phone scrolls the bar instead of folding it), or null while it
 * is not, when `estimate` stands in for it. `gap` is the bar's gap between the row and the button.
 */
export function foldWidths(rowWidth: number, button: number | null, gap: number, estimate: number): { rowWidth: number; moreWidth: number } {
  if (button === null) return { rowWidth, moreWidth: estimate + gap };
  // A hidden button takes no room, and the row did not get narrower for it.
  if (button === 0) return { rowWidth, moreWidth: 0 };
  return { rowWidth: rowWidth + button + gap, moreWidth: button + gap };
}
