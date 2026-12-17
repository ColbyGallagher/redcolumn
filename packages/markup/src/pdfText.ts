import { hasUtf16BOM, pdfDocEncodingDecode, utf16Decode, type PDFHexString, type PDFString } from 'pdf-lib';

/** Bytes decoded in one go. pdf-lib turns a whole string's code points into arguments of one call, which fails past ~120,000. */
const CHUNK_BYTES = 32768;

/**
 * A PDF text string as text, for strings of any length.
 *
 * pdf-lib's own `decodeText()` spreads every character of the string into the arguments of a single
 * `String.fromCodePoint(...)`, so a string longer than the engine's argument or stack limit (about
 * 125,000 characters in V8) throws a RangeError. The catalog's JSON records (/NBAssemblies and the
 * like) get that long in a big takeoff. This decodes in bounded pieces, with the same result.
 */
export function decodePdfString(obj: PDFString | PDFHexString): string {
  const bytes = obj.asBytes();
  if (bytes.length <= CHUNK_BYTES) return obj.decodeText();
  const parts: string[] = [];
  if (hasUtf16BOM(bytes)) {
    // A piece never ends between a surrogate pair's halves, and each starts with the byte order mark again.
    const bigEndian = bytes[0] === 0xfe;
    const unit = (at: number) => (bigEndian ? (bytes[at]! << 8) | bytes[at + 1]! : (bytes[at + 1]! << 8) | bytes[at]!);
    let at = 2;
    while (at < bytes.length) {
      let end = Math.min(at + CHUNK_BYTES, bytes.length);
      if (end < bytes.length && end - at >= 2) {
        const last = unit(end - 2);
        if (last >= 0xd800 && last <= 0xdbff) end = Math.min(end + 2, bytes.length);
      }
      const piece = new Uint8Array(2 + (end - at));
      piece[0] = bytes[0]!;
      piece[1] = bytes[1]!;
      piece.set(bytes.subarray(at, end), 2);
      parts.push(utf16Decode(piece));
      at = end;
    }
  } else {
    // PDFDocEncoding: one byte, one character.
    for (let at = 0; at < bytes.length; at += CHUNK_BYTES) parts.push(pdfDocEncodingDecode(bytes.subarray(at, at + CHUNK_BYTES)));
  }
  return parts.join('');
}
