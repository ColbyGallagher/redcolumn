import { PDFDocument, concatTransformationMatrix, degrees, drawObject, popGraphicsState, pushGraphicsState } from 'pdf-lib';
import { imagePageSize } from './imageSize.ts';
import { decodeTiffPage, isCcittPassthrough, readTiff, type TiffPage } from './tiffRead.ts';

/**
 * A TIFF scan as a PDF, one page per TIFF page at the size the scan's resolution gives it. Group 3 and
 * Group 4 pages in a single strip are embedded as they are (the PDF reader decodes them); other pages
 * are decoded and stored with Flate. Canvas is never used: a large-format scan would need hundreds of
 * megabytes of pixels. Throws `TiffFormatError` or `TiffUnsupportedError` (tiffRead.ts).
 */

/**
 * Degrees the page is turned clockwise to show the scan upright, from TIFF Orientation: 3 is upside
 * down (180), 6 has its first row at the visual right (so it is turned 90 clockwise), 8 has its first
 * row at the visual left (270). Mirrored values (2, 4, 5, 7) are shown as stored: a scanner does not
 * write them, and /Rotate cannot mirror.
 */
export function orientationRotation(orientation: number): 0 | 90 | 180 | 270 {
  return orientation === 3 ? 180 : orientation === 6 ? 90 : orientation === 8 ? 270 : 0;
}

/** zlib-wrapped deflate, as the FlateDecode filter reads it. */
async function flate(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** The image XObject for a page, as the entries of its dictionary and its stream bytes. */
async function pageImage(page: TiffPage): Promise<{ dict: Record<string, unknown>; bytes: Uint8Array }> {
  const base = { Type: 'XObject', Subtype: 'Image', Width: page.width, Height: page.height };
  if (isCcittPassthrough(page)) {
    const c = page.ccitt!;
    // BlackIs1 is set for BlackIsZero files, whose black runs are white pixels (see CcittParams), so that
    // the page shows right way round with no /Decode.
    return {
      dict: {
        ...base,
        ColorSpace: 'DeviceGray',
        BitsPerComponent: 1,
        Filter: 'CCITTFaxDecode',
        DecodeParms: { K: c.k, Columns: page.width, Rows: page.height, BlackIs1: c.blackIs1, EncodedByteAlign: c.encodedByteAlign, EndOfLine: c.endOfLine },
      },
      bytes: page.segments[0]!.data,
    };
  }
  const decoded = await decodeTiffPage(page);
  const bytes = await flate(decoded.data);
  if (decoded.kind === 'bilevel') return { dict: { ...base, ColorSpace: 'DeviceGray', BitsPerComponent: 1, Decode: [1, 0], Filter: 'FlateDecode' }, bytes };
  return { dict: { ...base, ColorSpace: decoded.kind === 'rgb' ? 'DeviceRGB' : 'DeviceGray', BitsPerComponent: 8, Filter: 'FlateDecode' }, bytes };
}

export async function tiffToPdf(bytes: Uint8Array): Promise<Uint8Array> {
  const tiff = readTiff(bytes);
  const doc = await PDFDocument.create();
  for (const t of tiff.pages) {
    const { dict, bytes: data } = await pageImage(t);
    const ref = doc.context.register(doc.context.stream(data, dict as Record<string, never>));
    const size = imagePageSize(t.width, t.height, t.dpi);
    const page = doc.addPage([size.width, size.height]);
    const name = page.node.newXObject('Im', ref);
    page.pushOperators(pushGraphicsState(), concatTransformationMatrix(size.width, 0, 0, size.height, 0, 0), drawObject(name), popGraphicsState());
    const turn = orientationRotation(t.orientation);
    if (turn) page.setRotation(degrees(turn));
  }
  return doc.save();
}
