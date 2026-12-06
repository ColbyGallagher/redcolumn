import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeG4, encodeLzw, encodeTiff } from './tiff.ts';
import { decodeTiffPage, isCcittPassthrough, readTiff, TiffFormatError, TiffUnsupportedError } from './tiffRead.ts';
import { bitsToBytes, buildTiff, type PageSpec } from './tiffFixtures.ts';

const bytes = (...v: number[]) => Uint8Array.from(v);
const decode = async (spec: PageSpec, be = false) => decodeTiffPage(readTiff(buildTiff([spec], be)).pages[0]!);
const bilevel = (rows: string[]) => {
  // '#' is black; rows packed eight to a byte, 1 is black.
  const stride = Math.ceil(rows[0]!.length / 8);
  const out = new Uint8Array(stride * rows.length);
  rows.forEach((row, y) => [...row].forEach((c, x) => c === '#' && (out[y * stride + (x >> 3)]! |= 0x80 >> (x & 7))));
  return out;
};
const rgba = (w: number, h: number, f: (x: number, y: number) => [number, number, number]) => {
  const a = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) a.set([...f(x, y), 255], (y * w + x) * 4);
  return { width: w, height: h, rgba: a };
};

// ---- Round trips through the writer -------------------------------------------------------------------

const MONO = (x: number, y: number) => (x * 3 + y * 5) % 7 < 3;
const monoRows = (w: number, h: number) => Array.from({ length: h }, (_, y) => Array.from({ length: w }, (_, x) => (MONO(x, y) ? '#' : '.')).join(''));

for (const compression of ['none', 'lzw', 'ccittG4'] as const) {
  test(`black and white pages written with ${compression} read back, over two pages`, async () => {
    const page = (w: number, h: number) => rgba(w, h, (x, y) => (MONO(x, y) ? [0, 0, 0] : [255, 255, 255]));
    const file = readTiff(encodeTiff([page(21, 5), page(9, 3)], { compression, colour: 'mono', dpi: 300 }));
    assert.equal(file.pages.length, 2);
    assert.deepEqual(file.pages[0]!.dpi, [300, 300]);
    const [a, b] = await Promise.all(file.pages.map(decodeTiffPage));
    assert.deepEqual([a!.kind, a!.width, a!.height], ['bilevel', 21, 5]);
    assert.deepEqual([...a!.data], [...bilevel(monoRows(21, 5))]);
    assert.deepEqual([...b!.data], [...bilevel(monoRows(9, 3))]);
  });
}

for (const compression of ['none', 'lzw'] as const) {
  test(`grey and colour pages written with ${compression} read back`, async () => {
    const grey = rgba(7, 4, (x, y) => [x * 30 + y, x * 30 + y, x * 30 + y]);
    const g = await decodeTiffPage(readTiff(encodeTiff([grey], { compression, colour: 'grey', dpi: 150 })).pages[0]!);
    assert.equal(g.kind, 'grey');
    assert.deepEqual([...g.data], Array.from({ length: 28 }, (_, i) => (i % 7) * 30 + Math.floor(i / 7)));
    const colour = rgba(5, 3, (x, y) => [x * 50, y * 80, 255 - x * 10]);
    const c = await decodeTiffPage(readTiff(encodeTiff([colour], { compression, colour: 'colour', dpi: 150 })).pages[0]!);
    assert.equal(c.kind, 'rgb');
    const want: number[] = [];
    for (let y = 0; y < 3; y++) for (let x = 0; x < 5; x++) want.push(x * 50, y * 80, 255 - x * 10);
    assert.deepEqual([...c.data], want);
  });
}

test('long data crosses every LZW code width and a table reset', async () => {
  let s = 12345;
  const noise = Uint8Array.from({ length: 40000 }, () => ((s = (s * 1103515245 + 12345) & 0x7fffffff), s >> 16));
  const d = await decode({ width: 200, height: 200, segments: [encodeLzw(noise)], tags: { 258: [8], 259: [5], 262: [1], 277: [1] } });
  assert.deepEqual([...d.data], [...noise]);
});

test('Deflate data (both compression numbers) is inflated', async () => {
  const raw = Uint8Array.from({ length: 12 }, (_, i) => i * 20);
  const z = new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream('deflate'))).arrayBuffer());
  for (const c of [8, 32946]) assert.deepEqual([...(await decode({ width: 4, height: 3, segments: [z], tags: { 258: [8], 259: [c], 262: [1] } })).data], [...raw]);
});

// ---- Hand-built files --------------------------------------------------------------------------------

test('a big-endian file reads sizes, strip offsets and resolution', async () => {
  const data = Uint8Array.from({ length: 300 }, (_, i) => i & 0xff);
  const spec: PageSpec = { width: 300, height: 1, segments: [data], tags: { 258: [8], 259: [1], 262: [1], 282: [300, 1], 283: [300, 1], 296: [2] }, types: { 282: 5, 283: 5 } };
  const file = readTiff(buildTiff([spec], true));
  assert.equal(file.littleEndian, false);
  assert.deepEqual([file.pages[0]!.width, file.pages[0]!.dpi], [300, [300, 300]]);
  assert.deepEqual([...(await decodeTiffPage(file.pages[0]!)).data], [...data]);
});

test('FillOrder 2 reverses the bits of each byte', async () => {
  // Rows 10110000 and 00000001, stored with each byte's bits reversed.
  const d = await decode({ width: 8, height: 2, segments: [bytes(0b00001101, 0b10000000)], tags: { 258: [1], 259: [1], 262: [0], 266: [2] } });
  assert.deepEqual([...d.data], [0b10110000, 0b00000001]);
});

test('Group 4 split into strips decodes each strip against a white reference line', async () => {
  const rows = monoRows(16, 6);
  const px = (r: string[]) => Uint8Array.from(r.join('').split('').map((c) => (c === '#' ? 1 : 0)));
  const strips = [0, 2, 4].map((y) => encodeG4(px(rows.slice(y, y + 2)), 16, 2));
  const spec: PageSpec = { width: 16, height: 6, segments: strips, tags: { 258: [1], 259: [4], 262: [0], 278: [2] } };
  const page = readTiff(buildTiff([spec])).pages[0]!;
  assert.equal(page.segments.length, 3);
  assert.equal(isCcittPassthrough(page), false);
  assert.deepEqual([...(await decodeTiffPage(page)).data], [...bilevel(rows)]);
});

test('tiles are placed and the padding past the right and bottom edges is cropped', async () => {
  const f = (x: number, y: number) => (x * 7 + y * 13) & 0xff;
  const tile = (tx: number, ty: number) => {
    const t = new Uint8Array(256).fill(0xee);
    for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) if (tx * 16 + x < 20 && ty * 16 + y < 18) t[y * 16 + x] = f(tx * 16 + x, ty * 16 + y);
    return t;
  };
  const spec: PageSpec = { width: 20, height: 18, tiled: true, segments: [tile(0, 0), tile(1, 0), tile(0, 1), tile(1, 1)], tags: { 258: [8], 259: [1], 262: [1], 322: [16], 323: [16] } };
  const d = await decode(spec);
  assert.deepEqual([...d.data], Array.from({ length: 360 }, (_, i) => f(i % 20, Math.floor(i / 20))));
});

test('PackBits: literal run, repeat run and the no-op code', async () => {
  // 3 literals; 6 copies of 9; no-op; 3 literals.
  const packed = bytes(2, 1, 2, 3, 256 - 5, 9, 128, 2, 7, 8, 9);
  const d = await decode({ width: 12, height: 1, segments: [packed], tags: { 258: [8], 259: [32773], 262: [1] } });
  assert.deepEqual([...d.data], [1, 2, 3, 9, 9, 9, 9, 9, 9, 7, 8, 9]);
});

test('LZW with predictor 2 adds each sample to the one before it, per channel', async () => {
  // RGB pixels (10,20,30) (11,22,33) (13,25,36) (12,20,40) as differences; 255 is -1 and 251 is -5.
  const diff = bytes(10, 20, 30, 1, 2, 3, 2, 3, 3, 255, 251, 4);
  const d = await decode({ width: 4, height: 1, segments: [encodeLzw(diff)], tags: { 258: [8, 8, 8], 259: [5], 262: [2], 277: [3], 317: [2] } });
  assert.deepEqual([...d.data], [10, 20, 30, 11, 22, 33, 13, 25, 36, 12, 20, 40]);
});

test('palette pages expand to RGB using the high byte of each 16-bit entry', async () => {
  const map = new Array(768).fill(0);
  map[1] = 0xff00; // red of index 1
  map[256 + 1] = 0x1234; // green
  map[512 + 1] = 0x00ff; // blue
  map[2] = 0x8000;
  const d = await decode({ width: 3, height: 1, segments: [bytes(0, 1, 2)], tags: { 258: [8], 259: [1], 262: [3], 320: map } });
  assert.deepEqual([...d.data], [0, 0, 0, 0xff, 0x12, 0x00, 0x80, 0, 0]);
  const two = [0x0100, 0x8000, 0, 0xff00, 0, 0xff00]; // 1-bit: reds, greens, blues
  const e = await decode({ width: 3, height: 1, segments: [bytes(0b10100000)], tags: { 258: [1], 259: [1], 262: [3], 320: two } });
  assert.deepEqual([...e.data], [0x80, 0xff, 0xff, 0x01, 0, 0, 0x80, 0xff, 0xff]);
});

test('WhiteIsZero and BlackIsZero both give 1 for black, and padding bits are cleared', async () => {
  const w0 = await decode({ width: 8, height: 1, segments: [bytes(0xa5)], tags: { 258: [1], 259: [1], 262: [0] } });
  assert.deepEqual([...w0.data], [0xa5]);
  const w1 = await decode({ width: 8, height: 1, segments: [bytes(0xa5)], tags: { 258: [1], 259: [1], 262: [1] } });
  assert.deepEqual([...w1.data], [0x5a]);
  // Width 5: 10110111 inverts to 01001000; the three padding bits are cleared.
  const w5 = await decode({ width: 5, height: 1, segments: [bytes(0b10110111)], tags: { 258: [1], 259: [1], 262: [1] } });
  assert.deepEqual([...w5.data], [0b01001000]);
  const grey = await decode({ width: 3, height: 1, segments: [bytes(0, 255, 100)], tags: { 258: [8], 259: [1], 262: [0] } });
  assert.deepEqual([...grey.data], [255, 0, 155]);
});

test('alpha and other extra samples are dropped', async () => {
  const rgbA = await decode({ width: 2, height: 1, segments: [bytes(1, 2, 3, 99, 4, 5, 6, 98)], tags: { 258: [8, 8, 8, 8], 259: [1], 262: [2], 277: [4], 338: [2] } });
  assert.deepEqual([...rgbA.data], [1, 2, 3, 4, 5, 6]);
  const greyA = await decode({ width: 2, height: 1, segments: [bytes(7, 255, 8, 255)], tags: { 258: [8, 8], 259: [1], 262: [1], 277: [2], 338: [2] } });
  assert.deepEqual([...greyA.data], [7, 8]);
});

test('resolution units: inch, centimetre, none and missing', () => {
  const dpi = (tags: Record<number, number[]>) => readTiff(buildTiff([{ width: 8, height: 1, segments: [bytes(0)], tags: { 258: [1], 259: [1], 262: [0], ...tags }, types: { 282: 5, 283: 5 } }])).pages[0]!.dpi;
  assert.deepEqual(dpi({ 282: [300, 1], 283: [200, 1], 296: [2] }), [300, 200]);
  assert.deepEqual(dpi({ 282: [100, 1], 283: [50, 1], 296: [3] }), [254, 127]);
  assert.equal(dpi({ 282: [100, 1], 283: [100, 1], 296: [1] }), null);
  assert.equal(dpi({ 282: [100, 1], 283: [100, 1] }), null);
  assert.equal(dpi({}), null);
});

test('reduced-resolution subfiles are skipped, and orientation is read', () => {
  const base = { height: 1, segments: [bytes(0)], tags: { 258: [1], 259: [1], 262: [0] } };
  const file = readTiff(buildTiff([{ ...base, width: 8, tags: { ...base.tags, 254: [1] } }, { ...base, width: 64, tags: { ...base.tags, 274: [6] } }]));
  assert.equal(file.pages.length, 1);
  assert.deepEqual([file.pages[0]!.width, file.pages[0]!.orientation, file.pages[0]!.index], [64, 6, 0]);
  assert.equal(readTiff(buildTiff([{ ...base, width: 8 }])).pages[0]!.orientation, 1);
});

// ---- CCITT in TIFF: modified Huffman and Group 3 ------------------------------------------------------

// Width 8. White 8 = 10011; white 3 = 1000; black 2 = 11; white 0 = 00110101; black 8 = 000101.
const MH_ROWS = [0x00, 0x18, 0xff];
const ccittSpec = (compression: number, data: Uint8Array, extra: Record<number, number[]> = {}): PageSpec => ({ width: 8, height: 3, segments: [data], tags: { 258: [1], 259: [compression], 262: [0], ...extra } });

test('modified Huffman (compression 2): rows start on byte boundaries', async () => {
  const data = bitsToBytes('10011 000' + '1000 11 1000 000000' + '00110101 000101 00');
  assert.deepEqual([...data], [0x98, 0x8e, 0x00, 0x35, 0x14]);
  const page = readTiff(buildTiff([ccittSpec(2, data)])).pages[0]!;
  assert.deepEqual(page.ccitt, { k: 0, columns: 8, rows: 3, encodedByteAlign: true, endOfLine: false, blackIs1: false });
  assert.deepEqual([...(await decodeTiffPage(page)).data], MH_ROWS);
});

test('Group 3 one-dimensional rows, with EOLs, with fill bits before them, and without EOLs', async () => {
  const eol = '000000000001';
  const rows = ['10011', '1000 11 1000', '00110101 000101'];
  const withEol = bitsToBytes(rows.map((r) => eol + r).join(''));
  const filled = bitsToBytes(rows.map((r) => '0000 ' + eol + r).join(''));
  const bare = bitsToBytes(rows.join(''));
  for (const data of [withEol, filled, bare]) assert.deepEqual([...(await decode(ccittSpec(3, data, { 292: [0] }))).data], MH_ROWS);
});

test('Group 3 two-dimensional rows: horizontal, vertical, vertical-left and pass modes', async () => {
  const eol = '000000000001';
  const rows = [
    '1' + '10011', // 1-D tag: white 8
    '0' + '001 1000 11 1', // 2-D: horizontal (white 3, black 2), then V0 to the end of the line
    '0' + '111', // 2-D: V0 at 3, at 5, at 8, against the row above
    '0' + '000010 000010 1', // 2-D: VL2 to 1, VL2 to 3, V0 to 8: black at x = 1 and 2
    '0' + '0001 1', // 2-D: pass over the black pixels above, V0 to the end: all white
  ];
  const spec: PageSpec = { width: 8, height: 5, segments: [bitsToBytes(rows.map((r) => eol + r).join(''))], tags: { 258: [1], 259: [3], 262: [0], 292: [1] } };
  const page = readTiff(buildTiff([spec])).pages[0]!;
  assert.equal(page.ccitt!.k, 4);
  assert.deepEqual([...(await decodeTiffPage(page)).data], [0x00, 0x18, 0x18, 0x60, 0x00]);
});

test('a CCITT page in one strip can be passed through, with the parameters a PDF needs', () => {
  const g4 = readTiff(buildTiff([{ width: 8, height: 2, segments: [encodeG4(new Uint8Array(16), 8, 2)], tags: { 258: [1], 259: [4], 262: [1], 278: [2] } }])).pages[0]!;
  assert.equal(isCcittPassthrough(g4), true);
  assert.deepEqual(g4.ccitt, { k: -1, columns: 8, rows: 2, encodedByteAlign: false, endOfLine: false, blackIs1: true });
  const flipped = readTiff(buildTiff([{ width: 8, height: 2, segments: [encodeG4(new Uint8Array(16), 8, 2)], tags: { 258: [1], 259: [4], 262: [1], 266: [2] } }])).pages[0]!;
  assert.equal(isCcittPassthrough(flipped), false);
});

// ---- Bad and unsupported files -----------------------------------------------------------------------

const good = () => buildTiff([{ width: 8, height: 2, segments: [bytes(1, 2)], tags: { 258: [1], 259: [1], 262: [0] } }]);

test('damaged files throw TiffFormatError', async () => {
  assert.throws(() => readTiff(bytes(1, 2, 3)), TiffFormatError);
  assert.throws(() => readTiff(Uint8Array.from({ length: 16 }, () => 7)), TiffFormatError);
  const f = good();
  assert.throws(() => readTiff(f.subarray(0, f.length - 20)), TiffFormatError); // IFD cut off
  const badIfd = f.slice();
  badIfd.set(bytes(0xff, 0xff, 0, 0), 4);
  assert.throws(() => readTiff(badIfd), TiffFormatError);
  const loop = f.slice();
  const first = new DataView(f.buffer).getUint32(4, true);
  new DataView(loop.buffer).setUint32(loop.length - 4, first, true);
  assert.throws(() => readTiff(loop), TiffFormatError);
  // Strip data past the end of the file.
  assert.throws(() => readTiff(buildTiff([{ width: 8, height: 2, segments: [bytes(1, 2)], tags: { 258: [1], 259: [1], 262: [0] } }]).subarray(0, 9)), TiffFormatError);
  // Truncated strip data: the strip is shorter than the rows need.
  await assert.rejects(decode({ width: 16, height: 4, segments: [bytes(1, 2)], tags: { 258: [1], 259: [1], 262: [0] } }), TiffFormatError);
  // Truncated CCITT data.
  await assert.rejects(decode(ccittSpec(4, bytes(0x80))), TiffFormatError);
});

test('an offset pointing outside the file is rejected', () => {
  const f = good();
  const dv = new DataView(f.buffer);
  const ifd = dv.getUint32(4, true);
  const n = dv.getUint16(ifd, true);
  for (let i = 0; i < n; i++) if (dv.getUint16(ifd + 2 + i * 12, true) === 273) dv.setUint32(ifd + 2 + i * 12 + 8, 100000, true);
  assert.throws(() => readTiff(f), TiffFormatError);
});

test('unsupported files throw TiffUnsupportedError with a reason', async () => {
  const reason = async (spec: PageSpec) => (await decode(spec).then(() => null, (e: unknown) => e)) as TiffUnsupportedError;
  const base = { width: 8, height: 1, segments: [bytes(0)] };
  assert.equal((await reason({ ...base, tags: { 258: [8], 259: [7], 262: [6] } })).reason, 'compression');
  assert.equal((await reason({ ...base, tags: { 258: [8, 8, 8, 8], 259: [1], 262: [5], 277: [4] } })).reason, 'photometric');
  assert.equal((await reason({ ...base, tags: { 258: [16], 259: [1], 262: [1] } })).reason, 'bitDepth');
  assert.equal((await reason({ ...base, segments: [bytes(0), bytes(0), bytes(0)], tags: { 258: [8, 8, 8], 259: [1], 262: [2], 277: [3], 284: [2] } })).reason, 'planar');
  assert.equal((await reason({ ...base, width: 100000, height: 100000, tags: { 258: [1], 259: [1], 262: [0] } })).reason, 'tooLarge');
  const big = good();
  big.set(bytes(43, 0), 2);
  assert.throws(() => readTiff(big), (e: unknown) => e instanceof TiffUnsupportedError && e.reason === 'bigTiff');
});

// ---- Files from libtiff (scripts/make_tiff_fixtures.py) ---------------------------------------------

test('Group 4 in a BlackIsZero file has its runs the other way round: black runs are white pixels', async () => {
  // The runs below are the picture as a WhiteIsZero file would code it (# is a black run). With
  // BlackIsZero the same runs give the opposite picture.
  const rows = ['#.......', '.##.....', '........'];
  const strip = encodeG4(Uint8Array.from(rows.join('').split('').map((c) => (c === '#' ? 1 : 0))), 8, 3);
  const page = (photometric: number) => readTiff(buildTiff([{ width: 8, height: 3, segments: [strip], tags: { 258: [1], 259: [4], 262: [photometric] } }])).pages[0]!;
  assert.deepEqual([...(await decodeTiffPage(page(0))).data], [0b10000000, 0b01100000, 0]);
  assert.deepEqual([...(await decodeTiffPage(page(1))).data], [0b01111111, 0b10011111, 0xff]);
});

test('a BlackIsZero Group 4 scan written by libtiff reads with a white sheet and a black border', async () => {
  const bytes = new Uint8Array((await import('node:fs')).readFileSync(new URL('../../test/fixtures/tiff/scan-g4-1strip-300dpi.tif', import.meta.url)));
  const page = readTiff(bytes).pages[0]!;
  assert.deepEqual([page.width, page.height, page.photometric, page.dpi, page.ccitt!.blackIs1, isCcittPassthrough(page)], [800, 600, 1, [300, 300], true, true]);
  const d = await decodeTiffPage(page);
  const row = 100; // 800 pixels is 100 bytes a row
  // Pixel (0, 0) is the white margin; the border is 4 pixels wide from 20, so (40, 21) is black.
  assert.equal(d.data[0], 0);
  assert.equal(d.data[21 * row + 5], 0xff);
  assert.equal(d.data[300 * row + 50], 0);
});
