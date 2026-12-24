import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync, constants } from 'node:zlib';
import { PrcBitReader, PrcBitWriter } from './prcBits.ts';
import { inflateZlib } from './inflate.ts';
import { evalSchema, readSchemas } from './prcSchema.ts';

test('bits go from the high bit of each byte down; unsigned integers a byte at a time behind a 1 bit', () => {
  // 5: 1, 00000101, 0 -> 1000 0010 10(00 0000)
  assert.deepEqual([...new PrcBitWriter().uint(5).finish()], [0b10000010, 0b10000000]);
  // 0 is a single 0 bit; 300 = 0x012C: 1 00101100 1 00000001 0
  assert.deepEqual([...new PrcBitWriter().uint(0).uint(300).finish()], [0b01001011, 0b00100000, 0b00100000]);
  const r = new PrcBitReader(new Uint8Array([0b01001011, 0b00100000, 0b00100000]));
  assert.equal(r.uint(), 0);
  assert.equal(r.uint(), 300);
});

test('booleans, characters, shorts, integers and strings read back as written', () => {
  const values = [0, 1, -1, 127, 128, -128, -129, 65535, -70000, 2147483647, -2147483648];
  const w = new PrcBitWriter().bit(1).bit(0).char(0xa5).short(0x1234).string('').string('Bracket – ø');
  for (const v of values) w.int(v);
  w.uint(4294967295);
  const r = new PrcBitReader(w.finish());
  assert.equal(r.bit(), true);
  assert.equal(r.bit(), false);
  assert.equal(r.char(), 0xa5);
  assert.equal(r.short(), 0x1234);
  assert.equal(r.string(), '');
  assert.equal(r.string(), 'Bracket – ø');
  assert.deepEqual(values.map(() => r.int()), values);
  assert.equal(r.uint(), 4294967295);
});

test('an integer of -1 is one byte (0xFF), as the sign comes from the bytes read', () => {
  assert.deepEqual([...new PrcBitWriter().int(-1).finish()], [0b11111111, 0b10000000]);
});

test('doubles read back exactly: frequent values, exponents alone, full mantissas', () => {
  const values = [0, 1, -1, 0.001, Math.PI, 0.5, 2, 1000, -0.25, 1e-300, 123.456, -9876.54321, 5e-324, 1.7976931348623157e308, 0.1 + 0.2];
  const w = new PrcBitWriter();
  for (const v of values) w.double(v);
  const r = new PrcBitReader(w.finish());
  assert.deepEqual(values.map(() => r.double()), values);
});

test('zero is the two-bit code 01 with nothing after it, and 1 a frequent value of four bits plus its sign', () => {
  assert.deepEqual([...new PrcBitWriter().double(0).finish()], [0b01000000]);
  // 1.0 is the frequent value coded 0000 (four bits), then a 0 sign bit.
  assert.deepEqual([...new PrcBitWriter().double(1).finish()], [0b00000000]);
});

test('a mantissa byte can repeat an earlier byte by its offset, or fill the rest with the byte before', () => {
  // 1.5 is 0x3FF8 0000 0000 0000: its top four mantissa bits are 1000 and the six bytes after are 0.
  // The writer spells each byte out (1 + eight bits); a writer may instead say "fill the rest".
  const bitsOf = (bytes: Uint8Array) => [...bytes].map((b) => b.toString(2).padStart(8, '0')).join('');
  const literalZero = '1' + '00000000';
  const plain = bitsOf(new PrcBitWriter().double(1.5).finish());
  // Exponent code and sign, the "has mantissa" bit and the top four bits; then the six bytes.
  const head = plain.slice(0, plain.indexOf('1' + '1000' + literalZero.repeat(6)) + 5);
  const variants = [
    head + literalZero + '0' + '000', // one byte, then fill the other five with it
    head + literalZero + '0' + '001' + '0' + '000', // byte 4 repeats byte 5 (offset 1), then fill
    head + literalZero + '0' + '110' + '00000000', // fill all but the last with byte 5, then the last byte
  ];
  for (const bits of variants) {
    const w = new PrcBitWriter();
    for (const bit of bits) w.bit(bit === '1');
    assert.equal(new PrcBitReader(w.finish()).double(), 1.5);
  }
});

test('running out of bits is an error, not a made-up value', () => {
  assert.throws(() => new PrcBitReader(new Uint8Array([0xff])).uint(), /ends early/);
});

test('zlib streams of every block type decompress, and the end of the stream is found', () => {
  let seed = 3;
  const next = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31);
  const random = Uint8Array.from({ length: 70000 }, () => next() % 256);
  const repetitive = Uint8Array.from({ length: 70000 }, (_, i) => (i % 97 < 50 ? 65 + (i % 7) : next() % 4));
  for (const data of [new Uint8Array(0), random, repetitive]) {
    for (const options of [{ level: 0 }, { level: 9 }, { strategy: constants.Z_FIXED }, { strategy: constants.Z_HUFFMAN_ONLY }]) {
      const z = new Uint8Array(deflateSync(data, options));
      // Followed by unrelated bytes: the decoder must stop at the stream's own end.
      const padded = new Uint8Array(z.length + 5);
      padded.set(z);
      padded.set([1, 2, 3, 4, 5], z.length);
      const { data: out, end } = inflateZlib(padded);
      assert.equal(end, z.length);
      assert.deepEqual(out, data);
    }
  }
});

test('a damaged zlib stream fails its checksum', () => {
  const z = new Uint8Array(deflateSync(new TextEncoder().encode('tessellation '.repeat(50)), { level: 0 }));
  z[20] = z[20]! ^ 1;
  assert.throws(() => inflateZlib(z), /checksum/);
});

test('an extension schema reads the fields added after this reader\'s version, and skips older ones', () => {
  // Schema for type 2 (base with graphics), as newer Acrobat versions write it: in a block for version
  // 15083, if the integer read equals 1, the fields of type 802 (two unsigned integers) follow. A
  // block for version 8000 (already known) is skipped.
  const w = new PrcBitWriter();
  const tokens2 = [19, 39, 1, 20, 15083, 17, 37, 26, 1, 4, 6, 802, 21, 20, 8000, 3, 21, 21];
  const tokens802 = [19, 20, 15083, 3, 3, 21, 21];
  w.uint(2).uint(2).uint(tokens2.length);
  for (const t of tokens2) w.uint(t);
  w.uint(802).uint(tokens802.length);
  for (const t of tokens802) w.uint(t);
  // The data: integer 1, then 7 and 9; then integer 0 (no extra fields); then a marker.
  w.int(1).uint(7).uint(9).int(0).uint(42);
  const r = new PrcBitReader(w.finish());
  const schemas = readSchemas(r);
  assert.deepEqual([...schemas.keys()], [2, 802]);
  evalSchema(schemas, 2, r);
  evalSchema(schemas, 2, r);
  evalSchema(schemas, 303, r); // no schema for this type: nothing read
  assert.equal(r.uint(), 42);
});

const bytesOf = (bits: string) => {
  const w = new PrcBitWriter();
  for (const b of bits) w.bit(b === '1');
  return w.finish();
};

test('hostile input: an unsigned integer or integer with too many continuation bytes is refused', () => {
  const endless = new Uint8Array(64).fill(0xff);
  assert.throws(() => new PrcBitReader(endless).uint(), /too long/);
  assert.throws(() => new PrcBitReader(endless).int(), /too long/);
  // The cap is exact: a flag bit and a byte, five times, then the closing 0 bit is read; a sixth is refused.
  const run = (n: number) => bytesOf('100000001'.repeat(n) + '0');
  assert.doesNotThrow(() => new PrcBitReader(run(5)).uint());
  assert.doesNotThrow(() => new PrcBitReader(run(5)).int());
  assert.throws(() => new PrcBitReader(run(6)).uint(), /too long/);
  assert.throws(() => new PrcBitReader(run(6)).int(), /too long/);
});

test('hostile input: counts, strings and user data larger than the bits left are refused before any allocation', () => {
  // A count of 2^32-1 items in a 6-byte stream.
  const big = new PrcBitWriter().uint(4294967295).finish();
  assert.throws(() => new PrcBitReader(big).count(), /past the end/);
  // A count that fits only at one bit each does not fit at 64 bits each.
  const some = new PrcBitWriter().uint(10).bits(0, 10).finish();
  assert.equal(new PrcBitReader(some).count(1), 10);
  assert.throws(() => new PrcBitReader(some).count(64), /past the end/);
  // A string of 4 billion bytes, a user-data run of 4 billion bits.
  const str = new PrcBitWriter().bit(1).uint(4294967295).finish();
  assert.throws(() => new PrcBitReader(str).string(), /past the end/);
  assert.throws(() => new PrcBitReader(new PrcBitWriter().uint(4294967295).finish()).userData(), /past the end/);
});

test('hostile input: every prefix of a valid stream either reads or throws, never hangs or returns garbage past the end', () => {
  const w = new PrcBitWriter().uint(300).int(-70000).string('Bracket – ø').double(Math.PI).double(0).double(123.456).userData();
  const full = w.finish();
  const read = (r: PrcBitReader) => [r.uint(), r.int(), r.string(), r.double(), r.double(), r.double(), r.userData()];
  assert.doesNotThrow(() => read(new PrcBitReader(full)));
  for (let n = 0; n < full.length; n++) assert.throws(() => read(new PrcBitReader(full.subarray(0, n))), Error);
});

test('hostile input: a double with no valid code, or a repeat of a byte that does not exist, is an error', () => {
  // No bits at all.
  assert.throws(() => new PrcBitReader(new Uint8Array(0)).double(), /ends early/);
  // Every pattern of the first two bytes (the rest fixed) either reads or throws an Error; none loops or overruns.
  for (let a = 0; a < 256; a++) {
    for (let b = 0; b < 256; b += 5) {
      const r = new PrcBitReader(Uint8Array.of(a, b, 0xaa, 0x55, 0xff, 0x00, 0x13, 0x77, 0xc3, 0x3c, 0x81, 0x7e));
      try {
        r.double();
      } catch (e) {
        assert.ok(e instanceof Error);
      }
    }
  }
});

test('hostile input: an exponent code followed by an offset past the bytes written is refused', () => {
  // Exponent code of 1.5 (see the writer), the sign, "has mantissa", top four bits, then byte 5 by
  // offset 3 (a repeat of byte 8, which does not exist).
  const plain = [...new PrcBitWriter().double(1.5).finish()].map((b) => b.toString(2).padStart(8, '0')).join('');
  const head = plain.slice(0, plain.indexOf('11000' + '1' + '00000000') + 5);
  assert.throws(() => new PrcBitReader(bytesOf(head + '0' + '011' + '0'.repeat(64))).double(), /does not have/);
});

test('hostile input: a megabyte of random bytes is read to the end in bounded time', () => {
  let seed = 7;
  const bytes = Uint8Array.from({ length: 1 << 20 }, () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) >> 8);
  const r = new PrcBitReader(bytes);
  let steps = 0;
  for (;;) {
    try {
      r.double();
    } catch {
      try {
        r.bit();
      } catch {
        break;
      }
    }
    // Every step consumes at least one bit, so the loop is bounded by the input size.
    assert.ok(++steps <= bytes.length * 8);
  }
  assert.ok(r.remaining() <= 0 || r.remaining() < 8);
});
