import { effectiveKind, areaLabelOf, DEFAULT_SCALE, volumeLabelOf } from '@nb/measure';
import { isMeasureKind, measureProps, spaceName, spacesContaining, type Assembly, type Markup } from '@nb/markup';
import type { QuantityRecord } from '@nb/markup/quantityLink';
import { markupQuantities } from '../assemblies/quantities';
import { cellsFor, customKey, statusName, type CellContext } from '../columns/listColumns';

/**
 * The document's markups as Quantity Link sees them: the values the Markups list shows (in each
 * page's display units), and the fields its filters match on. Spaces themselves are not quantities.
 */
export function quantityRecords(markups: readonly Markup[], ctx: CellContext, assemblies: readonly Assembly[] = []): QuantityRecord[] {
  const spaces = ctx.spaces ?? markups.filter((m) => m.type === 'space');
  return markups
    .filter((m) => m.type !== 'space')
    .map((m) => {
      const cells = cellsFor(m, ctx);
      const scale = ctx.scaleOf(m) ?? DEFAULT_SCALE;
      const values: Record<string, number> = {};
      const num = (key: string) => cells[key]?.num ?? null;
      for (const key of ['length', 'area', 'volume', 'wallArea'] as const) {
        const v = num(key);
        if (v !== null) values[key] = v;
      }
      if (isMeasureKind(m.type)) {
        const kind = effectiveKind(m.type, measureProps(m));
        const length = num('length');
        if ((kind === 'area' || kind === 'perimeter' || kind === 'volume') && length !== null) values.perimeter = length;
        const measured = num('measurement');
        if (kind === 'count' && measured !== null) values.count = measured;
      }
      const priced = markupQuantities(m, assemblies, ctx, cells)?.items.filter((i) => i.cost !== null) ?? [];
      if (priced.length) values.cost = priced.reduce((n, i) => n + i.cost!, 0);
      for (const c of ctx.columns) {
        if (c.type !== 'number' && c.type !== 'formula') continue;
        const v = num(customKey(c.id));
        if (v !== null && Number.isFinite(v)) values[customKey(c.id)] = v;
      }
      return {
        subject: cells.subject?.text ?? '',
        label: cells.label?.text ?? '',
        layer: m.layer ?? '',
        color: m.style.stroke ?? '',
        author: m.author ?? '',
        status: statusName(m.status, ctx.statuses),
        spaces: spacesContaining(m, spaces).map(spaceName),
        page: m.pageIndex + 1,
        values,
        // The labels the Markups list shows (sf, cy), so both name a unit the same way.
        units: { length: scale.unit, area: areaLabelOf(scale), volume: volumeLabelOf(scale) },
      };
    });
}

/** The distinct values of a field across the records, sorted, for the filter lists. */
export function choices(records: readonly QuantityRecord[], pick: (r: QuantityRecord) => string | readonly string[]): string[] {
  const seen = new Map<string, string>();
  for (const r of records) {
    const v = pick(r);
    for (const x of typeof v === 'string' ? [v] : v) if (x.trim() && !seen.has(x.trim().toLowerCase())) seen.set(x.trim().toLowerCase(), x.trim());
  }
  return [...seen.values()].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

/**
 * The Total choices' names: the built-in totals, then the number columns, a column named like a
 * built-in (a custom "Cost") told apart by `suffix` so the list never shows the same name twice.
 */
export function totalChoiceNames(builtIn: Readonly<Record<string, string>>, columns: readonly { key: string; label: string }[], suffix: (name: string) => string): Record<string, string> {
  const out: Record<string, string> = { ...builtIn };
  const taken = new Set(Object.values(builtIn).map((n) => n.trim().toLowerCase()));
  for (const c of columns) out[c.key] = taken.has(c.label.trim().toLowerCase()) ? suffix(c.label) : c.label;
  return out;
}
