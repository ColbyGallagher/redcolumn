import { msg } from '@nb/i18n';
import { isMeasureKind, reviewedOnly, type Assembly, type AssemblyItem, type CustomColumn, type Markup } from '@nb/markup';
import { evalFormula, formulaRefs, FormulaError, type Value } from '../columns/formula';
import { BUILT_IN_COLUMNS, cellsFor, customKey, formatNumber, type Cell, type CellContext } from '../columns/listColumns';

/**
 * Takeoff quantities from assemblies. Each item's formula is worked out per measurement from what
 * the Markups list shows for it (in the page's display units: feet and square feet on a feet scale,
 * metres on a metric one) and the assembly's variables; waste is added, then the quantity is
 * rounded up when the item says so. Totals round up once, on the total, as material is ordered,
 * unless the item rounds each measurement up (`roundEach`: offcuts that cannot be joined).
 */

/** Names a formula can use besides the list's columns and the assembly's variables. */
export const MEASURED_NAMES: { name: string; hint: string }[] = [
  { name: 'Quantity', get hint() { return msg('The measurement itself: its length, area, volume or count'); } },
  { name: 'Length', get hint() { return msg('Length of a line or run; the perimeter of an area'); } },
  { name: 'Perimeter', get hint() { return msg('Same as Length'); } },
  { name: 'Area', get hint() { return msg('Area of an area or volume, cutouts taken off'); } },
  { name: 'Volume', get hint() { return msg('Volume (an area with a depth)'); } },
  { name: 'Wall Area', get hint() { return msg('Length × depth (a run with a height)'); } },
  { name: 'Depth', get hint() { return msg('The measurement’s depth or height'); } },
  { name: 'Count', get hint() { return msg('Items in a count (or a typed count); 1 for any other measurement'); } },
  { name: 'Plan Length', get hint() { return msg('Length on plan, before the slope'); } },
  { name: 'Plan Area', get hint() { return msg('Area on plan, before the slope'); } },
  { name: 'Slope Factor', get hint() { return msg('True over plan: 1 when flat'); } },
  { name: 'Pitch', get hint() { return msg('The slope as rise per 12 of run'); } },
  { name: 'Slope Angle', get hint() { return msg('The slope in degrees'); } },
  { name: 'Slope %', get hint() { return msg('The slope as a percent grade'); } },
];

/**
 * Every name a formula may refer to: measured values, list columns, then the assembly's variables
 * (the measurement's own `assemblyInputs` in place of their defaults; a Yes/No switch is 1 or 0).
 */
function lookupFor(m: Markup, cells: Readonly<Record<string, Cell>>, columns: readonly CustomColumn[], assembly: Assembly) {
  const byName = new Map<string, string>();
  for (const b of BUILT_IN_COLUMNS) byName.set(b.label.toLowerCase(), b.key);
  for (const c of columns) byName.set(c.name.trim().toLowerCase(), customKey(c.id));
  const inputs = new Map(Object.entries(m.assemblyInputs ?? {}).flatMap(([k, v]) => (typeof v === 'number' && Number.isFinite(v) ? [[k.trim().toLowerCase(), v] as const] : [])));
  const special: Record<string, number | null> = {
    quantity: cells.measurement?.num ?? null,
    count: m.type === 'count' ? m.points.length : m.manual?.kind === 'count' ? m.manual.value : 1,
    perimeter: cells.length?.num ?? null,
  };
  return (name: string): Value | undefined => {
    const key = name.trim().toLowerCase();
    if (key in special) return special[key] ?? 0;
    // The assembly's own variables (and per-measurement inputs) win over a built-in column of the
    // same name (e.g. a footing's Width or wall's Height variable).
    const v = assembly.variables.find((x) => x.name.trim().toLowerCase() === key);
    if (v) {
      const own = inputs.get(key);
      const value = own ?? v.value;
      return v.type === 'boolean' ? (value ? 1 : 0) : value;
    }
    const col = byName.get(key);
    if (col) {
      const c = cells[col];
      if (c?.error) throw new FormulaError(`[${name}]: ${c.error}`);
      return c?.num ?? c?.text ?? 0;
    }
    return undefined;
  };
}

export interface ItemQuantity {
  item: AssemblyItem;
  /** The formula's result, before waste. */
  base: number | null;
  /** With waste added, before rounding. */
  quantity: number | null;
  /** With waste added and rounded up when the item rounds. */
  rounded: number | null;
  cost: number | null;
  error?: string;
  /** The quantity was set by hand (when approving a takeoff), not worked out: it does not follow the measurement. */
  set?: boolean;
}

/** The multiple an item rounds up to: its `roundTo`, else 1. */
export function roundStep(item: Pick<AssemblyItem, 'roundTo'>): number {
  return item.roundTo !== undefined && Number.isFinite(item.roundTo) && item.roundTo > 0 ? item.roundTo : 1;
}

/** `quantity` rounded up to the next multiple of `step`. */
export function ceilTo(quantity: number, step: number): number {
  // A hair of tolerance, so 3.0000000001 sheets from floating point is still 3.
  const out = Math.ceil(quantity / step - 1e-9) * step;
  // Multiples of a decimal step (0.1 * 3) pick up float noise; trim it.
  return Number(out.toPrecision(12));
}

/** `base` with the item's waste added, and rounded up when it rounds. */
export function withWaste(item: AssemblyItem, base: number): { quantity: number; rounded: number } {
  const quantity = base * (1 + (item.waste ?? 0) / 100);
  return { quantity, rounded: item.roundUp ? ceilTo(quantity, roundStep(item)) : quantity };
}

/**
 * A running total of quantities as ordered: those that round each measurement up (`roundEach`) are
 * added already rounded; the rest are pooled and rounded up once, to the largest step among them.
 */
export interface RoundedSum {
  /** The step the pooled quantities round up to; 0 when none rounds. */
  step: number;
  /** Quantities rounded up together, on their total. */
  pool: number;
  /** Quantities already rounded up, one measurement at a time. */
  each: number;
}

export const emptyRoundedSum = (): RoundedSum => ({ step: 0, pool: 0, each: 0 });

/** Whether an item rounds each measurement up rather than the total. */
const roundsEach = (item: Pick<AssemblyItem, 'roundUp' | 'roundEach'>) => !!item.roundUp && !!item.roundEach;

/** What one measurement adds to an order before the total is rounded: rounded already when the item rounds each. */
export function orderedQuantity(r: Pick<ItemQuantity, 'item' | 'quantity' | 'rounded'>): number {
  return (roundsEach(r.item) ? r.rounded : r.quantity) ?? 0;
}

/** Adds one measurement's item quantity (worked out, with waste) into `sum`. */
export function addRounded(sum: RoundedSum, r: Pick<ItemQuantity, 'item' | 'quantity' | 'rounded'>): void {
  if (r.quantity === null || r.rounded === null) return;
  if (roundsEach(r.item)) sum.each += r.rounded;
  else {
    sum.pool += r.quantity;
    if (r.item.roundUp) sum.step = Math.max(sum.step, roundStep(r.item));
  }
}

/** What `sum` comes to as ordered. */
export function roundedTotal(sum: RoundedSum): number {
  return Number((sum.each + (sum.step > 0 ? ceilTo(sum.pool, sum.step) : sum.pool)).toPrecision(12));
}

/** The quantities one measurement stands for under `assembly`. */
export function itemQuantities(m: Markup, assembly: Assembly, cells: Readonly<Record<string, Cell>>, columns: readonly CustomColumn[]): ItemQuantity[] {
  const lookup = lookupFor(m, cells, columns, assembly);
  return assembly.items.map((item) => {
    // A quantity set by hand (when approving a takeoff) stands in for the formula; waste still applies.
    const set = m.assemblyOverrides?.[item.id];
    const byHand = typeof set === 'number' && Number.isFinite(set) ? { value: set } : null;
    const res = byHand ?? (item.formula.trim() ? evalFormula(item.formula, lookup) : { error: 'No formula' });
    if ('error' in res) return { item, base: null, quantity: null, rounded: null, cost: null, error: res.error };
    const base = typeof res.value === 'number' ? res.value : Number(res.value);
    if (!Number.isFinite(base)) return { item, base: null, quantity: null, rounded: null, cost: null, error: msg('Not a number') };
    const { quantity, rounded } = withWaste(item, base);
    return { item, base, quantity, rounded, cost: item.unitCost !== undefined ? rounded * item.unitCost : null, ...(byHand ? { set: true } : {}) };
  });
}

/** A measurement's assembly and quantities; null when it has none (or it was deleted). */
export function markupQuantities(m: Markup, assemblies: readonly Assembly[], ctx: CellContext, cells?: Readonly<Record<string, Cell>>): { assembly: Assembly; items: ItemQuantity[] } | null {
  if (!m.assemblyId || !isMeasureKind(m.type)) return null;
  const assembly = assemblies.find((a) => a.id === m.assemblyId);
  if (!assembly) return null;
  return { assembly, items: itemQuantities(m, assembly, cells ?? cellsFor(m, ctx), ctx.columns) };
}

export type RollupBy = 'item' | 'assembly' | 'page';

export interface RollupRow {
  key: string;
  /** The assembly's name or the page's label; empty when rolling up by item. */
  group: string;
  item: string;
  unit: string;
  /** Measurements that contributed. */
  measurements: number;
  /** Before waste. */
  base: number;
  /** With waste. */
  quantity: number;
  /** With waste, rounded up once on the total when the item rounds (each measurement first with `roundEach`). */
  total: number;
  /** The unit cost, when every contribution has the same one. */
  unitCost: number | null;
  cost: number | null;
  /** Measurements whose formula failed (left out of the totals). */
  errors: number;
  /** Measurements whose quantity was set by hand rather than worked out (see ItemQuantity.set). */
  setByHand: number;
}

/**
 * Totals of every measurement's assembly quantities. By item, the same item (name and unit) is
 * added up across assemblies, for ordering; by assembly or page, per assembly item.
 */
export function rollup(markups: readonly Markup[], assemblies: readonly Assembly[], ctx: CellContext, by: RollupBy, pageLabel: (pageIndex: number) => string = (i) => `Page ${i + 1}`): RollupRow[] {
  const rows = new Map<string, RollupRow & RoundedSum & { costs: Set<number>; costSum: number }>();
  // AI drafts wait for a person before they count.
  for (const m of reviewedOnly(markups)) {
    const q = markupQuantities(m, assemblies, ctx);
    if (!q) continue;
    for (const r of q.items) {
      const itemKey = `${r.item.name.trim().toLowerCase()}\u0000${r.item.unit.trim().toLowerCase()}`;
      const group = by === 'assembly' ? q.assembly.name : by === 'page' ? pageLabel(m.pageIndex) : '';
      const key = by === 'assembly' ? `${q.assembly.id}\u0000${r.item.id}` : by === 'page' ? `${m.pageIndex}\u0000${itemKey}` : itemKey;
      let row = rows.get(key);
      if (!row) {
        row = { key, group, item: r.item.name, unit: r.item.unit, measurements: 0, base: 0, quantity: 0, total: 0, unitCost: null, cost: null, errors: 0, setByHand: 0, ...emptyRoundedSum(), costs: new Set(), costSum: 0 };
        rows.set(key, row);
      }
      row.measurements++;
      if (r.base === null || r.quantity === null) {
        row.errors++;
        continue;
      }
      if (r.set) row.setByHand++;
      row.base += r.base;
      row.quantity += r.quantity;
      addRounded(row, r);
      if (r.item.unitCost !== undefined) {
        row.costs.add(r.item.unitCost);
        row.costSum += orderedQuantity(r) * r.item.unitCost;
      }
    }
  }
  const out = [...rows.values()].map(({ step, pool, each, costs, costSum, ...row }) => {
    const total = roundedTotal({ step, pool, each });
    const unitCost = costs.size === 1 ? [...costs][0]! : null;
    // One price: the ordered total at that price. Several: each contribution at its own.
    const cost = unitCost !== null ? total * unitCost : costs.size ? costSum : null;
    return { ...row, total, unitCost, cost };
  });
  // Pages in page order; groups otherwise in the order first seen.
  if (by === 'page') out.sort((a, b) => Number(a.key.split('\u0000')[0]) - Number(b.key.split('\u0000')[0]));
  return out;
}

const csvCell = (v: string) => (/[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

/** Rolled-up quantities as CSV (the caller adds a BOM for Excel). */
export function rollupToCsv(rows: readonly RollupRow[], by: RollupBy): string {
  const head = [...(by === 'item' ? [] : [by === 'assembly' ? 'Assembly' : 'Page']), 'Item', 'Unit', 'Measurements', 'Measured', 'With waste', 'Total', 'Unit cost', 'Cost', 'Set by hand'];
  const n = (v: number | null, d = 2) => (v === null ? '' : formatNumber(v, d));
  const lines = rows.map((r) => [...(by === 'item' ? [] : [r.group]), r.item, r.unit, String(r.measurements), n(r.base), n(r.quantity), n(r.total), n(r.unitCost), n(r.cost), String(r.setByHand)].map(csvCell).join(','));
  return [head.map(csvCell).join(','), ...lines].join('\r\n');
}

/** Problems with an assembly that would stop it working, keyed by `name`, `var:<index>` or `item:<id>`. */
export function assemblyProblems(a: Assembly, others: readonly Assembly[], columns: readonly CustomColumn[]): Map<string, string> {
  const out = new Map<string, string>();
  if (!a.name.trim()) out.set('name', 'Give the assembly a name');
  else if (others.some((o) => o.id !== a.id && o.name.trim().toLowerCase() === a.name.trim().toLowerCase())) out.set('name', 'Another assembly has this name');
  const measured = new Set([...MEASURED_NAMES.map((x) => x.name), ...BUILT_IN_COLUMNS.map((b) => b.label), ...columns.map((c) => c.name.trim())].map((x) => x.toLowerCase()));
  const seen = new Set<string>();
  a.variables.forEach((v, i) => {
    const key = v.name.trim().toLowerCase();
    if (!key) out.set(`var:${i}`, 'Name the variable');
    else if (/[[\]]/.test(key)) out.set(`var:${i}`, 'Names cannot contain [ or ]');
    else if (measured.has(key)) out.set(`var:${i}`, `[${v.name.trim()}] is already a measured value or column`);
    else if (seen.has(key)) out.set(`var:${i}`, 'Two variables have this name');
    else if (!Number.isFinite(v.value)) out.set(`var:${i}`, 'Enter a number');
    seen.add(key);
  });
  for (const item of a.items) {
    const key = `item:${item.id}`;
    if (!item.name.trim() && !item.itemId) {
      out.set(key, 'Name the item');
      continue;
    }
    if (!item.formula.trim()) {
      out.set(key, 'Enter a formula, e.g. [Length] / [Spacing] + 1');
      continue;
    }
    try {
      const unknown = formulaRefs(item.formula).filter((r) => !measured.has(r.trim().toLowerCase()) && !seen.has(r.trim().toLowerCase()));
      if (unknown.length) out.set(key, `No measured value, column or variable named ${unknown.map((u) => `[${u}]`).join(', ')}`);
      else {
        // Tried with every measured value and column at 1 and the variables at their defaults: a quantity must be a number.
        const vars = new Map(a.variables.map((v) => [v.name.trim().toLowerCase(), v.value]));
        const res = evalFormula(item.formula, (name) => vars.get(name.trim().toLowerCase()) ?? 1);
        if ('value' in res && typeof res.value === 'string' && (res.value.trim() === '' || !Number.isFinite(Number(res.value.replace(/[,$\s]/g, ''))))) out.set(key, 'This formula gives text, not a number: a quantity must be a number');
      }
    } catch (err) {
      out.set(key, err instanceof Error ? err.message : String(err));
    }
    if (item.waste !== undefined && (!Number.isFinite(item.waste) || item.waste < -100 || item.waste > 1000)) out.set(key, 'Waste is a percentage between -100 and 1000');
  }
  return out;
}

/** What the Assembly column and pickers call an assembly a measurement uses (or why it has none). */
export function assemblyName(m: Pick<Markup, 'assemblyId'>, assemblies: readonly Assembly[]): string {
  if (!m.assemblyId) return '';
  return assemblies.find((a) => a.id === m.assemblyId)?.name ?? '(deleted assembly)';
}
