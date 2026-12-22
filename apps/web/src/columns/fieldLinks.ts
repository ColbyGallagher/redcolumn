import { msg } from '@nb/i18n';
import { isMeasureKind, measureProps, type CustomColumn, type FieldLink, type FieldLinkSource, type Markup } from '@nb/markup';
import { lengthDecimals, quantityOf, type Quantity } from '@nb/measure';
import { formulaRefs } from './formula';
import { BUILT_IN_COLUMNS, cellsFor, customKey, formatNumber, type CellContext } from './listColumns';

/**
 * Linking to markup values: a number column's field on one markup shows the total of other
 * markups' values (their measurement, or one of their columns), and follows them as they change.
 * The link is kept in `Markup.fieldLinks`, and the total in `Markup.fields` like any value, so
 * exports and other programs read a plain number. See `@nb/markup`'s `fieldLinks.ts`.
 */

/** Measurement columns a link can take a value from, besides custom columns. */
const MEASURE_KEYS = ['measurement', 'length', 'area', 'volume', 'wallArea', 'depth', 'planLength', 'planArea'];

/** Whether a field of this column can be linked to markups: number columns. */
export const canLinkColumn = (c: CustomColumn): boolean => c.type === 'number';

/** Which kind of quantity a list column's value is, for the precision it is shown to. */
const QUANTITY_OF_KEY: Record<string, Quantity> = { length: 'length', planLength: 'length', depth: 'length', area: 'area', planArea: 'area', wallArea: 'area', volume: 'volume' };

/** `value` rounded to the nearest `step`, without the binary noise of a step such as 0.01. */
const roundTo = (value: number, step: number) => Number((Math.round(value / step) * step).toPrecision(12));

/**
 * One linked markup's value as it is shown: a measurement to its scale's precision (lengths in
 * feet-inches to the inch fraction, areas and volumes to their decimal places), a custom column
 * to the column's decimal places. A wall drawn a hair short (19.99999 ft) counts as the 20 ft it
 * shows, so the total is the sum of what the user sees.
 */
export function shownValue(m: Markup, key: string, value: number, ctx: CellContext): number {
  if (key.startsWith('custom:')) {
    const column = ctx.columns.find((c) => customKey(c.id) === key);
    return column?.decimals !== undefined ? roundTo(value, 10 ** -column.decimals) : value;
  }
  const quantity = key === 'measurement' ? (isMeasureKind(m.type) ? quantityOf(m.type, measureProps(m)) : null) : QUANTITY_OF_KEY[key];
  const scale = ctx.scaleOf(m);
  switch (quantity) {
    case 'length':
      // Feet-inches round to a fraction of an inch (precision is its denominator, e.g. 16).
      if (scale.feetInches && scale.unit === 'ft') return roundTo(value, 1 / (12 * scale.precision));
      if (scale.feetInches && scale.unit === 'in') return roundTo(value, 1 / scale.precision);
      return roundTo(value, 10 ** -lengthDecimals(scale));
    case 'area':
    case 'volume':
      return roundTo(value, 10 ** -(scale.feetInches ? 2 : scale.precision));
    case 'angle':
      return roundTo(value, 10 ** -(scale.anglePrecision ?? 1));
    default:
      return value;
  }
}

/** A linked total as the field stores it: to the column's decimal places when it has them. */
export function linkedValue(total: number, column: CustomColumn): string {
  return column.decimals !== undefined ? formatNumber(total, column.decimals) : String(Number(total.toPrecision(12)));
}

/** The values a link can take from a markup: its measurements and its number and calculation columns. */
export function linkValueChoices(columns: readonly CustomColumn[]): { key: string; label: string }[] {
  return [
    ...MEASURE_KEYS.map((key) => ({ key, label: BUILT_IN_COLUMNS.find((b) => b.key === key)!.label })),
    ...columns.filter((c) => c.type === 'number' || c.type === 'formula').map((c) => ({ key: customKey(c.id), label: c.name })),
  ];
}

/** The name a value key is shown by. */
export function linkValueLabel(key: string, columns: readonly CustomColumn[]): string {
  return linkValueChoices(columns).find((c) => c.key === key)?.label ?? key;
}

/** A link's state as the field shows it. */
export interface LinkState {
  link: FieldLink;
  /** Linked markups no longer in the document. */
  missing: string[];
  /** Not being updated: changed elsewhere, or a linked markup is missing. */
  broken: boolean;
}

export function linkState(m: Markup, columnId: string, has: (id: string) => boolean): LinkState | null {
  const link = m.fieldLinks?.[columnId];
  if (!link) return null;
  const missing = link.sources.filter((s) => !has(s.id)).map((s) => s.id);
  return { link, missing, broken: !!link.broken || missing.length > 0 };
}

/**
 * The fields to write so every unbroken link shows its markups' total: markups whose `fields` and
 * `fieldLinks` should change, with their new values. A link waits (nothing written) while a markup
 * it names is missing or its field was changed elsewhere. Links to links are followed, to a fixed
 * point. Loops are refused when a link is made (`linkLoops`), but a file can hold one (or two people
 * can each make half of one) and a loop never settles: every link on one is marked broken here,
 * once, with its value left alone. The rounds are a last guard.
 */
export function planLinkUpdates(markups: readonly Markup[], ctx: CellContext): { id: string; fields: Record<string, string>; fieldLinks: Record<string, FieldLink> }[] {
  if (!markups.some((m) => m.fieldLinks)) return [];
  const columns = new Map(ctx.columns.map((c) => [c.id, c]));
  const current = new Map(markups.map((m) => [m.id, m]));
  const cells = new Map<string, ReturnType<typeof cellsFor>>();
  const cellsOf = (m: Markup) => {
    let c = cells.get(m.id);
    if (!c) cells.set(m.id, (c = cellsFor(m, ctx)));
    return c;
  };
  // Links whose sources lead back to themselves (sources never change in the rounds below).
  const loops = new Map<string, boolean>();
  const inLoop = (m: Markup, columnId: string, link: FieldLink) => {
    if (!link.sources.some((s) => s.key.startsWith('custom:'))) return false;
    const key = `${m.id}|${columnId}`;
    let v = loops.get(key);
    if (v === undefined) loops.set(key, (v = linkLoops(markups, ctx.columns, m.id, columnId, link.sources)));
    return v;
  };
  const changed = new Set<string>();
  for (let round = 0; round < 10; round++) {
    let any = false;
    for (const original of markups) {
      const m = current.get(original.id)!;
      if (!m.fieldLinks) continue;
      let fields = m.fields;
      let links = m.fieldLinks;
      for (const [columnId, stored] of Object.entries(m.fieldLinks)) {
        const column = columns.get(columnId);
        if (!column) continue;
        // The columns' names go with the link, so a file read again can find them.
        const link = namedLink(stored, column, columns);
        if (link !== stored) links = { ...links, [columnId]: link };
        if (!canLinkColumn(column) || link.broken) continue;
        if (inLoop(m, columnId, link)) {
          links = { ...links, [columnId]: { ...link, broken: true } };
          continue;
        }
        const sources = link.sources.map((s) => ({ s, m: current.get(s.id) }));
        if (sources.some((x) => !x.m)) continue;
        const total = sources.reduce((sum, x) => sum + shownValue(x.m!, x.s.key, cellsOf(x.m!)[x.s.key]?.num ?? 0, ctx), 0);
        const value = linkedValue(total, column);
        if (fields?.[columnId] === value && link.value === value) continue;
        fields = { ...fields, [columnId]: value };
        links = { ...links, [columnId]: { ...link, value } };
      }
      if (fields === m.fields && links === m.fieldLinks) continue;
      current.set(m.id, { ...m, fields, fieldLinks: links });
      cells.delete(m.id);
      changed.add(m.id);
      any = true;
    }
    if (!any) break;
  }
  return [...changed].map((id) => {
    const m = current.get(id)!;
    return { id, fields: m.fields ?? {}, fieldLinks: m.fieldLinks ?? {} };
  });
}

/** The link with its columns' current names (the same object when they are already right). */
export function namedLink(link: FieldLink, column: CustomColumn, columns: ReadonlyMap<string, CustomColumn>): FieldLink {
  let changed = link.column !== column.name;
  const sources = link.sources.map((s) => {
    const name = s.key.startsWith('custom:') ? columns.get(s.key.slice('custom:'.length))?.name : undefined;
    if (name === s.column) return s;
    changed = true;
    const { column: _old, ...rest } = s;
    return name ? { ...rest, column: name } : rest;
  });
  return changed ? { ...link, column: column.name, sources } : link;
}

/**
 * Whether linking `markupId`'s `columnId` field to `sources` would make it depend on itself,
 * through other links or through calculation columns.
 */
export function linkLoops(markups: readonly Markup[], columns: readonly CustomColumn[], markupId: string, columnId: string, sources: readonly FieldLinkSource[]): boolean {
  const byId = new Map(markups.map((m) => [m.id, m]));
  const byName = new Map<string, string>();
  for (const b of BUILT_IN_COLUMNS) byName.set(b.label.toLowerCase(), b.key);
  for (const c of columns) byName.set(c.name.trim().toLowerCase(), customKey(c.id));
  const target = `${markupId}|${customKey(columnId)}`;
  const deps = (id: string, key: string): { id: string; key: string }[] => {
    if (!key.startsWith('custom:')) return [];
    const col = columns.find((c) => customKey(c.id) === key);
    if (!col) return [];
    if (id === markupId && col.id === columnId) return [...sources];
    const link = byId.get(id)?.fieldLinks?.[col.id];
    if (link) return link.sources;
    if (col.type !== 'formula') return [];
    let refs: string[] = [];
    try {
      refs = formulaRefs(col.formula ?? '');
    } catch {
      // A formula that does not parse refers to nothing.
    }
    return refs.flatMap((r) => {
      const k = byName.get(r.trim().toLowerCase());
      return k ? [{ id, key: k }] : [];
    });
  };
  const seen = new Set<string>();
  const stack = [...sources];
  while (stack.length) {
    const s = stack.pop()!;
    const node = `${s.id}|${s.key}`;
    if (node === target) return true;
    if (seen.has(node)) continue;
    seen.add(node);
    stack.push(...deps(s.id, s.key));
  }
  return false;
}

/** Why a link cannot be made, or null when it can. */
export function linkProblem(markups: readonly Markup[], columns: readonly CustomColumn[], markupId: string, columnId: string, sources: readonly FieldLinkSource[]): string | null {
  if (!sources.length) return msg('Choose at least one markup to link to.');
  if (linkLoops(markups, columns, markupId, columnId, sources)) return msg('This link would make the field depend on itself.');
  return null;
}
