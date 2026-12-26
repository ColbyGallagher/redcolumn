import { isMeasureKind, isTextType, markupLabel, MARKUP_LABELS, measureProps, spacePath, threadReplies, type Assembly, type CustomColumn, type Markup, type MarkupStatusDef, type Reply } from '@nb/markup';
import { areaUnitOf, DEFAULT_SCALE, effectiveSlopeFactor, formatArea, formatLength, formatMeasure, formatSlope, formatVolume, measureDetails, measureValue, METERS_PER_UNIT, planValue, quantityOf, slopeApplies, slopeIsFlat, toDisplayQuantity, volumeUnitOf, type Scale } from '@nb/measure';
import { formatFixed, formatTrimmed, parseNumber as parseTypedNumber, stripNumberGrouping } from '@nb/i18n';
import type { SheetInfo } from '@nb/sheets';
import { csvCell, csvRow, type CsvDelimiter } from '../csv/csv';
import { evalFormula, FormulaError, type Value } from './formula';

/** One cell: what is shown, and what it sorts, filters and calculates by. */
export interface Cell {
  text: string;
  /** Numeric value when the cell is a number (sorting, comparisons, formulas). */
  num: number | null;
  /** Formula problem, shown instead of a value. */
  error?: string;
}

export interface ListColumn {
  key: string;
  label: string;
  /** Custom column definition (custom columns only). */
  custom?: CustomColumn;
  align?: 'right';
  defaultWidth: number;
}

/** Built-in columns, in their default order. */
export const BUILT_IN_COLUMNS: ListColumn[] = [
  { key: 'seq', label: 'ID', align: 'right', defaultWidth: 48 },
  { key: 'subject', label: 'Subject', defaultWidth: 130 },
  { key: 'label', label: 'Label', defaultWidth: 110 },
  { key: 'page', label: 'Page', align: 'right', defaultWidth: 56 },
  { key: 'sheet', label: 'Page Label', defaultWidth: 90 },
  { key: 'space', label: 'Space', defaultWidth: 130 },
  { key: 'measurement', label: 'Measurement', align: 'right', defaultWidth: 110 },
  { key: 'length', label: 'Length', align: 'right', defaultWidth: 100 },
  { key: 'area', label: 'Area', align: 'right', defaultWidth: 100 },
  { key: 'volume', label: 'Volume', align: 'right', defaultWidth: 100 },
  { key: 'wallArea', label: 'Wall Area', align: 'right', defaultWidth: 100 },
  { key: 'width', label: 'Width', align: 'right', defaultWidth: 90 },
  { key: 'height', label: 'Height', align: 'right', defaultWidth: 90 },
  { key: 'depth', label: 'Depth', align: 'right', defaultWidth: 90 },
  { key: 'count', label: 'Count', align: 'right', defaultWidth: 70 },
  { key: 'slope', label: 'Slope', align: 'right', defaultWidth: 70 },
  { key: 'planLength', label: 'Plan Length', align: 'right', defaultWidth: 100 },
  { key: 'planArea', label: 'Plan Area', align: 'right', defaultWidth: 100 },
  { key: 'slopeFactor', label: 'Slope Factor', align: 'right', defaultWidth: 80 },
  { key: 'pitch', label: 'Pitch', align: 'right', defaultWidth: 60 },
  { key: 'slopeAngle', label: 'Slope Angle', align: 'right', defaultWidth: 70 },
  { key: 'slopePercent', label: 'Slope %', align: 'right', defaultWidth: 60 },
  { key: 'assembly', label: 'Assembly', defaultWidth: 150 },
  { key: 'author', label: 'Author', defaultWidth: 100 },
  { key: 'date', label: 'Date', defaultWidth: 140 },
  { key: 'created', label: 'Creation Date', defaultWidth: 140 },
  { key: 'status', label: 'Status', defaultWidth: 220 },
  { key: 'checked', label: 'Checkmark', defaultWidth: 50 },
  { key: 'raisedRev', label: 'Raised at Revision', defaultWidth: 70 },
  { key: 'comment', label: 'Comments', defaultWidth: 220 },
  { key: 'locked', label: 'Lock', defaultWidth: 50 },
  { key: 'layer', label: 'Layer', defaultWidth: 100 },
  { key: 'portal', label: 'Portal', defaultWidth: 70 },
  { key: 'type', label: 'Type', defaultWidth: 90 },
  { key: 'color', label: 'Colour', defaultWidth: 70 },
  { key: 'capture', label: 'Capture', defaultWidth: 70 },
  { key: 'photos', label: 'Photos', align: 'right', defaultWidth: 70 },
];

/** The numeric slope columns (plan values, factor, pitch, angle, grade): added later, hidden in saved layouts. */
const SLOPE_COLUMNS = ['planLength', 'planArea', 'slopeFactor', 'pitch', 'slopeAngle', 'slopePercent'];

/** Shown until the user changes the layout. */
const DEFAULT_VISIBLE = new Set(['seq', 'subject', 'label', 'page', 'measurement', 'author', 'date', 'status', 'comment']);

/** Built-in columns that existed before layouts could lack them: one missing from a saved layout is shown. */
const LONG_STANDING = new Set(BUILT_IN_COLUMNS.map((c) => c.key).filter((k) => !['created', 'locked', 'layer', 'portal', 'assembly', 'raisedRev', 'photos', 'width', 'height', 'count', ...SLOPE_COLUMNS].includes(k)));

export const customKey = (id: string) => `custom:${id}`;

/** A name for a new custom column that no built-in or custom column already has ("Date" is a built-in, so a new date column is "Date 2"). */
export function newColumnName(base: string, existing: readonly string[]): string {
  const taken = new Set([...BUILT_IN_COLUMNS.map((b) => b.label), ...existing].map((n) => n.trim().toLowerCase()));
  let n = 1;
  while (taken.has((n === 1 ? base : `${base} ${n}`).toLowerCase())) n++;
  return n === 1 ? base : `${base} ${n}`;
}

export function listColumns(custom: readonly CustomColumn[]): ListColumn[] {
  return [
    ...BUILT_IN_COLUMNS,
    ...custom.map((c) => ({
      key: customKey(c.id),
      label: c.name,
      custom: c,
      align: c.type === 'number' || c.type === 'formula' ? ('right' as const) : undefined,
      defaultWidth: c.type === 'multiline' ? 200 : 120,
    })),
  ];
}

/** Saved order, width and visibility of one column. */
export interface ColumnLayout {
  key: string;
  width: number;
  hidden: boolean;
}

/**
 * The columns to show, in the saved order. Columns the layout does not know yet (new custom
 * columns) are added visible at the end; saved columns that no longer exist are dropped.
 */
export function resolveLayout(layout: readonly ColumnLayout[], columns: readonly ListColumn[]): (ListColumn & ColumnLayout)[] {
  const byKey = new Map(columns.map((c) => [c.key, c]));
  const out: (ListColumn & ColumnLayout)[] = [];
  const seen = new Set<string>();
  for (const l of layout) {
    const c = byKey.get(l.key);
    if (!c || seen.has(l.key)) continue;
    seen.add(l.key);
    out.push({ ...c, ...l });
  }
  const fresh = !layout.length;
  for (const c of columns) {
    if (seen.has(c.key)) continue;
    // Built-in columns added since a layout was saved start hidden, so a new one does not appear in a list the user arranged.
    const col = { ...c, width: c.defaultWidth, hidden: !c.custom && !DEFAULT_VISIBLE.has(c.key) && (fresh || !LONG_STANDING.has(c.key)) };
    // The markup ID leads the list, also in layouts saved before it existed.
    if (c.key === 'seq') out.unshift(col);
    else out.push(col);
  }
  return out;
}

export interface CellContext {
  /** The scale a markup is measured at (its viewport's, else its page's). */
  scaleOf: (m: Markup) => Scale;
  sheets: Readonly<Record<number, SheetInfo>>;
  /** The document's Spaces, for the Space column. */
  spaces?: readonly Markup[];
  statuses: readonly MarkupStatusDef[];
  columns: readonly CustomColumn[];
  /** The document's assemblies, for the Assembly column. */
  assemblies?: readonly Assembly[];
  /** What the ID column shows for a markup that has no number yet, such as one a server has still to number. */
  idLabel?: (m: Markup) => string | null;
}

const cell = (text: string, num: number | null = null): Cell => ({ text, num });

/** A number typed in a filter, in the chosen number format (`2,5` in German), with any `$` ignored. */
function parseNumber(s: string): number | null {
  return parseTypedNumber(s.replace(/\$/g, ''));
}

/**
 * A number stored in a markup's field: always written the JavaScript way (`1.125`), by number inputs
 * and Excel sync, whatever the number format. Group commas and `$` are ignored.
 */
function storedNumber(s: string): number | null {
  const n = Number(s.replace(/[,$\s]/g, ''));
  return s.trim() !== '' && Number.isFinite(n) ? n : null;
}

/** A number for a cell, in the chosen number format (`1,25` in German), so filters read it back the same. */
function cellNumber(n: number, decimals?: number): string {
  return decimals !== undefined ? formatFixed(n, decimals, false) : formatTrimmed(n, 6, false);
}

/** A number as data (CSV and the like): the JavaScript way, whatever the number format. */
export function formatNumber(n: number, decimals?: number): string {
  return decimals !== undefined ? n.toFixed(decimals) : String(Math.round(n * 1e6) / 1e6);
}

export function statusName(id: string, statuses: readonly MarkupStatusDef[]): string {
  if (id === 'none' || !id) return '';
  return statuses.find((s) => s.id === id)?.name ?? id;
}

/**
 * The numeric slope columns: plan length or area (before the slope, in display units), the factor
 * the slope made, and that slope as pitch (rise per 12), angle (degrees) and grade (%). A hip's are
 * along the hip itself, and a run with elevations its own over its plan length. Measurements the
 * slope does not change read factor 1 and 0 slope, so formulas work on every measurement. A manual
 * (typed) quantity is never sloped: its plan length or area is the value typed.
 */
function slopeCells(m: Markup, scale: Scale, props: ReturnType<typeof measureProps>): Record<string, Cell> {
  const blank = { planLength: cell(''), planArea: cell(''), slopeFactor: cell(''), pitch: cell(''), slopeAngle: cell(''), slopePercent: cell('') };
  if (!isMeasureKind(m.type)) return blank;
  const kind = m.type;
  const q = quantityOf(kind, props);
  if (q !== 'length' && q !== 'area' && q !== 'volume') return blank;
  const manual = kind === 'manual';
  const plan = planValue(kind, m.points, scale.metersPerPoint, props, scale.yMetersPerPoint);
  const per = METERS_PER_UNIT[scale.unit];
  const perArea = METERS_PER_UNIT[areaUnitOf(scale)];
  // A typed volume has no plan area to show.
  const planArea = q === 'length' ? undefined : q === 'area' ? plan : manual ? undefined : planValue('area', m.points, scale.metersPerPoint, props, scale.yMetersPerPoint);
  const factor = q === 'volume' || manual ? 1 : effectiveSlopeFactor(kind, plan, m.slope);
  const sloped = factor !== 1;
  const tan = Math.sqrt(Math.max(0, factor * factor - 1));
  const show = (text: string, num: number) => cell(sloped ? text : '', num);
  return {
    planLength: q === 'length' ? cell(formatLength(plan, scale), plan / per) : cell(''),
    planArea: planArea !== undefined ? cell(formatArea(planArea, scale), planArea / (perArea * perArea)) : cell(''),
    slopeFactor: show(factor.toFixed(4), factor),
    pitch: show((12 * tan).toFixed(2), 12 * tan),
    slopeAngle: show(`${((Math.atan(tan) * 180) / Math.PI).toFixed(2)}°`, (Math.atan(tan) * 180) / Math.PI),
    slopePercent: show(`${(100 * tan).toFixed(1)}%`, 100 * tan),
  };
}

/** Names a formula may use besides the columns': [Quantity] and [Qty] are the measurement's value, as in the Calculation hint. A column of their own by that name wins. */
export const FORMULA_ALIASES: Readonly<Record<string, string>> = { quantity: 'measurement', qty: 'measurement' };

/** Every column's cell for one markup, calculation columns included. */
export function cellsFor(m: Markup, ctx: CellContext): Record<string, Cell> {
  const scale = ctx.scaleOf(m) ?? DEFAULT_SCALE;
  const props = measureProps(m);
  const value = isMeasureKind(m.type) ? measureValue(m.type, m.points, scale.metersPerPoint, props, scale.yMetersPerPoint) : null;
  const qty = value !== null && isMeasureKind(m.type) ? toDisplayQuantity(m.type, value, scale, props) : null;
  const details = isMeasureKind(m.type) ? measureDetails(m.type, m.points, scale.metersPerPoint, props, scale.yMetersPerPoint) : {};
  const per = METERS_PER_UNIT[scale.unit];
  const perArea = METERS_PER_UNIT[areaUnitOf(scale)];
  const perVolume = METERS_PER_UNIT[volumeUnitOf(scale)];
  // Secondary quantities: text as shown, numbers in the page's display units for sorting and formulas.
  const q = (v: number | undefined, fmt: (v: number, s: Scale) => string, div: number) => (v === undefined ? cell('') : cell(fmt(v, scale), v / div));
  const out: Record<string, Cell> = {
    seq: cell(m.seq ? String(m.seq) : (ctx.idLabel?.(m) ?? ''), m.seq ?? null),
    subject: cell(m.subject || MARKUP_LABELS[m.type] || 'Markup'),
    label: cell(markupLabel(m)),
    page: cell(String(m.pageIndex + 1), m.pageIndex + 1),
    sheet: cell(ctx.sheets[m.pageIndex]?.number ?? ''),
    space: cell(ctx.spaces?.length ? spacePath(m, ctx.spaces) : ''),
    measurement: cell(value !== null && isMeasureKind(m.type) ? formatMeasure(m.type, value, scale, props) : '', qty ? qty.value : null),
    length: q(details.length, formatLength, per),
    area: q(details.area, formatArea, perArea * perArea),
    volume: q(details.volume, formatVolume, perVolume * perVolume * perVolume),
    wallArea: q(details.wallArea, formatArea, perArea * perArea),
    width: q(details.width, formatLength, per),
    height: q(details.height, formatLength, per),
    depth: q(m.depth, formatLength, per),
    count: value !== null && isMeasureKind(m.type) && quantityOf(m.type, props) === 'count' ? cell(String(value), value) : cell(''),
    slope: cell(isMeasureKind(m.type) && m.slope && slopeApplies(m.type, m.slope) && !slopeIsFlat(m.slope) ? formatSlope(m.slope) : ''),
    ...slopeCells(m, scale, props),
    assembly: cell(m.assemblyId ? (ctx.assemblies?.find((a) => a.id === m.assemblyId)?.name ?? '(deleted assembly)') : ''),
    author: cell(m.author),
    date: { text: new Date(m.modifiedAt).toLocaleString(), num: m.modifiedAt },
    created: { text: new Date(m.createdAt).toLocaleString(), num: m.createdAt },
    locked: { text: m.locked ? '🔒' : '', num: m.locked ? 1 : 0 },
    layer: cell(m.layer ?? ''),
    // Mirrored through a portal (Experimental): one of several linked copies.
    portal: cell(m.portalLink ? 'Linked' : ''),
    status: cell(statusName(m.status, ctx.statuses)),
    checked: { text: m.checked ? '✓' : '', num: m.checked ? 1 : 0 },
    raisedRev: cell(m.raisedRev ?? ''),
    comment: cell((isTextType(m.type) ? m.text : m.comment) ?? ''),
    type: cell(MARKUP_LABELS[m.type] ?? m.type),
    color: cell(m.style.stroke),
    capture: cell(m.capture ? 'Yes' : ''),
    photos: m.photos?.length ? cell(String(m.photos.length), m.photos.length) : cell('', 0),
  };
  const formulas: CustomColumn[] = [];
  for (const c of ctx.columns) {
    const raw = m.fields?.[c.id] ?? '';
    if (c.type === 'formula') formulas.push(c);
    else if (c.type === 'number') {
      const n = storedNumber(raw);
      out[customKey(c.id)] = cell(n !== null ? cellNumber(n, c.decimals) : raw, n);
    } else if (c.type === 'checkmark') {
      const on = raw === 'true';
      out[customKey(c.id)] = { text: on ? '✓' : '', num: on ? 1 : 0 };
    } else if (c.type === 'date') {
      const t = raw ? Date.parse(raw) : Number.NaN;
      out[customKey(c.id)] = { text: raw && !Number.isNaN(t) ? new Date(t).toLocaleDateString(undefined, { timeZone: 'UTC' }) : raw, num: Number.isNaN(t) ? null : t };
    } else {
      // Text and choice values are typed as words, so a number in one is read in the chosen number
      // format (`2,5` in German), as a filter is.
      out[customKey(c.id)] = cell(raw, parseNumber(raw));
    }
  }

  // Formulas refer to columns by their display name. Calculation columns can use each other;
  // `visiting` catches circular references.
  const byName = new Map<string, string>();
  for (const b of BUILT_IN_COLUMNS) byName.set(b.label.toLowerCase(), b.key);
  byName.set('comment', 'comment');
  byName.set('color', 'color');
  for (const [alias, key] of Object.entries(FORMULA_ALIASES)) byName.set(alias, key);
  for (const c of ctx.columns) byName.set(c.name.trim().toLowerCase(), customKey(c.id));
  const visiting = new Set<string>();
  const computeFormula = (c: CustomColumn): Cell => {
    const key = customKey(c.id);
    if (out[key]) return out[key];
    if (visiting.has(key)) return { text: '', num: null, error: 'Circular reference' };
    visiting.add(key);
    const res = evalFormula(c.formula ?? '', (name): Value | undefined => {
      const k = byName.get(name.trim().toLowerCase());
      if (!k) return undefined;
      const target = ctx.columns.find((x) => customKey(x.id) === k && x.type === 'formula');
      const v = target ? computeFormula(target) : out[k];
      if (!v) return undefined;
      if (v.error) throw new FormulaError(`[${name}]: ${v.error}`);
      return v.num ?? v.text;
    });
    visiting.delete(key);
    const result: Cell =
      'error' in res
        ? { text: '', num: null, error: res.error }
        : typeof res.value === 'number'
          ? { text: cellNumber(res.value, c.decimals), num: res.value }
          : { text: String(res.value), num: null };
    out[key] = result;
    return result;
  };
  for (const c of formulas) computeFormula(c);
  return out;
}

/** Markups missing a value in a required column, with the columns they are missing. */
export function missingRequired(m: Markup, columns: readonly CustomColumn[]): CustomColumn[] {
  return columns.filter((c) => c.required && c.type !== 'formula' && !(m.fields?.[c.id] ?? '').trim());
}

/**
 * Whether a cell matches a column filter. Filters are typed the way people think about them:
 * `plan` contains "plan", `!plan` does not, `=Accepted` is exact, `>10` / `<=5` compare numbers,
 * and `(blank)` / `(not blank)` match empty or filled cells.
 */
export function matchesFilter(c: Cell | undefined, filter: string): boolean {
  const f = filter.trim();
  if (!f) return true;
  const text = (c?.text ?? '').toLowerCase();
  const lower = f.toLowerCase();
  if (lower === '(blank)') return text === '';
  if (lower === '(not blank)') return text !== '';
  const cmp = /^(>=|<=|<>|>|<|=)\s*(.*)$/.exec(f);
  if (cmp) {
    const [, op, rhs] = cmp as unknown as [string, string, string];
    const n = parseNumber(rhs);
    if (n !== null && c?.num !== null && c?.num !== undefined && op !== '=' && op !== '<>') {
      const v = c.num;
      return op === '>' ? v > n : op === '<' ? v < n : op === '>=' ? v >= n : v <= n;
    }
    if (op === '=') return n !== null && c?.num != null ? c.num === n : text === rhs.toLowerCase();
    if (op === '<>') return n !== null && c?.num != null ? c.num !== n : text !== rhs.toLowerCase();
    return false;
  }
  if (lower.startsWith('!')) return !text.includes(lower.slice(1));
  return text.includes(lower);
}

export function compareCells(a: Cell | undefined, b: Cell | undefined): number {
  const an = a?.num ?? null;
  const bn = b?.num ?? null;
  if (an !== null && bn !== null) return an - bn;
  if (an !== null) return -1;
  if (bn !== null) return 1;
  const at = a?.text ?? '';
  const bt = b?.text ?? '';
  // Empty cells sort last either way round.
  if (!at && bt) return 1;
  if (at && !bt) return -1;
  return at.localeCompare(bt, undefined, { numeric: true, sensitivity: 'base' });
}

/** Filter builder conditions, each written as a column filter (see `matchesFilter`). */
export type FilterOp = 'contains' | 'notContains' | 'equals' | 'notEquals' | 'gt' | 'lt' | 'gte' | 'lte' | 'blank' | 'notBlank';

export const FILTER_OPS: { value: FilterOp; label: string; needsValue: boolean }[] = [
  { value: 'contains', label: 'contains', needsValue: true },
  { value: 'notContains', label: 'does not contain', needsValue: true },
  { value: 'equals', label: 'is', needsValue: true },
  { value: 'notEquals', label: 'is not', needsValue: true },
  { value: 'gt', label: 'is greater than', needsValue: true },
  { value: 'gte', label: 'is at least', needsValue: true },
  { value: 'lt', label: 'is less than', needsValue: true },
  { value: 'lte', label: 'is at most', needsValue: true },
  { value: 'blank', label: 'is empty', needsValue: false },
  { value: 'notBlank', label: 'is not empty', needsValue: false },
];

export interface FilterRule {
  key: string;
  op: FilterOp;
  value: string;
}

/** Filter builder: rules that must all match, or any one of them. */
export interface AdvancedFilter {
  match: 'all' | 'any';
  rules: FilterRule[];
}

/** A rule as column filter text. */
export function ruleFilter(r: FilterRule): string {
  const v = r.value.trim();
  switch (r.op) {
    case 'contains':
      return v;
    case 'notContains':
      return v ? `!${v}` : '';
    case 'equals':
      return `=${v}`;
    case 'notEquals':
      return `<>${v}`;
    case 'gt':
      return `>${v}`;
    case 'gte':
      return `>=${v}`;
    case 'lt':
      return `<${v}`;
    case 'lte':
      return `<=${v}`;
    case 'blank':
      return '(blank)';
    case 'notBlank':
      return '(not blank)';
  }
}

/** Whether a row's cells pass the filter builder's rules (rules on unknown columns are ignored). */
export function matchesAdvanced(cells: Readonly<Record<string, Cell>>, f: AdvancedFilter | null | undefined): boolean {
  // Rules on columns this document does not have, or still waiting for a value, are left out.
  const rules = (f?.rules ?? []).filter((r) => r.key in cells && (r.value.trim() || !FILTER_OPS.find((o) => o.value === r.op)?.needsValue));
  if (!f || !rules.length) return true;
  const test = (r: FilterRule) => matchesFilter(cells[r.key], ruleFilter(r));
  return f.match === 'all' ? rules.every(test) : rules.some(test);
}

export interface ListRowData {
  markup: Markup;
  cells: Record<string, Cell>;
  /** Set when this row is a reply: which comment it answers, how deep, and when it was written. */
  reply?: { id: string; parentId: string; depth: number; at: number };
}

/** A reply as its own list row: the same columns as a markup, with the reply in Comments. */
export function replyCells(m: Markup, reply: Reply, ctx: CellContext): Record<string, Cell> {
  const out: Record<string, Cell> = {};
  for (const c of BUILT_IN_COLUMNS) out[c.key] = cell('');
  for (const c of ctx.columns) out[customKey(c.id)] = cell('');
  out.seq = cell(m.seq ? String(m.seq) : '', m.seq ?? null);
  out.subject = cell('Reply');
  out.page = cell(String(m.pageIndex + 1), m.pageIndex + 1);
  out.sheet = cell(ctx.sheets[m.pageIndex]?.number ?? '');
  out.space = cell(ctx.spaces?.length ? spacePath(m, ctx.spaces) : '');
  out.author = cell(reply.author);
  out.date = { text: new Date(reply.createdAt).toLocaleString(), num: reply.createdAt };
  out.comment = cell(reply.text);
  out.type = cell('Reply');
  return out;
}

/** Markup rows with each one's replies after it, in thread order. */
export function withThreads(rows: readonly ListRowData[], ctx: CellContext): ListRowData[] {
  const out: ListRowData[] = [];
  for (const row of rows) {
    out.push(row);
    const all = row.markup.replies ?? [];
    const ids = new Set(all.map((r) => r.id));
    for (const { reply, depth } of threadReplies(all)) {
      const parentId = reply.parentId && ids.has(reply.parentId) ? reply.parentId : row.markup.id;
      out.push({ markup: row.markup, cells: replyCells(row.markup, reply, ctx), reply: { id: reply.id, parentId, depth, at: reply.createdAt } });
    }
  }
  return out;
}

export interface SortState {
  key: string;
  dir: 'asc' | 'desc';
}

/**
 * A Cloud+ is a cloud grouped with the callout that holds its comment. The cloud has nothing of its
 * own to say, so the list shows the callout (and the replies under it) without an empty row above.
 */
export function commentListMarkups(markups: readonly Markup[]): Markup[] {
  const byGroup = new Map<string, Markup[]>();
  for (const m of markups) {
    if (!m.groupId) continue;
    const list = byGroup.get(m.groupId) ?? [];
    list.push(m);
    byGroup.set(m.groupId, list);
  }
  const skip = new Set<string>();
  for (const members of byGroup.values()) {
    const note = members.some((m) => isTextType(m.type) && !!(m.text?.trim() || m.comment?.trim() || m.replies?.length));
    if (!note) continue;
    for (const m of members) {
      if ((m.type === 'cloud' || m.type === 'polygonCloud') && !(m.text?.trim() || m.comment?.trim() || m.replies?.length)) skip.add(m.id);
    }
  }
  return markups.filter((m) => !skip.has(m.id));
}

/**
 * A markup's cells, kept per markup between rebuilds of the list. Markups are never changed in
 * place (an edit makes a new object), so a markup seen before has the same cells while the list's
 * context is the same. Each entry remembers the context it was worked out for, so an entry from
 * another context (scale, columns, statuses, sheets, Spaces, assemblies) is never used.
 * Settings that cells read outside the context (number format, language) only change on restart.
 */
export type CellCache = WeakMap<Markup, { ctx: CellContext; cells: Record<string, Cell> }>;

/** `cellsFor`, from `cache` when this markup's cells were worked out before for this context. */
export function cachedCells(m: Markup, ctx: CellContext, cache?: CellCache): Record<string, Cell> {
  if (!cache) return cellsFor(m, ctx);
  const hit = cache.get(m);
  if (!hit || hit.ctx !== ctx) {
    const cells = cellsFor(m, ctx);
    cache.set(m, { ctx, cells });
    return cells;
  }
  let cells = hit.cells;
  if (!m.seq && ctx.idLabel) {
    // A temporary ID (a live session's, until the server numbers the markup) can change while the markup does not.
    const label = ctx.idLabel(m) ?? '';
    if (cells.seq?.text !== label) {
      // Formula columns can read [ID], so work every cell out again.
      cells = cellsFor(m, ctx);
      cache.set(m, { ctx, cells });
    }
  }
  return cells;
}

/** Rows filtered and sorted as the list shows them. `cache` keeps each markup's cells between calls. */
export function buildRows(
  markups: readonly Markup[],
  ctx: CellContext,
  filters: Readonly<Record<string, string>>,
  sort: SortState | null,
  advanced: AdvancedFilter | null = null,
  cache?: CellCache,
): ListRowData[] {
  const rows = commentListMarkups(markups).map((m) => ({ markup: m, cells: cachedCells(m, ctx, cache) }));
  const active = Object.entries(filters).filter(([, f]) => f.trim());
  const shown = active.length || advanced?.rules.length ? rows.filter((r) => active.every(([k, f]) => matchesFilter(r.cells[k], f)) && matchesAdvanced(r.cells, advanced)) : rows;
  const base = (a: ListRowData, b: ListRowData) => a.markup.pageIndex - b.markup.pageIndex || a.markup.createdAt - b.markup.createdAt;
  return shown.sort((a, b) => {
    if (!sort) return base(a, b);
    // Blank cells sort last whichever way round.
    const blank = (r: ListRowData) => (r.cells[sort.key]?.text ?? '') === '' && r.cells[sort.key]?.num == null;
    const ab = blank(a);
    const bb = blank(b);
    if (ab !== bb) return ab ? 1 : -1;
    const c = compareCells(a.cells[sort.key], b.cells[sort.key]);
    return (sort.dir === 'asc' ? c : -c) || base(a, b);
  });
}

/** Rows gathered by the text of one column, groups in first-seen order (which follows the sort). */
export function groupRows(rows: readonly ListRowData[], key: string): { label: string; rows: ListRowData[] }[] {
  const groups = new Map<string, ListRowData[]>();
  for (const r of rows) {
    const label = r.cells[key]?.text || '(blank)';
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label)!.push(r);
  }
  return [...groups].map(([label, rows]) => ({ label, rows }));
}

export { csvCell };

const MEASURE_CSV_KEYS = new Set(['measurement', 'length', 'area', 'volume', 'wallArea', 'depth', 'planLength', 'planArea']);

/** One exported cell. A reply's subject is indented with `>` so the thread reads without the Parent column. */
function exportedCell(r: ListRowData, key: string): string {
  if (key === '__id') return r.reply?.id ?? r.markup.id;
  if (key === '__parent') return r.reply?.parentId ?? '';
  if (key === 'date') return new Date(r.reply?.at ?? r.markup.modifiedAt).toISOString();
  if (key === 'created') return r.reply ? '' : new Date(r.markup.createdAt).toISOString();
  const v = r.cells[key];
  let text = v?.error ? `#${v.error}` : (v?.text ?? '');
  if (MEASURE_CSV_KEYS.has(key) && text && !v?.error) text = stripNumberGrouping(text);
  if (key === 'subject' && r.reply) text = `${'> '.repeat(r.reply.depth)}${text}`;
  return text;
}

/**
 * Rows as CSV with the given columns (BOM is added by the caller for Excel).
 * `relationship` adds Bluebeam's ID and Parent columns, so a reply row names the comment it answers.
 */
export function rowsToCsv(rows: readonly ListRowData[], columns: readonly ListColumn[], relationship = false, delimiter: CsvDelimiter = ','): string {
  const keys = [...(relationship ? ['__id', '__parent'] : []), ...columns.map((c) => c.key)];
  const header = csvRow([...(relationship ? ['ID', 'Parent'] : []), ...columns.map((c) => c.label)], delimiter);
  const lines = rows.map((r) => csvRow(keys.map((k) => exportedCell(r, k)), delimiter));
  return [header, ...lines].join('\r\n');
}
