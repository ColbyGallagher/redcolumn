import { decodeCcitt } from './ccittDecode.ts';
import { inflate, lzwDecode, packBitsDecode } from './tiffDecompress.ts';
import { TiffFormatError, TiffUnsupportedError, type TiffUnsupportedReason } from './tiffErrors.ts';

export { TiffFormatError, TiffUnsupportedError, type TiffUnsupportedReason };

/**
 * TIFF reader for scanned drawings: classic TIFF (not BigTIFF), either byte order, any number of
 * pages. `readTiff` parses the structure and describes each page without decoding it, so a caller
 * can pass CCITT data straight to a PDF (see `isCcittPassthrough`); `decodeTiffPage` decodes to samples.
 * Errors carry developer messages only; the app words its own text.
 */

/** Largest page decoded: pixels, and bytes of the undecoded sample buffer. */
export const MAX_PIXELS = 2 ** 30;
export const MAX_BYTES = 2 ** 29;

/** One strip or tile as stored. `data` is a view into the file bytes. */
export interface TiffSegment {
  data: Uint8Array;
  /** Placement in the image. A tile at the right or bottom edge is stored whole, so it may extend past the image. */
  x: number;
  y: number;
  /** Stored size: the strip's rows, or the full tile size. */
  width: number;
  height: number;
  /** Colour plane for PlanarConfig 2, else 0. */
  plane: number;
}

/** What a PDF CCITTFaxDecode filter needs for a page whose data is one segment. */
export interface CcittParams {
  /** -1 Group 4, 0 modified Huffman and 1-D Group 3, > 0 2-D Group 3. */
  k: number;
  columns: number;
  rows: number;
  encodedByteAlign: boolean;
  endOfLine: boolean;
  /** PDF's BlackIs1, which makes a PDF show the page right way round: set for BlackIsZero files, whose black runs are white pixels. */
  blackIs1: boolean;
}

export interface TiffPage {
  /** Position among the pages returned (reduced-resolution subfiles are skipped). */
  index: number;
  width: number;
  height: number;
  bitsPerSample: number[];
  samplesPerPixel: number;
  /** 0 WhiteIsZero, 1 BlackIsZero, 2 RGB, 3 palette; others are unsupported when decoding. */
  photometric: number;
  compression: number;
  fillOrder: number;
  /** TIFF Orientation 1 to 8, as stored. Decoded samples are not rotated; the caller applies it. */
  orientation: number;
  planarConfig: number;
  predictor: number;
  t4Options: number;
  t6Options: number;
  extraSamples: number[];
  /** 16-bit entries, all reds then greens then blues. */
  colourMap: Uint16Array | null;
  /** Pixels per inch, or null when the unit is missing or none (TIFF's default unit of inch is not assumed). */
  dpi: [x: number, y: number] | null;
  tiled: boolean;
  segments: TiffSegment[];
  /** Set for compression 2, 3 and 4. */
  ccitt: CcittParams | null;
}

export interface TiffFile {
  littleEndian: boolean;
  pages: TiffPage[];
}

const TAGS = new Set([254, 256, 257, 258, 259, 262, 266, 273, 274, 277, 278, 279, 282, 283, 284, 292, 293, 296, 317, 320, 322, 323, 324, 325, 338]);
const TYPE_SIZE: Record<number, number> = { 1: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1 };

class Reader {
  private v: DataView;
  constructor(
    readonly bytes: Uint8Array,
    readonly le: boolean,
  ) {
    this.v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  check(at: number, len: number, what: string) {
    if (!Number.isInteger(at) || at < 0 || len < 0 || at + len > this.bytes.length) throw new TiffFormatError(`${what} lies outside the file`);
  }
  u16(at: number) {
    this.check(at, 2, 'a value');
    return this.v.getUint16(at, this.le);
  }
  u32(at: number) {
    this.check(at, 4, 'a value');
    return this.v.getUint32(at, this.le);
  }
}

export function readTiff(bytes: Uint8Array): TiffFile {
  if (bytes.length < 8) throw new TiffFormatError('file is too short to be a TIFF');
  const order = String.fromCharCode(bytes[0]!, bytes[1]!);
  if (order !== 'II' && order !== 'MM') throw new TiffFormatError('not a TIFF file');
  const r = new Reader(bytes, order === 'II');
  const magic = r.u16(2);
  if (magic === 43) throw new TiffUnsupportedError('bigTiff', 'BigTIFF is not supported');
  if (magic !== 42) throw new TiffFormatError('not a TIFF file');
  const pages: TiffPage[] = [];
  const seen = new Set<number>();
  for (let ifd = r.u32(4); ifd; ) {
    if (seen.has(ifd)) throw new TiffFormatError('IFD chain loops');
    seen.add(ifd);
    const tags = new Map<number, number[]>();
    const n = r.u16(ifd);
    r.check(ifd + 2, n * 12 + 4, 'an IFD');
    for (let i = 0; i < n; i++) {
      const at = ifd + 2 + i * 12;
      const tag = r.u16(at);
      const size = TYPE_SIZE[r.u16(at + 2)];
      if (!TAGS.has(tag) || !size) continue;
      const count = r.u32(at + 4);
      const where = count * size <= 4 ? at + 8 : r.u32(at + 8);
      r.check(where, count * size, `tag ${tag} data`);
      tags.set(tag, readValues(r, r.u16(at + 2), count, where));
    }
    if (((tags.get(254)?.[0] ?? 0) & 1) === 0) pages.push(buildPage(r, tags, pages.length));
    ifd = r.u32(ifd + 2 + n * 12);
  }
  if (!pages.length) throw new TiffFormatError('the file has no full-resolution pages');
  return { littleEndian: r.le, pages };
}

function readValues(r: Reader, type: number, count: number, at: number): number[] {
  const out = new Array<number>(count);
  for (let i = 0; i < count; i++) {
    if (type === 3) out[i] = r.u16(at + i * 2);
    else if (type === 4) out[i] = r.u32(at + i * 4);
    else if (type === 5) {
      const den = r.u32(at + i * 8 + 4);
      out[i] = den ? r.u32(at + i * 8) / den : 0;
    } else out[i] = r.bytes[at + i]!;
  }
  return out;
}

function buildPage(r: Reader, tags: Map<number, number[]>, index: number): TiffPage {
  const one = (tag: number, def?: number): number => {
    const v = tags.get(tag)?.[0] ?? def;
    if (v === undefined) throw new TiffFormatError(`required tag ${tag} is missing`);
    return v;
  };
  const dim = (tag: number) => {
    const v = one(tag);
    if (!Number.isInteger(v) || v < 1 || v > 2 ** 31) throw new TiffFormatError(`tag ${tag} is not a valid size`);
    return v;
  };
  const width = dim(256);
  const height = dim(257);
  const spp = one(277, 1);
  const bits = tags.get(258) ?? [1];
  while (bits.length < spp) bits.push(bits[bits.length - 1]!);
  const compression = one(259, 1);
  const photometric = one(262);
  const planarConfig = one(284, 1);
  const t4Options = one(292, 0);
  const tiled = tags.has(322) && tags.has(323) && tags.has(324);
  const segments = tiled ? tileSegments(r, tags, width, height, planarConfig === 2 ? spp : 1) : stripSegments(r, tags, width, height, planarConfig === 2 ? spp : 1);

  const unit = one(296, 1);
  const xr = tags.get(282)?.[0];
  const yr = tags.get(283)?.[0];
  const scale = unit === 2 ? 1 : unit === 3 ? 2.54 : 0;
  const dpi: [number, number] | null = scale && xr && yr && xr > 0 && yr > 0 ? [xr * scale, yr * scale] : null;

  const ccitt: CcittParams | null =
    compression === 2 || compression === 3 || compression === 4
      ? {
          k: compression === 4 ? -1 : compression === 3 && t4Options & 1 ? 4 : 0,
          columns: width,
          rows: height,
          encodedByteAlign: compression === 2,
          endOfLine: compression === 3,
          // Runs are coded as black and white. A BlackIsZero file (libtiff writes these) has its runs the other
          // way round: its black runs are white pixels. Only for those does a PDF need BlackIs1.
          blackIs1: photometric === 1,
        }
      : null;
  return {
    index,
    width,
    height,
    bitsPerSample: bits.slice(0, spp),
    samplesPerPixel: spp,
    photometric,
    compression,
    fillOrder: one(266, 1),
    orientation: one(274, 1),
    planarConfig,
    predictor: one(317, 1),
    t4Options,
    t6Options: one(293, 0),
    extraSamples: tags.get(338) ?? [],
    colourMap: tags.has(320) ? Uint16Array.from(tags.get(320)!) : null,
    dpi,
    tiled,
    segments,
    ccitt,
  };
}

function segment(r: Reader, offset: number, count: number, x: number, y: number, width: number, height: number, plane: number): TiffSegment {
  r.check(offset, count, 'image data');
  return { data: r.bytes.subarray(offset, offset + count), x, y, width, height, plane };
}

function stripSegments(r: Reader, tags: Map<number, number[]>, width: number, height: number, planes: number): TiffSegment[] {
  const offsets = tags.get(273);
  if (!offsets?.length) throw new TiffFormatError('the page has no image data');
  const rps = Math.min(tags.get(278)?.[0] ?? height, height);
  if (rps < 1) throw new TiffFormatError('RowsPerStrip is zero');
  const perPlane = Math.ceil(height / rps);
  if (offsets.length < perPlane * planes) throw new TiffFormatError('fewer strip offsets than strips');
  const counts = tags.get(279) ?? (offsets.length === 1 ? [r.bytes.length - offsets[0]!] : undefined);
  if (!counts || counts.length < perPlane * planes) throw new TiffFormatError('strip byte counts are missing');
  const out: TiffSegment[] = [];
  for (let p = 0; p < planes; p++)
    for (let s = 0; s < perPlane; s++) {
      const i = p * perPlane + s;
      out.push(segment(r, offsets[i]!, counts[i]!, 0, s * rps, width, Math.min(rps, height - s * rps), p));
    }
  return out;
}

function tileSegments(r: Reader, tags: Map<number, number[]>, width: number, height: number, planes: number): TiffSegment[] {
  const tw = tags.get(322)![0]!;
  const th = tags.get(323)![0]!;
  if (!(tw >= 1 && th >= 1)) throw new TiffFormatError('tile size is zero');
  const offsets = tags.get(324)!;
  const counts = tags.get(325);
  const across = Math.ceil(width / tw);
  const down = Math.ceil(height / th);
  const n = across * down * planes;
  if (!counts || offsets.length < n || counts.length < n) throw new TiffFormatError('tile offsets or byte counts are missing');
  const out: TiffSegment[] = [];
  for (let i = 0; i < n; i++) {
    const t = i % (across * down);
    out.push(segment(r, offsets[i]!, counts[i]!, (t % across) * tw, Math.floor(t / across) * th, tw, th, Math.floor(i / (across * down))));
  }
  return out;
}

/** True when the page's data is CCITT in one strip with nothing to undo first, so a PDF can hold it as is. */
export function isCcittPassthrough(page: TiffPage): boolean {
  const s = page.segments[0];
  return (
    page.ccitt !== null &&
    page.segments.length === 1 &&
    !page.tiled &&
    s!.height === page.height &&
    page.fillOrder === 1 &&
    page.samplesPerPixel === 1 &&
    page.bitsPerSample[0] === 1 &&
    (page.photometric === 0 || page.photometric === 1) &&
    !(page.compression === 4 && page.t6Options & 2) &&
    !(page.compression === 3 && page.t4Options & 2)
  );
}

// ---- Decoding ----------------------------------------------------------------------------------------

/**
 * A decoded page. `data` is one of:
 * - bilevel: rows packed eight pixels to a byte, most significant bit first, rows padded to whole bytes
 *   with zero bits; 1 is black.
 * - grey: one byte per pixel, 0 black, 255 white.
 * - rgb: three bytes per pixel. Palette pages are expanded to this (ColorMap values are taken as their
 *   high byte); alpha and other extra samples are dropped.
 */
export interface DecodedPage {
  kind: 'bilevel' | 'grey' | 'rgb';
  width: number;
  height: number;
  data: Uint8Array;
}

const unsupported = (reason: TiffUnsupportedReason, message: string) => new TiffUnsupportedError(reason, message);

function layout(p: TiffPage): 'bilevel' | 'grey' | 'rgb' | 'palette' {
  if (![1, 2, 3, 4, 5, 8, 32773, 32946].includes(p.compression)) throw unsupported('compression', `compression ${p.compression} is not supported`);
  const bits = p.bitsPerSample[0]!;
  if (!p.bitsPerSample.every((b) => b === bits) || (bits !== 1 && bits !== 8)) throw unsupported('bitDepth', `${p.bitsPerSample.join(',')} bits per sample is not supported`);
  if (p.planarConfig === 2 && p.samplesPerPixel > 1) throw unsupported('planar', 'separate colour planes are not supported');
  let kind: 'bilevel' | 'grey' | 'rgb' | 'palette';
  if (p.photometric === 0 || p.photometric === 1) kind = bits === 1 ? 'bilevel' : 'grey';
  else if (p.photometric === 2) kind = 'rgb';
  else if (p.photometric === 3) kind = 'palette';
  else throw unsupported('photometric', `photometric interpretation ${p.photometric} is not supported`);
  if ((kind === 'bilevel' || kind === 'palette') && p.samplesPerPixel !== 1) throw unsupported('samples', 'extra samples are not supported with 1-bit or palette pixels');
  if (kind === 'rgb' && (bits !== 8 || p.samplesPerPixel < 3)) throw unsupported('bitDepth', 'RGB needs three 8-bit samples');
  if (p.ccitt && kind !== 'bilevel') throw unsupported('compression', 'CCITT compression needs 1-bit black and white');
  if (p.compression === 4 && p.t6Options & 2) throw unsupported('ccittMode', 'CCITT uncompressed mode is not supported');
  if (p.compression === 3 && p.t4Options & 2) throw unsupported('ccittMode', 'CCITT uncompressed mode is not supported');
  if (p.predictor !== 1 && !(p.predictor === 2 && bits === 8)) throw unsupported('predictor', `predictor ${p.predictor} is not supported`);
  return kind;
}

const REVERSED = Uint8Array.from({ length: 256 }, (_, v) => {
  let r = 0;
  for (let i = 0; i < 8; i++) r |= ((v >> i) & 1) << (7 - i);
  return r;
});

export async function decodeTiffPage(page: TiffPage): Promise<DecodedPage> {
  const kind = layout(page);
  const { width, height, samplesPerPixel: spp } = page;
  const bits = page.bitsPerSample[0]!;
  const rowBytes = Math.ceil((width * spp * bits) / 8);
  if (width * height > MAX_PIXELS || rowBytes * height > MAX_BYTES) throw unsupported('tooLarge', `${width} x ${height} pixels is too large to decode`);
  const raw = new Uint8Array(rowBytes * height);

  for (const seg of page.segments) {
    const segRow = Math.ceil((seg.width * spp * bits) / 8);
    const need = segRow * seg.height;
    if (need > MAX_BYTES) throw unsupported('tooLarge', 'a strip or tile is too large to decode');
    let data = seg.data;
    if (page.fillOrder === 2) data = data.map((b) => REVERSED[b]!);
    let px: Uint8Array;
    if (page.ccitt) px = decodeCcitt(data, { ...page.ccitt, columns: seg.width, rows: seg.height });
    else if (page.compression === 1) {
      if (data.length < need) throw new TiffFormatError('strip data is shorter than its size');
      px = data;
    } else if (page.compression === 32773) px = packBitsDecode(data, need);
    else if (page.compression === 5) px = lzwDecode(data, need);
    else px = await inflate(data, need);
    if (page.predictor === 2) {
      px = px.slice(0, need);
      for (let r = 0; r < seg.height; r++) for (let i = r * segRow + spp; i < (r + 1) * segRow; i++) px[i]! += px[i - spp]!;
    }
    const bitsAcross = seg.x * spp * bits;
    if (bitsAcross % 8) throw new TiffFormatError('a tile does not start on a byte boundary');
    const at = bitsAcross / 8;
    const copy = Math.min(segRow, rowBytes - at);
    for (let r = 0; r < seg.height && seg.y + r < height; r++) raw.set(px.subarray(r * segRow, r * segRow + copy), (seg.y + r) * rowBytes + at);
  }

  const pixels = width * height;
  if (kind === 'bilevel') {
    // 1 is black. BlackIsZero stores black as 0, and for CCITT its black runs are white pixels (see CcittParams).
    const invert = page.photometric === 1;
    const mask = width & 7 ? 0xff << (8 - (width & 7)) : 0xff;
    for (let i = 0; i < raw.length; i++) {
      const last = (i + 1) % rowBytes === 0;
      raw[i] = (invert ? ~raw[i]! : raw[i]!) & (last ? mask : 0xff);
    }
    return { kind: 'bilevel', width, height, data: raw };
  }
  if (kind === 'grey') {
    const grey = new Uint8Array(pixels);
    for (let i = 0; i < pixels; i++) grey[i] = page.photometric === 0 ? 255 - raw[i * spp]! : raw[i * spp]!;
    return { kind: 'grey', width, height, data: grey };
  }
  if (kind === 'rgb') {
    if (spp === 3) return { kind: 'rgb', width, height, data: raw };
    const rgb = new Uint8Array(pixels * 3);
    for (let i = 0; i < pixels; i++) rgb.set(raw.subarray(i * spp, i * spp + 3), i * 3);
    return { kind: 'rgb', width, height, data: rgb };
  }
  const n = 1 << bits;
  const map = page.colourMap;
  if (!map || map.length < 3 * n) throw new TiffFormatError('the palette is missing or too short');
  const rgb = new Uint8Array(pixels * 3);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const idx = bits === 8 ? raw[y * rowBytes + x]! : (raw[y * rowBytes + (x >> 3)]! >> (7 - (x & 7))) & 1;
      const o = (y * width + x) * 3;
      rgb[o] = map[idx]! >> 8;
      rgb[o + 1] = map[n + idx]! >> 8;
      rgb[o + 2] = map[2 * n + idx]! >> 8;
    }
  return { kind: 'rgb', width, height, data: rgb };
}
