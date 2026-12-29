/**
 * Shared CSV cell formatting:
 * - RFC 4180 quoting for any delimiter (comma, semicolon, tab), quotes, CR or LF.
 * - Neutralizes spreadsheet formula injection (`=`, `+`, `-`, `@`, tab, CR) on text cells while
 *   keeping plain signed numbers (`-12.50`, `-12,50`, `+5`) as numbers so Excel sums them.
 */

export type CsvDelimiter = ',' | ';' | '\t';

export const CSV_DELIMITERS: readonly CsvDelimiter[] = [',', ';', '\t'];

/** A plain signed number (`.` or `,` decimal, no thousands separator), which Excel reads as a number rather than a formula. */
const PLAIN_SIGNED_NUMBER = /^[+-]?(?:\d+(?:[.,]\d*)?|\.\d+)$/;

/**
 * Prefixes text a spreadsheet would evaluate as a formula (`=`, `+`, `-`, `@`, `\t`, `\r`) with a
 * leading apostrophe, leaving plain signed numbers untouched.
 */
export function neutralizeCsvFormula(v: string): string {
  if (!/^[=+\-@\t\r]/.test(v)) return v;
  if (PLAIN_SIGNED_NUMBER.test(v)) return v;
  return `'${v}`;
}

/** Encodes one CSV cell for `delimiter` (comma by default), guarding against formula injection. */
export function csvCellFor(v: string, delimiter: CsvDelimiter = ','): string {
  const safe = neutralizeCsvFormula(v);
  return safe.includes(delimiter) || /["\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** Encodes one comma-delimited CSV cell (1-arg, safe to pass directly to `Array.prototype.map`). */
export function csvCell(v: string): string {
  return csvCellFor(v, ',');
}

/** Encodes a row of CSV cells joined by `delimiter` (comma by default). */
export function csvRow(cells: readonly string[], delimiter: CsvDelimiter = ','): string {
  return cells.map((c) => csvCellFor(c, delimiter)).join(delimiter);
}
