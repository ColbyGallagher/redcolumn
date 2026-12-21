/**
 * The Acrobat form functions (AFNumber_*, AFPercent_*, AFDate_*, AFTime_*, AFSpecial_*,
 * AFRange_Validate) and the util.printf / printd / printx / scand helpers, as plain functions of
 * values. Written from the behaviour the Acrobat JavaScript reference describes; formRuntime.ts
 * hands them to form scripts.
 */

/**
 * A number from a field value: "1234.5", " -3 ", "1,234.50", "$12", "(3)", "45%" (0.45), and a
 * decimal comma ("12,5"). Null when there is none (blank, or no digits).
 */
export function makeNumber(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  const t = String(v ?? '').trim();
  if (!t) return null;
  if (/^[+-]?\d*\.?\d+(?:e[+-]?\d+)?$/i.test(t)) return Number(t);
  // One comma and no point, not a thousands group: a decimal comma.
  const comma = /^([+-]?\d*),(\d+)$/.exec(t);
  if (comma && comma[2]!.length !== 3) return Number(`${comma[1] || '0'}.${comma[2]}`);
  const negative = /^\(.*\)$/.test(t) || /^-/.test(t.replace(/^[^\d-]+/, ''));
  const digits = t.replace(/[^\d.]/g, '');
  if (!digits || digits === '.' || (digits.match(/\./g)?.length ?? 0) > 1) return null;
  const n = Number(digits);
  if (!Number.isFinite(n)) return null;
  return (negative ? -n : n) / (t.endsWith('%') ? 100 : 1);
}

/** `n` rounded to `decimals` places, halves away from zero (1.005 → 1.01, as people expect). */
export function roundTo(n: number, decimals: number): number {
  const d = Math.max(0, Math.min(15, Math.floor(decimals)));
  const r = Math.round(Number(`${Math.abs(n)}e${d}`));
  const v = Number(`${r}e-${d}`);
  return Number.isFinite(v) ? Math.sign(n) * v : n;
}

/**
 * Acrobat's separator styles: 0 "1,234.56", 1 "1234.56", 2 "1.234,56", 3 "1234,56", 4 "1'234.56".
 * Returns the thousands separator and the decimal mark.
 */
export function separators(sepStyle: number): { group: string; decimal: string } {
  switch (sepStyle) {
    case 1:
      return { group: '', decimal: '.' };
    case 2:
      return { group: '.', decimal: ',' };
    case 3:
      return { group: '', decimal: ',' };
    case 4:
      return { group: "'", decimal: '.' };
    default:
      return { group: ',', decimal: '.' };
  }
}

/** A non-negative number with `decimals` places in a separator style. */
export function formatDigits(n: number, decimals: number, sepStyle: number): string {
  const { group, decimal } = separators(sepStyle);
  const d = Math.max(0, Math.min(15, Math.floor(decimals)));
  const [int, frac] = roundTo(Math.abs(n), d).toFixed(d).split('.');
  const grouped = group ? int!.replace(/\B(?=(\d{3})+(?!\d))/g, group) : int!;
  return frac ? `${grouped}${decimal}${frac}` : grouped;
}

/**
 * AFNumber_Format. negStyle: 0 "-1,234.56", 1 red "1,234.56", 2 "(1,234.56)", 3 red "(1,234.56)".
 * `red` asks for red text. A value that is not a number is shown as it is.
 */
export function numberFormat(value: unknown, decimals: number, sepStyle: number, negStyle: number, currency: string, currencyFirst: boolean): { text: string; red: boolean } {
  const raw = String(value ?? '');
  if (!raw.trim()) return { text: '', red: false };
  const n = makeNumber(value);
  if (n === null) return { text: raw, red: false };
  const digits = formatDigits(n, decimals, sepStyle);
  const money = currency ? (currencyFirst ? `${currency}${digits}` : `${digits}${currency}`) : digits;
  const negative = n < 0 && roundTo(n, decimals) !== 0;
  if (!negative) return { text: money, red: false };
  switch (negStyle) {
    case 1:
      return { text: money, red: true };
    case 2:
      return { text: `(${money})`, red: false };
    case 3:
      return { text: `(${money})`, red: true };
    default:
      return { text: `-${money}`, red: false };
  }
}

/** AFPercent_Format: the value × 100 with a percent sign (before it when `percentFirst`). */
export function percentFormat(value: unknown, decimals: number, sepStyle: number, percentFirst = false): string {
  const raw = String(value ?? '');
  if (!raw.trim()) return '';
  const n = makeNumber(value);
  if (n === null) return raw;
  const digits = formatDigits(n * 100, decimals, sepStyle);
  const sign = n < 0 && roundTo(n * 100, decimals) !== 0 ? '-' : '';
  return percentFirst ? `%${sign}${digits}` : `${sign}${digits}%`;
}

/**
 * AFNumber_Keystroke (and AFPercent_Keystroke): while typing, a sign, digits and one decimal mark
 * of the style; on commit, a whole number. Returns whether the value is accepted, and the value to
 * keep on commit (a decimal comma turned into a point, as Acrobat stores it).
 */
export function numberKeystroke(proposed: string, sepStyle: number, willCommit: boolean): { ok: boolean; value: string } {
  const v = proposed.trim();
  if (!v) return { ok: true, value: proposed };
  const comma = sepStyle === 2 || sepStyle === 3;
  const pattern = comma ? (willCommit ? /^[+-]?(\d+(,\d*)?|,\d+)$/ : /^[+-]?\d*,?\d*$/) : willCommit ? /^[+-]?(\d+(\.\d*)?|\.\d+)$/ : /^[+-]?\d*\.?\d*$/;
  if (!pattern.test(v)) return { ok: false, value: proposed };
  if (willCommit && comma) return { ok: true, value: String(Number(v.replace(',', '.'))) };
  return { ok: true, value: proposed };
}

// --- Dates and times --------------------------------------------------------------------------

/** AFDate_Format's numbered formats. */
export const DATE_FORMATS = ['m/d', 'm/d/yy', 'mm/dd/yy', 'mm/yy', 'd-mmm', 'd-mmm-yy', 'dd-mmm-yy', 'yy-mm-dd', 'mmm-yy', 'mmmm-yy', 'mmm d, yyyy', 'mmmm d, yyyy', 'm/d/yy h:MM tt', 'm/d/yy HH:MM'];
/** AFTime_Format's numbered formats. */
export const TIME_FORMATS = ['HH:MM', 'h:MM tt', 'HH:MM:ss', 'h:MM:ss tt'];

export const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const DATE_TOKENS = ['yyyy', 'yy', 'mmmm', 'mmm', 'mm', 'm', 'dddd', 'ddd', 'dd', 'd', 'HH', 'H', 'hh', 'h', 'MM', 'M', 'ss', 's', 'tt', 't'];

/** A date format split into tokens and literal text (a backslash quotes the next character). */
function dateTokens(format: string): { tok: string | null; text: string }[] {
  const out: { tok: string | null; text: string }[] = [];
  for (let i = 0; i < format.length; ) {
    if (format[i] === '\\' && i + 1 < format.length) {
      out.push({ tok: null, text: format[i + 1]! });
      i += 2;
      continue;
    }
    const tok = DATE_TOKENS.find((t) => format.startsWith(t, i));
    if (tok) {
      out.push({ tok, text: tok });
      i += tok.length;
    } else {
      out.push({ tok: null, text: format[i]! });
      i++;
    }
  }
  return out;
}

const pad = (n: number, w = 2) => String(n).padStart(w, '0');

/** util.printd: a date in a format such as "mm/dd/yyyy" or "h:MM tt" (0, 1 and 2 name Acrobat's fixed formats). */
export function printd(format: string | number, d: Date): string {
  if (format === 0 || format === '0') return `D:${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  if (format === 1 || format === '1') return `${d.getFullYear()}.${pad(d.getMonth() + 1)}.${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  if (format === 2 || format === '2') format = 'm/d/yy h:MM:ss tt';
  return dateTokens(String(format))
    .map(({ tok, text }) => {
      switch (tok) {
        case 'yyyy':
          return String(d.getFullYear());
        case 'yy':
          return pad(d.getFullYear() % 100);
        case 'mmmm':
          return MONTHS[d.getMonth()]!;
        case 'mmm':
          return MONTHS[d.getMonth()]!.slice(0, 3);
        case 'mm':
          return pad(d.getMonth() + 1);
        case 'm':
          return String(d.getMonth() + 1);
        case 'dddd':
          return DAYS[d.getDay()]!;
        case 'ddd':
          return DAYS[d.getDay()]!.slice(0, 3);
        case 'dd':
          return pad(d.getDate());
        case 'd':
          return String(d.getDate());
        case 'HH':
          return pad(d.getHours());
        case 'H':
          return String(d.getHours());
        case 'hh':
          return pad(d.getHours() % 12 || 12);
        case 'h':
          return String(d.getHours() % 12 || 12);
        case 'MM':
          return pad(d.getMinutes());
        case 'M':
          return String(d.getMinutes());
        case 'ss':
          return pad(d.getSeconds());
        case 's':
          return String(d.getSeconds());
        case 'tt':
          return d.getHours() < 12 ? 'am' : 'pm';
        case 't':
          return d.getHours() < 12 ? 'a' : 'p';
        default:
          return text;
      }
    })
    .join('');
}

const WIDTH: Record<string, number> = { yyyy: 4, yy: 2, mm: 2, dd: 2, HH: 2, hh: 2, MM: 2, ss: 2 };

/**
 * Reads a date the way Acrobat's AFParseDateEx does: the numbers in the text fill the format's
 * parts in the format's order (a month may be written as a name), so "3/4/26", "03-04-2026" and
 * "March 4 2026" all read for "mm/dd/yyyy". An ISO date (2026-03-04) always reads. A missing year
 * is this year; two-digit years under 50 are 20xx. Null when it is not a real date.
 */
export function parseDateEx(text: string, format: string | number, now = new Date()): Date | null {
  const t = String(text).trim();
  if (!t) return null;
  const fmt = typeof format === 'number' ? (DATE_FORMATS[format] ?? 'mm/dd/yyyy') : format;
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2}))?)?/.exec(t);
  if (iso) return made(+iso[1]!, +iso[2]!, +iso[3]!, +(iso[4] ?? 0), +(iso[5] ?? 0), +(iso[6] ?? 0));
  const parts = dateTokens(fmt).flatMap(({ tok }) => {
    if (!tok) return [];
    const kind = tok[0] === 'y' ? 'y' : tok[0] === 'm' ? (tok.length >= 3 ? 'mname' : 'm') : tok[0] === 'd' ? (tok.length >= 3 ? 'wday' : 'd') : tok[0] === 'H' || tok[0] === 'h' ? 'H' : tok[0] === 'M' ? 'M' : tok[0] === 's' ? 's' : 't';
    return kind === 'wday' ? [] : [{ kind, tok }];
  });
  const words = t.match(/[A-Za-z]+/g) ?? [];
  let numbers: string[] = [...(t.match(/\d+/g) ?? [])];
  const monthWord = words.map((w) => MONTHS.findIndex((m) => w.length >= 3 && m.toLowerCase().startsWith(w.toLowerCase().slice(0, 3)))).find((i) => i >= 0);
  const numeric = parts.filter((p) => (p.kind === 'm' || p.kind === 'mname' ? monthWord === undefined : p.kind !== 't'));
  // Digits run together ("03042026"): split by the format's widths.
  if (numbers.length === 1 && numeric.length > 1 && numeric.every((p) => WIDTH[p.tok]) && numbers[0]!.length === numeric.reduce((s, p) => s + WIDTH[p.tok]!, 0)) {
    const one = numbers[0]!;
    let at = 0;
    numbers = numeric.map((p) => one.slice(at, (at += WIDTH[p.tok]!)));
  }
  if (!numbers.length && monthWord === undefined) return null;
  if (numbers.length > numeric.length) return null;
  const v: Record<string, number> = {};
  numeric.forEach((p, i) => {
    if (i < numbers.length) v[p.kind === 'mname' ? 'm' : p.kind] = Number(numbers[i]);
  });
  if (monthWord !== undefined) v.m = monthWord + 1;
  const hasDate = parts.some((p) => p.kind === 'y' || p.kind === 'm' || p.kind === 'mname' || p.kind === 'd');
  const hasTime = parts.some((p) => p.kind === 'H');
  // A date part the format has but the text left out: not a date (except the year, which is this year's).
  if (parts.some((p) => (p.kind === 'm' || p.kind === 'mname') && v.m === undefined) || parts.some((p) => p.kind === 'd' && v.d === undefined)) return null;
  if (hasTime && !hasDate && v.H === undefined) return null;
  let year = v.y ?? now.getFullYear();
  const yearText = numbers[numeric.findIndex((p) => p.kind === 'y')] ?? '';
  if (v.y !== undefined && yearText.length <= 2) year += year < 50 ? 2000 : 1900;
  let hour = v.H ?? 0;
  const ampm = words.find((w) => /^(a|am|p|pm)$/i.test(w))?.toLowerCase();
  if (ampm && (hour < 1 || hour > 12)) return null;
  if (ampm?.startsWith('p') && hour < 12) hour += 12;
  else if (ampm?.startsWith('a') && hour === 12) hour = 0;
  return made(year, v.m ?? (hasDate ? 1 : now.getMonth() + 1), v.d ?? (hasDate ? 1 : now.getDate()), hour, v.M ?? 0, v.s ?? 0);
}

/** A local date, or null when the parts do not make one (31 February, 25:00). */
function made(y: number, m: number, d: number, h: number, min: number, s: number): Date | null {
  if (m < 1 || m > 12 || d < 1 || d > 31 || h > 23 || min > 59 || s > 59) return null;
  const date = new Date(y, m - 1, d, h, min, s);
  if (y < 100) date.setFullYear(y);
  if (date.getMonth() !== m - 1 || date.getDate() !== d) return null;
  return date;
}

/** AFDate_FormatEx / AFTime_FormatEx: the value shown in the format; a value that is not a date stays as it is. */
export function dateFormat(value: unknown, format: string | number): string {
  const raw = String(value ?? '');
  if (!raw.trim()) return '';
  const d = parseDateEx(raw, format);
  return d ? printd(typeof format === 'number' ? (DATE_FORMATS[format] ?? 'mm/dd/yyyy') : format, d) : raw;
}

/** AFDate_KeystrokeEx / AFTime_Keystroke on commit: why the value is not a date of the format, or null. */
export function dateProblem(value: string, format: string, fieldName: string): string | null {
  if (!value.trim() || parseDateEx(value, format)) return null;
  return `Invalid date/time: please ensure that the date/time exists. Field [ ${fieldName} ] should match format ${format}`;
}

// --- Special formats: zip codes, phone numbers, social security numbers ------------------------

/** AFSpecial_Format's kinds: 0 zip code, 1 zip + 4, 2 phone number, 3 social security number. */
export const SPECIAL_MASKS = ['99999', '99999-9999', '(999) 999-9999', '999-99-9999'];

/** AFSpecial_Format: the digits laid out in the kind's mask (a phone number of 7 digits as 999-9999). */
export function specialFormat(value: unknown, psf: number): string {
  const raw = String(value ?? '');
  const digits = raw.replace(/\D/g, '');
  if (!digits) return raw;
  const mask = psf === 2 && digits.length <= 7 ? '999-9999' : (SPECIAL_MASKS[psf] ?? '');
  if (!mask) return raw;
  const out = printx(mask, digits);
  return out;
}

/**
 * AFSpecial_Keystroke: while typing, digits (and the mask's own punctuation) up to the kind's
 * length; on commit, exactly the digits the kind needs (a phone number: 7 or 10).
 */
export function specialKeystroke(proposed: string, psf: number, willCommit: boolean): boolean {
  if (!proposed) return true;
  if (/[^\d\s().+-]/.test(proposed)) return false;
  const n = proposed.replace(/\D/g, '').length;
  const need = psf === 0 ? [5] : psf === 1 ? [9] : psf === 2 ? [7, 10] : psf === 3 ? [9] : [];
  if (!need.length) return true;
  return willCommit ? need.includes(n) : n <= Math.max(...need);
}

/**
 * AFSpecial_KeystrokeEx's arbitrary mask: 9 a digit, A a letter, O a letter or digit, X any
 * character, anything else itself; "*" at the end takes the rest. While typing the value must fit
 * the mask so far; on commit it must fill it.
 */
export function maskKeystroke(proposed: string, mask: string, willCommit: boolean): boolean {
  if (!proposed) return true;
  const star = mask.indexOf('*');
  const fixed = star >= 0 ? mask.slice(0, star) : mask;
  const fits = (ch: string, m: string) => (m === '9' ? /\d/.test(ch) : m === 'A' ? /[A-Za-z]/.test(ch) : m === 'O' ? /[A-Za-z0-9]/.test(ch) : m === 'X' ? true : ch === m);
  for (let i = 0; i < proposed.length; i++) {
    if (i >= fixed.length) return star >= 0;
    if (!fits(proposed[i]!, fixed[i]!)) return false;
  }
  return !willCommit || proposed.length >= fixed.length;
}

/**
 * util.printx: lays a value's characters into a mask. 9 takes the next digit, A the next letter,
 * X the next letter or digit, ? the next character, * the rest; > and < upper- and lower-case what
 * follows, = stops changing case; a backslash quotes; anything else is copied.
 */
export function printx(mask: string, value: string): string {
  let out = '';
  let i = 0;
  let caseMode: 'upper' | 'lower' | null = null;
  const take = (ok: (c: string) => boolean): string => {
    while (i < value.length && !ok(value[i]!)) i++;
    return i < value.length ? value[i++]! : '';
  };
  const cased = (c: string) => (caseMode === 'upper' ? c.toUpperCase() : caseMode === 'lower' ? c.toLowerCase() : c);
  for (let k = 0; k < mask.length; k++) {
    const m = mask[k]!;
    if (i >= value.length && /[9AX?*]/.test(m)) break;
    switch (m) {
      case '9':
        out += take((c) => /\d/.test(c));
        break;
      case 'A':
        out += cased(take((c) => /[A-Za-z]/.test(c)));
        break;
      case 'X':
        out += cased(take((c) => /[A-Za-z0-9]/.test(c)));
        break;
      case '?':
        out += cased(take(() => true));
        break;
      case '*':
        out += cased(value.slice(i));
        i = value.length;
        break;
      case '>':
        caseMode = 'upper';
        break;
      case '<':
        caseMode = 'lower';
        break;
      case '=':
        caseMode = null;
        break;
      case '\\':
        if (k + 1 < mask.length) out += mask[++k];
        break;
      default:
        out += m;
    }
  }
  return out;
}

// --- Validation -------------------------------------------------------------------------------

/** AFRange_Validate: why a number is out of range (Acrobat's words), or null if it is in range or blank. */
export function rangeProblem(value: unknown, greater: boolean, min: number, less: boolean, max: number): string | null {
  if (String(value ?? '').trim() === '') return null;
  const n = makeNumber(value);
  if (n === null) return null;
  if (greater && less && (n < min || n > max)) return `Invalid value: must be greater than or equal to ${min} and less than or equal to ${max}.`;
  if (greater && !less && n < min) return `Invalid value: must be greater than or equal to ${min}.`;
  if (less && !greater && n > max) return `Invalid value: must be less than or equal to ${max}.`;
  return null;
}

// --- util.printf ------------------------------------------------------------------------------

/**
 * util.printf: %d, %f, %s and %x, with flags, width and precision. Acrobat's own flag ",n" picks a
 * separator style for numbers (",0" 1,234.56 ... ",4" 1'234.56); without it numbers are not grouped.
 */
/** The longest text util.printf makes (the cap scripts' own strings have): a width of a billion is refused. */
const PRINTF_MAX = 10_000_000;

/**
 * An upper bound on how long util.printf's text will be, worked out from the format and arguments without
 * making it, so the host can count it before it is made.
 */
export function printfSize(format: string, args: unknown[]): number {
  let size = format.length;
  let next = 0;
  for (const m of String(format).matchAll(/%(,\d)?([-+ 0#]*)(\d+)?(?:\.(\d+))?([dfsx%])/g)) {
    if (m[5] === '%') continue;
    const arg = args[next++];
    const width = Number(m[3] ?? 0);
    const body = m[5] === 's' ? String(arg ?? '').length : 400;
    size += Math.max(width, body);
  }
  return size;
}

export function printf(format: string, args: unknown[]): string {
  let next = 0;
  let length = 0;
  const out = String(format).replace(/%(,\d)?([-+ 0#]*)(\d+)?(?:\.(\d+))?([dfsx%])/g, (whole, comma: string | undefined, flags: string, width: string | undefined, prec: string | undefined, conv: string) => {
    if (conv === '%') return '%';
    if (Number(width ?? 0) > PRINTF_MAX) throw new RangeError('util.printf made a string too long to keep.');
    const arg = args[next++];
    let body: string;
    const sepStyle = comma ? Number(comma.slice(1)) : 1;
    if (conv === 's') {
      body = String(arg ?? '');
      if (prec !== undefined) body = body.slice(0, Number(prec));
    } else {
      const n = makeNumber(arg) ?? 0;
      if (conv === 'x') body = Math.trunc(Math.abs(n)).toString(16);
      else if (conv === 'd') body = formatDigits(Math.trunc(Math.abs(n)), 0, sepStyle);
      else body = formatDigits(Math.abs(n), prec === undefined ? 6 : Number(prec), sepStyle);
      if (conv === 'f' && flags.includes('#') && prec === '0') body += separators(sepStyle).decimal;
      const negative = n < 0 && Number(body.replace(/[^\d]/g, '')) !== 0;
      const sign = negative ? '-' : flags.includes('+') ? '+' : flags.includes(' ') ? ' ' : '';
      const w = width ? Number(width) : 0;
      if (flags.includes('0') && !flags.includes('-') && w > sign.length + body.length) body = body.padStart(w - sign.length, '0');
      body = sign + body;
    }
    const w = width ? Number(width) : 0;
    if (body.length < w) body = flags.includes('-') ? body.padEnd(w) : body.padStart(w);
    length += body.length;
    if (length > PRINTF_MAX) throw new RangeError('util.printf made a string too long to keep.');
    return whole && body;
  });
  return out;
}
