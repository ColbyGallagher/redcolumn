/**
 * The U3D bit encoding (ECMA-363 4th edition, clause 10 and Annex A): every block's data section
 * goes through an adaptive arithmetic coder. Plain values (U8, U16, U32, F32, strings) are coded
 * with a uniform 256-symbol context, which comes out as the bytes themselves; compressed values
 * use either a static "range" context or an adaptive one whose histogram learns from the values.
 * The reader and writer are ports of the Annex A classes, so a file written here decodes as the
 * reference decoder would decode it, and files from other encoders decode the same way.
 */

/** The context for plain bytes. */
export const CONTEXT8 = 0;
/** Contexts from here up are static: StaticFull + R is the uniform range 0..R-1. */
export const STATIC_FULL = 0x400;
/** Static contexts at or past this are too wide to compress: the value is written plain. */
export const MAX_RANGE = STATIC_FULL + 0x3fff;

const HALF = 0x8000;
const NOT_HALF = 0x7fff;
const QUARTER = 0x4000;
const NOT_THREE_QUARTER = 0x3fff;
const ELEPHANT = 0x1fff;
const MAX_SYMBOL_IN_HISTOGRAM = 0xffff;
const ARRAY_SIZE_INCR = 32;
const FAST_NOT_MASK = [0xffff, 0x7fff, 0x3fff, 0x1fff, 0x0fff];
const READ_COUNT = [4, 3, 2, 2, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0];

/** The static context for values 0..range-1, as the file format's "[rN]" notation names it. */
export function rangeContext(range: number): number {
  return STATIC_FULL + range;
}

function swapBits8(v: number): number {
  let r = 0;
  for (let i = 0; i < 8; i++) if (v & (1 << i)) r |= 1 << (7 - i);
  return r;
}

/** Annex A.3.3: one adaptive histogram per dynamic context; static contexts need none. */
class ContextManager {
  private symbolCount = new Map<number, Uint16Array>();
  /** cumulativeCount[i]: occurrences of symbol i and every larger symbol. */
  private cumulativeCount = new Map<number, Uint16Array>();

  private static dynamic(context: number): boolean {
    return context < STATIC_FULL && context !== CONTEXT8;
  }

  addSymbol(context: number, symbol: number): void {
    if (!ContextManager.dynamic(context) || symbol >= MAX_SYMBOL_IN_HISTOGRAM) return;
    let cum = this.cumulativeCount.get(context);
    let counts = this.symbolCount.get(context);
    if (!cum || !counts || cum.length <= symbol) {
      const newCum = new Uint16Array(symbol + ARRAY_SIZE_INCR);
      const newCounts = new Uint16Array(symbol + ARRAY_SIZE_INCR);
      if (!cum || !counts) {
        newCum[0] = 1;
        newCounts[0] = 1;
      } else {
        newCum.set(cum);
        newCounts.set(counts);
      }
      cum = newCum;
      counts = newCounts;
      this.cumulativeCount.set(context, cum);
      this.symbolCount.set(context, counts);
    }
    if (cum[0]! >= ELEPHANT) {
      let acc = 0;
      for (let i = cum.length - 1; i >= 0; i--) {
        counts[i] = counts[i]! >> 1;
        acc += counts[i]!;
        cum[i] = acc;
      }
      counts[0] = counts[0]! + 1;
      cum[0] = cum[0]! + 1;
    }
    counts[symbol] = counts[symbol]! + 1;
    for (let i = 0; i <= symbol; i++) cum[i] = cum[i]! + 1;
  }

  symbolFrequency(context: number, symbol: number): number {
    if (!ContextManager.dynamic(context)) return 1;
    const counts = this.symbolCount.get(context);
    if (counts && symbol < counts.length) return counts[symbol]!;
    return symbol === 0 ? 1 : 0;
  }

  cumulativeFrequency(context: number, symbol: number): number {
    if (!ContextManager.dynamic(context)) return symbol - 1;
    const cum = this.cumulativeCount.get(context);
    if (!cum) return 0;
    return symbol < cum.length ? cum[0]! - cum[symbol]! : cum[0]!;
  }

  totalFrequency(context: number): number {
    if (ContextManager.dynamic(context)) return this.cumulativeCount.get(context)?.[0] ?? 1;
    return context === CONTEXT8 ? 256 : context - STATIC_FULL;
  }

  symbolFromFrequency(context: number, frequency: number): number {
    if (!ContextManager.dynamic(context)) return frequency + 1;
    const cum = this.cumulativeCount.get(context);
    let value = 0;
    if (cum && frequency !== 0 && cum[0]! >= frequency) {
      for (let i = 0; i < cum.length; i++) {
        if (this.cumulativeFrequency(context, i) <= frequency) value = i;
        else break;
      }
    }
    return value;
  }
}

/** Annex A.3.2: reads the values of one block's data section, in the order they were written. */
export class BitReader {
  private ctx = new ContextManager();
  private high = 0xffff;
  private low = 0;
  private underflow = 0;
  /** Bit position in the data; bits are numbered from each byte's least significant bit. */
  private pos = 0;

  private readonly data: Uint8Array;
  private readonly uncompressed: boolean;

  /**
   * Values left to read. Past its end the data reads as zeros, and a value from a context of one
   * symbol takes no bits, so neither the end nor the bits bound a loop; this does. Real data takes
   * far more than 1/64 of a bit per value.
   */
  private symbolsLeft: number;

  /** `uncompressed`: the file's "no compression" profile bit, under which compressed values are plain. */
  constructor(data: Uint8Array, uncompressed = false) {
    this.data = data;
    this.uncompressed = uncompressed;
    this.symbolsLeft = 65536 + 64 * 8 * data.length;
  }

  private bit(at: number): number {
    const byte = this.data[Math.floor(at / 8)];
    return byte === undefined ? 0 : (byte >> (at & 7)) & 1;
  }

  private readSymbol(context: number): number {
    if (this.overrun()) throw new Error('U3D data ends early');
    if (--this.symbolsLeft < 0) throw new Error('U3D data holds too many values');
    const position = this.pos;
    let code = this.bit(this.pos);
    this.pos += 1 + this.underflow;
    let rest = 0;
    for (let i = 0; i < 15; i++) rest = (rest << 1) | this.bit(this.pos + i);
    code = (code << 15) | rest;
    this.pos = position;

    const total = this.ctx.totalFrequency(context);
    // A static range of no values has nothing to decode (and would divide by zero below).
    if (!(total > 0)) throw new Error('U3D value has an empty range');
    const range = this.high + 1 - this.low;
    const codeCumFreq = Math.floor((total * (1 + code - this.low) - 1) / range);
    const value = this.ctx.symbolFromFrequency(context, codeCumFreq);
    const valueCum = this.ctx.cumulativeFrequency(context, value);
    const valueFreq = this.ctx.symbolFrequency(context, value);
    let low = this.low;
    let high = low - 1 + Math.floor((range * (valueCum + valueFreq)) / total);
    low = low + Math.floor((range * valueCum) / total);
    this.ctx.addSymbol(context, value);

    let bitCount = READ_COUNT[((low >> 12) ^ (high >> 12)) & 0xf]!;
    low &= FAST_NOT_MASK[bitCount]!;
    high &= FAST_NOT_MASK[bitCount]!;
    high = (high << bitCount) | ((1 << bitCount) - 1);
    low <<= bitCount;
    let maskedLow = HALF & low;
    let maskedHigh = HALF & high;
    while ((maskedLow | maskedHigh) === 0 || (maskedLow === HALF && maskedHigh === HALF)) {
      low = (NOT_HALF & low) << 1;
      high = ((NOT_HALF & high) << 1) | 1;
      maskedLow = HALF & low;
      maskedHigh = HALF & high;
      bitCount++;
    }
    const savedLow = maskedLow;
    const savedHigh = maskedHigh;
    if (bitCount > 0) {
      bitCount += this.underflow;
      this.underflow = 0;
    }
    maskedLow = QUARTER & low;
    maskedHigh = QUARTER & high;
    let underflow = 0;
    while (maskedLow === 0x4000 && maskedHigh === 0) {
      low &= NOT_THREE_QUARTER;
      high &= NOT_THREE_QUARTER;
      low += low;
      high += high;
      high |= 1;
      maskedLow = QUARTER & low;
      maskedHigh = QUARTER & high;
      underflow++;
    }
    this.underflow += underflow;
    this.low = low | savedLow;
    this.high = high | savedHigh;
    this.pos += bitCount;
    return value;
  }

  u8(): number {
    return swapBits8(this.readSymbol(CONTEXT8) - 1);
  }
  u16(): number {
    const lo = this.u8();
    return lo | (this.u8() << 8);
  }
  u32(): number {
    const lo = this.u16();
    return (lo | (this.u16() << 16)) >>> 0;
  }
  u64(): number {
    const lo = this.u32();
    return lo + this.u32() * 2 ** 32;
  }
  i16(): number {
    const v = this.u16();
    return v >= 0x8000 ? v - 0x10000 : v;
  }
  i32(): number {
    return this.u32() | 0;
  }
  f32(): number {
    const view = new DataView(new ArrayBuffer(4));
    view.setUint32(0, this.u32(), true);
    return view.getFloat32(0, true);
  }
  f64(): number {
    const view = new DataView(new ArrayBuffer(8));
    view.setUint32(0, this.u32(), true);
    view.setUint32(4, this.u32(), true);
    return view.getFloat64(0, true);
  }
  string(): string {
    const n = this.u16();
    const bytes = new Uint8Array(n);
    for (let i = 0; i < n; i++) bytes[i] = this.u8();
    return new TextDecoder().decode(bytes);
  }

  private compressed(context: number, plain: () => number): number {
    if (this.uncompressed || context === CONTEXT8 || context >= MAX_RANGE) return plain();
    const symbol = this.readSymbol(context);
    if (symbol !== 0) return symbol - 1;
    const value = plain();
    this.ctx.addSymbol(context, value + 1);
    return value;
  }
  compressedU32(context: number): number {
    return this.compressed(context, () => this.u32());
  }
  compressedU16(context: number): number {
    return this.compressed(context, () => this.u16());
  }
  compressedU8(context: number): number {
    return this.compressed(context, () => this.u8());
  }

  /**
   * Whether reading went past the end of the data. The decoder looks 16 bits ahead, so up to that
   * many bits past the end are normal at the end of a block.
   */
  overrun(): boolean {
    return this.pos > this.data.length * 8 + 16;
  }

  /** The byte offset just past what has been read, for data that follows uncompressed values only. */
  byteOffset(): number {
    return Math.ceil(this.pos / 8);
  }
}

/** Annex A.3.1: writes a block's data section (used for test fixtures). */
export class BitWriter {
  private ctx = new ContextManager();
  private high = 0xffff;
  private low = 0;
  private underflow = 0;
  private bits: number[] = [];
  private wroteCompressed = false;

  private writeBit(bit: number): void {
    this.bits.push(bit & 1);
  }

  /** Writes one symbol; true when the escape symbol went out instead (the value is not in the histogram yet). */
  private writeSymbol(context: number, value: number): boolean {
    let symbol = value + 1;
    const total = this.ctx.totalFrequency(context);
    let cum = this.ctx.cumulativeFrequency(context, symbol);
    let freq = this.ctx.symbolFrequency(context, symbol);
    if (freq === 0) {
      symbol = 0;
      cum = this.ctx.cumulativeFrequency(context, symbol);
      freq = this.ctx.symbolFrequency(context, symbol);
    }
    const range = this.high + 1 - this.low;
    this.high = this.low - 1 + Math.floor((range * (cum + freq)) / total);
    this.low = this.low + Math.floor((range * cum) / total);
    this.ctx.addSymbol(context, symbol);
    let bit = this.low >> 15;
    while ((this.high & HALF) === (this.low & HALF)) {
      this.high &= ~HALF & 0xffff;
      this.high += this.high + 1;
      this.writeBit(bit);
      while (this.underflow > 0) {
        this.underflow--;
        this.writeBit(~bit & 1);
      }
      this.low &= ~HALF & 0xffff;
      this.low += this.low;
      bit = this.low >> 15;
    }
    while ((this.high & QUARTER) === 0 && (this.low & QUARTER) === QUARTER) {
      this.high &= ~HALF & 0xffff;
      this.high <<= 1;
      this.low <<= 1;
      this.high |= HALF;
      this.high |= 1;
      this.low &= ~HALF & 0xffff;
      this.underflow++;
    }
    return symbol === 0;
  }

  u8(v: number): void {
    this.writeSymbol(CONTEXT8, swapBits8(v & 0xff));
  }
  u16(v: number): void {
    this.u8(v & 0xff);
    this.u8((v >> 8) & 0xff);
  }
  u32(v: number): void {
    this.u16(v & 0xffff);
    this.u16((v >>> 16) & 0xffff);
  }
  u64(v: number): void {
    this.u32(v % 2 ** 32);
    this.u32(Math.floor(v / 2 ** 32));
  }
  i16(v: number): void {
    this.u16(v & 0xffff);
  }
  f32(v: number): void {
    const view = new DataView(new ArrayBuffer(4));
    view.setFloat32(0, v, true);
    this.u32(view.getUint32(0, true));
  }
  f64(v: number): void {
    const view = new DataView(new ArrayBuffer(8));
    view.setFloat64(0, v, true);
    this.u32(view.getUint32(0, true));
    this.u32(view.getUint32(4, true));
  }
  string(s: string): void {
    const bytes = new TextEncoder().encode(s);
    this.u16(bytes.length);
    for (const b of bytes) this.u8(b);
  }

  private compressed(context: number, value: number, plain: (v: number) => void): void {
    this.wroteCompressed = true;
    if (context === CONTEXT8 || context >= MAX_RANGE) {
      plain(value);
      return;
    }
    if (this.writeSymbol(context, value)) {
      plain(value);
      this.ctx.addSymbol(context, value + 1);
    }
  }
  compressedU32(context: number, v: number): void {
    this.compressed(context, v, (x) => this.u32(x));
  }
  compressedU16(context: number, v: number): void {
    this.compressed(context, v, (x) => this.u16(x));
  }
  compressedU8(context: number, v: number): void {
    this.compressed(context, v, (x) => this.u8(x));
  }

  /** Appends bytes as they are (the blocks nested in a modifier chain). Only valid while byte-aligned with no compressed state. */
  raw(bytes: Uint8Array): void {
    for (const b of bytes) for (let i = 0; i < 8; i++) this.writeBit((b >> i) & 1);
  }

  /** The finished data section: the coder flushed (clause 10.4.10) and padded to a whole byte. */
  finish(): Uint8Array {
    if (this.wroteCompressed) this.u32(0);
    const out = new Uint8Array(Math.ceil(this.bits.length / 8));
    this.bits.forEach((b, i) => {
      if (b) out[i >> 3] = out[i >> 3]! | (1 << (i & 7));
    });
    return out;
  }
}
