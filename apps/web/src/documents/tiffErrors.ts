/** Errors from reading TIFF files. Messages are for developers; the app words its own text. */

/** The file is damaged or not a TIFF: bad offsets, truncated data, undecodable codes. */
export class TiffFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TiffFormatError';
  }
}

export type TiffUnsupportedReason =
  | 'bigTiff'
  | 'compression'
  | 'photometric'
  | 'bitDepth'
  | 'samples'
  | 'planar'
  | 'predictor'
  | 'ccittMode'
  | 'tooLarge';

/** A valid TIFF this reader does not handle (JPEG, CMYK, 16-bit, BigTIFF, absurd sizes). */
export class TiffUnsupportedError extends Error {
  constructor(
    readonly reason: TiffUnsupportedReason,
    message: string,
  ) {
    super(message);
    this.name = 'TiffUnsupportedError';
  }
}
