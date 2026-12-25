import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { checkPdfium } from './inspect.ts';

/** A WebAssembly module that exports each name as a function doing nothing. */
function wasmExporting(names: string[]): ArrayBuffer {
  const size = (n: number): number[] => (n < 128 ? [n] : [(n & 127) | 128, ...size(n >>> 7)]);
  const list = (items: number[][]) => [...size(items.length), ...items.flat()];
  const section = (id: number, body: number[]) => [id, ...size(body.length), ...body];
  return new Uint8Array([
    ...[0, 0x61, 0x73, 0x6d, 1, 0, 0, 0],
    ...section(1, list([[0x60, 0, 0]])),
    ...section(3, list([[0]])),
    ...section(7, list(names.map((name) => [...list([...Buffer.from(name)].map((byte) => [byte])), 0, 0]))),
    ...section(10, list([[2, 0, 0x0b]])),
  ]).buffer;
}

const CALLED = [
  ...['PDFiumExt_Init', 'FPDF_LoadCustomDocument', 'FPDF_GetLastError', 'FPDF_GetPageCount'],
  ...['FPDF_GetPageSizeByIndexF', 'FPDF_LoadPage', 'FPDFPage_GetRotation', 'FPDF_ClosePage'],
  ...['FPDF_CloseDocument', 'malloc', 'free'],
];

test('checkPdfium judges the file it is given, also after a good one', async () => {
  const bytes = readFileSync(createRequire(import.meta.url).resolve('@embedpdf/pdfium/pdfium.wasm'));
  const good = new Uint8Array(bytes).buffer;
  await checkPdfium(good);

  await assert.rejects(checkPdfium(new ArrayBuffer(0)), /it is not a WebAssembly file/);
  await assert.rejects(checkPdfium(wasmExporting(CALLED.slice(1))), /not the PDFium this server needs: it does not export PDFiumExt_Init\b/);
  // Everything called is there, and none of it is PDFium.
  await assert.rejects(checkPdfium(wasmExporting(CALLED)), /not the PDFium this server needs: it cannot read a PDF/);
  await checkPdfium(good);
});
