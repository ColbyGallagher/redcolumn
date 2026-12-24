import { bluebeamColumnId } from './bluebeam.ts';
import type { FieldLink, Markup } from './model.ts';

/** The list column key of a custom column's value: `custom:<column id>`. */
const CUSTOM = 'custom:';

/**
 * Linking to markup values: a custom column field that shows the total of other markups' values
 * (a room's Wall Length from the wall measurements beside it). The link is kept on the markup that
 * holds the field (`Markup.fieldLinks`); the value itself is an ordinary field value, so exports
 * and other programs read a plain number. The app keeps it up to date (apps/web
 * `columns/fieldLinks.ts`); this module holds what the markup package itself needs: dropping links
 * to deleted markups, and spotting a value changed in another program when a file is opened.
 */

/**
 * A number as another program may write it: with $ and spaces, and commas only as thousands
 * separators ("1,250"). Values are written here with a dot, so "1,5" is not read as 15.
 */
function plainNumber(text: string): number {
  const t = text.replace(/[$\s]/g, '');
  return Number(/^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(t) ? t.replace(/,/g, '') : t);
}

/** Whether two field values are the same: as numbers when both are, else as text. */
export function sameFieldValue(a: string | undefined, b: string | undefined): boolean {
  const x = (a ?? '').trim();
  const y = (b ?? '').trim();
  if (x === y) return true;
  const nx = plainNumber(x);
  const ny = plainNumber(y);
  if (x === '' || y === '' || !Number.isFinite(nx) || !Number.isFinite(ny)) return false;
  // Another program may write the number with other rounding (12.5 as 12.50, or to fewer places).
  return Math.abs(nx - ny) <= 1e-6 * Math.max(1, Math.abs(nx), Math.abs(ny));
}

/**
 * The markup's links without the markups in `removed`. A link left with no markups is dropped and
 * its field keeps the value it has. Null when nothing links to `removed`.
 */
export function withoutLinksTo(m: Markup, removed: ReadonlySet<string>): Record<string, FieldLink> | undefined | null {
  if (!m.fieldLinks) return null;
  let changed = false;
  const next: Record<string, FieldLink> = {};
  for (const [column, link] of Object.entries(m.fieldLinks)) {
    const sources = link.sources.filter((s) => !removed.has(s.id));
    if (sources.length === link.sources.length) {
      next[column] = link;
      continue;
    }
    changed = true;
    if (sources.length) next[column] = { ...link, sources };
  }
  if (!changed) return null;
  return Object.keys(next).length ? next : undefined;
}

/**
 * A markup read back from a file we wrote: a linked field whose value is no longer the one we
 * wrote was changed in another program. Its link is marked broken, so the value is kept until the
 * user restores the link or keeps the value. Changes `m` in place.
 */
export function markEditedLinks(m: Markup): void {
  if (!m.fieldLinks) return;
  for (const [column, link] of Object.entries(m.fieldLinks)) {
    if (link.broken || sameFieldValue(m.fields?.[column], link.value)) continue;
    m.fieldLinks = { ...m.fieldLinks, [column]: { ...link, broken: true } };
  }
}

/** Links read from a file, kept only where they have the expected shape (a file can hold anything). */
export function sanitizeFieldLinks(value: unknown): Record<string, FieldLink> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const out: Record<string, FieldLink> = {};
  for (const [column, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!raw || typeof raw !== 'object') continue;
    const { sources, value: v, broken } = raw as Record<string, unknown>;
    if (!Array.isArray(sources)) continue;
    const kept = sources.flatMap((s: unknown) => {
      const { id, key, column: name } = (s && typeof s === 'object' ? s : {}) as Record<string, unknown>;
      return typeof id === 'string' && id && typeof key === 'string' && key ? [{ id, key, ...(typeof name === 'string' && name ? { column: name } : {}) }] : [];
    });
    if (!kept.length) continue;
    const name = (raw as Record<string, unknown>).column;
    out[column] = {
      ...(typeof name === 'string' && name ? { column: name } : {}),
      sources: kept,
      value: typeof v === 'string' ? v : '',
      ...(broken === true ? { broken: true as const } : {}),
    };
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * A file read again names its custom columns by name (`bluebeam:<name>`), not by the ids they had
 * here. Links follow: a field or value whose column the file has by name is keyed by that column.
 * `names` are the file's column names. Changes `m` in place.
 */
export function remapLinkColumns(m: Markup, names: ReadonlySet<string>): void {
  if (!m.fieldLinks) return;
  const idOf = (name: string | undefined) => (name && names.has(name.trim()) ? bluebeamColumnId(name) : null);
  const next: Record<string, FieldLink> = {};
  for (const [column, link] of Object.entries(m.fieldLinks)) {
    const sources = link.sources.map((s) => {
      const id = s.key.startsWith(CUSTOM) ? idOf(s.column) : null;
      return id ? { ...s, key: CUSTOM + id } : s;
    });
    next[idOf(link.column) ?? column] = { ...link, sources };
  }
  m.fieldLinks = next;
}
