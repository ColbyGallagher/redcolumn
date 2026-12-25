/**
 * PRC extension schemas (ISO 14739-1, "Schema"): a file written by a newer PRC version may add
 * fields to an entity type, and describes them at the start of the globals and model file
 * sections as a little program per type. After the fields this reader knows, the program reads
 * the added ones (only blocks for versions newer than the one this reader implements), so the
 * reader stays in step with the stream.
 *
 * The evaluator follows the one in prc-rs (MIT licence, Copyright Kristóf Ralovich), ported to
 * TypeScript.
 */
import type { PrcBitReader } from './prcBits.ts';

/** The PRC version whose fields the reader knows; schema blocks for later versions are read. */
export const KNOWN_PRC_VERSION = 8137;

const T = {
  boolean: 0,
  double: 1,
  character: 2,
  unsigned: 3,
  integer: 4,
  string: 5,
  fatherType: 6,
  vector2d: 7,
  vector3d: 8,
  extent1d: 9,
  extent2d: 10,
  extent3d: 11,
  ptrType: 12,
  ptrSurface: 13,
  ptrCurve: 14,
  for: 15,
  simpleFor: 16,
  if: 17,
  else: 18,
  blockStart: 19,
  blockVersion: 20,
  blockEnd: 21,
  valueDeclare: 22,
  valueSet: 23,
  valueDeclareAndSet: 24,
  value: 25,
  valueConstant: 26,
  mult: 29,
  div: 30,
  add: 31,
  sub: 32,
  lt: 33,
  le: 34,
  gt: 35,
  ge: 36,
  eq: 37,
  neq: 38,
  obsolete39: 39,
  obsolete40: 40,
} as const;

/**
 * Limits on what an untrusted file can ask for; real schemas are a few hundred tokens, nested a few
 * levels, and use only the newest few values.
 */
const MAX_TOKENS = 1 << 20;
const MAX_TYPES = 1 << 16;
const MAX_NESTING = 64;
const MAX_FATHERS = 16;
const MAX_VALUES = 1024;

type Value = number | string | number[];

interface State {
  /** The schema's tokens, and the next one to run. */
  tokens: number[];
  pc: number;
  data: Value[];
  vars: Map<number, Value>;
  /** How many instructions are being run inside one another. */
  nesting: number;
  /** Steps the reader has left (shared by every schema run on it). */
  budget: { left: number };
}

/**
 * Steps every schema run on one reader may take together: a schema's loops can repeat steps that
 * read nothing, so the bits alone do not bound them. Real schemas take a few steps per field.
 */
const budgets = new WeakMap<PrcBitReader, { left: number }>();
const budgetOf = (r: PrcBitReader) => {
  let b = budgets.get(r);
  if (!b) budgets.set(r, (b = { left: Math.min(50_000_000, 1_000_000 + 16 * r.remaining()) }));
  return b;
};

export type Schemas = Map<number, number[]>;

/** Reads a Schema: a count, then per entity type its tokens. */
export function readSchemas(r: PrcBitReader): Schemas {
  const out: Schemas = new Map();
  // Each type takes at least its number and its token count, each token at least one bit.
  const count = r.count(2);
  // Empty types add no tokens, so the token limit does not bound them.
  if (count > MAX_TYPES) throw new Error('PRC schema has too many types');
  let total = 0;
  for (let i = 0; i < count; i++) {
    const type = r.uint();
    const n = r.count();
    total += n;
    if (total > MAX_TOKENS) throw new Error('PRC schema is too long');
    const tokens: number[] = [];
    for (let k = 0; k < n; k++) tokens.push(r.uint());
    out.set(type, tokens);
  }
  return out;
}

const scalar = (v: Value | undefined): number => {
  if (typeof v !== 'number') throw new Error('PRC schema expects a number');
  return v;
};

/** Runs the schema of `type`, if the file has one, reading what it describes. */
export function evalSchema(schemas: Schemas, type: number, r: PrcBitReader, depth = 0): void {
  const tokens = schemas.get(type);
  if (!tokens) return;
  if (depth > MAX_FATHERS) throw new Error('PRC schema inherits too deeply');
  const s: State = { tokens, pc: 0, data: [], vars: new Map(), nesting: 0, budget: budgetOf(r) };
  while (s.pc < s.tokens.length) step(schemas, r, s, false, depth);
}

function pop(s: State): number {
  const op = s.tokens[s.pc++];
  if (op === undefined) throw new Error('PRC schema ends early');
  return op;
}

function popData(s: State): Value {
  const v = s.data.pop();
  if (v === undefined) throw new Error('PRC schema has no value to use');
  return v;
}

/** Adds values, dropping the oldest so that a long loop cannot fill memory. */
function push(s: State, ...values: Value[]): void {
  for (const v of values) s.data.push(v);
  if (s.data.length > 2 * MAX_VALUES) s.data.splice(0, s.data.length - MAX_VALUES);
}

/** Runs (or, with `skip`, steps over) one instruction or block. */
function step(schemas: Schemas, r: PrcBitReader, s: State, skip: boolean, depth: number): void {
  if (s.pc >= s.tokens.length) return;
  if (--s.budget.left < 0) throw new Error('PRC schema takes too many steps');
  // Blocks, loops, ifs and operators nest by recursion: bound it before the stack does.
  if (s.nesting >= MAX_NESTING) throw new Error('PRC schema nests too deeply');
  s.nesting++;
  run(schemas, r, s, skip, depth);
  s.nesting--;
}

/** The instruction itself; only `step` calls this. */
function run(schemas: Schemas, r: PrcBitReader, s: State, skip: boolean, depth: number): void {
  const op = pop(s);
  const read = (f: () => Value) => {
    if (!skip) push(s, f());
  };
  const block = (skipBody: boolean) => {
    while (s.pc < s.tokens.length && s.tokens[s.pc] !== T.blockEnd) step(schemas, r, s, skipBody, depth);
    step(schemas, r, s, skip, depth);
  };
  const binary = (f: (a: number, b: number) => number) => {
    step(schemas, r, s, skip, depth);
    step(schemas, r, s, skip, depth);
    if (skip) return;
    const b = scalar(popData(s));
    const a = scalar(popData(s));
    push(s, f(a, b));
  };
  const repeat = (n: number) => {
    // The next instruction or block, n times; all but the last run on values of their own.
    if (!Number.isSafeInteger(n)) throw new Error('PRC schema loop count is not a whole number');
    // With nothing to repeat, a step would return at once and not be counted.
    if (s.pc >= s.tokens.length) throw new Error('PRC schema ends early');
    const at = s.pc;
    const outer = s.data;
    for (let i = 0; i < n - 1; i++) {
      s.pc = at;
      s.data = [];
      try {
        step(schemas, r, s, false, depth);
      } finally {
        const own = s.data;
        s.data = outer;
        push(s, ...own);
      }
    }
    s.pc = at;
    step(schemas, r, s, n <= 0, depth);
  };
  switch (op) {
    case T.boolean:
      return read(() => (r.bit() ? 1 : 0));
    case T.double:
      return read(() => r.double());
    case T.character:
      return read(() => r.char());
    case T.unsigned:
      return read(() => r.uint());
    case T.integer:
      return read(() => r.int());
    case T.string:
      return read(() => r.string());
    case T.fatherType: {
      const father = pop(s);
      if (!skip) evalSchema(schemas, father, r, depth + 1);
      return;
    }
    case T.vector2d:
    case T.extent1d:
      return read(() => [r.double(), r.double()]);
    case T.vector3d:
      return read(() => [r.double(), r.double(), r.double()]);
    case T.extent2d:
      if (!skip) push(s, [r.double(), r.double()], [r.double(), r.double()]);
      return;
    case T.extent3d:
      if (!skip) push(s, [r.double(), r.double(), r.double()], [r.double(), r.double(), r.double()]);
      return;
    case T.for: {
      if (skip) {
        step(schemas, r, s, true, depth);
        step(schemas, r, s, true, depth);
        return;
      }
      step(schemas, r, s, false, depth);
      return repeat(scalar(popData(s)));
    }
    case T.simpleFor:
      if (skip) return step(schemas, r, s, true, depth);
      return repeat(r.int());
    case T.if: {
      const hasElse = () => s.tokens[s.pc] === T.else;
      if (skip) {
        step(schemas, r, s, true, depth);
        step(schemas, r, s, true, depth);
        if (hasElse()) step(schemas, r, s, true, depth);
        return;
      }
      step(schemas, r, s, false, depth);
      const condition = scalar(popData(s)) !== 0;
      step(schemas, r, s, !condition, depth);
      if (hasElse()) step(schemas, r, s, condition, depth);
      return;
    }
    case T.else:
      return step(schemas, r, s, skip, depth);
    case T.blockStart:
      return block(skip);
    case T.blockEnd:
      return;
    case T.blockVersion: {
      const version = pop(s);
      return block(skip || version <= KNOWN_PRC_VERSION);
    }
    case T.valueDeclareAndSet:
    case T.valueSet: {
      const id = pop(s);
      step(schemas, r, s, skip, depth);
      if (!skip) s.vars.set(id, popData(s));
      return;
    }
    case T.valueDeclare:
      pop(s);
      return;
    case T.value: {
      const id = pop(s);
      if (!skip) {
        const v = s.vars.get(id);
        if (v === undefined) throw new Error('PRC schema uses a value it never set');
        push(s, v);
      }
      return;
    }
    case T.valueConstant: {
      const v = pop(s);
      if (!skip) push(s, v);
      return;
    }
    case T.mult:
      return binary((a, b) => a * b);
    case T.div:
      return binary((a, b) => a / b);
    case T.add:
      return binary((a, b) => a + b);
    case T.sub:
      return binary((a, b) => a - b);
    case T.lt:
      return binary((a, b) => Number(a < b));
    case T.le:
      return binary((a, b) => Number(a <= b));
    case T.gt:
      return binary((a, b) => Number(a > b));
    case T.ge:
      return binary((a, b) => Number(a >= b));
    case T.eq:
      return binary((a, b) => Number(a === b));
    case T.neq:
      return binary((a, b) => Number(a !== b));
    case T.obsolete39:
    case T.obsolete40:
      s.pc++;
      return;
    default:
      // Pointers to surfaces, curves or other entities, and anything newer: the stream cannot be followed.
      throw new Error(`PRC schema token ${op} is not supported`);
  }
}
