import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PrcBitReader, PrcBitWriter } from './prcBits.ts';
import { evalSchema, readSchemas } from './prcSchema.ts';
import {
  huffmanDecode,
  readBools,
  readCompressedIndices,
  readCompressedIntegers,
  readFloatAsBytes,
  readValueArray,
  readVariableInteger,
  writeCompressedIndices,
  writeCompressedIntegers,
  writeFloatAsBytes,
  writeValueArray,
} from './prcArrays.ts';

/** A reader holding a schema for entity type 2 with `tokens`, then `data`. */
function schemaReader(tokens: number[], data: (w: PrcBitWriter) => void) {
  const w = new PrcBitWriter().uint(1).uint(2).uint(tokens.length);
  for (const t of tokens) w.uint(t);
  data(w);
  const r = new PrcBitReader(w.finish());
  return { r, schemas: readSchemas(r) };
}

// Tokens: 3 unsigned, 15 for, 16 simple for, 19 block start, 21 block end, 26 constant.

test('a simple for reads its body as many times as the integer before it says', () => {
  const { r, schemas } = schemaReader([16, 3], (w) => w.int(3).uint(1).uint(2).uint(3).uint(42));
  evalSchema(schemas, 2, r);
  assert.equal(r.uint(), 42);
});

test('a for over a constant repeats a whole block, each time from its start', () => {
  // for 2: { unsigned, unsigned } reads four unsigned integers.
  const { r, schemas } = schemaReader([15, 26, 2, 19, 3, 3, 21], (w) => w.uint(1).uint(2).uint(3).uint(4).uint(42));
  evalSchema(schemas, 2, r);
  assert.equal(r.uint(), 42);
});

test('a loop of millions of steps that read nothing is stopped, not run', () => {
  // for 3000000: constant 5. Nothing is read, so only a step limit can stop it.
  const { r, schemas } = schemaReader([15, 26, 3_000_000, 26, 5], (w) => w.uint(42));
  assert.throws(() => evalSchema(schemas, 2, r), /too many steps/);
});

// Tokens used below as well: 17 if, 6 father type, 20 block version, 31 add.

test('a loop with nothing left to repeat is refused, however many times it says', () => {
  // simple for, at the end of the schema: the steps it would take read and count nothing.
  const { r, schemas } = schemaReader([16], (w) => w.int(2147483647));
  assert.throws(() => evalSchema(schemas, 2, r), /ends early/);
  const over = schemaReader([15, 26, 4294967295], () => {});
  assert.throws(() => evalSchema(over.schemas, 2, over.r), /ends early/);
});

test('a loop count that is not a whole number is refused', () => {
  // for (a double read from the data): 3.
  for (const n of [Infinity, NaN, 2.5]) {
    const { r, schemas } = schemaReader([15, 1, 3], (w) => w.double(n).uint(1));
    assert.throws(() => evalSchema(schemas, 2, r), /whole number/);
  }
});

test('a long loop that leaves a value each time does not keep them all', () => {
  // for 100000: constant 5. Then take values back, one per 23 0 22 0: set a variable from the
  // stack after an instruction that leaves nothing.
  const take = (n: number) => schemaReader([15, 26, 100_000, 26, 5, ...Array.from({ length: n }, () => [23, 0, 22, 0]).flat()], () => {});
  const newest = take(1024);
  assert.doesNotThrow(() => evalSchema(newest.schemas, 2, newest.r));
  const older = take(2049);
  assert.throws(() => evalSchema(older.schemas, 2, older.r), /no value to use/);
});

/** A reader holding the schemas of entity types 0, 1, 2 and so on, then the unsigned integers 5 and 42. */
function chainReader(types: number[][]) {
  const w = new PrcBitWriter().uint(types.length);
  types.forEach((tokens, type) => {
    w.uint(type).uint(tokens.length);
    for (const t of tokens) w.uint(t);
  });
  const r = new PrcBitReader(w.uint(5).uint(42).finish());
  return { r, schemas: readSchemas(r) };
}

test('a type may have 16 fathers, one above another, not 17', () => {
  // Each type's father is the next one; the last reads an unsigned.
  const chain = (fathers: number) => chainReader([...Array.from({ length: fathers }, (_, i) => [6, i + 1]), [3]]);
  const most = chain(16);
  evalSchema(most.schemas, 0, most.r);
  assert.equal(most.r.uint(), 42);
  const over = chain(17);
  assert.throws(() => evalSchema(over.schemas, 0, over.r), /inherits too deeply/);
});

test('instructions may nest 64 deep, not 65', () => {
  // Each else (18) runs the next instruction inside it; the innermost reads an unsigned.
  const nested = (depth: number) => chainReader([[...new Array<number>(depth - 1).fill(18), 3]]);
  const most = nested(64);
  evalSchema(most.schemas, 0, most.r);
  assert.equal(most.r.uint(), 42);
  const over = nested(65);
  assert.throws(() => evalSchema(over.schemas, 0, over.r), /nests too deeply/);
});

test('every schema run on one reader takes its steps from the same limit', () => {
  const { r, schemas } = schemaReader([15, 26, 600_000, 26, 5], () => {});
  evalSchema(schemas, 2, r);
  assert.throws(() => evalSchema(schemas, 2, r), /too many steps/);
});

test('a schema of up to 65536 types is read, not more', () => {
  const types = (count: number) => {
    const w = new PrcBitWriter().uint(count);
    for (let i = 0; i < count; i++) w.uint(i).uint(0);
    return new PrcBitReader(w.finish());
  };
  assert.equal(readSchemas(types(65536)).size, 65536);
  assert.throws(() => readSchemas(types(65537)), /too many types/);
});

test('deeply nested blocks, ifs and operators are refused before the stack overflows', () => {
  for (const op of [19, 18, 31, 17]) {
    const { r, schemas } = schemaReader(new Array(100_000).fill(op), () => {});
    assert.throws(() => evalSchema(schemas, 2, r), /nests too deeply/);
  }
});

test('a type that is its own father is refused', () => {
  const once = schemaReader([6, 2], () => {});
  assert.throws(() => evalSchema(once.schemas, 2, once.r), /inherits too deeply/);
  // Twice over, the calls would double at every level.
  const twice = schemaReader([6, 2, 6, 2], () => {});
  assert.throws(() => evalSchema(twice.schemas, 2, twice.r), /inherits too deeply/);
});

test('a schema that claims more types or tokens than its data holds, or too many tokens, is refused', () => {
  const types = new PrcBitWriter().uint(4294967295).finish();
  assert.throws(() => readSchemas(new PrcBitReader(types)), /past the end/);
  const tokens = new PrcBitWriter().uint(1).uint(2).uint(4294967295).finish();
  assert.throws(() => readSchemas(new PrcBitReader(tokens)), /past the end/);
  const long = new PrcBitWriter().uint(1).uint(2).uint((1 << 20) + 1);
  for (let i = 0; i <= 1 << 20; i++) long.uint(0);
  assert.throws(() => readSchemas(new PrcBitReader(long.finish())), /too long/);
});

test('every truncation of a schema and its data ends in an error', () => {
  const w = new PrcBitWriter().uint(1).uint(2).uint(4);
  w.uint(15).uint(26).uint(2).uint(5).string('Bracket').string('Plate');
  const full = w.finish();
  const read = (bytes: Uint8Array) => {
    const r = new PrcBitReader(bytes);
    evalSchema(readSchemas(r), 2, r);
  };
  assert.doesNotThrow(() => read(full));
  for (let n = 0; n < full.length; n++) assert.throws(() => read(full.subarray(0, n)), Error);
});

/** Repeatable random numbers below `n`. */
function random(seed: number) {
  return (n: number) => (seed = (seed * 1103515245 + 12345) % 2 ** 31) % n;
}

test('random schemas over random data end, with a value or an error', () => {
  const next = random(11);
  for (let i = 0; i < 2000; i++) {
    const tokens = Array.from({ length: 1 + next(40) }, () => next(42));
    const { r, schemas } = schemaReader(tokens, (w) => {
      for (let k = 0; k < 64; k++) w.char(next(256));
    });
    try {
      evalSchema(schemas, 2, r);
    } catch (e) {
      // A RangeError would be a stack or array limit reached, which the schema limits must prevent.
      assert.ok(e instanceof Error && !(e instanceof RangeError), String(e));
    }
  }
});

// ---- Compressed arrays --------------------------------------------------------------------------

test('compressed and plain arrays read back as written', () => {
  const chars = [3, 3, 0, 255, 3, 7];
  const integers = [0, 1, -1, 1000, -70000, 2 ** 30 - 1];
  const indices = [5, 6, 7, 3, 100, 100];
  const w = new PrcBitWriter();
  writeValueArray(w, chars, 8);
  writeValueArray(w, chars, 8, { compressed: false });
  writeValueArray(w, [-2, -2, 5], 16, { short: true });
  writeValueArray(w, [], 8);
  writeCompressedIntegers(w, integers);
  writeCompressedIndices(w, indices);
  writeCompressedIndices(w, indices, { compressed: false });
  writeFloatAsBytes(w, 1.5);
  w.bit(1).bit(0).bit(1).uint(42);
  const r = new PrcBitReader(w.finish());
  assert.deepEqual(readValueArray(r, 8), chars);
  assert.deepEqual(readValueArray(r, 8), chars);
  assert.deepEqual(readValueArray(r, 16, { short: true, signed: true }), [-2, -2, 5]);
  assert.deepEqual(readValueArray(r, 8), []);
  assert.deepEqual(readCompressedIntegers(r), integers);
  assert.deepEqual(readCompressedIndices(r), indices);
  assert.deepEqual(readCompressedIndices(r, { compressed: false }), indices);
  assert.equal(readFloatAsBytes(r), 1.5);
  assert.deepEqual(readBools(r, 3), [true, false, true]);
  assert.equal(r.uint(), 42);
});

/** Bits from the low bit of each byte up, as the PRC Huffman payload packs them. */
function lowFirstBytes(fields: [value: number, bits: number][]): Uint8Array {
  const bits: number[] = [];
  for (const [value, n] of fields) for (let i = 0; i < n; i++) bits.push(Math.floor(value / 2 ** i) % 2);
  const out = new Uint8Array(Math.ceil(bits.length / 8));
  bits.forEach((b, i) => (out[i >> 3]! |= b << (i & 7)));
  return out;
}

/** One leaf (value 3) with a code of no bits, then the count. */
const freeValues = (count: number) => lowFirstBytes([[1, 3], [1, 8], [3, 2], [0, 1], [count, 32]]);

test('a Huffman array of one zero-bit code that claims tens of millions of values is refused', () => {
  assert.throws(() => huffmanDecode(freeValues(20_000_000), 2, false), /more values than bits/);
  assert.deepEqual(huffmanDecode(freeValues(4), 2, false), [3, 3, 3, 3]);
});

test('in a short stream, a zero-bit Huffman array cannot claim millions of values', () => {
  const payload = freeValues(1_000_000);
  const w = new PrcBitWriter().bit(1).uint(2);
  for (let i = 0; i < 8; i++) w.char(payload[i] ?? 0);
  w.uint(16);
  assert.throws(() => readValueArray(new PrcBitReader(w.finish()), 2), /more values than bits/);
});

test('a Huffman array with more values than payload bits, or an impossible tree, is refused', () => {
  // Two leaves of one bit each, then a count the data cannot hold.
  const many = lowFirstBytes([[2, 3], [1, 8], [0, 2], [1, 1], [0, 1], [1, 2], [1, 1], [1, 1], [4294967295, 32]]);
  assert.throws(() => huffmanDecode(many, 2, false), /more values than bits/);
  // Code lengths stored in 0 or 33 bits.
  for (const bits of [0, 33]) assert.throws(() => huffmanDecode(lowFirstBytes([[1, 3], [bits, 8]]), 2, false), /bad code length/);
  // A code longer than 32 bits.
  assert.throws(() => huffmanDecode(lowFirstBytes([[1, 3], [6, 8], [0, 2], [40, 6]]), 2, false), /too long/);
});

test('array, word, boolean and integer sizes larger than the data are refused before they are read', () => {
  // Compressed, then thirty million words, of which the data has none.
  const words = new PrcBitWriter().bit(1).uint(30_000_000).finish();
  assert.throws(() => readValueArray(new PrcBitReader(words), 8), /runs past the end/);
  const plain = new PrcBitWriter().bit(0).uint(4294967295).finish();
  assert.throws(() => readValueArray(new PrcBitReader(plain), 8), /past the end/);
  assert.throws(() => readBools(new PrcBitReader(plain), 4294967295), /past the end/);
  assert.throws(() => readVariableInteger(new PrcBitReader(plain), 4294967295), /too wide/);
  assert.throws(() => readVariableInteger(new PrcBitReader(plain), 0), /no bits/);
});

test('the zero-bit Huffman arrays of one short stream share an allowance', () => {
  const payload = freeValues(60_000);
  const w = new PrcBitWriter();
  for (let a = 0; a < 40; a++) {
    w.bit(1).uint(2);
    for (let i = 0; i < 8; i++) w.char(payload[i] ?? 0);
    w.uint(16);
  }
  const r = new PrcBitReader(w.finish());
  assert.equal(readValueArray(r, 2).length, 60_000);
  assert.throws(() => {
    for (let a = 1; a < 40; a++) readValueArray(r, 2);
  }, /more values than bits/);
});

test('a variable integer may be 33 bits wide, not 34', () => {
  const bytes = new PrcBitWriter().bit(1).bits(4294967295, 32).bit(0).finish();
  assert.equal(readVariableInteger(new PrcBitReader(bytes), 33), -4294967295);
  assert.throws(() => readVariableInteger(new PrcBitReader(bytes), 34), /too wide/);
});

test('a Huffman payload that claims more than 32 bits in its last word is refused', () => {
  const w = new PrcBitWriter().bit(1).uint(1).char(0).char(0).char(0).char(0).uint(33);
  assert.throws(() => readValueArray(new PrcBitReader(w.finish()), 8), /bad length/);
});

test('Huffman bits that match no code are refused', () => {
  // Codes 0 and 10, then the data 11.
  const bytes = lowFirstBytes([[2, 3], [2, 8], [0, 2], [1, 2], [0, 1], [1, 2], [2, 2], [2, 2], [1, 32], [3, 2]]);
  assert.throws(() => huffmanDecode(bytes, 2, false), /code not found/);
});

test('a lone leaf with a long code cannot claim more values than the data holds', () => {
  // One leaf (value 3) with a code of 5 bits, the count, then one code.
  const lone = (count: number) => lowFirstBytes([[1, 3], [3, 8], [3, 2], [5, 3], [0, 5], [count, 32], [0, 5]]);
  assert.deepEqual(huffmanDecode(lone(1), 2, false), [3]);
  assert.throws(() => huffmanDecode(lone(100), 2, false), /more values than bits/);
});

test('random bytes read as compressed arrays end, with values or an error', () => {
  const next = random(5);
  const readers = [
    (r: PrcBitReader) => readValueArray(r, 8),
    (r: PrcBitReader) => readValueArray(r, 16, { short: true, signed: true }),
    (r: PrcBitReader) => readCompressedIntegers(r),
    (r: PrcBitReader) => readCompressedIndices(r),
    (r: PrcBitReader) => huffmanDecode(Uint8Array.from({ length: 64 }, () => r.char()), 6, true, { left: 1000 }),
  ];
  for (let i = 0; i < 2000; i++) {
    const bytes = Uint8Array.from({ length: 96 }, () => next(256));
    for (const read of readers) {
      try {
        read(new PrcBitReader(bytes));
      } catch (e) {
        assert.ok(e instanceof Error && !(e instanceof RangeError), String(e));
      }
    }
  }
});
