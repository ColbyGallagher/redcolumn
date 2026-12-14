import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument, PDFName, PDFString } from 'pdf-lib';
import { pdf3dContent } from './pdf3d';

const U3D = new Uint8Array([0x55, 0x33, 0x44, 0, 1, 2, 3, 4]);
const PRC = new Uint8Array([0x50, 0x52, 0x43, 9, 8, 7]);

async function pdfWith3d(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const ctx = doc.context;
  const page1 = doc.addPage([600, 400]);
  const page2 = doc.addPage([600, 400]);
  // Page 1: a 3D annotation with a compressed U3D stream, and a plain square annotation.
  const stream = ctx.flateStream(U3D, { Subtype: 'U3D' });
  stream.dict.set(PDFName.of('Type'), PDFName.of('3D'));
  const u3d = ctx.register(stream);
  const annot3d = ctx.register(ctx.obj({ Type: 'Annot', Subtype: '3D', Rect: [0, 0, 300, 200], T: PDFString.of('Pump room'), '3DD': u3d }));
  const square = ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Square', Rect: [10, 10, 20, 20] }));
  page1.node.set(PDFName.of('Annots'), ctx.obj([annot3d, square]));
  // Page 2: a 3D reference to the same stream (read once), and a rich media annotation carrying a PRC file.
  const ref = ctx.obj({ Type: '3DRef', '3DD': u3d });
  const again = ctx.register(ctx.obj({ Type: 'Annot', Subtype: '3D', Rect: [0, 0, 10, 10], '3DD': ref }));
  const prc = ctx.register(ctx.stream(PRC, { Type: 'EmbeddedFile' }));
  const spec = ctx.register(ctx.obj({ Type: 'Filespec', F: PDFString.of('valve.prc'), EF: { F: prc } }));
  const picture = ctx.register(ctx.stream(new Uint8Array([1, 2, 3]), { Type: 'EmbeddedFile' }));
  const pictureSpec = ctx.register(ctx.obj({ Type: 'Filespec', F: PDFString.of('poster.png'), EF: { F: picture } }));
  const rich = ctx.register(
    ctx.obj({ Type: 'Annot', Subtype: 'RichMedia', Rect: [0, 0, 10, 10], RichMediaContent: { Assets: { Names: [PDFString.of('poster.png'), pictureSpec, PDFString.of('valve.prc'), spec] } } }),
  );
  page2.node.set(PDFName.of('Annots'), ctx.obj([again, rich]));
  return doc.save();
}

test('3D annotations and rich media 3D assets are found, decoded, once each', async () => {
  const found = await pdf3dContent(await pdfWith3d());
  assert.deepEqual(
    found.map((c) => [c.page, c.name, c.format, [...c.bytes]]),
    [
      [1, 'Pump room', 'U3D', [...U3D]],
      [2, 'valve.prc', 'PRC', [...PRC]],
    ],
  );
});

test('a 3D stream that decodes past the size limit is skipped, the others kept', async () => {
  const doc = await PDFDocument.create();
  const ctx = doc.context;
  const page = doc.addPage([600, 400]);
  // A PRC header and 200 000 zeros compress to a few hundred bytes.
  const big = new Uint8Array(200_000);
  big.set(PRC);
  const bigStream = ctx.register(ctx.flateStream(big, { Subtype: 'PRC' }));
  const smallStream = ctx.register(ctx.flateStream(U3D, { Subtype: 'U3D' }));
  const annot = (name: string, stream: typeof bigStream) => ctx.register(ctx.obj({ Type: 'Annot', Subtype: '3D', Rect: [0, 0, 10, 10], T: PDFString.of(name), '3DD': stream }));
  page.node.set(PDFName.of('Annots'), ctx.obj([annot('Big', bigStream), annot('Small', smallStream)]));
  const bytes = await doc.save();
  assert.deepEqual((await pdf3dContent(bytes, { maxStreamBytes: 100_000 })).map((c) => c.name), ['Small']);
  assert.deepEqual((await pdf3dContent(bytes)).map((c) => [c.name, c.bytes.length]), [['Big', 200_000], ['Small', U3D.length]]);
});

test('a PDF without 3D content, and bytes that are not a PDF, give nothing', async () => {
  const doc = await PDFDocument.create();
  doc.addPage();
  assert.deepEqual(await pdf3dContent(await doc.save()), []);
  assert.deepEqual(await pdf3dContent(new Uint8Array([1, 2, 3])), []);
});
