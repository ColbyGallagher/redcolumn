import type { QuantityFilter, QuantityResult, QuantityTotal } from '@nb/markup/quantityLink';

/**
 * Live equations in the chat, like spreadsheet cells: `=12.5 * 40`, `total = area(subject: "5/8 GWB") * 1.1`,
 * then `=total * 0.08`. Quantity functions total the takeoff markups through Quantity Link's filters,
 * so the values change as the markups do. Parsed by hand (no eval); errors are codes the UI words.
 */

export type EqError = 'syntax' | 'unknownName' | 'unknownFunction' | 'cycle' | 'divideByZero' | 'mixedUnits' | 'badPages' | 'badArgument' | 'notANumber' | 'dependsOnError';

export type EqValue = { ok: true; value: number; unit: string | null } | { ok: false; error: EqError; detail?: string };

/** Totals for a filter, as Quantity Link works them out (quantityTotal over the document's records). */
export interface EquationContext {
  total(filter: QuantityFilter, total: QuantityTotal): QuantityResult;
}

/** One equation line, as written in a message. */
export interface CellDef {
  id: string;
  source: string;
}

/** A filter argument of a quantity function: `subject: "Door"` or `layer: ["A", "B"]`. */
interface FilterArg {
  key: string;
  values: string[];
}

export type Expr =
  | { k: 'num'; value: number }
  | { k: 'ref'; name: string }
  | { k: 'neg'; a: Expr }
  | { k: 'pct'; a: Expr }
  | { k: 'bin'; op: '+' | '-' | '*' | '/' | '^'; a: Expr; b: Expr }
  | { k: 'math'; fn: MathFn; args: Expr[] }
  | { k: 'qty'; total: QuantityTotal; filter: QuantityFilter };

export interface ParsedCell {
  /** The name a cell defines (`total = ...`), as typed; null for `=...`. */
  name: string | null;
  expr: Expr | null;
  error: EqError | null;
  detail?: string;
  /** Lower-case names of the cells this one reads. */
  refs: string[];
}

type MathFn = 'sum' | 'min' | 'max' | 'round' | 'ceil' | 'floor' | 'abs' | 'sqrt' | 'avg';

const MATH: Record<string, MathFn> = { sum: 'sum', min: 'min', max: 'max', round: 'round', ceil: 'ceil', floor: 'floor', abs: 'abs', sqrt: 'sqrt', avg: 'avg', average: 'avg' };

/** Quantity functions and the Quantity Link total each one asks for. `custom` takes the column name first. */
const QUANTITY: Record<string, QuantityTotal | 'custom'> = {
  area: 'area',
  length: 'length',
  perimeter: 'perimeter',
  wallarea: 'wallArea',
  volume: 'volume',
  count: 'count',
  markups: 'markups',
  cost: 'cost',
  custom: 'custom',
};

/** Filter keys as written, and the QuantityFilter field each fills. */
const FILTER_KEYS: Record<string, keyof QuantityFilter> = {
  subject: 'subjects',
  subjects: 'subjects',
  label: 'labels',
  labels: 'labels',
  layer: 'layers',
  layers: 'layers',
  color: 'colors',
  colors: 'colors',
  colour: 'colors',
  colours: 'colors',
  author: 'authors',
  authors: 'authors',
  status: 'statuses',
  statuses: 'statuses',
  space: 'spaces',
  spaces: 'spaces',
  page: 'pages',
  pages: 'pages',
};

/** Names a cell may not take, since they are function names. */
function isFunctionName(name: string): boolean {
  const n = name.toLowerCase();
  return Object.hasOwn(MATH, n) || Object.hasOwn(QUANTITY, n);
}

class ParseError extends Error {
  constructor(
    readonly code: EqError,
    detail: string,
  ) {
    super(detail);
  }
}

type Token = { t: 'num'; value: number } | { t: 'id'; name: string } | { t: 'str'; value: string } | { t: 'op'; op: string } | { t: 'end' };

const NUMBER = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/;
const IDENT = /^[A-Za-z_]\w*/;

function tokenize(src: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    const rest = src.slice(i);
    const num = NUMBER.exec(rest);
    if (num) {
      out.push({ t: 'num', value: Number(num[0]) });
      i += num[0].length;
      continue;
    }
    const id = IDENT.exec(rest);
    if (id) {
      out.push({ t: 'id', name: id[0] });
      i += id[0].length;
      continue;
    }
    if (c === '"' || c === "'") {
      // A string literal; a backslash escapes the next character.
      let value = '';
      let j = i + 1;
      for (; j < src.length && src[j] !== c; j++) value += src[j] === '\\' && j + 1 < src.length ? src[++j] : src[j];
      if (j >= src.length) throw new ParseError('syntax', 'A string is not closed.');
      out.push({ t: 'str', value });
      i = j + 1;
      continue;
    }
    if ('+-*/^%(),:[]'.includes(c)) {
      out.push({ t: 'op', op: c });
      i++;
      continue;
    }
    throw new ParseError('syntax', `Unexpected "${c}".`);
  }
  out.push({ t: 'end' });
  return out;
}

/** Recursive descent over the tokens: + -, then * /, then unary minus, then ^ (right to left), then %. */
class Parser {
  private at = 0;
  readonly refs = new Set<string>();

  constructor(private readonly tokens: Token[]) {}

  private peek(): Token {
    return this.tokens[this.at]!;
  }

  private isOp(op: string): boolean {
    const t = this.peek();
    return t.t === 'op' && t.op === op;
  }

  private expect(op: string) {
    if (!this.isOp(op)) throw new ParseError('syntax', `Expected "${op}".`);
    this.at++;
  }

  parseAll(): Expr {
    const e = this.add();
    if (this.peek().t !== 'end') throw new ParseError('syntax', 'Unexpected text after the equation.');
    return e;
  }

  private add(): Expr {
    let a = this.mul();
    while (this.isOp('+') || this.isOp('-')) {
      const op = (this.tokens[this.at++] as { op: '+' | '-' }).op;
      a = { k: 'bin', op, a, b: this.mul() };
    }
    return a;
  }

  private mul(): Expr {
    let a = this.unary();
    while (this.isOp('*') || this.isOp('/')) {
      const op = (this.tokens[this.at++] as { op: '*' | '/' }).op;
      a = { k: 'bin', op, a, b: this.unary() };
    }
    return a;
  }

  private unary(): Expr {
    if (this.isOp('-')) {
      this.at++;
      return { k: 'neg', a: this.unary() };
    }
    if (this.isOp('+')) {
      this.at++;
      return this.unary();
    }
    return this.pow();
  }

  private pow(): Expr {
    const a = this.postfix();
    if (!this.isOp('^')) return a;
    this.at++;
    // Right to left, and the exponent may be negative: 2^-1.
    return { k: 'bin', op: '^', a, b: this.unary() };
  }

  private postfix(): Expr {
    let a = this.primary();
    while (this.isOp('%')) {
      this.at++;
      a = { k: 'pct', a };
    }
    return a;
  }

  private primary(): Expr {
    const t = this.peek();
    if (t.t === 'num') {
      this.at++;
      return { k: 'num', value: t.value };
    }
    if (t.t === 'op' && t.op === '(') {
      this.at++;
      const e = this.add();
      this.expect(')');
      return e;
    }
    if (t.t === 'id') {
      this.at++;
      if (this.isOp('(')) return this.call(t.name);
      const name = t.name.toLowerCase();
      if (isFunctionName(name)) throw new ParseError('syntax', `${t.name} needs brackets: ${t.name}(...).`);
      this.refs.add(name);
      return { k: 'ref', name };
    }
    if (t.t === 'str') throw new ParseError('syntax', 'Text can only be a filter value, such as subject: "Door".');
    throw new ParseError('syntax', t.t === 'end' ? 'The equation ends too soon.' : 'Expected a number, a name or a function.');
  }

  private call(name: string): Expr {
    const fn = name.toLowerCase();
    this.expect('(');
    if (Object.hasOwn(MATH, fn)) {
      const args: Expr[] = [];
      if (!this.isOp(')')) {
        do args.push(this.add());
        while (this.isOp(',') && ++this.at);
      }
      this.expect(')');
      const math = MATH[fn]!;
      const one = math === 'ceil' || math === 'floor' || math === 'abs' || math === 'sqrt';
      if (!args.length || (one && args.length !== 1) || (math === 'round' && args.length > 2)) throw new ParseError('badArgument', `${name} takes ${one ? 'one value' : math === 'round' ? 'a value and, optionally, the decimals' : 'one or more values'}.`);
      return { k: 'math', fn: math, args };
    }
    if (!Object.hasOwn(QUANTITY, fn)) throw new ParseError('unknownFunction', `There is no function called ${name}.`);
    let total = QUANTITY[fn]!;
    if (total === 'custom') {
      const col = this.peek();
      if (col.t !== 'str' && col.t !== 'id') throw new ParseError('badArgument', 'custom needs the column name first, such as custom("Hours").');
      this.at++;
      total = `custom:${col.t === 'str' ? col.value : col.name}`;
      if (!this.isOp(')')) this.expect(',');
    }
    const filter: QuantityFilter = {};
    if (!this.isOp(')')) {
      do {
        const arg = this.filterArg();
        const field = FILTER_KEYS[arg.key]!;
        if (field === 'pages') filter.pages = [filter.pages, ...arg.values].filter(Boolean).join(', ');
        else filter[field] = [...(filter[field] ?? []), ...arg.values];
      } while (this.isOp(',') && ++this.at);
    }
    this.expect(')');
    return { k: 'qty', total, filter };
  }

  /** `key: "value"`, `key: ["a", "b"]`; pages may also be a bare number: `page: 3`. */
  private filterArg(): FilterArg {
    const k = this.peek();
    if (k.t !== 'id') throw new ParseError('badArgument', 'Filters are written key: "value", such as subject: "Door".');
    const key = k.name.toLowerCase();
    if (!Object.hasOwn(FILTER_KEYS, key)) throw new ParseError('badArgument', `${k.name} is not a filter. Use subject, label, layer, color, author, status, space or pages.`);
    this.at++;
    this.expect(':');
    const values: string[] = [];
    const one = () => {
      const v = this.peek();
      if (v.t === 'str') values.push(v.value);
      else if (v.t === 'num' && FILTER_KEYS[key] === 'pages') values.push(String(v.value));
      else throw new ParseError('badArgument', `The value of ${k.name} must be text in quotes.`);
      this.at++;
    };
    if (this.isOp('[')) {
      this.at++;
      if (!this.isOp(']')) {
        do one();
        while (this.isOp(',') && ++this.at);
      }
      this.expect(']');
    } else one();
    return { key, values };
  }
}

const NAMED = /^\s*([A-Za-z_]\w*)\s*=(?!=)([\s\S]*)$/;

/** Parses one equation line. Never throws: a problem is in `error`. */
export function parseCell(source: string): ParsedCell {
  let text = source.trim();
  let name: string | null = null;
  if (text.startsWith('=')) text = text.slice(1);
  else {
    const named = NAMED.exec(text);
    if (named) {
      name = named[1]!;
      text = named[2]!.trim().replace(/^=/, '');
    }
  }
  if (name && isFunctionName(name)) return { name, expr: null, error: 'syntax', detail: `${name} is a function name; pick another name.`, refs: [] };
  if (!text.trim()) return { name, expr: null, error: 'syntax', detail: 'The equation is empty.', refs: [] };
  try {
    const parser = new Parser(tokenize(text));
    const expr = parser.parseAll();
    return { name, expr, error: null, refs: [...parser.refs] };
  } catch (err) {
    if (err instanceof ParseError) return { name, expr: null, error: err.code, detail: err.message, refs: [] };
    throw err;
  }
}

class EvalError extends Error {
  constructor(
    readonly code: EqError,
    detail = '',
  ) {
    super(detail);
  }
}

type Num = { value: number; unit: string | null };

/** + and -: the same unit, or one side without a unit. */
function joinUnits(a: string | null, b: string | null): string | null {
  if (a && b && a !== b) throw new EvalError('mixedUnits', `${a} and ${b} cannot be added.`);
  return a ?? b;
}

function finite(n: Num): Num {
  if (!Number.isFinite(n.value)) throw new EvalError('notANumber');
  return n;
}

function evalExpr(e: Expr, lookup: (name: string) => Num, ctx: EquationContext): Num {
  const ev = (x: Expr) => evalExpr(x, lookup, ctx);
  switch (e.k) {
    case 'num':
      return { value: e.value, unit: null };
    case 'ref':
      return lookup(e.name);
    case 'neg': {
      const a = ev(e.a);
      return { value: -a.value, unit: a.unit };
    }
    case 'pct': {
      const a = ev(e.a);
      return { value: a.value / 100, unit: a.unit };
    }
    case 'bin': {
      const a = ev(e.a);
      const b = ev(e.b);
      switch (e.op) {
        case '+':
          return finite({ value: a.value + b.value, unit: joinUnits(a.unit, b.unit) });
        case '-':
          return finite({ value: a.value - b.value, unit: joinUnits(a.unit, b.unit) });
        case '*':
          return finite({ value: a.value * b.value, unit: a.unit && b.unit ? null : (a.unit ?? b.unit) });
        case '/':
          if (b.value === 0) throw new EvalError('divideByZero');
          return finite({ value: a.value / b.value, unit: b.unit ? null : a.unit });
        case '^':
          return finite({ value: a.value ** b.value, unit: null });
      }
      break;
    }
    case 'math': {
      const args = e.args.map(ev);
      const unit = args.slice(1).reduce((u, x) => joinUnits(u, x.unit), args[0]!.unit);
      const values = args.map((x) => x.value);
      const first = args[0]!;
      switch (e.fn) {
        case 'sum':
          return finite({ value: values.reduce((s, v) => s + v, 0), unit });
        case 'avg':
          return finite({ value: values.reduce((s, v) => s + v, 0) / values.length, unit });
        case 'min':
          return { value: Math.min(...values), unit };
        case 'max':
          return { value: Math.max(...values), unit };
        case 'round': {
          const digits = args[1]?.value ?? 0;
          if (!Number.isInteger(digits) || digits < -10 || digits > 10) throw new EvalError('badArgument', 'round takes whole decimals from -10 to 10.');
          const f = 10 ** digits;
          // Through 15 significant digits, so 2.345 rounds to 2.35 despite binary floating point.
          return finite({ value: Math.round(Number((first.value * f).toPrecision(15))) / f, unit: first.unit });
        }
        case 'ceil':
          return { value: Math.ceil(first.value), unit: first.unit };
        case 'floor':
          return { value: Math.floor(first.value), unit: first.unit };
        case 'abs':
          return { value: Math.abs(first.value), unit: first.unit };
        case 'sqrt':
          return finite({ value: Math.sqrt(first.value), unit: null });
      }
      break;
    }
    case 'qty': {
      const r = ctx.total(e.filter, e.total);
      if (!r.ok) throw new EvalError(r.error, r.units?.join(', ') ?? '');
      return finite({ value: r.value, unit: r.unit || null });
    }
  }
  throw new EvalError('syntax');
}

/** Cells in a cycle: Tarjan's strongly connected components, keeping those of 2+ cells or a cell that reads itself. */
function cyclic(edges: readonly number[][]): Set<number> {
  const index: number[] = [];
  const low: number[] = [];
  const onStack = new Set<number>();
  const stack: number[] = [];
  const out = new Set<number>();
  let next = 0;
  const visit = (v: number) => {
    index[v] = low[v] = next++;
    stack.push(v);
    onStack.add(v);
    for (const w of edges[v]!) {
      if (index[w] === undefined) {
        visit(w);
        low[v] = Math.min(low[v]!, low[w]!);
      } else if (onStack.has(w)) low[v] = Math.min(low[v]!, index[w]!);
    }
    if (low[v] !== index[v]) return;
    const scc: number[] = [];
    let w: number;
    do {
      w = stack.pop()!;
      onStack.delete(w);
      scc.push(w);
    } while (w !== v);
    if (scc.length > 1 || edges[v]!.includes(v)) for (const x of scc) out.add(x);
  };
  for (let v = 0; v < edges.length; v++) if (index[v] === undefined) visit(v);
  return out;
}

/**
 * Works out every cell, keyed by its id. A name read by others is its last definition; a cell
 * that reads a cell with an error says so (dependsOnError); every cell of a cycle is a cycle.
 */
export function evaluateCells(cells: readonly CellDef[], ctx: EquationContext): Map<string, EqValue & { name: string | null }> {
  const parsed = cells.map((c) => parseCell(c.source));
  const defined = new Map<string, number>();
  parsed.forEach((p, i) => p.name && defined.set(p.name.toLowerCase(), i));
  const edges = parsed.map((p) => p.refs.flatMap((r) => (defined.has(r) ? [defined.get(r)!] : [])));
  const inCycle = cyclic(edges);
  const results: (EqValue | undefined)[] = [];
  const evaluate = (i: number): EqValue => {
    const known = results[i];
    if (known) return known;
    const p = parsed[i]!;
    let result: EqValue;
    if (p.error || !p.expr) result = { ok: false, error: p.error ?? 'syntax', ...(p.detail ? { detail: p.detail } : {}) };
    else if (inCycle.has(i)) result = { ok: false, error: 'cycle' };
    else {
      const missing = p.refs.find((r) => !defined.has(r));
      const broken = p.refs.find((r) => defined.has(r) && !evaluate(defined.get(r)!).ok);
      if (missing) result = { ok: false, error: 'unknownName', detail: missing };
      else if (broken) result = { ok: false, error: 'dependsOnError', detail: broken };
      else {
        try {
          const n = evalExpr(p.expr, (name) => {
            const v = evaluate(defined.get(name)!) as { value: number; unit: string | null };
            return { value: v.value, unit: v.unit };
          }, ctx);
          result = { ok: true, value: n.value, unit: n.unit };
        } catch (err) {
          if (!(err instanceof EvalError)) throw err;
          result = { ok: false, error: err.code, ...(err.message ? { detail: err.message } : {}) };
        }
      }
    }
    results[i] = result;
    return result;
  };
  const out = new Map<string, EqValue & { name: string | null }>();
  cells.forEach((c, i) => out.set(c.id, { ...evaluate(i), name: parsed[i]!.name }));
  return out;
}

/** A value as the cell shows it: at most 2 decimals, grouped digits, and its unit. Errors as `#code`. */
export function formatValue(v: EqValue, locale?: string): string {
  if (!v.ok) return `#${v.error}`;
  const text = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(v.value === 0 ? 0 : v.value);
  return v.unit ? `${text} ${v.unit}` : text;
}

/** Where an equation is written in a message: a line of a calc block, or an inline code span. */
export interface EquationSpan {
  start: number;
  end: number;
  source: string;
  block: boolean;
}

const FENCE = /^\s*(`{3,}|~{3,})\s*([\w-]*)/;
const CALC_LANGS = new Set(['calc', 'equation', 'equations']);
const INLINE_NAMED = /^[A-Za-z_]\w*\s*=(?!=)(.*)$/;

/** True when inline code reads as an equation: `=...`, or `name = ...` with an operator or a call. */
function inlineEquation(code: string): boolean {
  if (code.startsWith('=')) return code.length > 1;
  const named = INLINE_NAMED.exec(code);
  return !!named && /[+\-*/^%(]/.test(named[1]!);
}

/**
 * The equations in a message's markdown: each non-empty line of a ```calc, ```equation or
 * ```equations block, and inline code such as `=12 * 4` or `total = area() * 1.1`. Other
 * fenced code blocks are left alone.
 */
export function findEquations(text: string): EquationSpan[] {
  const spans: EquationSpan[] = [];
  let fence: { marker: string; calc: boolean } | null = null;
  let at = 0;
  for (const line of text.split('\n')) {
    const start = at;
    at += line.length + 1;
    const open = FENCE.exec(line);
    if (fence) {
      // The fence closes on a line of the same character, at least as long.
      if (open && open[1]![0] === fence.marker[0] && open[1]!.length >= fence.marker.length && !open[2] && !line.slice(open[0].length).trim()) fence = null;
      else if (fence.calc && line.trim()) {
        const lead = line.length - line.trimStart().length;
        spans.push({ start: start + lead, end: start + line.trimEnd().length, source: line.trim(), block: true });
      }
      continue;
    }
    if (open) {
      fence = { marker: open[1]!, calc: CALC_LANGS.has(open[2]!.toLowerCase()) };
      continue;
    }
    for (const m of line.matchAll(/`([^`\n]+)`/g)) {
      const code = m[1]!.trim();
      if (inlineEquation(code)) spans.push({ start: start + m.index!, end: start + m.index! + m[0].length, source: code, block: false });
    }
  }
  return spans;
}
