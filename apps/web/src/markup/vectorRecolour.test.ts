import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodePdfStream } from '@nb/markup/inflate';
import { PDFDict, PDFDocument, PDFName, PDFRawStream, type PDFContext, type PDFRef } from 'pdf-lib';
import { recolourPixels, type PictureColours } from './pictureColours.ts';
import { CannotRecolour, recolourVectorPdf, type VectorRecolourOptions } from './vectorRecolour.ts';

const latin1 = (b: Uint8Array) => String.fromCharCode(...b);

/** A 100 x 100 page with `content` and, from `resources`, what it names. */
async function pdfOf(content: string, resources?: (ctx: PDFContext) => Record<string, Record<string, PDFRef>>): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([100, 100]);
  page.node.set(PDFName.of('Contents'), doc.context.register(doc.context.flateStream(content)));
  if (resources) page.node.set(PDFName.of('Resources'), doc.context.obj(resources(doc.context)));
  return doc.save({ useObjectStreams: false });
}

async function open(pdf: Uint8Array) {
  const doc = await PDFDocument.load(pdf);
  const page = doc.getPage(0);
  const stream = (ref: PDFRef | undefined) => doc.context.lookup(ref) as PDFRawStream;
  const xobject = (name: string, res = page.node.Resources()!) => stream(res.lookup(PDFName.of('XObject'), PDFDict).get(PDFName.of(name)) as PDFRef);
  return { doc, content: latin1(decodePdfStream(stream(page.node.get(PDFName.of('Contents')) as PDFRef))), xobject, stream };
}

/** Red to blue, white see-through, black kept: the swaps of a picture with those three colours. */
const swaps: PictureColours = {
  swaps: [
    { from: '#ff0000', to: '#0000ff' },
    { from: '#000000', to: '#000000' },
    { from: '#ffffff', to: null },
  ],
};
const colours = (mode: PictureColours): VectorRecolourOptions => ({ change: (d) => recolourPixels(d, { swaps: mode.swaps }), background: mode.background });
const run = async (content: string, mode = swaps) => (await open(await recolourVectorPdf(await pdfOf(content), colours(mode)))).content;

test('RGB, gray and CMYK colours are swapped, and others stay as written', async () => {
  // Red (1 0 0) becomes blue; 0.9 0.1 0.1 is (230, 26, 26), nearest red, so shifts by (-255, 0, 255) to (0, 26, 255):
  // 26 / 255 = 0.102. Black stays. CMYK 0 1 1 0 is red.
  assert.equal(
    await run('1 0 0 RG 0.9 0.1 0.1 rg 0 G 0 0 0 rg 0 1 1 0 K 0 0 10 10 re B'),
    '0 0 1 RG 0 0.102 1 rg 0 G 0 0 0 rg 0 0 1 RG 0 0 10 10 re B',
  );
});

test('a colour set with sc follows its space', async () => {
  assert.equal(await run('/DeviceRGB cs 1 0 0 sc 0 0 0 scn 0 0 9 9 re f'), '/DeviceRGB cs 0 0 1 rg /DeviceRGB cs 0 0 0 scn 0 0 9 9 re f');
});

test('lines drawn with no colour named are black, and change with black', async () => {
  const toRed: PictureColours = { swaps: [{ from: '#000000', to: '#ff0000' }] };
  assert.equal(await run('0 0 m 9 9 l S', toRed), '1 0 0 rg 1 0 0 RG\n0 0 m 9 9 l S');
});

test('what is painted in a see-through colour is left out, keeping the rest', async () => {
  // The white background is drawn first, so nothing is uncovered by leaving it out. The white stroke goes too.
  assert.equal(
    await run('1 g BT 3 3 Td (a) Tj ET 1 0 0 RG 0 0 100 100 re B* 1 G 0 0 m 9 9 l S'),
    '1 g BT 3 3 Td 3 Tr (a) Tj 0 Tr ET 0 0 1 RG 0 0 100 100 re S 1 G 0 0 m 9 9 l n',
  );
});

test('a see-through white that hides other work cannot be recoloured', async () => {
  await assert.rejects(run('0 0 m 9 9 l S 1 g 0 0 9 9 re f'), CannotRecolour);
});

test('a background is painted behind the drawing', async () => {
  assert.equal(await run('0 G 0 0 m 9 9 l S', { ...swaps, background: '#00ff00' }), 'q 0 1 0 rg 0 0 100 100 re f Q\n0 G 0 0 m 9 9 l S');
});

test('nested forms are recoloured in the state they are drawn in', async () => {
  const pdf = await pdfOf('1 g /A Do 0 g /A Do', (ctx) => {
    const inner = ctx.register(ctx.flateStream('1 0 0 rg 0 0 9 9 re f', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 100, 100] }));
    const outer = ctx.flateStream('0 0 5 5 re f /B Do', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 100, 100] });
    outer.dict.set(PDFName.of('Resources'), ctx.obj({ XObject: { B: inner } }));
    return { XObject: { A: ctx.register(outer) } };
  });
  const out = await open(await recolourVectorPdf(pdf, colours(swaps)));
  assert.equal(out.content, '1 g /RC0 Do 0 g /RC1 Do');
  // Drawn while white is the fill (see-through), the outer form's own rectangle is left out.
  assert.equal(latin1(decodePdfStream(out.xobject('RC0'))), '0 0 5 5 re n /RC0 Do');
  const black = out.xobject('RC1');
  assert.equal(latin1(decodePdfStream(black)), '0 0 5 5 re f /RC0 Do');
  assert.equal(latin1(decodePdfStream(out.xobject('RC0', black.dict.lookup(PDFName.of('Resources'), PDFDict)))), '0 0 1 rg 0 0 9 9 re f');
});

test('a picture in the drawing is recoloured by its pixels', async () => {
  // Two pixels, red and white: blue and see-through.
  const pdf = await pdfOf('/Im Do', (ctx) => ({
    XObject: { Im: ctx.register(ctx.flateStream(new Uint8Array([255, 0, 0, 255, 255, 255]), { Type: 'XObject', Subtype: 'Image', Width: 2, Height: 1, BitsPerComponent: 8, ColorSpace: 'DeviceRGB' })) },
  }));
  const out = await open(await recolourVectorPdf(pdf, colours(swaps)));
  const image = out.xobject('RC0');
  assert.deepEqual([...decodePdfStream(image)].slice(0, 3), [0, 0, 255]);
  assert.deepEqual([...decodePdfStream(out.stream(image.dict.get(PDFName.of('SMask')) as PDFRef))], [255, 0]);
});

test('patterns, shadings and Separation spaces cannot be recoloured', async () => {
  await assert.rejects(run('/Pattern cs /P1 scn 0 0 9 9 re f'), CannotRecolour);
  await assert.rejects(run('/Sh1 sh'), CannotRecolour);
  const pdf = await pdfOf('/CS0 cs 1 sc 0 0 9 9 re f', (ctx) => ({ ColorSpace: { CS0: ctx.register(ctx.obj(['Separation', 'Spot', 'DeviceRGB', {}])) } }));
  await assert.rejects(recolourVectorPdf(pdf, colours(swaps)), CannotRecolour);
});

test('a row-predicted picture is unpacked before it is recoloured', async () => {
  // One pixel wide, two high, PNG predictors: row 1 stored as is (tag 0), row 2 as its difference
  // from the row above (tag 2, "up"). Red, then red again.
  const pdf = await pdfOf('/Im Do', (ctx) => {
    const image = ctx.flateStream(new Uint8Array([0, 255, 0, 0, 2, 0, 0, 0]), { Type: 'XObject', Subtype: 'Image', Width: 1, Height: 2, BitsPerComponent: 8, ColorSpace: 'DeviceRGB' });
    image.dict.set(PDFName.of('DecodeParms'), ctx.obj({ Predictor: 15, Colors: 3, Columns: 1 }));
    return { XObject: { Im: ctx.register(image) } };
  });
  const out = await open(await recolourVectorPdf(pdf, colours(swaps)));
  assert.deepEqual([...decodePdfStream(out.xobject('RC0'))], [0, 0, 255, 0, 0, 255]);
});
