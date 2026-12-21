import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRawStream, type PDFPage } from 'pdf-lib';
import { encodeG4, encodeTiff } from './tiff.ts';
import { bitsToBytes, buildTiff, type PageSpec } from './tiffFixtures.ts';
import { orientationRotation, tiffToPdf } from './tiffPdf.ts';
import { decodeTiffPage, readTiff, TiffFormatError, TiffUnsupportedError } from './tiffRead.ts';

const FIXTURES = new URL('../../test/fixtures/tiff/', import.meta.url);
const fixture = (name: string) => new Uint8Array(readFileSync(new URL(name, FIXTURES)));

/** The test pictures are tiny; the limit only keeps a broken encoder from filling memory. */
const inflated = (bytes: Uint8Array) => inflateSync(bytes, { maxOutputLength: 64 << 20 });

const load = (pdf: Uint8Array) => PDFDocument.load(pdf);

/** The page's one image XObject: its dictionary and stored (still filtered) bytes. */
function imageOf(page: PDFPage) {
  const xobjects = page.node.Resources()!.lookup(PDFName.of('XObject'), PDFDict);
  assert.equal(xobjects.keys().length, 1);
  const stream = xobjects.lookup(xobjects.keys()[0]!) as PDFRawStream;
  const d = stream.dict;
  const name = (k: string) => d.get(PDFName.of(k))?.toString();
  const num = (k: string) => (d.lookup(PDFName.of(k)) as PDFNumber).asNumber();
  return { stream, bytes: stream.contents, d, name, num };
}

/** A single-strip 1-bit page: `rows` are '#' black, '.' white. */
const monoPage = (rows: string[], tags: Record<number, number[]>, segment: Uint8Array): PageSpec => ({
  width: rows[0]!.length,
  height: rows.length,
  segments: [segment],
  tags: { 258: [1], 262: [0], ...tags },
  types: { 282: 5, 283: 5 },
});
const pixels = (rows: string[]) => Uint8Array.from(rows.join('').split('').map((c) => (c === '#' ? 1 : 0)));
const dpi = (n: number) => ({ 282: [n, 1], 283: [n, 1], 296: [2] });

/** An uncompressed 8-bit page with the given photometric interpretation and extra tags. */
const grey = (w: number, h: number, data: number[], tags: Record<number, number[]> = {}): PageSpec => ({
  width: w,
  height: h,
  segments: [Uint8Array.from(data)],
  tags: { 258: [8], 259: [1], 262: [1], ...tags },
  types: { 282: 5, 283: 5 },
});

test('a Group 4 page is embedded as its own strip, at the size its resolution gives', async () => {
  // 400 x 200 pixels at 200 dpi is 2 x 1 inches: 144 x 72 points.
  const rows = Array.from({ length: 200 }, (_, y) => Array.from({ length: 400 }, (_, x) => ((x + y) % 50 < 6 || x < 3 ? '#' : '.')).join(''));
  const strip = encodeG4(pixels(rows), 400, 200);
  const tiff = buildTiff([monoPage(rows, { 259: [4], 278: [200], ...dpi(200) }, strip)]);
  const doc = await load(await tiffToPdf(tiff));
  assert.equal(doc.getPageCount(), 1);
  const page = doc.getPage(0);
  assert.deepEqual(page.getSize(), { width: 144, height: 72 });
  const img = imageOf(page);
  assert.deepEqual([img.name('Type'), img.name('Subtype'), img.name('ColorSpace'), img.name('Filter')], ['/XObject', '/Image', '/DeviceGray', '/CCITTFaxDecode']);
  assert.deepEqual([img.num('Width'), img.num('Height'), img.num('BitsPerComponent')], [400, 200, 1]);
  const parms = img.d.lookup(PDFName.of('DecodeParms'), PDFDict);
  assert.equal(parms.lookup(PDFName.of('K'), PDFNumber).asNumber(), -1);
  assert.equal(parms.lookup(PDFName.of('Columns'), PDFNumber).asNumber(), 400);
  assert.equal(parms.lookup(PDFName.of('Rows'), PDFNumber).asNumber(), 200);
  assert.equal(parms.get(PDFName.of('BlackIs1'))?.toString(), 'false'); // WhiteIsZero
  assert.equal(parms.get(PDFName.of('EncodedByteAlign'))?.toString(), 'false');
  // The scan's own bytes, not a re-encoding of them.
  assert.deepEqual([...img.bytes], [...strip]);
  assert.deepEqual([...img.bytes], [...readTiff(tiff).pages[0]!.segments[0]!.data]);
});

test('Group 4 pages pass BlackIs1 for BlackIsZero files, whose black runs are white pixels', async () => {
  const rows = ['#.#.', '.##.', '....'];
  const strip = encodeG4(pixels(rows), 4, 3);
  for (const photometric of [0, 1]) {
    const doc = await load(await tiffToPdf(buildTiff([monoPage(rows, { 259: [4], 262: [photometric] }, strip)])));
    const img = imageOf(doc.getPage(0));
    assert.equal(img.d.lookup(PDFName.of('DecodeParms'), PDFDict).get(PDFName.of('BlackIs1'))?.toString(), photometric === 1 ? 'true' : 'false');
    assert.equal(img.d.get(PDFName.of('Decode')), undefined);
  }
});

test('pages are kept in order, each at its own size', async () => {
  const a = buildTiff([
    grey(100, 50, new Array(5000).fill(0), dpi(100)),
    grey(60, 90, new Array(5400).fill(0), { 282: [30, 1], 283: [60, 1], 296: [2] }),
  ]);
  const doc = await load(await tiffToPdf(a));
  assert.equal(doc.getPageCount(), 2);
  // 100 x 50 at 100 dpi: 72 x 36. 60 x 90 at 30 x 60 dpi: 2 x 1.5 inches.
  assert.deepEqual(doc.getPage(0).getSize(), { width: 72, height: 36 });
  assert.deepEqual(doc.getPage(1).getSize(), { width: 144, height: 108 });
});

test('a bilevel page that is not passed through is stored as 1-bit Flate with black as 1', async () => {
  // Same picture stored two ways: WhiteIsZero (1 is black) and BlackIsZero (0 is black).
  const rows = ['#........#', '..........'];
  // Each 10-pixel row is padded to 16 bits.
  const white = bitsToBytes('1000000001000000 0000000000000000');
  const whiteIsZero = monoPage(rows, { 259: [1], 262: [0], ...dpi(100) }, white);
  const blackIsZero = monoPage(rows, { 259: [1], 262: [1], ...dpi(100) }, Uint8Array.from(white, (b) => ~b & 0xff));
  for (const spec of [whiteIsZero, blackIsZero]) {
    const doc = await load(await tiffToPdf(buildTiff([spec])));
    const img = imageOf(doc.getPage(0));
    assert.deepEqual([img.name('ColorSpace'), img.name('Filter'), img.num('BitsPerComponent')], ['/DeviceGray', '/FlateDecode', 1]);
    // Sample 0 shows as 1 (white) and sample 1 as 0 (black).
    assert.deepEqual((img.d.lookup(PDFName.of('Decode'), PDFArray).asArray() as PDFNumber[]).map((n) => n.asNumber()), [1, 0]);
    // Rows are padded to whole bytes: row 0 is 1000000001 then zeros, row 1 is all white.
    assert.deepEqual([...inflated(img.bytes)], [0x80, 0x40, 0, 0]);
  }
});

test('greyscale and colour pages are stored as 8-bit Flate, WhiteIsZero greys reversed', async () => {
  const g = buildTiff([grey(2, 2, [0, 255, 100, 7], { 262: [1] })]);
  const gi = imageOf((await load(await tiffToPdf(g))).getPage(0));
  assert.deepEqual([gi.name('ColorSpace'), gi.name('Filter'), gi.num('BitsPerComponent')], ['/DeviceGray', '/FlateDecode', 8]);
  assert.deepEqual([...inflated(gi.bytes)], [0, 255, 100, 7]);

  const w = buildTiff([grey(2, 1, [0, 255], { 262: [0] })]);
  assert.deepEqual([...inflated(imageOf((await load(await tiffToPdf(w))).getPage(0)).bytes)], [255, 0]);

  const rgb = buildTiff([grey(2, 1, [255, 0, 0, 0, 0, 255], { 262: [2], 277: [3], 258: [8, 8, 8] })]);
  const ri = imageOf((await load(await tiffToPdf(rgb))).getPage(0));
  assert.deepEqual([ri.name('ColorSpace'), ri.name('Filter'), ri.num('BitsPerComponent')], ['/DeviceRGB', '/FlateDecode', 8]);
  assert.deepEqual([...inflated(ri.bytes)], [255, 0, 0, 0, 0, 255]);
});

test('pages written by the exporter (LZW colour, Group 4 black and white) convert', async () => {
  const px = (w: number, h: number, f: (x: number, y: number) => number[]) => {
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) rgba.set([...f(x, y), 255], (y * w + x) * 4);
    return { width: w, height: h, rgba };
  };
  const colour = encodeTiff([px(3, 2, (x, y) => [x * 100, y * 200, 50])], { compression: 'lzw', colour: 'colour', dpi: 300 });
  const ci = imageOf((await load(await tiffToPdf(colour))).getPage(0));
  assert.deepEqual([...inflated(ci.bytes)], [0, 0, 50, 100, 0, 50, 200, 0, 50, 0, 200, 50, 100, 200, 50, 200, 200, 50]);
  const g4 = encodeTiff([px(400, 200, (x) => (x % 2 ? [0, 0, 0] : [255, 255, 255])), px(8, 8, () => [255, 255, 255])], { compression: 'ccittG4', colour: 'mono', dpi: 200 });
  const doc = await load(await tiffToPdf(g4));
  assert.equal(doc.getPageCount(), 2);
  assert.deepEqual(doc.getPage(0).getSize(), { width: 144, height: 72 });
  assert.equal(imageOf(doc.getPage(0)).name('Filter'), '/CCITTFaxDecode');
  assert.deepEqual([...imageOf(doc.getPage(0)).bytes], [...readTiff(g4).pages[0]!.segments[0]!.data]);
});

test('TIFF Orientation 3, 6 and 8 turn the page, and the stored pixels keep their size', async () => {
  // Orientation 6 has its first row at the visual right: shown by turning the page 90 degrees clockwise.
  assert.deepEqual([1, 3, 6, 8].map(orientationRotation), [0, 180, 90, 270]);
  for (const [orientation, angle] of [[1, 0], [3, 180], [6, 90], [8, 270]] as const) {
    const tiff = buildTiff([grey(200, 100, new Array(20000).fill(0), { ...dpi(100), 274: [orientation] })]);
    const page = (await load(await tiffToPdf(tiff))).getPage(0);
    assert.equal(page.getRotation().angle, angle, `orientation ${orientation}`);
    // 200 x 100 pixels at 100 dpi: 144 x 72 points before turning.
    assert.deepEqual(page.getSize(), { width: 144, height: 72 });
  }
});

test('mirrored orientations are shown as stored', async () => {
  for (const orientation of [2, 4, 5, 7]) {
    const tiff = buildTiff([grey(4, 4, new Array(16).fill(0), { ...dpi(100), 274: [orientation] })]);
    assert.equal((await load(await tiffToPdf(tiff))).getPage(0).getRotation().angle, 0, `orientation ${orientation}`);
  }
});

test('a missing, none-unit or implausibly low resolution is taken as 96 dpi', async () => {
  const size = async (tags: Record<number, number[]>) => (await load(await tiffToPdf(buildTiff([grey(96, 48, new Array(96 * 48).fill(0), tags)])))).getPage(0).getSize();
  // 96 x 48 pixels at 96 dpi: 1 x 0.5 inches.
  assert.deepEqual(await size({}), { width: 72, height: 36 });
  assert.deepEqual(await size({ 282: [100, 1], 283: [100, 1], 296: [1] }), { width: 72, height: 36 });
  assert.deepEqual(await size({ 282: [5, 1], 283: [5, 1], 296: [2] }), { width: 72, height: 36 });
  // Different resolutions across and down: 96 pixels at 96 dpi, 48 pixels at 48 dpi.
  assert.deepEqual(await size({ 282: [96, 1], 283: [48, 1], 296: [2] }), { width: 72, height: 72 });
});

test('files that cannot be opened say why', async () => {
  const jpeg = buildTiff([grey(4, 4, new Array(16).fill(0), { 259: [7] })]);
  await assert.rejects(tiffToPdf(jpeg), (e) => e instanceof TiffUnsupportedError && e.reason === 'compression');
  const cmyk = buildTiff([grey(1, 1, [0, 0, 0, 0], { 262: [5], 277: [4], 258: [8, 8, 8, 8] })]);
  await assert.rejects(tiffToPdf(cmyk), (e) => e instanceof TiffUnsupportedError && e.reason === 'photometric');
  const bigTiff = Uint8Array.from([0x49, 0x49, 43, 0, 8, 0, 0, 0, 16, 0, 0, 0, 0, 0, 0, 0]);
  await assert.rejects(tiffToPdf(bigTiff), (e) => e instanceof TiffUnsupportedError && e.reason === 'bigTiff');
  const ok = buildTiff([grey(4, 4, new Array(16).fill(0))]);
  await assert.rejects(tiffToPdf(ok.slice(0, ok.length - 20)), TiffFormatError);
  await assert.rejects(tiffToPdf(Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8])), TiffFormatError);
  // Truncated strip data: the page cannot be decoded.
  const short = buildTiff([{ ...grey(8, 8, new Array(10).fill(0)), tags: { 258: [8], 259: [1], 262: [1] } }]);
  await assert.rejects(tiffToPdf(short), TiffFormatError);
});

// ---- Files from libtiff (scripts/make_tiff_fixtures.py) ---------------------------------------------

test('a two-page, many-strip Group 4 scan from libtiff converts at 200 dpi', async () => {
  const bytes = fixture('sheet-g4-2page-200dpi.tif');
  const tiff = readTiff(bytes);
  assert.equal(tiff.pages[0]!.segments.length > 1, true);
  const doc = await load(await tiffToPdf(bytes));
  assert.equal(doc.getPageCount(), 2);
  // 1000 x 700 pixels at 200 dpi: 5 x 3.5 inches.
  for (const i of [0, 1]) assert.deepEqual(doc.getPage(i).getSize(), { width: 360, height: 252 });
  // Several strips cannot be passed through, so each page is the decoded picture.
  const img = imageOf(doc.getPage(1));
  assert.deepEqual([img.name('Filter'), img.num('BitsPerComponent')], ['/FlateDecode', 1]);
  const expected = (await decodeTiffPage(tiff.pages[1]!)).data;
  assert.deepEqual([...inflated(img.bytes)], [...expected]);
  // The 4-pixel border starts 20 pixels in: the corner is white, and pixel row 21 is black across (1000 pixels is 125 bytes a row).
  assert.equal(expected[0], 0);
  assert.equal(expected[21 * 125 + 12], 0xff);
});

test('LZW colour with a predictor and PackBits greyscale scans from libtiff convert', async () => {
  const colour = await load(await tiffToPdf(fixture('plan-lzw-predictor.tif')));
  // 300 x 200 pixels at 150 dpi: 2 x 1.333 inches.
  assert.deepEqual(colour.getPage(0).getSize(), { width: 144, height: 96 });
  const ci = imageOf(colour.getPage(0));
  assert.equal(ci.name('ColorSpace'), '/DeviceRGB');
  const raw = inflated(ci.bytes);
  assert.equal(raw.length, 300 * 200 * 3);
  // The gradient: red rises with x, green with y; the red block is drawn at (40..140, 40..100).
  assert.deepEqual([...raw.subarray(0, 3)], [0, 0, 128]);
  const at = (x: number, y: number) => [...raw.subarray((y * 300 + x) * 3, (y * 300 + x) * 3 + 3)];
  assert.deepEqual(at(299, 199), [255, 255, 128]);
  assert.deepEqual(at(60, 60), [200, 30, 30]);
  assert.deepEqual(at(200, 130), [30, 60, 200]);

  const g = await load(await tiffToPdf(fixture('detail-packbits-grey.tif')));
  // 240 x 160 pixels at 300 dpi: 0.8 x 0.5333 inches.
  const size = g.getPage(0).getSize();
  assert.equal(Math.abs(size.width - 57.6) < 1e-9 && Math.abs(size.height - 38.4) < 1e-9, true);
  const gi = imageOf(g.getPage(0));
  assert.equal(gi.name('ColorSpace'), '/DeviceGray');
  const gr = inflated(gi.bytes);
  assert.equal(gr[(30 * 240) + 30], 0);
  assert.equal(gr[(0 * 240) + 239], 255);
});

test('a single-strip Group 4 scan from libtiff is embedded unchanged, with BlackIs1 because it is BlackIsZero', async () => {
  const bytes = fixture('scan-g4-1strip-300dpi.tif');
  const doc = await load(await tiffToPdf(bytes));
  // 800 x 600 pixels at 300 dpi: 8/3 x 2 inches.
  const size = doc.getPage(0).getSize();
  assert.equal(Math.abs(size.width - 192) < 1e-9 && Math.abs(size.height - 144) < 1e-9, true);
  const img = imageOf(doc.getPage(0));
  assert.equal(img.name('Filter'), '/CCITTFaxDecode');
  assert.equal(img.d.lookup(PDFName.of('DecodeParms'), PDFDict).get(PDFName.of('BlackIs1'))?.toString(), 'true');
  assert.deepEqual([...img.bytes], [...readTiff(bytes).pages[0]!.segments[0]!.data]);
});
