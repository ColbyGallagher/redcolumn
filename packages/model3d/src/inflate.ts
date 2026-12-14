/**
 * zlib streams (RFC 1950 around RFC 1951 deflate), decompressed synchronously, for the PRC
 * sections: each is a zlib stream that starts at a known offset and ends wherever its last
 * block says, so the decoder stops at the end of the stream and reports where that was.
 */

const LENGTH_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LENGTH_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CODE_LENGTH_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/** A Huffman code as a lookup table indexed by the next `bits` input bits: symbol << 4 | code length. */
interface Huffman {
  table: Uint32Array;
  bits: number;
}

function huffman(lengths: ArrayLike<number>): Huffman {
  let maxBits = 1;
  const count = new Array<number>(16).fill(0);
  for (let i = 0; i < lengths.length; i++) {
    const n = lengths[i]!;
    count[n]!++;
    if (n > maxBits) maxBits = n;
  }
  count[0] = 0;
  // More codes of a length than there are bit patterns for: the table would decode the wrong symbols.
  let left = 1;
  for (let bits = 1; bits <= 15; bits++) {
    left = left * 2 - count[bits]!;
    if (left < 0) throw new Error('zlib stream has an over-subscribed code');
  }
  const next = new Array<number>(16).fill(0);
  let code = 0;
  for (let bits = 1; bits <= 15; bits++) {
    code = (code + count[bits - 1]!) << 1;
    next[bits] = code;
  }
  const size = 1 << maxBits;
  const table = new Uint32Array(size);
  for (let symbol = 0; symbol < lengths.length; symbol++) {
    const n = lengths[symbol]!;
    if (!n) continue;
    const c = next[n]!++;
    // Deflate sends codes from their high bit; the table is indexed by bits as they arrive.
    let reversed = 0;
    for (let i = 0; i < n; i++) reversed |= ((c >> i) & 1) << (n - 1 - i);
    for (let i = reversed; i < size; i += 1 << n) table[i] = (symbol << 4) | n;
  }
  return { table, bits: maxBits };
}

let fixed: { litlen: Huffman; dist: Huffman } | null = null;
function fixedCodes() {
  if (!fixed) {
    const lengths = new Array<number>(288);
    for (let i = 0; i < 288; i++) lengths[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
    fixed = { litlen: huffman(lengths), dist: huffman(new Array<number>(30).fill(5)) };
  }
  return fixed;
}

/** Above this many bytes a stream is not decompressed (a small stream can expand a thousandfold). */
export const MAX_INFLATED_BYTES = 256 * 1024 * 1024;

class Output {
  buf = new Uint8Array(1 << 16);
  length = 0;
  readonly limit: number;
  constructor(limit: number) {
    this.limit = limit;
  }
  ensure(n: number) {
    if (this.length + n > this.limit) throw new Error('zlib stream is too large');
    if (this.length + n <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < this.length + n) size *= 2;
    size = Math.min(size, Math.max(this.limit, this.length + n));
    const next = new Uint8Array(size);
    next.set(this.buf.subarray(0, this.length));
    this.buf = next;
  }
}

/**
 * Decompresses the zlib stream starting at `start`. Returns the data and the offset just past the
 * stream (after its Adler-32 checksum), which is checked. Throws when the data would pass `maxOutput` bytes.
 */
export function inflateZlib(input: Uint8Array, start = 0, maxOutput = MAX_INFLATED_BYTES): { data: Uint8Array; end: number } {
  if (start + 2 > input.length) throw new Error('zlib stream is cut short');
  const cmf = input[start]!;
  const flg = input[start + 1]!;
  if ((cmf & 0x0f) !== 8 || (cmf * 256 + flg) % 31 !== 0) throw new Error('Not a zlib stream');
  if (flg & 0x20) throw new Error('zlib preset dictionaries are not supported');
  let pos = start + 2;
  let bitBuf = 0;
  let bitCount = 0;
  const need = (n: number) => {
    while (bitCount < n) {
      if (pos >= input.length) throw new Error('zlib stream is cut short');
      bitBuf |= input[pos++]! << bitCount;
      bitCount += 8;
    }
  };
  const take = (n: number) => {
    if (n === 0) return 0;
    need(n);
    const v = bitBuf & ((1 << n) - 1);
    bitBuf >>>= n;
    bitCount -= n;
    return v;
  };
  const decode = (h: Huffman) => {
    // Near the end of the input there may be fewer bits than the longest code; pad with zeros.
    while (bitCount < h.bits && pos < input.length) {
      bitBuf |= input[pos++]! << bitCount;
      bitCount += 8;
    }
    const entry = h.table[bitBuf & ((1 << h.bits) - 1)]!;
    const n = entry & 15;
    if (n === 0 || n > bitCount) throw new Error('zlib stream has a bad code');
    bitBuf >>>= n;
    bitCount -= n;
    return entry >> 4;
  };

  const out = new Output(maxOutput);
  let last = false;
  while (!last) {
    last = take(1) === 1;
    const type = take(2);
    if (type === 0) {
      // Stored: skip to the byte boundary; the bit buffer only ever holds whole unread bytes past it.
      bitBuf = 0;
      pos -= bitCount >> 3;
      bitCount = 0;
      if (pos + 4 > input.length) throw new Error('zlib stream is cut short');
      const len = input[pos]! | (input[pos + 1]! << 8);
      const nlen = input[pos + 2]! | (input[pos + 3]! << 8);
      if ((len ^ 0xffff) !== nlen) throw new Error('zlib stored block has a bad length');
      pos += 4;
      if (pos + len > input.length) throw new Error('zlib stream is cut short');
      out.ensure(len);
      out.buf.set(input.subarray(pos, pos + len), out.length);
      out.length += len;
      pos += len;
      continue;
    }
    let litlen: Huffman;
    let dist: Huffman;
    if (type === 1) ({ litlen, dist } = fixedCodes());
    else if (type === 2) {
      const nlen = take(5) + 257;
      const ndist = take(5) + 1;
      const ncode = take(4) + 4;
      const codeLengths = new Array<number>(19).fill(0);
      for (let i = 0; i < ncode; i++) codeLengths[CODE_LENGTH_ORDER[i]!] = take(3);
      const lengthCode = huffman(codeLengths);
      const lengths: number[] = [];
      while (lengths.length < nlen + ndist) {
        const sym = decode(lengthCode);
        if (sym < 16) lengths.push(sym);
        else if (sym === 16) {
          if (!lengths.length) throw new Error('zlib stream repeats a length it does not have');
          const prev = lengths[lengths.length - 1]!;
          for (let n = 3 + take(2); n > 0; n--) lengths.push(prev);
        } else if (sym === 17) for (let n = 3 + take(3); n > 0; n--) lengths.push(0);
        else for (let n = 11 + take(7); n > 0; n--) lengths.push(0);
      }
      if (lengths.length > nlen + ndist) throw new Error('zlib stream has too many code lengths');
      litlen = huffman(lengths.slice(0, nlen));
      dist = huffman(lengths.slice(nlen));
    } else throw new Error('zlib stream has a bad block type');

    for (;;) {
      const sym = decode(litlen);
      if (sym < 256) {
        out.ensure(1);
        out.buf[out.length++] = sym;
        continue;
      }
      if (sym === 256) break;
      const li = sym - 257;
      if (li >= 29) throw new Error('zlib stream has a bad length code');
      const length = LENGTH_BASE[li]! + take(LENGTH_EXTRA[li]!);
      const di = decode(dist);
      if (di >= 30) throw new Error('zlib stream has a bad distance code');
      const distance = DIST_BASE[di]! + take(DIST_EXTRA[di]!);
      if (distance > out.length) throw new Error('zlib stream refers back past its start');
      out.ensure(length);
      const b = out.buf;
      let from = out.length - distance;
      for (let i = 0; i < length; i++) b[out.length++] = b[from++]!;
    }
  }
  // The checksum starts at the next whole byte.
  pos -= bitCount >> 3;
  if (pos + 4 > input.length) throw new Error('zlib stream is cut short');
  const data = out.buf.slice(0, out.length);
  const expected = ((input[pos]! << 24) | (input[pos + 1]! << 16) | (input[pos + 2]! << 8) | input[pos + 3]!) >>> 0;
  if (adler32(data) !== expected) throw new Error('zlib stream fails its checksum');
  return { data, end: pos + 4 };
}

export function adler32(data: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.length; ) {
    const end = Math.min(data.length, i + 5552);
    for (; i < end; i++) {
      a += data[i]!;
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}
