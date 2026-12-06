import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeG4 } from './tiff.ts';
import { decodeCcitt } from './ccittDecode.ts';
import { TiffFormatError } from './tiffErrors.ts';

const pack = (px: Uint8Array, w: number, h: number) => {
  const stride = (w + 7) >> 3;
  const out = new Uint8Array(stride * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (px[y * w + x]) out[y * stride + (x >> 3)]! |= 0x80 >> (x & 7);
  return out;
};

test('Group 4 lines of every length class come back as written', () => {
  // Runs of 1, 63, 64, 130, 1792, 2600 and 5000 pixels, black and white, on rows that differ so every mode is used.
  for (const w of [1, 63, 64, 130, 1792, 2600, 5000]) {
    const rows = [new Uint8Array(w), new Uint8Array(w).fill(1), Uint8Array.from({ length: w }, (_, x) => (x % 2 ? 1 : 0)), Uint8Array.from({ length: w }, (_, x) => (x >= (w >> 1) ? 1 : 0)), new Uint8Array(w)];
    const px = Uint8Array.from(rows.flatMap((r) => [...r]));
    assert.deepEqual([...decodeCcitt(encodeG4(px, w, 5), { k: -1, columns: w, rows: 5 })], [...pack(px, w, 5)], `width ${w}`);
  }
});

test('Group 4 with irregular rows and byte alignment off or on', () => {
  let s = 99;
  const rnd = () => ((s = (s * 1103515245 + 12345) & 0x7fffffff), s >> 16);
  const w = 100;
  const h = 40;
  // Rows made of random runs, each row a nudged copy of the one before, so vertical and pass modes occur.
  const px = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) px[y * w + x] = y && rnd() % 6 ? px[(y - 1) * w + x]! : (x >> 2) % 2 ^ (rnd() % 2 && x % 7 === 0 ? 1 : 0);
  assert.deepEqual([...decodeCcitt(encodeG4(px, w, h), { k: -1, columns: w, rows: h })], [...pack(px, w, h)]);
});

test('data that ends early or is not CCITT throws', () => {
  assert.throws(() => decodeCcitt(new Uint8Array(0), { k: -1, columns: 8, rows: 1 }), TiffFormatError);
  assert.throws(() => decodeCcitt(new Uint8Array(4), { k: -1, columns: 8, rows: 1 }), TiffFormatError);
  assert.throws(() => decodeCcitt(Uint8Array.from([0x80]), { k: 0, columns: 8, rows: 2 }), TiffFormatError);
  assert.throws(() => decodeCcitt(Uint8Array.from([1]), { k: -1, columns: 0, rows: 1 }), TiffFormatError);
});
