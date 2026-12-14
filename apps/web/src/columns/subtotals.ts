/**
 * Subtotals for a group of rows (the Markups list's group headings, its Total row, the Markup
 * Summary's totals): quantities and costs add up; rates (a unit cost, a waste factor) do not, and
 * neither do quantities in different units (square feet and feet are kept apart).
 */

/** A column whose numbers are rates or factors, not amounts: summing them means nothing. */
export function isRateColumn(name: string): boolean {
  if (/\b(total|extended|amount|sum)\b/i.test(name)) return false;
  return /\b(unit|rate|per|each|ea|factor|ratio|percent|pct|waste|price|markup)\b|%|\/\s*\w+$/i.test(name.trim());
}

/** The unit at the end of a shown quantity ("200 sf" → "sf"), or '' for a plain number. */
export function unitOf(text: string): string {
  return /^.*\d\s*([^\d\s.,]\S*(?:\s\S+)?)$/.exec(text.trim())?.[1]?.trim() ?? '';
}

/** Sums `cells` by unit: one entry per unit, in the order they first appear. */
export function sumByUnit(cells: readonly { text: string; num: number | null | undefined }[]): { unit: string; sum: number }[] {
  const out = new Map<string, number>();
  for (const c of cells) {
    if (c.num == null || !Number.isFinite(c.num)) continue;
    const unit = unitOf(c.text);
    out.set(unit, (out.get(unit) ?? 0) + c.num);
  }
  return [...out].map(([unit, sum]) => ({ unit, sum }));
}

/** A subtotal as shown: "1,500 sf", or one per unit ("1,500 sf · 25 ft") when the units differ. */
export function subtotalText(cells: readonly { text: string; num: number | null | undefined }[], format: (n: number) => string): string {
  return sumByUnit(cells)
    .map(({ unit, sum }) => (unit ? `${format(sum)} ${unit}` : format(sum)))
    .join(' · ');
}
