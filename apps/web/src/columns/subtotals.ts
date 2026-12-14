/**
 * Subtotals for a group of rows (the Markups list's group headings, its Total row, the Markup
 * Summary's totals): quantities add up; a number or calculation column shows what its Total
 * setting says (sum, average or nothing), and quantities in different units are kept apart.
 */

import { msg } from '@nb/i18n';
import type { ColumnTotal } from '@nb/markup';

/**
 * The old rule for columns saved before the Total setting existed: a name that reads as a rate or
 * factor (Unit Cost, Waste %) was not summed. Only such a column's starting setting, which the
 * column editor shows (saying it came from the name) and lets the user change.
 */
export function isRateColumn(name: string): boolean {
  if (/\b(total|extended|amount|sum)\b/i.test(name)) return false;
  return /\b(unit|rate|per|each|ea|factor|ratio|percent|pct|waste|price|markup)\b|%|\/\s*\w+$/i.test(name.trim());
}

/** A custom column, as far as its total is concerned. */
export interface TotalledColumn {
  type: string;
  name?: string;
  total?: ColumnTotal;
}

/**
 * How a custom column is totalled, and whether that came from its name. Number and calculation
 * columns follow their Total setting; one without a setting yet (saved before it existed, or read
 * from a Bluebeam file) starts from the old name rule, and `fromName` says so.
 */
export function columnTotal(c: TotalledColumn): { total: ColumnTotal; fromName: boolean } {
  if (c.type !== 'number' && c.type !== 'formula') return { total: 'none', fromName: false };
  if (c.total) return { total: c.total, fromName: false };
  return { total: isRateColumn(c.name ?? '') ? 'none' : 'sum', fromName: true };
}

/** The Total setting a new column of `type` starts with: numbers and calculations sum. */
export const defaultTotal = (type: string): ColumnTotal | undefined => (type === 'number' || type === 'formula' ? 'sum' : undefined);

/** Some numbers combined as `total` says; null when there is nothing to show. */
export function combine(nums: readonly (number | null | undefined)[], total: ColumnTotal): number | null {
  const ns = nums.filter((n): n is number => n != null && Number.isFinite(n));
  if (total === 'none' || !ns.length) return null;
  const sum = ns.reduce((a, b) => a + b, 0);
  return total === 'average' ? sum / ns.length : sum;
}

/** An average as shown in a total row, so it is not read as a sum. */
export const averageText = (value: string) => msg('Avg {value}', { value });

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
  custom?: { type: string; decimals?: number; name?: string; total?: ColumnTotal } | null;
}

type ShownCell = { text: string; num: number | null | undefined };

/** How a list column is totalled: quantities sum, custom columns by their Total setting, others not at all. */
export function listColumnTotal(c: SubtotalColumn): ColumnTotal {
  if (QUANTITY_KEYS.has(c.key)) return 'sum';
  return c.custom ? columnTotal({ ...c.custom, name: c.custom.name ?? c.label }).total : 'none';
}

/** Whether a list column shows a subtotal at all. */
export const isAdditive = (c: SubtotalColumn): boolean => listColumnTotal(c) !== 'none';

/** Subtotals of some rows (a group under a heading, or the whole list) for each additive column; blank ones are left out. */
export function subtotalsOf(rows: readonly { cells: Readonly<Record<string, ShownCell | undefined>> }[], columns: readonly SubtotalColumn[], format: (n: number, decimals?: number) => string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const c of columns) {
    if (!isAdditive(c)) continue;
    const cells = rows.map((r) => r.cells[c.key]).filter((x): x is ShownCell => !!x);
    // Custom columns use their own decimals (and have no unit); quantities as many decimals as their values show.
    // Feet and inches (10'-6") total in decimal feet, to two places.
    const decimals = c.custom ? c.custom.decimals : Math.max(0, ...cells.map((x) => (unitOf(x.text) === 'ft' && x.text.includes("'") ? 2 : (/\d[.,](\d+)\D*$/.exec(x.text)?.[1]!.length ?? 0))));
    const average = listColumnTotal(c) === 'average' ? combine(cells.map((x) => x.num), 'average') : null;
    const text = average !== null ? averageText(format(average, decimals)) : subtotalText(c.custom ? cells.map((x) => ({ text: '', num: x.num })) : cells, (n) => format(n, decimals));
    if (text) out[c.key] = text;
  }
  return out;
}
