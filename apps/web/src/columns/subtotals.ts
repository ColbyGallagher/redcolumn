/**
 * Subtotals for a group of rows (the Markups list's group headings, its Total row, the Markup
 * Summary's totals): quantities add up; a number or calculation column shows what its Total
 * setting says (sum, average or nothing), and quantities in different units are kept apart.
 */

import { msg, numberLocale, numberSeparators } from '@nb/i18n';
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

/** The Total setting a column has once its type is `type`: kept (or the default) for numbers and calculations, none for other types, which are not totalled. */
export const totalForType = (type: string, current: ColumnTotal | undefined): ColumnTotal | undefined => (defaultTotal(type) ? (current ?? defaultTotal(type)) : undefined);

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
  if (isFeetInches(t)) return 'ft';
  return /^.*\d\s*([^\d\s.,]\S*(?:\s\S+)?)$/.exec(t)?.[1]?.trim() ?? '';
}

/**
 * Whether shown text is feet and/or inches as one quantity: `10'-6"`, `5'-6 3/4"`, `5' 6"`,
 * `2'-0 1/2"`, `-3'`, or inches alone (`6 1/2"`). Their number is in feet.
 */
export function isFeetInches(text: string): boolean {
  const t = text.trim();
  return /^-?\d[\d,.]*'(?:\s*-?\s*[\d\s/.]*")?$/.test(t) || /^-?\d[\d\s/.]*"$/.test(t);
}

/**
 * A shown quantity as its value and unit ("200 sf" → "200", "sf"). Feet and inches stay whole, with
 * the unit "ft" (`2'-0 1/2"` is not "2'-0" and `1/2"`); a plain number has no unit.
 */
export function splitQuantity(text: string): { value: string; unit: string } {
  if (isFeetInches(text)) return { value: text, unit: 'ft' };
  const split = /^(.*\d)\s+(\S.*)$/.exec(text.trim());
  return split ? { value: split[1]!.trim(), unit: split[2]!.trim() } : { value: text, unit: '' };
}

/**
 * How many decimals a shown number has (`12.50` → 2), read in `locale` so that digit groups are not
 * counted: `1,500` is 0 in English and 3 in German, `1.500` the other way round, and `1 500`
 * (also with no-break or narrow spaces) is 0 everywhere. Where a lone `,` or `.` followed by three
 * digits could be either, it is a digit group only if it is the locale's group mark.
 * Feet and inches (10'-6") total in decimal feet, to two places.
 */
export function decimalsOf(text: string, locale = numberLocale()): number {
  if (isFeetInches(text)) return 2;
  // A number: digits joined by . or , (any amount), or by spaces in groups of three (not "5 1/2").
  // Group marks: spaces (plain, no-break, narrow no-break) and the Swiss apostrophes.
  const token = /\d+(?:[.,]\d+|[ \u00a0\u202f'\u2019]\d{3}(?![\d/]))*/.exec(text)?.[0];
  if (!token) return 0;
  const t = token.replace(/[ \u00a0\u202f'\u2019]/g, '');
  const marks = t.match(/[.,]/g) ?? [];
  if (!marks.length) return 0;
  const last = Math.max(t.lastIndexOf('.'), t.lastIndexOf(','));
  const mark = t[last]!;
  const after = t.length - last - 1;
  // 1.234,5 or 1,234.5: the last mark is the decimal one, the other kind is grouping.
  if (marks.some((m) => m !== mark)) return after;
  // 1.234.567: a repeated mark is grouping.
  if (marks.length > 1) return 0;
  // A lone mark with three digits after a 1–3 digit number not starting with 0 is a digit group if it is the locale's group mark.
  if (after === 3 && /^[1-9]\d{0,2}$/.test(t.slice(0, last)) && mark === numberSeparators(locale).group) return 0;
  return after;
}

/** The most decimals any of the shown numbers has. A loop, not `Math.max(...)`, which throws on very many values. */
export function maxDecimals(texts: Iterable<string>, locale = numberLocale()): number {
  let max = 0;
  for (const t of texts) max = Math.max(max, decimalsOf(t, locale));
  return max;
}

/**
 * The locale a shown cell's text was written in. Measurements are always written in the number
 * locale; a number or calculation column is too, unless FormatNumbers is off (plain `String()`
 * numbers, always a point). One rule for the Markups list and the Markup Summary, so they read
 * the same text the same way.
 */
export const cellTextLocale = (measure: boolean, formatNumbers: boolean): string => (measure || formatNumbers ? numberLocale() : 'en-US');

/** The most decimals shown by cells that have a finite value (an unparsed cell such as `v1.2345` is not read). */
export function cellDecimals(cells: readonly { text: string; num: number | null | undefined }[], locale = numberLocale()): number {
  let max = 0;
  for (const c of cells) if (c.num != null && Number.isFinite(c.num)) max = Math.max(max, decimalsOf(c.text, locale));
  return max;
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
    .filter(({ sum }) => Number.isFinite(sum))
    .map(({ unit, sum }) => (unit ? `${format(sum)} ${unit}` : format(sum)))
    .join(' · ');
}

/** List columns holding quantities that add up within one unit. */
const QUANTITY_KEYS = new Set(['measurement', 'length', 'area', 'volume', 'wallArea', 'count', 'planLength', 'planArea']);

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
    const decimals = c.custom ? c.custom.decimals : cellDecimals(cells, cellTextLocale(true, true));
    const average = listColumnTotal(c) === 'average' ? combine(cells.map((x) => x.num), 'average') : null;
    const text = average !== null ? averageText(format(average, decimals)) : subtotalText(c.custom ? cells.map((x) => ({ text: '', num: x.num })) : cells, (n) => format(n, decimals));
    if (text) out[c.key] = text;
  }
  return out;
}
