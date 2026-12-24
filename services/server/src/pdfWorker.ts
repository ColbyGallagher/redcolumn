// Reads one PDF's pages on a thread of its own. PDFium does not yield until it is done, and on the
// main thread the server could not be told to stop until then.
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';
import { inspectPdfPages, inspectPdfPagesFromBytes, type PdfByteSource, type PdfPageMetadata } from '@nb/pdf-core/inspect';

export type PdfWorkerData = { wasmBinary: ArrayBuffer } & ({ path: string } | { bytes: Uint8Array });
export type PdfWorkerResult = { pages: PdfPageMetadata[] } | { error: unknown };

/** PDFium reads only the blocks it needs from disk, so multi-hundred-MB drawing sets stay bounded in memory. */
async function inspectFile(wasmBinary: ArrayBuffer, path: string): Promise<PdfPageMetadata[]> {
  const fd = openSync(path, 'r');
  try {
    const source: PdfByteSource = {
      byteLength: fstatSync(fd).size,
      readBlock(position, target) {
        let totalRead = 0;
        while (totalRead < target.byteLength) {
          const n = readSync(fd, target, totalRead, target.byteLength - totalRead, position + totalRead);
          if (n === 0) return false;
          totalRead += n;
        }
        return true;
      },
    };
    return await inspectPdfPages(wasmBinary, source);
  } finally {
    closeSync(fd);
  }
}

const data = workerData as PdfWorkerData;
let result: PdfWorkerResult;
try {
  const pages = 'path' in data ? inspectFile(data.wasmBinary, data.path) : inspectPdfPagesFromBytes(data.wasmBinary, data.bytes);
  result = { pages: await pages };
} catch (error) {
  result = { error };
}
parentPort!.postMessage(result);
