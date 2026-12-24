/**
 * The PRC bit stream (ISO 14739-1, the "PRC basic types"): every section of a PRC file is a
 * sequence of bits, read from the high bit of each byte down. Booleans are one bit, characters
 * eight, unsigned integers and integers come a byte at a time behind a "more" bit, strings are
 * a length and UTF-8 bytes, and doubles use a prefix code for their exponent (or for a frequent
 * value) followed by the mantissa bytes that differ from the ones before them. The writer is the
 * exact mirror, for the tests and the committed fixtures.
 */
import { EXPONENT_CODES, VALUE_CODES } from './prcDoubles.ts';

interface Code {
  bits: number;
  length: number;
  /** The double's IEEE bits, high word then low word (the exponent alone for an exponent code). */
  hi: number;
  lo: number;
  /** A frequent value (true) or an exponent whose mantissa follows (false). */
  value: boolean;
}

/** Codes by length and bits: length * 2^22 + bits. */
let decodeTable: Map<number, Code> | null = null;
let exponentCodes: Code[] = [];
let valueCodes: Code[] = [];

function tables(): Map<number, Code> {
  if (decodeTable) return decodeTable;
  decodeTable = new Map();
  exponentCodes = EXPONENT_CODES.map((entry, exponent) => {
    const [bits, length] = entry.split('.').map((h) => parseInt(h, 16)) as [number, number];
    // Exponent 2047 (infinity and NaN) carries the quiet-NaN bit, as the table writes it.
    return { bits, length, hi: exponent === 0x7ff ? 0x7ff80000 : exponent << 20, lo: 0, value: false };
  });
  valueCodes = VALUE_CODES.map((entry) => {
    const [length, bits, ieee] = entry.split('.') as [string, string, string];
    return { bits: parseInt(bits, 16), length: parseInt(length, 16), hi: parseInt(ieee.slice(0, 8), 16), lo: parseInt(ieee.slice(8), 16), value: true };
  });
  for (const code of [...exponentCodes, ...valueCodes]) decodeTable.set(code.length * 0x400000 + code.bits, code);
  return decodeTable;
}

/** The code of the value 0 (a frequent value of two bits, after which nothing follows). */
const isZeroCode = (code: Code) => code.value && code.length === 2 && code.bits === 1;

export class PrcBitReader {
  private pos = 0;
  private readonly bytes: Uint8Array;
  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
  }

  /** Where the reader is, in bits from the start. */
  bitOffset(): number {
    return this.pos;
  }

  /** Bits left to read. */
  remaining(): number {
    return this.bytes.length * 8 - this.pos;
  }

  /**
   * A count of items that each take at least `minBits` bits: an UnsignedInteger, refused when that
   * many items cannot fit in what is left (so a bad count cannot size an allocation or a loop).
   */
  count(minBits = 1): number {
    const n = this.uint();
    if (n * minBits > this.remaining()) throw new Error('PRC count runs past the end');
    return n;
  }

  bit(): boolean {
    const byte = Math.floor(this.pos / 8);
    if (byte >= this.bytes.length) throw new Error('PRC data ends early');
    const v = (this.bytes[byte]! >> (7 - (this.pos & 7))) & 1;
    this.pos++;
    return v === 1;
  }

  bits(n: number): number {
    let v = 0;
    for (let i = 0; i < n; i++) v = v * 2 + (this.bit() ? 1 : 0);
    return v;
  }

  /** A Character: eight bits, 0..255. */
  char(): number {
    return this.bits(8);
  }

  /** An UnsignedShort: two characters, low byte first. */
  short(): number {
    const low = this.char();
    return low | (this.char() << 8);
  }

  /** An UnsignedInteger: while a 1 bit, one more byte (lowest first); a 0 bit ends it. */
  uint(): number {
    let v = 0;
    let scale = 1;
    let count = 0;
    while (this.bit()) {
      if (++count > 5) throw new Error('PRC unsigned integer is too long');
      v += this.char() * scale;
      scale *= 256;
    }
    return v >>> 0 === v ? v : v % 2 ** 32;
  }

  /** An Integer: as an unsigned integer, then sign-extended from the bytes read. */
  int(): number {
    let v = 0;
    let count = 0;
    while (this.bit()) {
      if (count >= 5) throw new Error('PRC integer is too long');
      const c = this.char();
      if (count < 4) v |= c << (8 * count);
      count++;
    }
    if (count === 0 || count >= 4) return v | 0;
    const shift = 32 - 8 * count;
    return (v << shift) >> shift;
  }

  /** A String: a "not empty" bit, then the length and the UTF-8 bytes. */
  string(): string {
    if (!this.bit()) return '';
    const length = this.uint();
    if (length * 8 > this.remaining()) throw new Error('PRC string runs past the end');
    const out = new Uint8Array(length);
    for (let i = 0; i < length; i++) out[i] = this.char();
    return new TextDecoder().decode(out);
  }

  /** A Double (see the class comment); the mantissa repeats earlier bytes by offset. */
  double(): number {
    const table = tables();
    let bits = 0;
    let code: Code | undefined;
    for (let length = 1; length <= 22 && !code; length++) {
      bits = bits * 2 + (this.bit() ? 1 : 0);
      code = table.get(length * 0x400000 + bits);
    }
    if (!code) throw new Error('PRC double has an unknown code');
    if (isZeroCode(code)) return 0;
    // Little-endian bytes: 7 holds the sign and high exponent, 6 the low exponent and top mantissa bits.
    const value = new DataView(new ArrayBuffer(8));
    value.setUint32(4, code.hi, true);
    value.setUint32(0, code.lo, true);
    if (this.bit()) value.setUint8(7, value.getUint8(7) | 0x80);
    if (code.value || !this.bit()) return value.getFloat64(0, true);
    value.setUint8(6, value.getUint8(6) | this.bits(4));
    for (let at = 5; at >= 0; at--) {
      if (this.bit()) {
        value.setUint8(at, this.char());
        continue;
      }
      const offset = this.bits(3);
      if (offset === 0) {
        // The rest repeat the byte before.
        const b = value.getUint8(at + 1);
        for (let k = at; k >= 0; k--) value.setUint8(k, b);
        break;
      }
      if (offset === 6) {
        // The rest but the last repeat the byte before; the last is given.
        const b = value.getUint8(at + 1);
        for (let k = at; k >= 1; k--) value.setUint8(k, b);
        value.setUint8(0, this.char());
        break;
      }
      if (at + offset > 7) throw new Error('PRC double repeats a byte it does not have');
      value.setUint8(at, value.getUint8(at + offset));
    }
    return value.getFloat64(0, true);
  }

  /** UserData: a number of bits, skipped. */
  userData(): void {
    const n = this.uint();
    if (n > this.bytes.length * 8 - this.pos) throw new Error('PRC user data runs past the end');
    this.pos += n;
  }
}

export class PrcBitWriter {
  private out: number[] = [];
  private current = 0;
  private count = 0;

  bit(v: boolean | number): this {
    this.current = (this.current << 1) | (v ? 1 : 0);
    if (++this.count === 8) {
      this.out.push(this.current);
      this.current = 0;
      this.count = 0;
    }
    return this;
  }

  bits(value: number, n: number): this {
    for (let i = n - 1; i >= 0; i--) this.bit(Math.floor(value / 2 ** i) % 2);
    return this;
  }

  char(v: number): this {
    return this.bits(v & 0xff, 8);
  }

  short(v: number): this {
    return this.char(v & 0xff).char((v >> 8) & 0xff);
  }

  uint(v: number): this {
    let rest = v >>> 0;
    while (rest !== 0) {
      this.bit(1).char(rest & 0xff);
      rest = Math.floor(rest / 256);
    }
    return this.bit(0);
  }

  int(v: number): this {
    let rest = v | 0;
    for (;;) {
      const c = rest & 0xff;
      rest >>= 8;
      this.bit(1).char(c);
      if ((rest === 0 && !(c & 0x80)) || (rest === -1 && c & 0x80)) break;
    }
    return this.bit(0);
  }

  string(s: string): this {
    if (s === '') return this.bit(0);
    const bytes = new TextEncoder().encode(s);
    this.bit(1).uint(bytes.length);
    for (const b of bytes) this.char(b);
    return this;
  }

  /** A double: its frequent-value code when it has one, else its exponent's code and every mantissa byte. */
  double(d: number): this {
    tables();
    const view = new DataView(new ArrayBuffer(8));
    view.setFloat64(0, d, true);
    const hi = view.getUint32(4, true);
    const lo = view.getUint32(0, true);
    if (d === 0) {
      const zero = valueCodes.find(isZeroCode)!;
      return this.bits(zero.bits, zero.length);
    }
    const absHi = hi & 0x7fffffff;
    const frequent = valueCodes.find((c) => c.hi === absHi && c.lo === lo && !isZeroCode(c));
    if (frequent) return this.bits(frequent.bits, frequent.length).bit(hi >>> 31);
    const exponent = exponentCodes[(absHi >>> 20) & 0x7ff]!;
    this.bits(exponent.bits, exponent.length).bit(hi >>> 31);
    if ((absHi & 0xfffff) === 0 && lo === 0) return this.bit(0);
    this.bit(1).bits(view.getUint8(6) & 0x0f, 4);
    for (let at = 5; at >= 0; at--) this.bit(1).char(view.getUint8(at));
    return this;
  }

  /** Empty user data. */
  userData(): this {
    return this.uint(0);
  }

  /** The bits so far, the last byte filled with zeros. */
  finish(): Uint8Array {
    const out = [...this.out];
    if (this.count > 0) out.push(this.current << (8 - this.count));
    return Uint8Array.from(out);
  }
}
