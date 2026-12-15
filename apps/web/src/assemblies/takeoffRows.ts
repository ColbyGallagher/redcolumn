import { isAiDraft, type Assembly, type Markup } from '@nb/markup';
import { formatNumber, type CellContext } from '../columns/listColumns';
import { markupQuantities, orderedQuantity } from './quantities';

/** One item of a measurement's assembly, as the Markups list's takeoff view shows it under the measurement. */
export interface TakeoffRow {
  /** The assembly item's id: unique among a measurement's rows. */
  id: string;
  name: string;
  /** The quantity to order for this measurement, with its unit ("12 ea"); empty when it could not be worked out. */
  quantity: string;
  /** Why the quantity could not be worked out. */
  error?: string;
  /** The quantity was set by hand (when approving a takeoff). */
  set: boolean;
}

/**
 * The breakdown of a measurement into its assembly's items (empty when it has no assembly). Quantities
 * are those of this one measurement, with waste and rounding as ordered; AI drafts wait for a person
 * before they count, so they have no breakdown.
 */
export function takeoffRows(m: Markup, assemblies: readonly Assembly[], ctx: CellContext): TakeoffRow[] {
  if (isAiDraft(m)) return [];
  const q = markupQuantities(m, assemblies, ctx);
  if (!q) return [];
  return q.items.map((r) => {
    const name = r.item.name.trim() || r.item.itemId || '';
    if (r.base === null || r.quantity === null) return { id: r.item.id, name, quantity: '', error: r.error ?? '', set: false };
    const n = orderedQuantity(r);
    const unit = r.item.unit.trim();
    return { id: r.item.id, name, quantity: `${formatNumber(n, n % 1 ? 2 : 0)}${unit ? ` ${unit}` : ''}`, set: !!r.set };
  });
}
