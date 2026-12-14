import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PrcBitReader, PrcBitWriter } from './prcBits.ts';
import { evalSchema, readSchemas } from './prcSchema.ts';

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
