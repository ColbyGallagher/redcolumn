// Apart from pdfJob.ts so that the desktop app's bundle can leave it out (build-host.mjs): there is
// no dependency tree there, and looking would search the folders above the install.
import { createRequire } from 'node:module';

/** Where `@nb/pdf-core`'s dependency tree has the PDFium wasm file. */
export function installedPdfiumWasmPath(): string {
  const requireFromPdfCore = createRequire(import.meta.resolve('@nb/pdf-core/inspect'));
  return requireFromPdfCore.resolve('@embedpdf/pdfium/pdfium.wasm');
}
