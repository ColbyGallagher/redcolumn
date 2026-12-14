/**
 * Quantity Link: an Excel cell (or a defined name) that holds the total of a filtered set of
 * takeoff markups, such as "the area of every '5/8 GWB' markup on pages 1-3 on layer Walls". The
 * links are plain data kept beside the document; this module checks them, matches markups against
 * their filters and works out the totals. Writing the cells is the app's job.
 *
 * Totals are in each page's display units, as the Markups list shows them. Quantities in different
 * units are never added: such a total is an error, and its cell is left as it is.
 */

/** Which quantity a link totals. `markups` counts the matching markups; `count` adds up count measurements. */
export type QuantityTotal = 'length' | 'perimeter' | 'area' | 'wallArea' | 'volume' | 'count' | 'markups' | 'cost' | `custom:${string}`;

export const BUILT_IN_TOTALS: readonly Exclude<QuantityTotal, `custom:${string}`>[] = ['length', 'perimeter', 'area', 'wallArea', 'volume', 'count', 'markups', 'cost'];

/** Text filters match a markup when any listed value equals its own (ignoring case and outer spaces); an empty or missing list matches every markup. */
export interface QuantityFilter {
  subjects?: string[];
  labels?: string[];
  layers?: string[];
  /** Colours as `#rrggbb`. */
  colors?: string[];
  authors?: string[];
  /** Status names, as the Markups list shows them. */
  statuses?: string[];
  /** Space names: a markup matches when it lies in one of them (at any depth). */
  spaces?: string[];
  /** Pages, 1-based, as typed: `1-3, 5, 8-`. Empty for every page. */
  pages?: string;
}

/** Where the total goes: a cell of a sheet, or a name defined in the workbook that refers to one cell. */
export type QuantityTarget = { sheet: string; cell: string } | { name: string };

export interface QuantityLinkDef {
  id: string;
  /** What the person calls it; may be empty. */
  title: string;
  target: QuantityTarget;
  filter: QuantityFilter;
  total: QuantityTotal;
}

/** One markup as the filters and totals see it. */
export interface QuantityRecord {
  subject: string;
  label: string;
  layer: string;
  color: string;
  author: string;
  status: string;
  /** Names of the spaces the markup lies in, outermost first. */
  spaces: readonly string[];
  /** 1-based page number. */
  page: number;
  /** The markup's quantities by total (`length`, `area`, `custom:<id>`, ...); missing when it has none. */
  values: Readonly<Partial<Record<string, number>>>;
  /** The display unit of its length, area and volume (`ft`, `sf`, `cy`, ...). */
  units: Readonly<Partial<Record<'length' | 'area' | 'volume', string>>>;
}

export type QuantityResult = { ok: true; value: number; unit: string; matched: number } | { ok: false; error: 'mixedUnits' | 'badPages'; units?: string[] };

/** Which unit a total is measured in, or null when it has none (counts, money, custom columns). */
export function totalDimension(total: QuantityTotal): 'length' | 'area' | 'volume' | null {
  if (total === 'length' || total === 'perimeter') return 'length';
  if (total === 'area' || total === 'wallArea') return 'area';
  if (total === 'volume') return 'volume';
  return null;
}

/**
 * The pages a range stands for, as a test on a 1-based page number, or null when the text is not a
 * range. `1-3, 5, 8-` is pages 1 to 3, 5 and 8 onwards; blank is every page.
 */
export function parsePages(text: string | undefined): ((page: number) => boolean) | null {
  const t = (text ?? '').trim();
  if (!t) return () => true;
  const spans: [number, number][] = [];
  for (const part of t.split(/[,;]/)) {
    const p = part.trim();
    if (!p) continue;
    const m = /^(\d+)\s*(?:[-–]\s*(\d*))?$/.exec(p);
    if (!m) return null;
    const from = Number(m[1]);
    const to = m[2] === undefined ? from : m[2] === '' ? Number.POSITIVE_INFINITY : Number(m[2]);
    if (from < 1 || to < from) return null;
    spans.push([from, to]);
  }
  if (!spans.length) return null;
  return (page) => spans.some(([a, b]) => page >= a && page <= b);
}

const norm = (s: string) => s.trim().toLowerCase();

function anyOf(list: readonly string[] | undefined, value: string): boolean {
  if (!list?.length) return true;
  const v = norm(value);
  return list.some((x) => norm(x) === v);
}

/** Whether a markup passes the filter. A filter whose page range cannot be read matches nothing. */
export function matchesQuantityFilter(r: QuantityRecord, f: QuantityFilter): boolean {
  const pages = parsePages(f.pages);
  if (!pages || !pages(r.page)) return false;
  if (!anyOf(f.subjects, r.subject) || !anyOf(f.labels, r.label) || !anyOf(f.layers, r.layer) || !anyOf(f.colors, r.color) || !anyOf(f.authors, r.author) || !anyOf(f.statuses, r.status)) return false;
  if (f.spaces?.length && !r.spaces.some((s) => anyOf(f.spaces, s))) return false;
  return true;
}

/** Floating-point noise off a sum (0.1 + 0.2), to six decimals as the Markups list keeps numbers. */
const clean = (n: number) => Math.round(n * 1e6) / 1e6;

/** The link's total over the markups. Markups without the quantity add nothing; quantities in different units give `mixedUnits`. */
export function quantityTotal(records: readonly QuantityRecord[], filter: QuantityFilter, total: QuantityTotal): QuantityResult {
  if (!parsePages(filter.pages)) return { ok: false, error: 'badPages' };
  const dim = totalDimension(total);
  let sum = 0;
  let matched = 0;
  const units = new Set<string>();
  for (const r of records) {
    if (!matchesQuantityFilter(r, filter)) continue;
    matched++;
    if (total === 'markups') {
      sum += 1;
      continue;
    }
    const v = r.values[total];
    if (v === undefined || !Number.isFinite(v)) continue;
    if (dim) units.add(r.units[dim] ?? '');
    sum += v;
  }
  if (units.size > 1) return { ok: false, error: 'mixedUnits', units: [...units].sort() };
  return { ok: true, value: clean(sum), unit: [...units][0] ?? '', matched };
}

// Checking links read back from storage, which is outside data.

const SHEET = /^[^:\\/?*[\]]{1,31}$/;
const CELL = /^\$?([A-Za-z]{1,3})\$?([1-9]\d{0,6})$/;
/** A defined name: starts with a letter, `_` or `\`, and is not itself a cell address (`AB12`) or R1C1. */
const NAME = /^[A-Za-z_\\][A-Za-z0-9_.\\]{0,254}$/;

/** A cell address in plain A1 form (`$b$4` → `B4`), or null when it is not one inside Excel's grid (XFD1048576). */
export function normalizeCell(text: string): string | null {
  const m = CELL.exec(text.trim());
  if (!m) return null;
  const col = m[1]!.toUpperCase();
  const row = Number(m[2]);
  const n = [...col].reduce((a, ch) => a * 26 + (ch.charCodeAt(0) - 64), 0);
  if (n > 16_384 || row > 1_048_576) return null;
  return `${col}${row}`;
}

export function isSheetName(name: string): boolean {
  return SHEET.test(name) && !!name.trim() && !name.startsWith("'") && !name.endsWith("'");
}

export function isDefinedName(name: string): boolean {
  return NAME.test(name) && !normalizeCell(name) && !/^[Rr](\d+)?[Cc](\d+)?$/.test(name) && !/^(true|false)$/i.test(name);
}

const MAX_LINKS = 500;
const MAX_VALUES = 200;
const MAX_TEXT = 300;

function strings(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out = v.filter((x): x is string => typeof x === 'string' && x.trim() !== '' && x.length <= MAX_TEXT).slice(0, MAX_VALUES);
  return out.length ? out : undefined;
}

function checkTotal(v: unknown): QuantityTotal | null {
  if (typeof v !== 'string') return null;
  if ((BUILT_IN_TOTALS as readonly string[]).includes(v)) return v as QuantityTotal;
  return /^custom:[A-Za-z0-9_-]{1,100}$/.test(v) ? (v as QuantityTotal) : null;
}

/** One link as checked values, or null when it is not one. */
export function checkQuantityLink(v: unknown): QuantityLinkDef | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as { id?: unknown; title?: unknown; target?: unknown; filter?: unknown; total?: unknown };
  if (typeof o.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(o.id)) return null;
  const total = checkTotal(o.total);
  if (!total) return null;
  const t = (o.target ?? {}) as { sheet?: unknown; cell?: unknown; name?: unknown };
  let target: QuantityTarget;
  if (typeof t.name === 'string') {
    if (!isDefinedName(t.name)) return null;
    target = { name: t.name };
  } else {
    const cell = typeof t.cell === 'string' ? normalizeCell(t.cell) : null;
    if (typeof t.sheet !== 'string' || !isSheetName(t.sheet) || !cell) return null;
    target = { sheet: t.sheet, cell };
  }
  const f = (o.filter ?? {}) as Record<string, unknown>;
  const filter: QuantityFilter = {};
  for (const k of ['subjects', 'labels', 'layers', 'colors', 'authors', 'statuses', 'spaces'] as const) {
    const list = strings(f[k]);
    if (list) filter[k] = list;
  }
  if (typeof f.pages === 'string' && f.pages.trim() && f.pages.length <= MAX_TEXT) filter.pages = f.pages.trim();
  return { id: o.id, title: typeof o.title === 'string' ? o.title.slice(0, MAX_TEXT) : '', target, filter, total };
}

/** The links as checked values: anything that is not a link is dropped. */
export function checkQuantityLinks(v: unknown): QuantityLinkDef[] {
  if (!Array.isArray(v)) return [];
  const out: QuantityLinkDef[] = [];
  const ids = new Set<string>();
  for (const x of v.slice(0, MAX_LINKS)) {
    const link = checkQuantityLink(x);
    if (link && !ids.has(link.id)) {
      ids.add(link.id);
      out.push(link);
    }
  }
  return out;
}

/** Where a link's cell is, as people write it: `Takeoff!B4`, `'Level 1'!C7` or a name. */
export function targetText(t: QuantityTarget): string {
  if ('name' in t) return t.name;
  return `${/^[A-Za-z_][A-Za-z0-9_.]*$/.test(t.sheet) ? t.sheet : `'${t.sheet.replace(/'/g, "''")}'`}!${t.cell}`;
}

/** Reads `Sheet!B4`, `'My sheet'!$B$4` or a defined name; null when it is none of them. */
export function parseTarget(text: string): QuantityTarget | null {
  const t = text.trim();
  const bang = t.lastIndexOf('!');
  if (bang > 0) {
    let sheet = t.slice(0, bang).trim();
    if (sheet.startsWith("'") && sheet.endsWith("'") && sheet.length > 2) sheet = sheet.slice(1, -1).replace(/''/g, "'");
    const cell = normalizeCell(t.slice(bang + 1));
    return cell && isSheetName(sheet) ? { sheet, cell } : null;
  }
  return isDefinedName(t) ? { name: t } : null;
}
