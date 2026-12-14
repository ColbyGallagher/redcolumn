import { TiffFormatError } from './tiffErrors.ts';

/** Each function returns exactly `size` bytes, or throws if the data holds fewer. Extra data is ignored. */

/** PackBits (TIFF 6.0 section 9). */
export function packBitsDecode(data: Uint8Array, size: number): Uint8Array {
  const out = new Uint8Array(size);
  let ip = 0;
  let op = 0;
  while (op < size && ip < data.length) {
    const n = data[ip++]!;
    if (n < 128) {
      const count = n + 1;
      if (ip + count > data.length) throw new TiffFormatError('PackBits literal runs past the end of the data');
      out.set(data.subarray(ip, ip + Math.min(count, size - op)), op);
      ip += count;
      op += count;
    } else if (n > 128) {
      if (ip >= data.length) throw new TiffFormatError('PackBits repeat has no byte');
      const count = 257 - n;
      out.fill(data[ip++]!, op, Math.min(op + count, size));
      op += count;
    }
  }
  if (op < size) throw new TiffFormatError('PackBits data ends early');
  return out;
}

/** LZW as in TIFF 6.0 section 13: most significant bit first, codes widen one code early. */
export function lzwDecode(data: Uint8Array, size: number): Uint8Array {
  const out = new Uint8Array(size);
  const prefix = new Uint16Array(4096);
  const suffix = new Uint8Array(4096);
  const firstByte = new Uint8Array(4096);
  const length = new Uint16Array(4096);
  for (let i = 0; i < 256; i++) {
    suffix[i] = i;
    firstByte[i] = i;
    length[i] = 1;
  }
  let next = 258;
  let bits = 9;
  let old = -1;
  let acc = 0;
  let have = 0;
  let ip = 0;
  let op = 0;
  const emit = (code: number) => {
    const len = length[code]!;
    let p = op + len - 1;
    for (let c = code; ; c = prefix[c]!) {
      if (p < size) out[p] = suffix[c]!;
      p--;
      if (length[c] === 1) break;
    }
    op += len;
  };
  while (op < size) {
    while (have < bits) {
      if (ip >= data.length) throw new TiffFormatError('LZW data ends early');
      acc = (acc << 8) | data[ip++]!;
      have += 8;
    }
    const code = (acc >> (have - bits)) & ((1 << bits) - 1);
    have -= bits;
    acc &= (1 << have) - 1;
    if (code === 257) break;
    if (code === 256) {
      next = 258;
      bits = 9;
      old = -1;
      continue;
    }
    if (old < 0) {
      if (code > 255) throw new TiffFormatError('LZW stream does not start with a literal');
      emit(code);
    } else {
      if (code > next || (code === next && next >= 4096)) throw new TiffFormatError('LZW code is not in the table');
      const add = () => {
        if (next >= 4096) return;
        prefix[next] = old;
        suffix[next] = firstByte[code < next ? code : old]!;
        firstByte[next] = firstByte[old]!;
        length[next] = length[old]! + 1;
        next++;
        if (next >= (1 << bits) - 1 && bits < 12) bits++;
      };
      if (code < next) {
        emit(code);
        add();
      } else {
        add();
        emit(code);
      }
    }
    old = code;
  }
  if (op < size) throw new TiffFormatError('LZW data ends early');
  return out;
}

/** zlib Deflate (compression 8 and 32946), by the platform's DecompressionStream. */
export async function inflate(data: Uint8Array, size: number): Promise<Uint8Array> {
  // unsafe-ok: bounded here: reads at most `size` bytes (the strip's size from its header) into a fixed buffer, then cancels
  const stream = new DecompressionStream('deflate');
  const writer = stream.writable.getWriter();
  writer.write(data as Uint8Array<ArrayBuffer>).catch(() => {});
  writer.close().catch(() => {});
  const reader = stream.readable.getReader();
  const out = new Uint8Array(size);
  let n = 0;
  try {
    while (n < size) {
      const { done, value } = await reader.read();
      if (done) break;
      const take = Math.min(value.length, size - n);
      out.set(value.subarray(0, take), n);
      n += take;
    }
  } catch {
    throw new TiffFormatError('Deflate data is corrupt');
  } finally {
    reader.cancel().catch(() => {});
  }
  if (n < size) throw new TiffFormatError('Deflate data ends early');
  return out;
}
