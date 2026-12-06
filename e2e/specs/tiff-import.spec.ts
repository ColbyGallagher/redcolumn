// TIFF scans open as PDFs (issue #537): one page per TIFF page at the size the scan's resolution gives,
// drawn by PDFium from the converted PDF, and the TIFF itself is never written. The scans come from
// libtiff (scripts/make_tiff_fixtures.py, apps/web/test/fixtures/tiff).
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PDFArray, PDFDocument, PDFName } from 'pdf-lib';
import { buildTiff } from '../../apps/web/src/documents/tiffFixtures.ts';
import { expect, test } from '../support/app.ts';
import type { App } from '../support/app.ts';
import { pdfPages } from '../support/files.ts';

const TIFFS = resolve(import.meta.dirname, '../../apps/web/test/fixtures/tiff');
const sha = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
const OPEN = 'input[type=file][accept*=".tif"][multiple]';

/** Opens a scan through the Open file input and waits for its PDF to be the active document. */
async function openScan(app: App, name: string) {
  const file = resolve(TIFFS, name);
  await app.page.locator(OPEN).first().setInputFiles(file);
  const pdfName = name.replace(/\.tiff?$/i, '.pdf');
  await expect
    .poll(async () => (await app.documents().catch(() => [])).find((d) => d.active && d.name === pdfName)?.pageCount ?? 0, { message: `${name} did not open`, timeout: 60_000 })
    .toBeGreaterThan(0);
  return file;
}

/** The colour PDFium draws at page points (from the page's top left), from a picture of the page without markups. */
async function colourAt(app: App, page: number, points: [number, number][]) {
  return app.page.evaluate(
    async ([page, points]) => {
      const r = (await window.__nb.assistant('get_page_image', { page, dpi: 288, markups: false })) as { scale: number; image: { data: string } };
      const img = new Image();
      img.src = `data:image/png;base64,${r.image.data}`;
      await img.decode();
      const c = document.createElement('canvas');
      c.width = img.width;
      c.height = img.height;
      const g = c.getContext('2d')!;
      g.drawImage(img, 0, 0);
      return points.map(([x, y]) => [...g.getImageData(Math.round(x * r.scale), Math.round(y * r.scale), 1, 1).data.slice(0, 3)]);
    },
    [page, points] as const,
  );
}

test('a two-page Group 4 scan opens as a two-page PDF at the size its 200 dpi gives, and Save leaves the TIFF alone', async ({ app }) => {
  const file = await openScan(app, 'sheet-g4-2page-200dpi.tif');
  const before = sha(file);
  expect((await app.documents()).find((d) => d.active)).toMatchObject({ name: 'sheet-g4-2page-200dpi.pdf', pageCount: 2 });
  // 1000 x 700 pixels at 200 dpi: 5 x 3.5 inches.
  for (const page of [1, 2]) expect(await app.pageInfo(page)).toMatchObject({ width: 360, height: 252 });

  // The sheet is white with a black border (4 pixels wide from pixel 20: points 7.2 to 8.6 across).
  const [margin, border, inside] = await colourAt(app, 1, [
    [1, 1],
    [7.9, 40],
    [100, 10],
  ]);
  expect(margin![0]).toBeGreaterThan(200);
  expect(border![0]).toBeLessThan(100);
  expect(inside![0]).toBeGreaterThan(200);

  // Markups go on it and Save writes a PDF; the scan is never written.
  await app.tool('rect');
  await app.drag([60, 60], [160, 140]);
  expect(await app.markups(1)).toHaveLength(1);
  await app.cmd('file.save');
  await expect.poll(async () => (await app.saved()).map((f) => f.name), { timeout: 30_000 }).toContain('sheet-g4-2page-200dpi.pdf');
  const saved = (await app.saved()).find((f) => f.name === 'sheet-g4-2page-200dpi.pdf')!;
  expect(await pdfPages(saved.bytes)).toEqual([
    { width: 360, height: 252, rotation: 0 },
    { width: 360, height: 252, rotation: 0 },
  ]);
  const doc = await PDFDocument.load(saved.bytes);
  expect(doc.getPage(0).node.lookupMaybe(PDFName.of('Annots'), PDFArray)?.size()).toBe(1);
  expect(sha(file)).toBe(before);
  expect(app.errors).toEqual([]);
});

test('a single-strip Group 4 scan, embedded as it is, draws white with a black border', async ({ app }) => {
  await openScan(app, 'scan-g4-1strip-300dpi.tif');
  // 800 x 600 pixels at 300 dpi: 192 x 144 points.
  expect(await app.pageInfo(1)).toMatchObject({ width: 192, height: 144 });
  const [margin, border, inside] = await colourAt(app, 1, [
    [1, 1],
    [5.3, 40],
    [100, 8],
  ]);
  expect(margin![0]).toBeGreaterThan(200);
  expect(border![0]).toBeLessThan(100);
  expect(inside![0]).toBeGreaterThan(200);
  expect(app.errors).toEqual([]);
});

test('an LZW colour scan and a PackBits greyscale scan open', async ({ app }) => {
  await openScan(app, 'plan-lzw-predictor.tif');
  // 300 x 200 pixels at 150 dpi: 144 x 96 points. The red block is at pixels 40 to 140 across.
  expect(await app.pageInfo(1)).toMatchObject({ width: 144, height: 96 });
  const [red] = await colourAt(app, 1, [[43, 34]]);
  expect(red![0]).toBeGreaterThan(150);
  expect(red![1]).toBeLessThan(90);
  await openScan(app, 'detail-packbits-grey.tif');
  expect(await app.pageInfo(1)).toMatchObject({ width: expect.closeTo(57.6, 1), height: expect.closeTo(38.4, 1) });
  expect(app.errors).toEqual([]);
});

test('a scan redcolumn cannot read says why and opens nothing', async ({ app }) => {
  // JPEG-compressed: valid TIFF, unsupported compression.
  const buffer = Buffer.from(buildTiff([{ width: 4, height: 4, segments: [new Uint8Array(16)], tags: { 258: [8], 259: [7], 262: [1] } }]));
  await app.page.locator(OPEN).first().setInputFiles({ name: 'jpeg-scan.tif', mimeType: 'image/tiff', buffer });
  await expect(app.errorBar()).toContainText('jpeg-scan.tif uses a TIFF compression redcolumn cannot open', { timeout: 30_000 });
  expect((await app.documents().catch(() => [])).some((d) => d.name === 'jpeg-scan.pdf')).toBe(false);
});
