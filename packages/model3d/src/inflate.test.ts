import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import { inflateZlib } from './inflate.ts';

test('a stream decompresses to what was compressed, and its end is reported', () => {
  const data = new Uint8Array(5000).map((_, i) => (i * 7) % 251);
  const z = deflateSync(data);
  const out = inflateZlib(z);
  assert.deepEqual(out.data, data);
  assert.equal(out.end, z.length);
});

test('a stream that expands past the output limit is refused, not decompressed', () => {
  // 100000 zeros compress to about a hundred bytes; a limit of 1000 bytes stops it.
  const z = deflateSync(new Uint8Array(100000));
  assert.ok(z.length < 1000);
  assert.throws(() => inflateZlib(z, 0, 1000), /too large/);
  assert.equal(inflateZlib(z, 0, 100000).data.length, 100000);
});

/** Bits as deflate packs them: from the low bit of each byte up. */
function lowFirst(fields: [value: number, bits: number][]): Uint8Array {
  const bits: number[] = [];
  for (const [value, n] of fields) for (let i = 0; i < n; i++) bits.push((value >> i) & 1);
  const out = new Uint8Array(Math.ceil(bits.length / 8) + 8);
  bits.forEach((b, i) => (out[i >> 3]! |= b << (i & 7)));
  return out;
}

test('a dynamic block whose code lengths over-subscribe the code is refused', () => {
  // Header 0x78 0x9c, then a final dynamic block (1, 2), 257 literal and 1 distance codes, and all
  // 19 code length codes one bit long: only two one-bit codes exist.
  const body = lowFirst([[1, 1], [2, 2], [0, 5], [0, 5], [15, 4], ...Array.from({ length: 19 }, () => [1, 3] as [number, number])]);
  const stream = new Uint8Array([0x78, 0x9c, ...body]);
  assert.throws(() => inflateZlib(stream), /over-subscribed/);
});
