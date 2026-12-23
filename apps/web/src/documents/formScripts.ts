/**
 * Form calculations and formats, in the form Acrobat and Revu write them into a PDF: small
 * JavaScript calls to the standard AF* functions. The Forms panel edits them as these choices and
 * writes the same calls back, so other readers keep working; formRuntime.ts runs the scripts.
 */

import { DATE_FORMATS, TIME_FORMATS, dateFormat, makeNumber, numberFormat, parseDateEx, percentFormat, specialFormat } from './afFormat';

export type CalcOp = 'SUM' | 'PRD' | 'AVG' | 'MIN' | 'MAX';

export interface Calculation {
  op: CalcOp;
  fields: string[];
}

export type FieldFormat =
  | {
      kind: 'number';
      decimals: number;
      separator: boolean;
      currency: string;
      currencyFirst: boolean;
      negativeParens: boolean;
      /** Acrobat's separator style where it is not 0 or 1: 2 "1.234,56", 3 "1234,56", 4 "1'234.56". */
      sepStyle?: number;
    }
  | { kind: 'percent'; decimals: number }
  | { kind: 'date'; pattern: string }
  | { kind: 'time'; pattern: string }
  /** Zip code (0), zip + 4 (1), phone number (2), social security number (3). */
  | { kind: 'special'; psf: number };

export const CALC_LABELS: Record<CalcOp, string> = { SUM: 'Sum (+)', PRD: 'Product (×)', AVG: 'Average', MIN: 'Minimum', MAX: 'Maximum' };

const strings = (s: string) => [...s.matchAll(/"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'/g)].map((m) => (m[1] ?? m[2] ?? '').replace(/\\(.)/g, '$1'));

/** `AFSimple_Calculate("SUM", new Array("a", "b"))` (or with `["a","b"]`, or a comma list in one string). */
export function parseCalculation(js: string): Calculation | null {
  const m = /AFSimple_Calculate\s*\(\s*["'](SUM|PRD|AVG|MIN|MAX)["']\s*,([\s\S]*)\)/.exec(js);
  if (!m) return null;
  let fields = strings(m[2]!);
  // A single string can list the fields, separated by commas.
  if (fields.length === 1 && fields[0]!.includes(',')) fields = fields[0]!.split(',');
  fields = fields.map((f) => f.trim()).filter(Boolean);
  return { op: m[1] as CalcOp, fields };
}

const q = (s: string) => JSON.stringify(s);

export function calculationScript(c: Calculation): string {
  return `AFSimple_Calculate(${q(c.op)}, new Array(${c.fields.map(q).join(', ')}));`;
}

/** Format scripts: AFNumber_Format, AFPercent_Format, AFDate_FormatEx (or AFDate_Format's numbered patterns), AFTime_*, AFSpecial_Format. */
export function parseFormat(js: string): FieldFormat | null {
  let m = /AFNumber_Format\s*\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*["']((?:[^"'\\]|\\.)*)["']\s*,\s*(true|false)/.exec(js);
  if (m) {
    const sep = Number(m[2]);
    return { kind: 'number', decimals: Number(m[1]), separator: sep !== 1 && sep !== 3, negativeParens: m[3] === '2' || m[3] === '3', currency: m[5]!, currencyFirst: m[6] === 'true', ...(sep > 1 ? { sepStyle: sep } : {}) };
  }
  m = /AFTime_FormatEx\s*\(\s*["']([^"']+)["']/.exec(js);
  if (m) return { kind: 'time', pattern: m[1]! };
  m = /AFTime_Format\s*\(\s*(\d+)/.exec(js);
  if (m) return { kind: 'time', pattern: TIME_FORMATS[Number(m[1])] ?? 'HH:MM' };
  m = /AFSpecial_Format\s*\(\s*(\d+)/.exec(js);
  if (m) return { kind: 'special', psf: Number(m[1]) };
  m = /AFPercent_Format\s*\(\s*(\d+)/.exec(js);
  if (m) return { kind: 'percent', decimals: Number(m[1]) };
  m = /AFDate_FormatEx\s*\(\s*["']([^"']+)["']/.exec(js);
  if (m) return { kind: 'date', pattern: m[1]! };
  m = /AFDate_Format\s*\(\s*(\d+)/.exec(js);
  if (m) return { kind: 'date', pattern: DATE_FORMATS[Number(m[1])] ?? 'mm/dd/yyyy' };
  return null;
}

/** The format script and the matching keystroke script (which Acrobat expects alongside it). */
export function formatScripts(f: FieldFormat): { format: string; keystroke: string } {
  if (f.kind === 'number') {
    const args = `${f.decimals}, ${sepStyleOf(f)}, ${f.negativeParens ? 2 : 0}, 0, ${q(f.currency)}, ${f.currencyFirst}`;
    return { format: `AFNumber_Format(${args});`, keystroke: `AFNumber_Keystroke(${args});` };
  }
  if (f.kind === 'percent') return { format: `AFPercent_Format(${f.decimals}, 0);`, keystroke: `AFPercent_Keystroke(${f.decimals}, 0);` };
  if (f.kind === 'time') return { format: `AFTime_FormatEx(${q(f.pattern)});`, keystroke: `AFTime_KeystrokeEx(${q(f.pattern)});` };
  if (f.kind === 'special') return { format: `AFSpecial_Format(${f.psf});`, keystroke: `AFSpecial_Keystroke(${f.psf});` };
  return { format: `AFDate_FormatEx(${q(f.pattern)});`, keystroke: `AFDate_KeystrokeEx(${q(f.pattern)});` };
}

/** A number from what someone typed: "1,234.50", "$12", "(3)" and "45%" all read. Null if none. */
export function parseNumber(text: string): number | null {
  return makeNumber(text);
}

/** Works out a calculation from other fields' values; blank fields count as 0 (as in Acrobat), except for AVG, MIN and MAX. */
export function calculate(c: Calculation, valueOf: (name: string) => string): number {
  const all = c.fields.map((f) => parseNumber(valueOf(f)));
  const nums = all.filter((n): n is number => n !== null);
  switch (c.op) {
    case 'SUM':
      return nums.reduce((a, b) => a + b, 0);
    case 'PRD':
      return all.reduce<number>((a, b) => a * (b ?? 0), all.length ? 1 : 0);
    case 'AVG':
      return nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : 0;
    case 'MIN':
      return nums.length ? Math.min(...nums) : 0;
    case 'MAX':
      return nums.length ? Math.max(...nums) : 0;
  }
}

/** A calculated number as it is stored: plain, with no more decimals than needed. */
export const numberValue = (n: number) => String(Math.round(n * 1e10) / 1e10);

/** Reads a date typed as ISO (2026-09-29), in the pattern's order (d/m/y or m/d/y), or with a month name ("29 Sep 2026"). */
export function parseDate(text: string, pattern = 'mm/dd/yyyy'): Date | null {
  return parseDateEx(text, pattern);
}

function sepStyleOf(f: FieldFormat & { kind: 'number' }): number {
  return f.sepStyle ?? (f.separator ? 0 : 1);
}

/** How a value is shown: formatted by the field's format, else as it is. */
export function displayValue(value: string, f: FieldFormat | null): string {
  if (!f || !value.trim()) return value;
  switch (f.kind) {
    case 'date':
    case 'time':
      return dateFormat(value, f.pattern);
    case 'special':
      return specialFormat(value, f.psf);
    case 'percent':
      return percentFormat(value, f.decimals, 0);
    case 'number':
      return numberFormat(value, f.decimals, sepStyleOf(f), f.negativeParens ? 2 : 0, f.currency, f.currencyFirst).text;
  }
}

/**
 * Recalculates every calculated field, in calculation order, until nothing changes (a total of
 * totals settles in two passes). Returns the fields whose values changed.
 */
export function recalculate(order: readonly string[], calcs: ReadonlyMap<string, Calculation>, values: Map<string, string>): Map<string, string> {
  const changed = new Map<string, string>();
  const names = [...order.filter((n) => calcs.has(n)), ...[...calcs.keys()].filter((n) => !order.includes(n))];
  for (let pass = 0; pass < names.length + 1; pass++) {
    let any = false;
    for (const name of names) {
      const v = numberValue(calculate(calcs.get(name)!, (f) => values.get(f) ?? ''));
      if (values.get(name) !== v) {
        values.set(name, v);
        changed.set(name, v);
        any = true;
      }
    }
    if (!any) break;
  }
  return changed;
}
