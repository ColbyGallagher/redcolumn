/**
 * FormCalc, the calculation language of XFA forms (XFA 3.3, chapter "FormCalc Specification"):
 * a parser, an interpreter that runs against a host's form objects, and a compiler to the
 * JavaScript of Acrobat form fields (so a converted form keeps recalculating in any PDF reader).
 *
 * Covered: numbers, strings, null; + - * / (null counts as 0, null when both are null); == <> < <=
 * > >= (and eq ne lt le gt ge), and or not (& |); var, assignment; if/then/elseif/else/endif;
 * while/endwhile; for upto/downto step; foreach in; break, continue; func/endfunc; references
 * (a.b.c, a[2], a[*], $, $form, $record, !name, ..name, properties and method calls); comments
 * (; and //); and the common functions: Abs, Avg, Ceil, Count, Floor, Max, Min, Mod, Round, Sum,
 * Concat, Left, Right, Len, Lower, Upper, Substr, Ltrim, Rtrim, Replace, At, Str, Space, Stuff,
 * HasValue, Exists, Oneof, Within, Choose. Not covered: dates and times, picture-clause
 * formatting (Format, Parse), financial functions, and URL functions.
 */

import type { StepBudget } from './formSandbox';
import { jsLiteral } from './jsLiteral';

export type FcValue = number | string | null;

/** A FormCalc error (a syntax error, Mod by zero, a run that took too long). */
export class FcError extends Error {}

// --- Tokens -----------------------------------------------------------------------------------

type Tok = { t: 'num'; v: number; at: number } | { t: 'str'; v: string; at: number } | { t: 'name'; v: string; at: number } | { t: 'punc'; v: string; at: number } | { t: 'eof'; v: ''; at: number };

const PUNCS = ['..', '==', '<>', '<=', '>=', '<', '>', '=', '+', '-', '*', '/', '&', '|', '.', ',', '(', ')', '[', ']'];
const KEYWORDS = new Set(['and', 'or', 'not', 'eq', 'ne', 'lt', 'le', 'gt', 'ge', 'if', 'then', 'elseif', 'else', 'endif', 'while', 'do', 'endwhile', 'for', 'upto', 'downto', 'step', 'endfor', 'foreach', 'in', 'func', 'endfunc', 'return', 'var', 'break', 'continue', 'null', 'end']);

/** The longest script (characters) and the most tokens in one that are read: scripts come from files that may be hostile. */
export const FC_MAX_SOURCE = 200_000;
export const FC_MAX_TOKENS = 50_000;
/** How deeply a script may nest (parentheses, unary operators, blocks): deeper is refused, not left to overflow the stack. */
export const FC_MAX_DEPTH = 100;

const NUMBER_AT = /(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/y;
const NAME_AT = /[A-Za-z_$!][\w$]*/y;
const HEX4_AT = /[0-9a-fA-F]{4}/y;

function tokenize(src: string): Tok[] {
  if (src.length > FC_MAX_SOURCE) throw new FcError('The script is too long.');
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    // Comments: ; or // to the end of the line.
    if (c === ';' || (c === '/' && src[i + 1] === '/')) {
      while (i < src.length && src[i] !== '\n' && src[i] !== '\r') i++;
      continue;
    }
    const at = i;
    if (out.length >= FC_MAX_TOKENS) throw new FcError('The script is too long.');
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(src[i + 1] ?? ''))) {
      NUMBER_AT.lastIndex = i;
      const m = NUMBER_AT.exec(src)!;
      out.push({ t: 'num', v: Number(m[0]), at });
      i += m[0].length;
    } else if (c === '"') {
      let s = '';
      i++;
      for (;;) {
        if (i >= src.length) throw new FcError('A string is not closed.');
        const ch = src[i]!;
        if (ch === '"') {
          if (src[i + 1] === '"') {
            s += '"';
            i += 2;
            continue;
          }
          i++;
          break;
        }
        if (ch === '\\' && src[i + 1] === 'u' && ((HEX4_AT.lastIndex = i + 2), HEX4_AT.test(src))) {
          s += String.fromCharCode(parseInt(src.slice(i + 2, i + 6), 16));
          i += 6;
          continue;
        }
        s += ch;
        i++;
      }
      out.push({ t: 'str', v: s, at });
    } else if (/[A-Za-z_$!]/.test(c)) {
      NAME_AT.lastIndex = i;
      const m = NAME_AT.exec(src)!;
      out.push({ t: 'name', v: m[0], at });
      i += m[0].length;
    } else {
      const p = PUNCS.find((x) => src.startsWith(x, i));
      if (!p) throw new FcError(`Unexpected "${c}" at character ${i + 1}.`);
      out.push({ t: 'punc', v: p, at });
      i += p.length;
    }
  }
  out.push({ t: 'eof', v: '', at: src.length });
  return out;
}

// --- Syntax tree ------------------------------------------------------------------------------

/** One step of a reference: a name with an optional index (a number expression, or * for all). */
export interface RefPart {
  name: string;
  index: FcNode | '*' | null;
  /** `..name`: a descendant at any depth. */
  deep?: boolean;
}

export type FcNode =
  | { k: 'num'; v: number }
  | { k: 'str'; v: string }
  | { k: 'null' }
  | { k: 'ref'; parts: RefPart[] }
  | { k: 'call'; name: string; args: FcNode[] }
  | { k: 'method'; ref: RefPart[]; name: string; args: FcNode[] }
  | { k: 'unary'; op: string; a: FcNode }
  | { k: 'bin'; op: string; a: FcNode; b: FcNode }
  | { k: 'assign'; target: FcNode; value: FcNode }
  | { k: 'var'; name: string; init: FcNode | null }
  | { k: 'if'; tests: [FcNode, FcNode[]][]; no: FcNode[] | null }
  | { k: 'while'; test: FcNode; body: FcNode[] }
  | { k: 'for'; name: string; from: FcNode; to: FcNode; down: boolean; step: FcNode | null; body: FcNode[] }
  | { k: 'foreach'; name: string; list: FcNode[]; body: FcNode[] }
  | { k: 'func'; name: string; params: string[]; body: FcNode[] }
  | { k: 'block'; body: FcNode[] }
  | { k: 'break' }
  | { k: 'continue' }
  | { k: 'return'; arg: FcNode | null };

const OPS: Record<string, string> = { eq: '==', ne: '<>', lt: '<', le: '<=', gt: '>', ge: '>=', and: '&', or: '|' };

class Parser {
  private i = 0;
  private depth = 0;
  constructor(private readonly toks: Tok[]) {}
  private get tok() {
    return this.toks[this.i]!;
  }
  private kw(v: string) {
    const t = this.tok;
    return t.t === 'name' && t.v.toLowerCase() === v;
  }
  private is(v: string) {
    const t = this.tok;
    return (t.t === 'punc' && t.v === v) || this.kw(v);
  }
  private eat(v: string) {
    if (this.is(v)) {
      this.i++;
      return true;
    }
    return false;
  }
  private expect(v: string) {
    if (!this.eat(v)) this.fail(`Expected "${v}"`);
  }
  /** Runs one level of nesting, refusing a script nested past FC_MAX_DEPTH. */
  private nest<T>(f: () => T): T {
    if (++this.depth > FC_MAX_DEPTH) this.fail('The script is nested too deeply');
    try {
      return f();
    } finally {
      this.depth--;
    }
  }
  private fail(why: string): never {
    const t = this.tok;
    // A token can be a string of any length: show only its start.
    const shown = String(t.v);
    throw new FcError(`${why} at character ${t.at + 1}${t.t === 'eof' ? ' (end of script)' : ` ("${shown.length > 40 ? `${shown.slice(0, 40)}...` : shown}")`}.`);
  }
  private name(): string {
    const t = this.tok;
    if (t.t !== 'name' || KEYWORDS.has(t.v.toLowerCase())) this.fail('Expected a name');
    this.i++;
    return t.v;
  }

  program(): FcNode[] {
    const body = this.list(() => this.tok.t === 'eof');
    return body;
  }

  /** Expressions until one of the closing keywords. */
  private list(done: () => boolean): FcNode[] {
    return this.nest(() => {
      const out: FcNode[] = [];
      while (!done()) {
        if (this.tok.t === 'eof') this.fail('Unexpected end of script');
        out.push(this.expression());
      }
      return out;
    });
  }

  private until(...words: string[]) {
    return this.list(() => words.some((w) => this.kw(w)));
  }

  private expression(): FcNode {
    if (this.eat('var')) {
      const name = this.name();
      return { k: 'var', name, init: this.eat('=') ? this.simple() : null };
    }
    if (this.eat('func')) {
      const name = this.name();
      this.expect('(');
      const params: string[] = [];
      if (!this.eat(')')) {
        do params.push(this.name());
        while (this.eat(','));
        this.expect(')');
      }
      this.expect('do');
      const body = this.until('endfunc');
      this.expect('endfunc');
      return { k: 'func', name, params, body };
    }
    if (this.eat('break')) return { k: 'break' };
    if (this.eat('continue')) return { k: 'continue' };
    if (this.eat('return')) {
      const ends = ['endfunc', 'endif', 'else', 'elseif', 'endwhile', 'endfor', 'end'];
      return { k: 'return', arg: this.tok.t === 'eof' || ends.some((w) => this.kw(w)) ? null : this.simple() };
    }
    const e = this.simple();
    if (this.eat('=')) {
      if (e.k !== 'ref') this.fail('Only a name or a reference can be assigned');
      return { k: 'assign', target: e, value: this.simple() };
    }
    return e;
  }

  private simple(): FcNode {
    return this.nest(() => this.binary(0));
  }

  private static readonly LEVELS: string[][] = [['|'], ['&'], ['==', '<>'], ['<', '<=', '>', '>='], ['+', '-'], ['*', '/']];

  private binary(level: number): FcNode {
    if (level >= Parser.LEVELS.length) return this.unary();
    let left = this.binary(level + 1);
    for (;;) {
      const t = this.tok;
      const raw = t.t === 'punc' ? t.v : t.t === 'name' ? t.v.toLowerCase() : '';
      const op = OPS[raw] ?? raw;
      if (!Parser.LEVELS[level]!.includes(op) || (t.t === 'name' && !OPS[raw])) return left;
      this.i++;
      left = { k: 'bin', op, a: left, b: this.binary(level + 1) };
    }
  }

  private unary(): FcNode {
    return this.nest(() => {
      if (this.eat('-')) return { k: 'unary', op: '-', a: this.unary() };
      if (this.eat('+')) return { k: 'unary', op: '+', a: this.unary() };
      if (this.eat('not')) return { k: 'unary', op: 'not', a: this.unary() };
      return this.primary();
    });
  }

  private primary(): FcNode {
    const t = this.tok;
    if (t.t === 'num') {
      this.i++;
      return { k: 'num', v: t.v };
    }
    if (t.t === 'str') {
      this.i++;
      return { k: 'str', v: t.v };
    }
    if (this.eat('null')) return { k: 'null' };
    if (this.eat('(')) {
      const e = this.simple();
      this.expect(')');
      return e;
    }
    if (this.eat('if')) {
      const tests: [FcNode, FcNode[]][] = [];
      const cond = () => {
        this.expect('(');
        const c = this.simple();
        this.expect(')');
        this.expect('then');
        return c;
      };
      tests.push([cond(), this.until('elseif', 'else', 'endif')]);
      let no: FcNode[] | null = null;
      for (;;) {
        if (this.eat('elseif')) tests.push([cond(), this.until('elseif', 'else', 'endif')]);
        else if (this.eat('else')) no = this.until('endif');
        else break;
      }
      this.expect('endif');
      return { k: 'if', tests, no };
    }
    if (this.eat('while')) {
      this.expect('(');
      const test = this.simple();
      this.expect(')');
      this.expect('do');
      const body = this.until('endwhile');
      this.expect('endwhile');
      return { k: 'while', test, body };
    }
    if (this.eat('for')) {
      const name = this.name();
      this.expect('=');
      const from = this.simple();
      const down = this.eat('downto');
      if (!down) this.expect('upto');
      const to = this.simple();
      const step = this.eat('step') ? this.simple() : null;
      this.expect('do');
      const body = this.until('endfor');
      this.expect('endfor');
      return { k: 'for', name, from, to, down, step, body };
    }
    if (this.eat('foreach')) {
      const name = this.name();
      this.expect('in');
      this.expect('(');
      const list = this.args();
      this.expect('do');
      const body = this.until('endfor');
      this.expect('endfor');
      return { k: 'foreach', name, list, body };
    }
    if (this.eat('do')) {
      const body = this.until('end');
      this.expect('end');
      return { k: 'block', body };
    }
    if (t.t === 'name' && !KEYWORDS.has(t.v.toLowerCase())) return this.reference();
    if (this.is('..')) return this.reference();
    this.fail('Expected a value');
  }

  /** Arguments after "(" up to and including ")". */
  private args(): FcNode[] {
    const out: FcNode[] = [];
    if (this.eat(')')) return out;
    do out.push(this.simple());
    while (this.eat(','));
    this.expect(')');
    return out;
  }

  private index(): FcNode | '*' | null {
    if (!this.eat('[')) return null;
    if (this.eat('*')) {
      this.expect(']');
      return '*';
    }
    const e = this.simple();
    this.expect(']');
    return e;
  }

  private reference(): FcNode {
    const parts: RefPart[] = [];
    if (this.eat('..')) parts.push({ name: this.name(), index: this.index(), deep: true });
    else {
      const first = this.name();
      if (this.eat('(')) return { k: 'call', name: first, args: this.args() };
      parts.push({ name: first, index: this.index() });
    }
    for (;;) {
      if (this.eat('..')) {
        parts.push({ name: this.name(), index: this.index(), deep: true });
        continue;
      }
      if (!this.is('.')) break;
      this.i++;
      if (this.eat('*')) {
        parts.push({ name: '*', index: null });
        continue;
      }
      // A keyword is a fine property name after a dot (a.value, $.presence).
      const t = this.tok;
      if (t.t !== 'name') this.fail('Expected a name');
      this.i++;
      if (this.eat('(')) return { k: 'method', ref: parts, name: t.v, args: this.args() };
      parts.push({ name: t.v, index: this.index() });
    }
    return { k: 'ref', parts };
  }
}

/** Parses a FormCalc script; throws FcError for a syntax error. */
export function parseFormCalc(src: string): FcNode[] {
  try {
    return new Parser(tokenize(src)).program();
  } catch (e) {
    if (e instanceof RangeError) throw new FcError('The script is nested too deeply.');
    throw e;
  }
}

// --- Values -----------------------------------------------------------------------------------

/** Text that is a number. The alternatives cannot overlap, so a long run of digits that is not one fails in linear time. */
const NUMERIC = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

/**
 * Text without the white space at both ends, in time linear in its length (a regex for trailing
 * white space is not). trim() removes exactly the characters that the \s of a regex matches.
 */
function trimEnds(s: string, start = true, end = true): string {
  return start ? (end ? s.trim() : s.trimStart()) : end ? s.trimEnd() : s;
}

/** A number read from a value: null and text that is not a number count as 0. */
export function fcNumber(v: FcValue): number {
  if (v === null) return 0;
  if (typeof v === 'number') return v;
  // Trimmed once: a huge text is not scanned twice.
  const text = v.trim();
  return NUMERIC.test(text) ? Number(text) : 0;
}

/** Whether a value reads as a number (a number, or text that is one). */
function isFcNumeric(v: FcValue): boolean {
  return typeof v === 'number' || (typeof v === 'string' && NUMERIC.test(v.trim()));
}

/**
 * The numbers Max and Min compare: text that is not a number is left out, but a set with none
 * at all counts as 0 (FormCalc User Reference: Max("abc", 15, "Tony Blue") is 15, Max("abc") is 0).
 */
function extremes(a: FcValue[]): number[] | null {
  const v = a.filter((x) => x !== null);
  if (!v.length) return null;
  const nums = v.filter(isFcNumeric).map(fcNumber);
  return nums.length ? nums : [0];
}

/** A value as text: null is "", numbers with up to 11 decimals and no needless zeros. */
export function fcString(v: FcValue): string {
  if (v === null) return '';
  if (typeof v === 'string') return v;
  if (!Number.isFinite(v)) return '';
  if (Number.isInteger(v)) return String(v);
  return String(Number(v.toFixed(11)));
}

function finite(n: number): number {
  if (!Number.isFinite(n)) throw new FcError('The result is not a number (a division by zero?).');
  return n;
}

/** Rounds half away from zero, as FormCalc's Round does (12.345 → 12.35 at 2 places). */
export function fcRound(n: number, places = 0): number {
  const p = Math.max(0, Math.min(12, Math.trunc(places)));
  const f = 10 ** p;
  // The small nudge keeps 1.005 (stored as 1.00499...) rounding to 1.01, as written.
  const r = Math.round(Math.abs(n) * f + 1e-9) / f;
  return n < 0 ? -r : r;
}

export function binaryOp(op: string, a: FcValue, b: FcValue): FcValue {
  switch (op) {
    case '+':
    case '-':
    case '*':
    case '/': {
      if (a === null && b === null) return null;
      const x = fcNumber(a);
      const y = fcNumber(b);
      // Dividing by zero gives 0, the value the FormCalc User Reference names (not an error).
      if (op === '/' && y === 0) return 0;
      return finite(op === '+' ? x + y : op === '-' ? x - y : op === '*' ? x * y : x / y);
    }
    case '==':
    case '<>': {
      let eq: boolean;
      if (a === null || b === null) eq = a === null && b === null;
      else if (typeof a === 'string' && typeof b === 'string') eq = a === b;
      else eq = fcNumber(a) === fcNumber(b);
      return (op === '==') === eq ? 1 : 0;
    }
    case '<':
    case '<=':
    case '>':
    case '>=': {
      if (a === null || b === null) {
        // Nulls compare equal only to each other.
        if (a === null && b === null) return op === '<=' || op === '>=' ? 1 : 0;
        return 0;
      }
      let c: number;
      if (typeof a === 'string' && typeof b === 'string') c = a < b ? -1 : a > b ? 1 : 0;
      else c = fcNumber(a) - fcNumber(b);
      return (op === '<' ? c < 0 : op === '<=' ? c <= 0 : op === '>' ? c > 0 : c >= 0) ? 1 : 0;
    }
    case '&':
      if (a === null && b === null) return null;
      return fcNumber(a) !== 0 && fcNumber(b) !== 0 ? 1 : 0;
    case '|':
      if (a === null && b === null) return null;
      return fcNumber(a) !== 0 || fcNumber(b) !== 0 ? 1 : 0;
  }
  throw new FcError(`Unknown operator "${op}".`);
}

/** The longest string a script may make (as formSandbox.ts allows JavaScript). */
const FC_MAX_STRING = 10_000_000;

/** A length a function is asked to make, refused over the cap before the string is made. */
function fcLength(n: number): number {
  if (n > FC_MAX_STRING) throw new FcError('The script made a string too long to keep and was stopped.');
  return Math.max(0, n);
}

/** The built-in functions, by lower-case name: arguments already flattened to values. */
const BUILTINS: Record<string, (a: FcValue[]) => FcValue> = {
  abs: (a) => (a[0] === null ? null : Math.abs(fcNumber(a[0]!))),
  ceil: (a) => (a[0] === null ? null : Math.ceil(fcNumber(a[0]!))),
  floor: (a) => (a[0] === null ? null : Math.floor(fcNumber(a[0]!))),
  round: (a) => (a[0] === null ? null : fcRound(fcNumber(a[0]!), a[1] === undefined ? 0 : fcNumber(a[1]))),
  mod: (a) => {
    if (a[0] === null || a[1] === null) return null;
    const d = fcNumber(a[1]!);
    if (d === 0) throw new FcError('Division by zero.');
    return fcNumber(a[0]!) % d;
  },
  sum: (a) => {
    const v = a.filter((x) => x !== null);
    return v.length ? v.reduce<number>((s, x) => s + fcNumber(x), 0) : null;
  },
  avg: (a) => {
    const v = a.filter((x) => x !== null);
    return v.length ? v.reduce<number>((s, x) => s + fcNumber(x), 0) / v.length : null;
  },
  count: (a) => a.filter((x) => x !== null).length,
  max: (a) => {
    const v = extremes(a);
    return v ? v.reduce((m, x) => Math.max(m, x)) : null;
  },
  min: (a) => {
    const v = extremes(a);
    return v ? v.reduce((m, x) => Math.min(m, x)) : null;
  },
  concat: (a) => {
    if (a.every((x) => x === null)) return null;
    const parts = a.map(fcString);
    fcLength(parts.reduce((n, p) => n + p.length, 0));
    return parts.join('');
  },
  left: (a) => (a[0] === null || a[0] === undefined ? null : fcString(a[0]).slice(0, Math.max(0, fcNumber(a[1] ?? 0)))),
  right: (a) => {
    if (a[0] === null || a[0] === undefined) return null;
    const s = fcString(a[0]);
    const n = Math.max(0, fcNumber(a[1] ?? 0));
    return n ? s.slice(-n) : '';
  },
  len: (a) => (a[0] === null || a[0] === undefined ? 0 : fcString(a[0]).length),
  lower: (a) => (a[0] === null ? null : fcString(a[0] ?? null).toLowerCase()),
  upper: (a) => (a[0] === null ? null : fcString(a[0] ?? null).toUpperCase()),
  // Substr(s, start, count): start counts from 1; a start before the first character or past the last is taken as that character.
  substr: (a) => {
    if (a[0] === null) return null;
    const s = fcString(a[0] ?? null);
    const start = Math.min(Math.max(0, fcNumber(a[1] ?? 1) - 1), Math.max(0, s.length - 1));
    return s.substr(start, Math.max(0, fcNumber(a[2] ?? 0)));
  },
  ltrim: (a) => (a[0] === null ? null : trimEnds(fcString(a[0] ?? null), true, false)),
  rtrim: (a) => (a[0] === null ? null : trimEnds(fcString(a[0] ?? null), false, true)),
  replace: (a) => {
    if (a[0] === null) return null;
    const s = fcString(a[0] ?? null);
    const find = fcString(a[1] ?? null);
    const to = fcString(a[2] ?? null);
    if (find === '') return s;
    // Only a longer replacement can make the text longer: count the matches first, so a result too long to keep is refused before it is made.
    if (to.length > find.length) {
      let n = 0;
      for (let at = s.indexOf(find); at >= 0; at = s.indexOf(find, at + find.length)) n++;
      fcLength(s.length + n * (to.length - find.length));
    }
    // A function gives the new text as it is ($& and $$ in it mean nothing), and no array of pieces is made.
    return s.replaceAll(find, () => to);
  },
  at: (a) => {
    if (a[0] === null || a[1] === null) return null;
    const sub = fcString(a[1] ?? null);
    return sub === '' ? 1 : fcString(a[0] ?? null).indexOf(sub) + 1;
  },
  space: (a) => ' '.repeat(fcLength(fcNumber(a[0] ?? 0))),
  // Str(n, width = 10, precision = 0): right-aligned in width, "*" when it does not fit.
  str: (a) => {
    if (a[0] === null) return null;
    const w = fcLength(a[1] === undefined ? 10 : fcNumber(a[1]));
    const p = a[2] === undefined ? 0 : Math.max(0, Math.min(15, fcNumber(a[2])));
    const s = fcRound(fcNumber(a[0] ?? 0), p).toFixed(p);
    return s.length > w ? '*'.repeat(Math.max(0, w)) : s.padStart(w, ' ');
  },
  stuff: (a) => {
    if (a[0] === null) return null;
    const s = fcString(a[0] ?? null);
    // Not above 0 (also when not a number) counts as 0, so a NaN never reaches slice, which would read it as the start.
    const above0 = (n: number) => (n > 0 ? n : 0);
    const start = above0(fcNumber(a[1] ?? 1) - 1);
    const put = fcString(a[3] ?? null);
    fcLength(s.length + put.length);
    return s.slice(0, start) + put + s.slice(start + above0(fcNumber(a[2] ?? 0)));
  },
  hasvalue: (a) => (a[0] !== null && a[0] !== undefined && fcString(a[0]).trim() !== '' ? 1 : 0),
  oneof: (a) => {
    const target = a[0] ?? null;
    // The target is read as a number at most once, however many candidates are given: a huge text
    // is not scanned again for each one.
    let targetNumber: number | undefined;
    return a.slice(1).some((x) => {
      if (target === null || x === null) return target === null && x === null;
      if (typeof target === 'string' && typeof x === 'string') return target === x;
      targetNumber ??= fcNumber(target);
      return targetNumber === fcNumber(x);
    })
      ? 1
      : 0;
  },
  within: (a) => {
    if (a[0] === null) return null;
    return binaryOp('>=', a[0]!, a[1] ?? null) === 1 && binaryOp('<=', a[0]!, a[2] ?? null) === 1 ? 1 : 0;
  },
  choose: (a) => {
    if (a[0] === null) return null;
    const n = Math.floor(fcNumber(a[0] ?? null));
    return n >= 1 && n < a.length ? a[n]! : '';
  },
};

/** Functions whose arguments are lists (a[*] spreads into them). */
const AGGREGATES = new Set(['sum', 'avg', 'count', 'max', 'min', 'concat', 'oneof', 'choose']);

/** The names of the built-in functions, for the help page and the tests. */
export const FORMCALC_FUNCTIONS = Object.keys(BUILTINS);

// --- Running ----------------------------------------------------------------------------------

/**
 * What the interpreter needs of the form. Objects are the host's own (form nodes, the host,
 * an instance manager); the interpreter never looks inside them.
 */
export interface FcHost {
  /** The objects a reference's first name stands for, seen from the script's node ([] for none). */
  lookup(name: string, index: number | '*' | null): unknown[];
  /** A child (or children) of an object by name, or null when the name is not a child but a property. */
  child(obj: unknown, name: string, index: number | '*' | null, deep: boolean): unknown[] | null;
  /** A property's value (or an object: `instanceManager`, `host`). */
  get(obj: unknown, prop: string): FcValue | { objects: unknown[] };
  /** Sets a property (`null`: the object's value). */
  set(obj: unknown, prop: string | null, value: FcValue): void;
  /** An object's value (a field's rawValue); null for one that has none. */
  value(obj: unknown): FcValue;
  /** Calls a method of an object. */
  call(obj: unknown, method: string, args: FcValue[]): FcValue | { objects: unknown[] };
}

type Val = FcValue | { objects: unknown[] };
const isObjs = (v: Val): v is { objects: unknown[] } => v !== null && typeof v === 'object';

class Signal {
  constructor(
    readonly kind: 'break' | 'continue' | 'return',
    readonly value: FcValue = null,
  ) {}
}

interface Func {
  params: string[];
  body: FcNode[];
}

/** Runs FormCalc against a host. One instance per script run. */
export class FormCalc {
  private steps = 0;
  private readonly funcs = new Map<string, Func>();
  private depth = 0;

  constructor(
    private readonly host: FcHost,
    private readonly maxSteps = 100_000,
    /** Steps shared with the scripts that started this one, or that it starts (see StepBudget). */
    private readonly budget: StepBudget | null = null,
  ) {}

  /** Runs a script; its value is the value of its last expression. */
  run(src: string | FcNode[]): FcValue {
    const body = typeof src === 'string' ? parseFormCalc(src) : src;
    try {
      return this.block(body, [new Map()]);
    } catch (e) {
      if (e instanceof Signal) {
        if (e.kind === 'return') return e.value;
        throw new FcError(`"${e.kind}" outside a loop.`);
      }
      if (e instanceof RangeError) throw new FcError('The script is nested too deeply.');
      throw e;
    }
  }

  private tick(n = 1) {
    this.steps += n;
    if (this.steps > this.maxSteps) throw new FcError('The script ran too long and was stopped.');
    this.budget?.spend(n);
  }

  private block(body: FcNode[], scopes: Map<string, FcValue>[]): FcValue {
    let last: FcValue = null;
    for (const n of body) last = this.value(this.eval(n, scopes));
    return last;
  }

  private value(v: Val): FcValue {
    return this.charged(isObjs(v) ? (v.objects.length ? this.host.value(v.objects[0]) : null) : v);
  }

  /**
   * A value a script is about to use. Text is read in full wherever it is used (trimmed, searched,
   * compared, read as a number), so it costs a step for every thousand characters: a loop over
   * a 10-million-character string stops after a few passes, however short the answers are.
   * Every built-in's arguments (and every operator's operands) come through here.
   */
  private charged(v: FcValue): FcValue {
    if (typeof v === 'string' && v.length >= 1000) this.tick(Math.floor(v.length / 1000));
    return v;
  }

  private findVar(name: string, scopes: Map<string, FcValue>[]): Map<string, FcValue> | null {
    for (let i = scopes.length - 1; i >= 0; i--) if (scopes[i]!.has(name)) return scopes[i]!;
    return null;
  }

  private indexOf(idx: FcNode | '*' | null, scopes: Map<string, FcValue>[]): number | '*' | null {
    if (idx === null || idx === '*') return idx;
    return Math.trunc(fcNumber(this.value(this.eval(idx, scopes))));
  }

  /** The objects (or a property's value) a reference names. */
  private resolve(parts: RefPart[], scopes: Map<string, FcValue>[]): Val {
    const [first, ...rest] = parts;
    let cur: Val;
    const local = first!.deep ? null : this.findVar(first!.name, scopes);
    if (local && first!.index === null) cur = local.get(first!.name)!;
    else cur = { objects: this.host.lookup(first!.deep ? `..${first!.name}` : first!.name, this.indexOf(first!.index, scopes)) };
    for (const p of rest) {
      if (!isObjs(cur)) return null;
      const idx = this.indexOf(p.index, scopes);
      const kids: unknown[] = [];
      let isChild = false;
      for (const o of cur.objects) {
        const c = this.host.child(o, p.name, idx, !!p.deep);
        if (c) {
          isChild = true;
          // A loop, not push(...c): spreading many thousands of children overflows the stack.
          for (const k of c) kids.push(k);
        }
      }
      if (isChild || !cur.objects.length) cur = { objects: kids };
      else cur = this.host.get(cur.objects[0], p.name);
    }
    return cur;
  }

  /** Values for a function's arguments: a reference to several objects gives each of their values. */
  private spread(args: FcNode[], scopes: Map<string, FcValue>[]): FcValue[] {
    const out: FcValue[] = [];
    for (const a of args) {
      const v = this.eval(a, scopes);
      if (isObjs(v)) for (const o of v.objects) out.push(this.charged(this.host.value(o)));
      else out.push(this.charged(v));
    }
    return out;
  }

  private eval(n: FcNode, scopes: Map<string, FcValue>[]): Val {
    this.tick();
    switch (n.k) {
      case 'num':
        return n.v;
      case 'str':
        return n.v;
      case 'null':
        return null;
      case 'ref':
        return this.resolve(n.parts, scopes);
      case 'unary': {
        const a = this.value(this.eval(n.a, scopes));
        if (n.op === 'not') return a === null ? 1 : fcNumber(a) === 0 ? 1 : 0;
        if (a === null) return null;
        return n.op === '-' ? -fcNumber(a) : fcNumber(a);
      }
      case 'bin':
        return binaryOp(n.op, this.value(this.eval(n.a, scopes)), this.value(this.eval(n.b, scopes)));
      case 'var': {
        const v = n.init ? this.value(this.eval(n.init, scopes)) : '';
        scopes.at(-1)!.set(n.name, v);
        return v;
      }
      case 'assign': {
        const v = this.value(this.eval(n.value, scopes));
        const parts = (n.target as { parts: RefPart[] }).parts;
        if (parts.length === 1 && parts[0]!.index === null && !parts[0]!.deep) {
          const s = this.findVar(parts[0]!.name, scopes);
          if (s) {
            s.set(parts[0]!.name, v);
            return v;
          }
        }
        // a.b.c = v: c is a child (its value is set) or a property of a.b.
        const head = parts.slice(0, -1);
        const last = parts.at(-1)!;
        if (!head.length) {
          for (const o of this.host.lookup(last.deep ? `..${last.name}` : last.name, this.indexOf(last.index, scopes))) this.host.set(o, null, v);
          return v;
        }
        const owner = this.resolve(head, scopes);
        if (!isObjs(owner)) throw new FcError(`Cannot set "${last.name}".`);
        for (const o of owner.objects) {
          const kids = this.host.child(o, last.name, this.indexOf(last.index, scopes), !!last.deep);
          if (kids) for (const k of kids) this.host.set(k, null, v);
          else this.host.set(o, last.name, v);
        }
        return v;
      }
      case 'call': {
        const lower = n.name.toLowerCase();
        if (lower === 'exists') {
          const v = n.args[0] ? this.eval(n.args[0], scopes) : null;
          return isObjs(v) ? (v.objects.length ? 1 : 0) : v === null ? 0 : 1;
        }
        const user = this.funcs.get(lower);
        if (user) return this.callUser(user, this.spread(n.args, scopes), scopes);
        // Own entries only: "constructor" and the like are not functions a script can call.
        const f = Object.hasOwn(BUILTINS, lower) ? BUILTINS[lower] : undefined;
        if (!f) throw new FcError(`The function "${n.name}" is not supported.`);
        // The arguments are charged by the length of their text as they are read (spread and value),
        // before the function scans them. Replace finds and copies, which costs several times a plain scan.
        const args = AGGREGATES.has(lower) ? this.spread(n.args, scopes) : n.args.map((a) => this.value(this.eval(a, scopes)));
        if (lower === 'replace' && typeof args[0] === 'string') this.tick(Math.floor((args[0].length * 3) / 1000));
        const out = f(args);
        if (typeof out === 'string') {
          if (out.length > FC_MAX_STRING) throw new FcError('The script made a string too long to keep and was stopped.');
          this.tick(Math.floor(out.length / 1000));
        }
        return out;
      }
      case 'method': {
        const owner = this.resolve(n.ref, scopes);
        const args = n.args.map((a) => this.value(this.eval(a, scopes)));
        if (!isObjs(owner) || !owner.objects.length) throw new FcError(`Cannot call "${n.name}": the object is not found.`);
        return this.host.call(owner.objects[0], n.name, args);
      }
      case 'if': {
        for (const [test, body] of n.tests) if (fcNumber(this.value(this.eval(test, scopes))) !== 0) return this.block(body, scopes);
        return n.no ? this.block(n.no, scopes) : null;
      }
      case 'block':
        return this.block(n.body, [...scopes, new Map()]);
      case 'while': {
        let last: FcValue = null;
        while (fcNumber(this.value(this.eval(n.test, scopes))) !== 0) {
          this.tick();
          const r = this.loopBody(n.body, scopes);
          if (r === 'break') break;
          if (r !== 'continue') last = r;
        }
        return last;
      }
      case 'for': {
        const from = fcNumber(this.value(this.eval(n.from, scopes)));
        const to = fcNumber(this.value(this.eval(n.to, scopes)));
        const step = n.step ? fcNumber(this.value(this.eval(n.step, scopes))) : 1;
        // Not "step <= 0": a step that is not a number is neither more nor less than 0, and must fail too.
        if (!(step > 0)) throw new FcError('A for loop\'s step must be more than 0.');
        const inner = new Map<string, FcValue>();
        const all = [...scopes, inner];
        let last: FcValue = null;
        for (let i = from; n.down ? i >= to : i <= to; i += n.down ? -step : step) {
          this.tick();
          inner.set(n.name, i);
          const r = this.loopBody(n.body, all);
          if (r === 'break') break;
          if (r !== 'continue') last = r;
          i = fcNumber(inner.get(n.name) ?? i);
        }
        return last;
      }
      case 'foreach': {
        const inner = new Map<string, FcValue>();
        const all = [...scopes, inner];
        let last: FcValue = null;
        for (const v of this.spread(n.list, scopes)) {
          this.tick();
          inner.set(n.name, v);
          const r = this.loopBody(n.body, all);
          if (r === 'break') break;
          if (r !== 'continue') last = r;
        }
        return last;
      }
      case 'func':
        this.funcs.set(n.name.toLowerCase(), { params: n.params, body: n.body });
        return null;
      case 'break':
        throw new Signal('break');
      case 'continue':
        throw new Signal('continue');
      case 'return':
        throw new Signal('return', n.arg ? this.value(this.eval(n.arg, scopes)) : null);
    }
  }

  private loopBody(body: FcNode[], scopes: Map<string, FcValue>[]): FcValue | 'break' | 'continue' {
    try {
      return this.block(body, [...scopes, new Map()]);
    } catch (e) {
      if (e instanceof Signal && e.kind !== 'return') return e.kind;
      throw e;
    }
  }

  private callUser(f: Func, args: FcValue[], scopes: Map<string, FcValue>[]): FcValue {
    if (++this.depth > 100) throw new FcError('Functions call each other too deeply.');
    try {
      const own = new Map<string, FcValue>(f.params.map((p, i) => [p, args[i] ?? null]));
      return this.block(f.body, [scopes[0]!, own]);
    } catch (e) {
      if (e instanceof Signal && e.kind === 'return') return e.value;
      throw e;
    } finally {
      this.depth--;
    }
  }
}

/** Runs a FormCalc script against a host: its value, or throws FcError. */
export function runFormCalc(src: string, host: FcHost): FcValue {
  return new FormCalc(host).run(src);
}

// --- Compiling to Acrobat JavaScript ----------------------------------------------------------

/**
 * What a reference is, when the form is fixed (a converted form): JavaScript that reads it (one
 * expression per object), JavaScript that writes it, or null when it cannot be compiled.
 */
export interface FcStatic {
  read: string[];
  /** JavaScript statement that sets it to the value in `__v`, or null if it cannot be set. */
  write: string | null;
}

/** JavaScript for FormCalc's semantics, each helper with the helpers it uses. */
const PRELUDE: Record<string, [string, string[]]> = {
  __tr: ['function __tr(s){var a=0,b=s.length;while(a<b&&/\\s/.test(s.charAt(a)))a++;while(b>a&&/\\s/.test(s.charAt(b-1)))b--;return s.substring(a,b);}', []],
  __n: ['function __n(v){if(v===null||v===undefined)return 0;if(typeof v=="number")return v;var s=__tr(String(v));return /^[+-]?(\\d+(\\.\\d*)?|\\.\\d+)([eE][+-]?\\d+)?$/.test(s)?Number(s):0;}', ['__tr']],
  __s: ['function __s(v){if(v===null||v===undefined)return "";if(typeof v=="number"){if(!isFinite(v))return "";return String(Math.round(v)==v?v:Number(v.toFixed(11)));}return String(v);}', []],
  __ar: ['function __ar(o,a,b){if(a===null&&b===null)return null;var x=__n(a),y=__n(b),r;if(o=="+")r=x+y;else if(o=="-")r=x-y;else if(o=="*")r=x*y;else r=y==0?0:x/y;return r;}', ['__n']],
  __eq: ['function __eq(a,b){if(a===null||b===null)return a===null&&b===null;if(typeof a=="string"&&typeof b=="string")return a==b;return __n(a)==__n(b);}', ['__n']],
  __cmp: ['function __cmp(o,a,b){if(a===null||b===null){if(a===null&&b===null)return (o=="<="||o==">=")?1:0;return 0;}var c=(typeof a=="string"&&typeof b=="string")?(a<b?-1:a>b?1:0):__n(a)-__n(b);return (o=="<"?c<0:o=="<="?c<=0:o==">"?c>0:c>=0)?1:0;}', ['__n']],
  __t: ['function __t(v){return __n(v)!=0;}', ['__n']],
  __nn: ['function __nn(l){var o=[];for(var i=0;i<l.length;i++)if(l[i]!==null&&l[i]!==undefined)o.push(l[i]);return o;}', []],
  __round: ['function __round(n,p){p=Math.max(0,Math.min(12,Math.floor(p)));var f=Math.pow(10,p);var r=Math.round(Math.abs(n)*f+1e-9)/f;return n<0?-r:r;}', []],
  sum: ['function __f_sum(l){l=__nn(l);if(!l.length)return null;var s=0;for(var i=0;i<l.length;i++)s+=__n(l[i]);return s;}', ['__nn', '__n']],
  avg: ['function __f_avg(l){l=__nn(l);if(!l.length)return null;var s=0;for(var i=0;i<l.length;i++)s+=__n(l[i]);return s/l.length;}', ['__nn', '__n']],
  count: ['function __f_count(l){return __nn(l).length;}', ['__nn']],
  __ex: ['function __ex(l){l=__nn(l);if(!l.length)return null;var o=[];for(var i=0;i<l.length;i++)if(typeof l[i]=="number"||/^[+-]?(\\d+(\\.\\d*)?|\\.\\d+)([eE][+-]?\\d+)?$/.test(__tr(String(l[i]))))o.push(__n(l[i]));return o.length?o:[0];}', ['__nn', '__n', '__tr']],
  max: ['function __f_max(l){l=__ex(l);if(!l)return null;var m=l[0];for(var i=1;i<l.length;i++)m=Math.max(m,l[i]);return m;}', ['__ex']],
  min: ['function __f_min(l){l=__ex(l);if(!l)return null;var m=l[0];for(var i=1;i<l.length;i++)m=Math.min(m,l[i]);return m;}', ['__ex']],
  concat: ['function __f_concat(l){var any=false,s="";for(var i=0;i<l.length;i++){if(l[i]!==null)any=true;s+=__s(l[i]);}return any?s:null;}', ['__s']],
  abs: ['function __f_abs(l){return l[0]===null?null:Math.abs(__n(l[0]));}', ['__n']],
  ceil: ['function __f_ceil(l){return l[0]===null?null:Math.ceil(__n(l[0]));}', ['__n']],
  floor: ['function __f_floor(l){return l[0]===null?null:Math.floor(__n(l[0]));}', ['__n']],
  round: ['function __f_round(l){return l[0]===null?null:__round(__n(l[0]),l.length>1?__n(l[1]):0);}', ['__n', '__round']],
  mod: ['function __f_mod(l){if(l[0]===null||l[1]===null)return null;var d=__n(l[1]);if(d==0)throw "Division by zero.";return __n(l[0])%d;}', ['__n']],
  left: ['function __f_left(l){return l[0]===null?null:__s(l[0]).slice(0,Math.max(0,__n(l[1])));}', ['__s', '__n']],
  right: ['function __f_right(l){if(l[0]===null)return null;var s=__s(l[0]),n=Math.max(0,__n(l[1]));return n?s.slice(-n):"";}', ['__s', '__n']],
  len: ['function __f_len(l){return l[0]===null?0:__s(l[0]).length;}', ['__s']],
  lower: ['function __f_lower(l){return l[0]===null?null:__s(l[0]).toLowerCase();}', ['__s']],
  upper: ['function __f_upper(l){return l[0]===null?null:__s(l[0]).toUpperCase();}', ['__s']],
  hasvalue: ['function __f_hasvalue(l){return (l[0]!==null&&__s(l[0]).replace(/\\s+/g,"")!="")?1:0;}', ['__s']],
};

/** The value FormCalc would store: a number with no float noise (0.1 + 0.2 is 0.3). */
const STORE = 'function __st(v){if(v===null||v===undefined)return "";if(typeof v=="number"){if(!isFinite(v))return "";return Number(v.toFixed(11));}return v;}';

class Compiler {
  readonly used = new Set<string>();
  private readonly vars = new Set<string>();
  private tmp = 0;
  constructor(private readonly resolveStatic: (parts: RefPart[]) => FcStatic | null) {}

  private use(name: string) {
    if (this.used.has(name)) return;
    this.used.add(name);
    for (const d of PRELUDE[name]![1]) this.use(d);
  }

  private fail(): never {
    throw new FcError('not compiled');
  }

  private staticParts(parts: RefPart[]): RefPart[] {
    // Only literal indices can be fixed in advance.
    return parts.map((p) => (p.index === null || p.index === '*' ? p : p.index.k === 'num' ? p : this.fail()));
  }

  /** Statements that leave the list's value in `target`. */
  stmts(body: FcNode[], target: string): string {
    return body.map((n) => this.stmt(n, target)).join('');
  }

  private stmt(n: FcNode, target: string): string {
    switch (n.k) {
      case 'if': {
        let s = '';
        n.tests.forEach(([test, body], i) => {
          this.use('__t');
          s += `${i ? 'else ' : ''}if(__t(${this.expr(test)})){${this.stmts(body, target)}}`;
        });
        if (n.no) s += `else{${this.stmts(n.no, target)}}`;
        else s += `else{${target}=null;}`;
        return s;
      }
      case 'while':
        this.use('__t');
        return `while(__t(${this.expr(n.test)})){${this.stmts(n.body, target)}}`;
      case 'for': {
        this.use('__n');
        const v = this.var(n.name);
        const to = `__to${this.tmp++}`;
        const step = `__sp${this.tmp++}`;
        this.vars.add(to);
        this.vars.add(step);
        // A step that is not more than 0 (or not a number) never ends the loop: stop, as the interpreter does.
        return `${to}=__n(${this.expr(n.to)});${step}=${n.step ? `__n(${this.expr(n.step)})` : '1'};if(!(${step}>0))throw "A for loop's step must be more than 0.";for(${v}=__n(${this.expr(n.from)});${v}${n.down ? '>=' : '<='}${to};${v}${n.down ? '-' : '+'}=${step}){${this.stmts(n.body, target)}}`;
      }
      case 'foreach': {
        const v = this.var(n.name);
        const l = `__l${this.tmp++}`;
        const i = `__i${this.tmp++}`;
        this.vars.add(l);
        this.vars.add(i);
        return `${l}=${this.list(n.list)};for(${i}=0;${i}<${l}.length;${i}++){${v}=${l}[${i}];${this.stmts(n.body, target)}}`;
      }
      case 'block':
        return this.stmts(n.body, target);
      case 'break':
        return 'break;';
      case 'continue':
        return 'continue;';
      case 'var':
        return `${target}=${this.var(n.name)}=${n.init ? this.expr(n.init) : '""'};`;
      case 'assign': {
        const value = this.expr(n.value);
        const parts = (n.target as { parts: RefPart[] }).parts;
        const local = this.local(parts);
        if (local) return `${target}=${local}=${value};`;
        const ref = this.resolveStatic(this.staticParts(parts));
        if (!ref?.write) this.fail();
        return `__v=${value};${ref.write}${target}=__v;`;
      }
      case 'func':
      case 'return':
        return this.fail();
      default:
        return `${target}=${this.expr(n)};`;
    }
  }

  private var(name: string): string {
    // A name that is not a JavaScript identifier ("!x" reads as a name in FormCalc) cannot be compiled.
    if (!/^[A-Za-z_$][\w$]*$/.test(name)) this.fail();
    const v = `v_${name}`;
    this.vars.add(v);
    return v;
  }

  /**
   * The JavaScript variable a reference names when it is a local variable: a name alone, as the
   * interpreter's resolve() has it (a[0], a[*] and ..a are the form's, even where a local a exists).
   */
  private local(parts: RefPart[]): string | null {
    const p = parts[0]!;
    return parts.length === 1 && p.index === null && !p.deep && this.vars.has(`v_${p.name}`) ? `v_${p.name}` : null;
  }

  /** A list of values for an aggregate: references spread. */
  private list(args: FcNode[]): string {
    const parts = args.map((a) => {
      if (a.k === 'ref' && !this.local(a.parts)) {
        const r = this.resolveStatic(this.staticParts(a.parts));
        if (!r) this.fail();
        return `[${r.read.join(',')}]`;
      }
      return `[${this.expr(a)}]`;
    });
    return parts.length === 1 ? parts[0]! : `[].concat(${parts.join(',')})`;
  }

  expr(n: FcNode): string {
    switch (n.k) {
      case 'num':
        return String(n.v);
      case 'str':
        return jsLiteral(n.v);
      case 'null':
        return 'null';
      case 'ref': {
        const local = this.local(n.parts);
        if (local) return local;
        const r = this.resolveStatic(this.staticParts(n.parts));
        if (!r) this.fail();
        return r.read[0] ?? 'null';
      }
      case 'unary': {
        const a = this.expr(n.a);
        if (n.op === 'not') {
          this.use('__t');
          // The operand is written once (writing it twice doubles the code at every nested not, and runs it twice).
          // __t(null) is false, so a null operand gives 1 here, as it does in the interpreter.
          return `(__t(${a})?0:1)`;
        }
        this.use('__n');
        const t = `__u${this.tmp++}`;
        this.vars.add(t);
        return `((${t}=${a})===null?null:${n.op}__n(${t}))`;
      }
      case 'bin': {
        const a = this.expr(n.a);
        const b = this.expr(n.b);
        if (['+', '-', '*', '/'].includes(n.op)) {
          this.use('__ar');
          return `__ar("${n.op}",${a},${b})`;
        }
        if (n.op === '==' || n.op === '<>') {
          this.use('__eq');
          return `(__eq(${a},${b})${n.op === '==' ? '' : '==false'}?1:0)`;
        }
        if (n.op === '&' || n.op === '|') {
          this.use('__t');
          const x = `__a${this.tmp++}`;
          const y = `__b${this.tmp++}`;
          this.vars.add(x);
          this.vars.add(y);
          return `(${x}=${a},${y}=${b},${x}===null&&${y}===null?null:(__t(${x})${n.op === '&' ? '&&' : '||'}__t(${y}))?1:0)`;
        }
        this.use('__cmp');
        return `__cmp("${n.op}",${a},${b})`;
      }
      case 'call': {
        const lower = n.name.toLowerCase();
        // Only the built-ins: not the helpers the output uses (__n, __tr...), nor names an object has ("constructor").
        if (!Object.hasOwn(PRELUDE, lower) || lower.startsWith('__')) this.fail();
        this.use(lower);
        return `__f_${lower}(${AGGREGATES.has(lower) ? this.list(n.args) : `[${n.args.map((a) => this.expr(a)).join(',')}]`})`;
      }
      case 'if':
      case 'block':
      case 'while':
      case 'for':
      case 'foreach': {
        const t = `__r${this.tmp++}`;
        this.vars.add(t);
        return `(function(){${t}=null;${this.stmt(n, t)}return ${t};})()`;
      }
      default:
        return this.fail();
    }
  }

  declarations(): string {
    return this.vars.size ? `var ${[...this.vars].join(',')};` : '';
  }
}

/**
 * A FormCalc calculate script as the JavaScript of an Acrobat calculate action: the field's new
 * value goes in `event.value`. References are fixed by `resolveStatic` (the form no longer
 * changes shape). Null when the script uses something that cannot be compiled (a method call, a
 * user function, a computed index, a function outside the common set).
 */
export function compileFormCalc(src: string, resolveStatic: (parts: RefPart[]) => FcStatic | null): string | null {
  let body: FcNode[];
  try {
    body = parseFormCalc(src);
  } catch {
    return null;
  }
  const c = new Compiler(resolveStatic);
  let code: string;
  try {
    code = c.stmts(body, '__r');
  } catch {
    return null;
  }
  const helpers = [...c.used].map((k) => PRELUDE[k]![0]).join('\n');
  return `${helpers}\n${STORE}\nvar __r=null,__v;${c.declarations()}\n${code}\nevent.value=__st(__r);`;
}
