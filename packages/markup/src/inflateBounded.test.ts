import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deflateSync } from 'node:zlib';
import { decodePDFRawStream, PDFDocument, PDFName, PDFRawStream, PDFRef } from 'pdf-lib';
import { parseBax } from './bax.ts';
import type { Dropped } from './diagnostics.ts';
import { InflateBudget, InflateLimitError, inflateBounded, pdfDecodeLimit, setPdfDecodeLimit } from './inflateBounded.ts';
import { DEFAULT_STYLES, type Markup } from './model.ts';
import { writeBtx } from './revuWrite.ts';
import { parseBtx } from './toolchest.ts';

const MB = 1024 * 1024;
/** A zip bomb in miniature: 4 MB of zeros packs to about 4 KB. */
const zeros = (n: number) => new Uint8Array(n);
const bomb = deflateSync(zeros(4 * MB));
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex').toUpperCase();

test('inflateBounded unpacks what fits and refuses what expands past its limit', async () => {
  assert.ok(bomb.length < 8 * 1024, 'packs small');
  assert.equal((await inflateBounded(bomb, { limit: 4 * MB })).length, 4 * MB);
  await assert.rejects(inflateBounded(bomb, { limit: MB }), (err: Error) => err instanceof InflateLimitError && err.limit === MB);
  // Raw Deflate (zip entries) and gzip go through the same limit.
  await assert.rejects(inflateBounded(bomb.subarray(2, bomb.length - 4), { format: 'deflate-raw', limit: MB }), InflateLimitError);
});

test('a budget is shared: inflates that each fit are stopped once together they pass it', async () => {
  const budget = new InflateBudget(6 * MB);
  await inflateBounded(bomb, { budget });
  assert.equal(budget.left, 2 * MB);
  await assert.rejects(inflateBounded(bomb, { budget }), (err: Error) => err instanceof InflateLimitError && err.limit === 6 * MB);
});

test('damaged data throws, or gives what decoded before the damage when asked to', async () => {
  const cut = bomb.subarray(0, bomb.length >> 1);
  await assert.rejects(inflateBounded(cut));
  const start = await inflateBounded(cut, { partial: true });
  assert.ok(start.length > 0 && start.length < 4 * MB && start.every((b) => b === 0));
  await assert.rejects(inflateBounded(new Uint8Array([1, 2, 3]), { partial: true }));
});

test('pdf-lib stream decoders stop at the limit, also when filters are chained', async () => {
  const doc = await PDFDocument.create();
  const before = setPdfDecodeLimit(MB);
  try {
    const one = PDFRawStream.of(doc.context.obj({ Filter: 'FlateDecode' }), bomb);
    assert.throws(() => decodePDFRawStream(one).decode(), InflateLimitError);
    // Deflate of a deflate bomb: 4 MB from a few hundred bytes.
    const twice = PDFRawStream.of(doc.context.obj({ Filter: ['FlateDecode', 'FlateDecode'] }), deflateSync(bomb));
    assert.ok(deflateSync(bomb).length < 1024);
    assert.throws(() => decodePDFRawStream(twice).decode(), InflateLimitError);
    // Under the limit nothing changes.
    const small = PDFRawStream.of(doc.context.obj({ Filter: PDFName.of('FlateDecode') }), deflateSync(zeros(1000)));
    assert.equal(decodePDFRawStream(small).decode().length, 1000);
  } finally {
    setPdfDecodeLimit(before);
  }
  assert.equal(pdfDecodeLimit(), before);
});

test('a PDF whose object stream unpacks past the limit is refused while loading', async () => {
  // One object stream holding object 1; its data is padded with zeros to 4 MB.
  const header = '1 0 ';
  const body = Buffer.concat([Buffer.from(header + '<< /Type /Catalog >>', 'latin1'), Buffer.from(zeros(4 * MB))]);
  const packed = deflateSync(body);
  const parts: (string | Buffer)[] = ['%PDF-1.5\n'];
  const offsets: number[] = [];
  const at = () => parts.reduce((n, p) => n + Buffer.byteLength(p as string), 0);
  offsets[2] = at();
  parts.push(`2 0 obj\n<< /Type /ObjStm /N 1 /First ${header.length} /Filter /FlateDecode /Length ${packed.length} >>\nstream\n`, packed, '\nendstream\nendobj\n');
  const xref = at();
  parts.push(`xref\n0 3\n0000000000 65535 f \n0000000000 65535 f \n${String(offsets[2]).padStart(10, '0')} 00000 n \ntrailer\n<< /Size 3 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  const pdf = Buffer.concat(parts.map((p) => (typeof p === 'string' ? Buffer.from(p, 'latin1') : p)));
  const before = setPdfDecodeLimit(MB);
  try {
    // pdf-lib reports the stopped decoder as an object it cannot parse.
    await assert.rejects(PDFDocument.load(pdf, { updateMetadata: false, throwOnInvalidObject: true }), /invalid object/);
    // pdf-lib's lenient load skips the stream as a broken object: its objects are missing, nothing was unpacked past the limit.
    const lenient = await PDFDocument.load(pdf, { updateMetadata: false });
    assert.equal(lenient.context.lookup(PDFRef.of(1)), undefined);
  } finally {
    setPdfDecodeLimit(before);
  }
  // The same file loads, with its catalog, under the default limit.
  const loaded = await PDFDocument.load(pdf, { updateMetadata: false, throwOnInvalidObject: true });
  assert.ok(loaded.context.lookup(PDFRef.of(1)));
});

test('a .bax whose markups unpack past its limit is refused', async () => {
  const xml = (raw: Uint8Array) =>
    `<?xml version="1.0"?><Document Version="1"><Page Index="0"><Label>1</Label><Annotation><ID>A</ID><Raw>${hex(raw)}</Raw></Annotation></Page></Document>`;
  await assert.rejects(parseBax(xml(bomb), MB), InflateLimitError);
  // Two markups of 4 MB each fit 16 MB one at a time, not 6 MB together.
  const two = xml(bomb).replace('</Page>', `<Annotation><ID>B</ID><Raw>${hex(bomb)}</Raw></Annotation></Page>`);
  assert.equal((await parseBax(two, 16 * MB)).pages[0]!.markups.length, 2);
  await assert.rejects(parseBax(two, 6 * MB), InflateLimitError);
  const fine = await parseBax(xml(deflateSync(Buffer.from('<</Subtype/Square>>'))));
  assert.equal(new TextDecoder().decode(fine.pages[0]!.markups[0]!.raw), '<</Subtype/Square>>');
});

test('a .btx whose tools and resources unpack past its limit is refused, not read as empty tools', async () => {
  const defaults = DEFAULT_STYLES;
  const item = (raw: string) => `<ToolChestItem Version="1"><Name>T</Name><Type>Bluebeam.PDF.Annotations.AnnotationSquare</Type><Raw>${raw}</Raw><Index>0</Index></ToolChestItem>`;
  const square = hex(deflateSync(Buffer.from('<</Subtype/Square/C[1 0 0]>>', 'latin1')));
  const set = (...raws: string[]) => `<BluebeamRevuToolSet Version="1"><Title>T</Title>${raws.map(item).join('')}</BluebeamRevuToolSet>`;
  assert.equal((await parseBtx(set(square), defaults)).items.length, 1);
  await assert.rejects(parseBtx(set(square, hex(bomb)), defaults, 'T', [], MB), InflateLimitError);
  // A resource stream that expands is held to the same budget.
  const resource = `<Resources><ID>RESAAAAAAAAAAAAA</ID><Data>${hex(deflateSync(Buffer.concat([Buffer.from('<</Length 4000 /Filter/FlateDecode>>stream\n', 'latin1'), Buffer.from(bomb), Buffer.from('\nendstream', 'latin1')])))}</Data></Resources>`;
  const withResource = set(square).replace('<Index>0</Index>', `<Index>0</Index>${resource}`);
  await assert.rejects(parseBtx(withResource, defaults, 'T', [], MB), InflateLimitError);
});

/** A PNG with the given size whose pixel data is `idat` (chunk checksums are not read). */
function png(w: number, h: number, idat: Uint8Array): string {
  const chunk = (type: string, data: Uint8Array) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 'latin1');
    Buffer.from(data).copy(out, 8);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const bytes = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', new Uint8Array())]);
  return `data:image/png;base64,${bytes.toString('base64')}`;
}

test('.btx writing: a picture whose pixel data unpacks past its stated size is left out, not unpacked', async () => {
  const at = (image: string): Markup => ({ id: '', type: 'image', pageIndex: 0, points: [[0, 0], [10, 10]], style: DEFAULT_STYLES.image, status: 'none', author: '', createdAt: 0, modifiedAt: 0, image });
  const tool = (image: string) => ({ id: 'p', name: 'Logo', subject: 'Logo', type: 'image' as const, revuType: '', style: DEFAULT_STYLES.image, template: [at(image)] });
  // 1 x 1 RGBA: one filter byte and four samples.
  const good = png(1, 1, deflateSync(Buffer.from([0, 255, 0, 0, 128])));
  const goodDropped: Dropped[] = [];
  assert.match(await writeBtx({ title: 'P', items: [tool(good)] }, goodDropped), /<ToolChestItem/);
  assert.deepEqual(goodDropped, []);
  // The same header over 4 MB of rows: refused without unpacking them, as for any picture it cannot write.
  const dropped: Dropped[] = [];
  const xml = await writeBtx({ title: 'P', items: [tool(png(1, 1, bomb))] }, dropped);
  assert.ok(!xml.includes('<ToolChestItem'));
  assert.equal(dropped.length, 1);
});
