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

/**
 * The unit at the end of a shown quantity ("200 sf" → "sf"), or '' for a plain number. Feet and
 * inches (10'-6") are feet: their number is in feet.
 */
export function unitOf(text: string): string {
  const t = text.trim();
  if (/^-?\d[\d,.]*'(?:\s*-?\s*[\d\s/.]*")?$/.test(t)) return 'ft';
  return /^.*\d\s*([^\d\s.,]\S*(?:\s\S+)?)$/.exec(t)?.[1]?.trim() ?? '';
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

/** List columns holding quantities that add up within one unit. */
const QUANTITY_KEYS = new Set(['measurement', 'length', 'area', 'volume', 'wallArea', 'planLength', 'planArea']);

interface SubtotalColumn {
  key: string;
  label: string;
  custom?: { type: string; decimals?: number } | null;
}

type ShownCell = { text: string; num: number | null | undefined };

/** Whether a list column's subtotal means something: quantities, and number or calculation columns that are not rates. */
export function isAdditive(c: SubtotalColumn): boolean {
  if (QUANTITY_KEYS.has(c.key)) return true;
  return !!c.custom && (c.custom.type === 'number' || c.custom.type === 'formula') && !isRateColumn(c.label);
}

/** Subtotals of some rows (a group under a heading, or the whole list) for each additive column; blank ones are left out. */
export function subtotalsOf(rows: readonly { cells: Readonly<Record<string, ShownCell | undefined>> }[], columns: readonly SubtotalColumn[], format: (n: number, decimals?: number) => string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const c of columns) {
    if (!isAdditive(c)) continue;
    const cells = rows.map((r) => r.cells[c.key]).filter((x): x is ShownCell => !!x);
    // Custom columns use their own decimals (and have no unit); quantities as many decimals as their values show.
    // Feet and inches (10'-6") total in decimal feet, to two places.
    const decimals = c.custom ? c.custom.decimals : Math.max(0, ...cells.map((x) => (unitOf(x.text) === 'ft' && x.text.includes("'") ? 2 : (/\d[.,](\d+)\D*$/.exec(x.text)?.[1]!.length ?? 0))));
    const text = subtotalText(c.custom ? cells.map((x) => ({ text: '', num: x.num })) : cells, (n) => format(n, decimals));
    if (text) out[c.key] = text;
  }
  return out;
}
