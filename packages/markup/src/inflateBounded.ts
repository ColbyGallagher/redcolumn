import { decodePDFRawStream, PDFContext, PDFName, PDFRawStream } from 'pdf-lib';

/**
 * Decompression with a ceiling. A few kilobytes of Deflate can expand a thousandfold (and more when
 * filters are chained), so every decoder of bytes from a file stops once its output passes a limit,
 * instead of trusting the sizes the file declares.
 */

/** Default ceiling for one decompressed stream or archive. */
export const MAX_INFLATED_BYTES = 256 * 1024 * 1024;

/** Thrown when decompressed data would pass its limit; nothing past the limit is kept. */
export class InflateLimitError extends Error {
  readonly limit: number;
  constructor(limit: number) {
    super(`The compressed data expands past ${Math.round(limit / (1024 * 1024))} MB and was not unpacked.`);
    this.name = 'InflateLimitError';
    this.limit = limit;
  }
}

/** Bytes that several inflates may still produce between them. */
export class InflateBudget {
  readonly total: number;
  left: number;
  constructor(total = MAX_INFLATED_BYTES) {
    this.total = total;
    this.left = total;
  }
}

export interface InflateOptions {
  /** zlib (`deflate`, the default), raw Deflate as in zip (`deflate-raw`) or `gzip`. */
  format?: CompressionFormat;
  /** Output above this many bytes throws InflateLimitError (default MAX_INFLATED_BYTES). */
  limit?: number;
  /** Shared by several inflates (an archive's entries, a file's streams): together they stop past its total. */
  budget?: InflateBudget;
  /** A stream damaged part way gives what decoded before the damage (as PDF readers do) instead of throwing. */
  partial?: boolean;
}

/** Inflates `bytes`, stopping as soon as the output passes `limit`. Damaged data throws (or gives its start, with `partial`). */
export async function inflateBounded(bytes: Uint8Array, options: InflateOptions = {}): Promise<Uint8Array> {
  const limit = options.limit ?? MAX_INFLATED_BYTES;
  const reader = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream(options.format ?? 'deflate')).getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (options.budget) options.budget.left -= value.length;
      if (total > limit || (options.budget && options.budget.left < 0)) {
        void reader.cancel().catch(() => {});
        throw new InflateLimitError(total > limit ? limit : options.budget!.total);
      }
      chunks.push(value);
    }
  } catch (err) {
    if (err instanceof InflateLimitError || !options.partial || !total) throw err;
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

/**
 * pdf-lib decodes Flate, LZW, RunLength and ASCII filters into one growing buffer, with no limit,
 * both when asked (decodePDFRawStream) and while loading (object streams). Every such decoder shares
 * one prototype, `DecodeStream`, whose `ensureBuffer` is the only place the buffer grows; it is not
 * exported, so it is found through a decoder and wrapped once to refuse a buffer past the limit.
 */
export const PDF_DECODE_LIMIT = 512 * 1024 * 1024;

type Growable = { ensureBuffer(requested: number): Uint8Array };
let pdfLibLimit = PDF_DECODE_LIMIT;

/** The ceiling (bytes) a decoded PDF stream may reach, in pdf-lib and in callers that decode streams themselves. */
export const pdfDecodeLimit = (): number => pdfLibLimit;

/** Sets that ceiling; returns the previous one (for tests). */
export function setPdfDecodeLimit(limit: number): number {
  const before = pdfLibLimit;
  pdfLibLimit = limit;
  return before;
}

function capPdfLibDecoders(): void {
  const context = PDFContext.create();
  const probe = PDFRawStream.of(context.obj({ Filter: PDFName.of('FlateDecode') }), new Uint8Array([0x78, 0x9c, 0x03, 0x00, 0x00, 0x00, 0x00, 0x01]));
  const decodeStream = Object.getPrototypeOf(Object.getPrototypeOf(decodePDFRawStream(probe))) as Growable & { __boundedGrowth?: true };
  if (typeof decodeStream.ensureBuffer !== 'function') throw new Error('pdf-lib changed: its stream decoders cannot be limited');
  if (decodeStream.__boundedGrowth) return;
  const grow = decodeStream.ensureBuffer;
  decodeStream.ensureBuffer = function (this: Growable, requested: number) {
    if (requested > pdfLibLimit) throw new InflateLimitError(pdfLibLimit);
    return grow.call(this, requested);
  };
  decodeStream.__boundedGrowth = true;
}

capPdfLibDecoders();

/**
 * A PDF stream's decoded bytes (every filter in its /Filter), stopping at pdfDecodeLimit(). Use this
 * instead of pdf-lib's decodePDFRawStream(...).decode(): importing it guarantees the limit above is
 * installed, whichever module loads first.
 */
export function decodePdfStream(stream: PDFRawStream): Uint8Array {
  return decodePDFRawStream(stream).decode();
}
