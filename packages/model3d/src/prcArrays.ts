/**
 * The compressed arrays of PRC (ISO 14739-1, "CharacterArray", "ShortArray",
 * "CompressedIntegerArray", "CompressedIndiceArray"): small values coded with a Huffman tree
 * that is stored with them, and integers whose bit counts come from such an array. Used by the
 * highly compressed tessellation (prcCompressed.ts).
 *
 * The Huffman payload is a run of 32-bit words written byte by byte, read from the low bit of
 * each byte up; the tree is stored as its leaves (value, code length, code). Follows the readers
 * of prc-rs (MIT licence, Copyright Kristóf Ralovich), ported to TypeScript.
 */
import { PrcBitReader, PrcBitWriter } from './prcBits.ts';

/** Bits read from the low bit of each byte up. */
class LowFirstBits {
  private pos = 0;
  private readonly bytes: Uint8Array;
  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
  }
  remaining(): number {
    return this.bytes.length * 8 - this.pos;
  }
  bit(): number {
    const byte = this.bytes[this.pos >>> 3];
    if (byte === undefined) throw new Error('PRC Huffman data ends early');
    const v = (byte >> (this.pos & 7)) & 1;
    this.pos++;
    return v;
  }
  /** n bits, the first read being the lowest. */
  bits(n: number): number {
    let v = 0;
    for (let i = 0; i < n; i++) v += this.bit() * 2 ** i;
    return v;
  }
}

const signExtend = (v: number, bits: number) => (bits > 0 && v >= 2 ** (bits - 1) ? v - 2 ** bits : v);

/** The most values Huffman arrays whose codes take no bits may claim. */
const MAX_HUFFMAN_VALUES = 1 << 24;
/** What such arrays may claim however short the stream is. */
const MIN_HUFFMAN_ALLOWANCE = 1 << 16;
/** The widest variable integer: a sign and 32 bits of magnitude. */
const MAX_INTEGER_BITS = 33;

/**
 * The values that the zero-bit arrays of one reader may still claim between them: each costs the
 * stream only a few bytes, so a limit on each alone would not bound the memory they take.
 */
const allowances = new WeakMap<PrcBitReader, { left: number }>();
const allowanceOf = (r: PrcBitReader) => {
  let a = allowances.get(r);
  if (!a) allowances.set(r, (a = { left: Math.min(MAX_HUFFMAN_VALUES, MIN_HUFFMAN_ALLOWANCE + 16 * r.remaining()) }));
  return a;
};

/**
 * Decodes a Huffman-coded array of `bitsPerValue`-bit values. An array whose values take no bits,
 * which the data itself does not limit, takes its count from `free`.
 */
export function huffmanDecode(bytes: Uint8Array, bitsPerValue: number, signed: boolean, free = { left: MAX_HUFFMAN_VALUES }): number[] {
  const r = new LowFirstBits(bytes);
  const leafCount = r.bits(bitsPerValue + 1);
  if (leafCount === 0) return [];
  const maxCodeLength = r.bits(8);
  if (maxCodeLength < 1 || maxCodeLength > 32) throw new Error('PRC Huffman tree has a bad code length');
  // A leaf's code is stored lowest bit first, but its bits arrive in the data highest bit first.
  const byCode = new Map<number, number>();
  let longest = 0;
  for (let i = 0; i < leafCount; i++) {
    const raw = r.bits(bitsPerValue);
    const value = signed ? signExtend(raw, bitsPerValue) : raw;
    const length = r.bits(maxCodeLength);
    if (length > 32) throw new Error('PRC Huffman code is too long');
    const code = r.bits(length);
    byCode.set(length * 2 ** 32 + code, value);
    if (length > longest) longest = length;
  }
  const count = r.bits(32);
  // Every value takes a code of at least one bit, except a lone leaf's code, which may take none.
  const onlyLength = leafCount === 1 ? Math.floor([...byCode.keys()][0]! / 2 ** 32) : 1;
  if (onlyLength === 0 ? count > free.left : count * onlyLength > r.remaining()) throw new Error('PRC Huffman data has more values than bits');
  if (onlyLength === 0) free.left -= count;
  const out: number[] = [];
  // A tree of one leaf has one value; its code (of 0 to 32 bits) is stepped over each time.
  const only = leafCount === 1 ? [...byCode.values()][0]! : 0;
  for (let i = 0; i < count; i++) {
    let code = 0;
    let length = 0;
    let value: number | undefined;
    if (leafCount === 1) {
      for (let k = 0; k < onlyLength; k++) r.bit();
      out.push(only);
      continue;
    }
    while (value === undefined) {
      if (length >= longest) throw new Error('PRC Huffman code not found');
      code = code * 2 + r.bit();
      length++;
      value = byCode.get(length * 2 ** 32 + code);
    }
    out.push(value);
  }
  return out;
}

/**
 * A CharacterArray (`short` false, 8-bit plain values) or ShortArray (16-bit): a "compressed" bit
 * (or the given default), then either a count and plain values, or a Huffman payload.
 */
export function readValueArray(r: PrcBitReader, bitsPerValue: number, opts: { short?: boolean; signed?: boolean; hasCompressedBit?: boolean; compressedDefault?: boolean } = {}): number[] {
  const compressed = opts.hasCompressedBit === false ? (opts.compressedDefault ?? true) : r.bit();
  if (!compressed) {
    const n = r.count(opts.short ? 16 : 8);
    const out: number[] = [];
    for (let i = 0; i < n; i++) {
      const v = opts.short ? r.short() : r.char();
      out.push(opts.signed ? signExtend(v, opts.short ? 16 : 8) : v);
    }
    return out;
  }
  const words = r.uint();
  if (words === 0) return [];
  if (words * 32 > r.remaining()) throw new Error('PRC Huffman data runs past the end');
  const bytes = new Uint8Array(words * 4);
  for (let i = 0; i < bytes.length; i++) bytes[i] = r.char();
  const lastBits = r.uint();
  if (lastBits > 32) throw new Error('PRC Huffman data has a bad length');
  return huffmanDecode(bytes, bitsPerValue, opts.signed ?? false, allowanceOf(r));
}

/** An integer of n bits: a sign bit, then n - 1 bits of magnitude (high bit first). */
export function readVariableInteger(r: PrcBitReader, n: number): number {
  if (n < 1) throw new Error('PRC variable integer of no bits');
  if (n > MAX_INTEGER_BITS) throw new Error('PRC variable integer is too wide');
  const negative = r.bit();
  const magnitude = n > 1 ? r.bits(n - 1) : 0;
  return negative ? -magnitude : magnitude;
}

/** CompressedIntegerArray: the bit count of each integer (a CharacterArray of 6 bits), then the integers. */
export function readCompressedIntegers(r: PrcBitReader): number[] {
  const widths = readValueArray(r, 6, { signed: true });
  return widths.map((n) => readVariableInteger(r, n));
}

/**
 * CompressedIndiceArray: changes in bit count (a CharacterArray of 6 bits), then the first index
 * and the differences to the ones after it. `withoutBit`: the "compressed" bit is not stored.
 */
export function readCompressedIndices(r: PrcBitReader, withoutBit?: { compressed: boolean }): number[] {
  const steps = readValueArray(r, 6, { signed: true, hasCompressedBit: !withoutBit, compressedDefault: withoutBit?.compressed });
  const out: number[] = [];
  let width = 0;
  for (let i = 0; i < steps.length; i++) {
    width += steps[i]!;
    const v = readVariableInteger(r, width);
    out.push(i === 0 ? v : out[i - 1]! + v);
  }
  return out;
}

/** UncompressedBoolArray: n bits. */
export function readBools(r: PrcBitReader, n: number): boolean[] {
  if (!(n >= 0 && n <= r.remaining())) throw new Error('PRC booleans run past the end');
  const out: boolean[] = [];
  for (let i = 0; i < n; i++) out.push(r.bit());
  return out;
}

/** FloatAsBytes: the four bytes of a 32-bit float, lowest first. */
export function readFloatAsBytes(r: PrcBitReader): number {
  const view = new DataView(new ArrayBuffer(4));
  for (let i = 0; i < 4; i++) view.setUint8(i, r.char());
  return view.getFloat32(0, true);
}

// ---- Writers, for the tests and fixtures --------------------------------------------------------

/** Bits added from the low bit of each byte up. */
class LowFirstWriter {
  bitsOut: number[] = [];
  bits(value: number, n: number) {
    for (let i = 0; i < n; i++) this.bitsOut.push(Math.floor(value / 2 ** i) % 2);
  }
}

/** A Huffman payload for `values`: canonical-enough codes from their frequencies (any prefix code decodes). */
export function huffmanEncode(values: number[], bitsPerValue: number): { bytes: Uint8Array; lastBits: number } {
  const mask = 2 ** bitsPerValue;
  const counts = new Map<number, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  // Build a Huffman tree by repeatedly merging the two rarest.
  type Node = { weight: number; value?: number; kids?: [Node, Node] };
  let nodes: Node[] = [...counts.entries()].map(([value, weight]) => ({ value, weight }));
  if (nodes.length === 1) nodes = [{ weight: nodes[0]!.weight, kids: [nodes[0]!, { weight: 0, value: nodes[0]!.value! + 1 }] }];
  while (nodes.length > 1) {
    nodes.sort((a, b) => a.weight - b.weight);
    const [a, b] = nodes.splice(0, 2) as [Node, Node];
    nodes.push({ weight: a.weight + b.weight, kids: [a, b] });
  }
  const codes = new Map<number, [number, number]>();
  const walk = (n: Node, code: number, length: number) => {
    if (n.kids) {
      // The first branch is the code's highest bit, as the decoder reads codes highest bit first.
      walk(n.kids[0], code * 2, length + 1);
      walk(n.kids[1], code * 2 + 1, length + 1);
    } else codes.set(n.value!, [code, length]);
  };
  if (nodes.length) walk(nodes[0]!, 0, 0);
  const w = new LowFirstWriter();
  const leaves = [...codes.entries()];
  w.bits(leaves.length, bitsPerValue + 1);
  const maxLength = Math.max(1, ...leaves.map(([, [, l]]) => l));
  const lengthBits = maxLength.toString(2).length;
  w.bits(lengthBits, 8);
  for (const [value, [code, length]] of leaves) {
    w.bits(((value % mask) + mask) % mask, bitsPerValue);
    w.bits(length, lengthBits);
    w.bits(code, length);
  }
  w.bits(values.length, 32);
  for (const v of values) {
    const [code, length] = codes.get(v)!;
    for (let i = length - 1; i >= 0; i--) w.bits(Math.floor(code / 2 ** i) % 2, 1);
  }
  const words = Math.ceil(w.bitsOut.length / 32) || 1;
  const bytes = new Uint8Array(words * 4);
  w.bitsOut.forEach((b, i) => {
    if (b) bytes[i >> 3]! |= 1 << (i & 7);
  });
  return { bytes, lastBits: w.bitsOut.length - (words - 1) * 32 };
}

export function writeValueArray(w: PrcBitWriter, values: number[], bitsPerValue: number, opts: { compressed?: boolean; short?: boolean; hasCompressedBit?: boolean } = {}) {
  const compressed = opts.compressed ?? true;
  if (opts.hasCompressedBit !== false) w.bit(compressed);
  if (!compressed) {
    w.uint(values.length);
    for (const v of values) (opts.short ? w.short(v & 0xffff) : w.char(v & 0xff));
    return;
  }
  if (values.length === 0) {
    w.uint(0);
    return;
  }
  const { bytes, lastBits } = huffmanEncode(values, bitsPerValue);
  w.uint(bytes.length / 4);
  for (const b of bytes) w.char(b);
  w.uint(lastBits);
}

const bitsFor = (v: number) => {
  let n = 1;
  let t = 1;
  while (Math.abs(v) > t - 1 && n < 33) {
    t *= 2;
    n++;
  }
  return n;
};

export function writeVariableInteger(w: PrcBitWriter, v: number, n: number) {
  w.bit(v < 0);
  if (n > 1) w.bits(Math.abs(v), n - 1);
}

export function writeCompressedIntegers(w: PrcBitWriter, values: number[]) {
  const widths = values.map(bitsFor);
  writeValueArray(w, widths, 6);
  values.forEach((v, i) => writeVariableInteger(w, v, widths[i]!));
}

export function writeCompressedIndices(w: PrcBitWriter, values: number[], withoutBit?: { compressed: boolean }) {
  const diffs = values.map((v, i) => (i === 0 ? v : v - values[i - 1]!));
  const widths = diffs.map(bitsFor);
  const steps = widths.map((n, i) => (i === 0 ? n : n - widths[i - 1]!));
  writeValueArray(w, steps, 6, { hasCompressedBit: !withoutBit, compressed: withoutBit ? withoutBit.compressed : true });
  diffs.forEach((d, i) => writeVariableInteger(w, d, widths[i]!));
}

export function writeFloatAsBytes(w: PrcBitWriter, v: number) {
  const view = new DataView(new ArrayBuffer(4));
  view.setFloat32(0, v, true);
  for (let i = 0; i < 4; i++) w.char(view.getUint8(i));
}
