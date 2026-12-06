import { BLACK_MAKEUP, BLACK_TERM, EXTENDED_MAKEUP, WHITE_MAKEUP, WHITE_TERM } from './tiff.ts';
import { TiffFormatError } from './tiffErrors.ts';

/**
 * CCITT fax decoding: Group 4 (ITU-T T.6), and Group 3 (T.4) in one dimension (modified Huffman) or
 * two. Codes are read most significant bit first; reverse the bytes first for FillOrder 2.
 */

export interface CcittOptions {
  /** < 0: Group 4. 0: every line one-dimensional. > 0: Group 3 where a tag bit after each EOL says 1-D or 2-D. */
  k: number;
  columns: number;
  rows: number;
  /** Every line starts on a byte boundary (TIFF compression 2). */
  encodedByteAlign?: boolean;
}

const key = (len: number, code: number) => (len << 14) | code;

function runTable(term: string[], makeup: string[]): Map<number, number> {
  const m = new Map<number, number>();
  const add = (s: string, run: number) => m.set(key(s.length, parseInt(s, 2)), run);
  term.forEach((s, i) => add(s, i));
  makeup.forEach((s, i) => add(s, (i + 1) * 64));
  EXTENDED_MAKEUP.forEach((s, i) => add(s, 1792 + i * 64));
  return m;
}
const WHITE = runTable(WHITE_TERM, WHITE_MAKEUP);
const BLACK = runTable(BLACK_TERM, BLACK_MAKEUP);

const PASS = 10;
const HORIZONTAL = 11;
const MODES = new Map<number, number>(
  Object.entries({ '1': 0, '011': 1, '010': -1, '000011': 2, '000010': -2, '0000011': 3, '0000010': -3, '001': HORIZONTAL, '0001': PASS }).map(([s, m]) => [key(s.length, parseInt(s, 2)), m]),
);

class Bits {
  pos = 0;
  constructor(private d: Uint8Array) {}
  bit(): number {
    if (this.pos >= this.d.length * 8) throw new TiffFormatError('CCITT data ends early');
    const b = (this.d[this.pos >> 3]! >> (7 - (this.pos & 7))) & 1;
    this.pos++;
    return b;
  }
  align() {
    this.pos = (this.pos + 7) & ~7;
  }
  /** Consumes an EOL (eleven or more zeros, then a one; extra zeros are fill) if one is next. */
  skipEol(): boolean {
    const end = this.d.length * 8;
    let p = this.pos;
    while (p < end && ((this.d[p >> 3]! >> (7 - (p & 7))) & 1) === 0) p++;
    if (p >= end || p - this.pos < 11) return false;
    this.pos = p + 1;
    return true;
  }
}

function readRun(b: Bits, black: boolean): number {
  const table = black ? BLACK : WHITE;
  let total = 0;
  for (;;) {
    let code = 0;
    let run: number | undefined;
    for (let len = 1; len <= 13 && run === undefined; len++) {
      code = (code << 1) | b.bit();
      run = table.get(key(len, code));
    }
    if (run === undefined) throw new TiffFormatError('CCITT run code is not valid');
    total += run;
    if (run < 64) return total;
  }
}

function readMode(b: Bits): number {
  let code = 0;
  for (let len = 1; len <= 7; len++) {
    code = (code << 1) | b.bit();
    const m = MODES.get(key(len, code));
    if (m !== undefined) return m;
  }
  throw new TiffFormatError('CCITT mode code is not valid');
}

/** Positions where the colour changes along a line, first to black; a position of `width` ends the line. */
function line1d(b: Bits, width: number): number[] {
  const cur: number[] = [];
  let x = 0;
  let black = false;
  while (x < width) {
    x = Math.min(x + readRun(b, black), width);
    cur.push(x);
    black = !black;
  }
  return cur;
}

function line2d(b: Bits, ref: number[], width: number): number[] {
  const cur: number[] = [];
  let a0 = -1;
  let black = false;
  let ri = 0;
  while (a0 < width) {
    // b1: the first change right of a0 to the colour opposite a0's (even entries turn black).
    while (ri > 0 && ref[ri - 1]! > a0) ri--;
    while (ri < ref.length && (ref[ri]! <= a0 || (ri & 1) !== (black ? 1 : 0))) ri++;
    const b1 = ri < ref.length ? ref[ri]! : width;
    const b2 = ri + 1 < ref.length ? ref[ri + 1]! : width;
    const mode = readMode(b);
    if (mode === PASS) {
      a0 = b2;
    } else if (mode === HORIZONTAL) {
      const a1 = Math.min(Math.max(a0, 0) + readRun(b, black), width);
      const a2 = Math.min(a1 + readRun(b, !black), width);
      cur.push(a1, a2);
      a0 = a2;
    } else {
      const a1 = b1 + mode;
      if (a1 <= a0 || a1 > width) throw new TiffFormatError('CCITT vertical code points outside the line');
      cur.push(a1);
      a0 = a1;
      black = !black;
    }
  }
  return cur;
}

function setBits(out: Uint8Array, base: number, from: number, to: number) {
  let i = from;
  while (i < to && i & 7) {
    out[base + (i >> 3)]! |= 0x80 >> (i & 7);
    i++;
  }
  while (i + 8 <= to) {
    out[base + (i >> 3)] = 0xff;
    i += 8;
  }
  while (i < to) {
    out[base + (i >> 3)]! |= 0x80 >> (i & 7);
    i++;
  }
}

/** Rows of `columns` pixels packed eight to a byte, most significant bit first, 1 for black. Throws if the data is invalid or ends early. */
export function decodeCcitt(data: Uint8Array, o: CcittOptions): Uint8Array {
  const { columns, rows } = o;
  if (!Number.isInteger(columns) || !Number.isInteger(rows) || columns < 1 || rows < 1) throw new TiffFormatError('CCITT size is not valid');
  const stride = (columns + 7) >> 3;
  const out = new Uint8Array(stride * rows);
  const b = new Bits(data);
  let ref: number[] = [];
  for (let y = 0; y < rows; y++) {
    let twoD = o.k < 0;
    if (o.k >= 0) {
      const eol = b.skipEol();
      if (o.k > 0) {
        if (!eol) throw new TiffFormatError('CCITT two-dimensional Group 3 line has no EOL');
        twoD = b.bit() === 0;
      }
    }
    const cur = twoD ? line2d(b, ref, columns) : line1d(b, columns);
    for (let i = 0; i < cur.length; i += 2) {
      const to = i + 1 < cur.length ? Math.min(cur[i + 1]!, columns) : columns;
      if (cur[i]! < to) setBits(out, y * stride, cur[i]!, to);
    }
    ref = cur;
    if (o.encodedByteAlign) b.align();
  }
  return out;
}
