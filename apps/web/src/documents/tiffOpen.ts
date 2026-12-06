import { msg } from '@nb/i18n';
import { runJob } from '../jobs/jobs';
import type { TiffUnsupportedReason } from './tiffErrors';
import type { TiffConvertRequest, TiffConvertResponse } from './tiffPdf.worker';

/**
 * Opening a TIFF scan: each one is converted to a PDF in its own worker (terminated afterwards), as a
 * job in the jobs bar that can be cancelled. The TIFF itself is only read; Save writes the PDF.
 */

/** The words for a TIFF that cannot be opened. */
export function tiffErrorText(name: string, failure: { kind: 'unsupported'; reason: TiffUnsupportedReason } | { kind: 'format' } | { kind: 'other'; message: string }): string {
  if (failure.kind === 'format') return msg('{name} is damaged, or is not a TIFF file.', { name });
  if (failure.kind === 'other') return msg('{name} could not be opened as a TIFF: {value}', { name, value: failure.message });
  const reason = failure.reason;
  switch (reason) {
    case 'bigTiff':
      return msg('{name} is a BigTIFF file, which redcolumn cannot open.', { name });
    case 'compression':
      return msg('{name} uses a TIFF compression redcolumn cannot open (such as JPEG).', { name });
    case 'photometric':
      return msg('{name} uses a TIFF colour mode redcolumn cannot open (such as CMYK).', { name });
    case 'bitDepth':
      return msg('{name} uses a TIFF bit depth redcolumn cannot open. Black and white, greyscale and 8-bit colour scans open.', { name });
    case 'samples':
      return msg('{name} has a mix of colour channels redcolumn cannot open.', { name });
    case 'planar':
      return msg('{name} stores its colours in separate planes, which redcolumn cannot open.', { name });
    case 'predictor':
      return msg('{name} uses a TIFF predictor redcolumn cannot open.', { name });
    case 'ccittMode':
      return msg('{name} uses an uncompressed mode of fax compression, which redcolumn cannot open.', { name });
    case 'tooLarge':
      return msg('{name} is too large to open.', { name });
  }
}

export class TiffOpenError extends Error {}

function convert(name: string, bytes: Uint8Array, signal: AbortSignal): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new DOMException('Cancelled', 'AbortError'));
    const worker = new Worker(new URL('./tiffPdf.worker.ts', import.meta.url), { type: 'module' });
    const stop = () => {
      worker.terminate();
      reject(new DOMException('Cancelled', 'AbortError'));
    };
    signal.addEventListener('abort', stop, { once: true });
    const done = () => {
      signal.removeEventListener('abort', stop);
      worker.terminate();
    };
    worker.onmessage = (e: MessageEvent<TiffConvertResponse>) => {
      done();
      const r = e.data;
      if (r.ok) return resolve(r.pdf.buffer.slice(r.pdf.byteOffset, r.pdf.byteOffset + r.pdf.byteLength) as ArrayBuffer);
      reject(new TiffOpenError(tiffErrorText(name, r)));
    };
    worker.onerror = (e) => {
      e.preventDefault();
      done();
      reject(new TiffOpenError(tiffErrorText(name, { kind: 'other', message: e.message || msg('The converter stopped.') })));
    };
    const req: TiffConvertRequest = { bytes };
    worker.postMessage(req, [bytes.buffer]);
  });
}

/** A TIFF scan as the bytes of a PDF. Rejects with an AbortError when cancelled, or a TiffOpenError in words for the person. */
export async function tiffFileToPdf(file: Blob & { name?: string }): Promise<ArrayBuffer> {
  const name = file.name ?? msg('TIFF scan');
  return runJob(
    msg('Convert · {name}', { name }),
    async ({ signal, progress }) => {
      progress(0, 0, msg('Converting the scan…'));
      // The worker takes this copy, so the file's own bytes are untouched.
      return convert(name, new Uint8Array(await file.arrayBuffer()), signal);
    },
    { kind: 'convert' },
  );
}
