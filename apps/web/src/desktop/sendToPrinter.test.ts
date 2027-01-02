import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument, rgb } from 'pdf-lib';
import type { StoredStitchGroup } from '@nb/markup';
import { layoutSheets } from '../documents/printLayout.ts';
import { sheetsPdf } from '../documents/printPdf.ts';
import { stitchToPage } from '../documents/stitchPages.ts';
import type { RedcolumnDesktop } from './host.ts';
import { sendToPrinter } from './sendToPrinter.ts';

/**
 * Two 1224 × 792 sheets with one thin line each, the second turned by `degrees`, stitched to one
 * page and laid out as File › Print would on Tabloid paper.
 */
async function printedStitch(degrees: number, paper = 'Tabloid', scaling: 'fit' | 'custom' = 'fit') {
  const doc = await PDFDocument.create();
  for (let i = 0; i < 2; i++) {
    const page = doc.addPage([1224, 792]);
    page.drawLine({ start: { x: 100, y: 400 }, end: { x: 1100, y: 400 }, color: rgb(0, 0, 0), thickness: 0.18 });
  }
  const [c, s] = [Math.cos((degrees * Math.PI) / 180), Math.sin((degrees * Math.PI) / 180)];
  const group: StoredStitchGroup = {
    placements: [
      { pageIndex: 0, toWorld: [1, 0, 0, 1, 0, 0], clips: [] },
      { pageIndex: 1, toWorld: [c, s, -s, c, 3000, 0], clips: [] },
    ],
    edges: [],
  };
  const stitched = await stitchToPage(await doc.save(), group);
  const { width, height } = (await PDFDocument.load(stitched.bytes)).getPage(2).getSize();
  const sheets = layoutSheets([{ page: 2, rect: { x: 0, y: 0, w: width, h: height } }], { paper, landscape: true, rotation: 'auto', scaling, scale: 100, perSheet: 2, columns: 2, order: 'across', reverse: false });
  return sheetsPdf(stitched.bytes, 'all', sheets);
}

/** How the pages reached the printer. */
async function sent(bytes: Uint8Array, platform: string) {
  const calls: string[] = [];
  const host = { platform, printPdf: async () => void calls.push('vector') } as unknown as RedcolumnDesktop;
  await sendToPrinter(host, bytes, { deviceName: 'printer', copies: 1, greyscale: false, width: 1224, height: 792 }, async () => void calls.push('images'));
  return calls;
}

test('on Windows a shrunk stitched page with a turned sheet prints as images', async () => {
  assert.deepEqual(await sent(await printedStitch(0.4), 'win32'), ['images']);
});

test('it prints as vectors when no sheet is turned, the lines stay wide enough, or elsewhere', async () => {
  assert.deepEqual(await sent(await printedStitch(0), 'win32'), ['vector']);
  // Full size: the 0.18 pt line is wider than a printer's pixel.
  assert.deepEqual(await sent(await printedStitch(0.4, 'A0', 'custom'), 'win32'), ['vector']);
  assert.deepEqual(await sent(await printedStitch(0.4), 'darwin'), ['vector']);
});
