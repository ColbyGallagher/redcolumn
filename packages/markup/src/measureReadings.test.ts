import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFString, StandardFonts, type PDFRef } from 'pdf-lib';
import { calibratedScale, DEFAULT_SCALE } from '@nb/measure';
import { exportWithAnnotations } from './export.ts';
import { importAnnotations, type ImportableAnnotation } from './import.ts';
import { readPdfExtras } from './pdfExtras.ts';
import { measurementLabel, segmentLabels } from './render.ts';
import { scaleOfMarkup } from './viewports.ts';
import type { Markup } from './model.ts';
import { assertValidPdf } from '../test/qpdf.ts';

const text = (s: string) => PDFHexString.fromText(s);
const str = (s: string) => PDFString.of(s);
/** 1:20 on paper: one point is 20 × 0.35277775 mm. */
const MM = 7.055555;

const format = (unit: string, factor: number, more: Record<string, unknown> = {}) => ({ Type: 'NumberFormat', U: str(unit), C: factor, D: 100, ...more });
const measure = {
  Type: 'Measure',
  Subtype: 'RL',
  R: str('1 mm = 20 mm'),
  X: [format('mm', MM)],
  D: [format('mm', 1)],
  A: [format('sq mm', 1)],
  V: [format('cu m', 1e-9)],
};
/** The same scale, with distances shown in feet and quarter inches. */
const feetInches = {
  ...measure,
  D: [format("'", 1 / 304.8, { F: 'F', D: 4 }), format('"', 12, { F: 'F', D: 4 })],
};

/** A 400 × 400 page of Bluebeam measurements; `scaled` gives it a /VP at 1:20 in millimetres. */
async function file(scaled: boolean) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([400, 400]);
  const ctx = doc.context;
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const line = (s: string, x: number, y: number) => `BT /Helv 12 Tf 1 0 0 1 ${x - font.widthOfTextAtSize(s, 12) / 2} ${y - 4.2} Tm (${s}) Tj ET`;
  const add = (dict: Record<string, unknown>, ap: string) => {
    const form = ctx.register(ctx.stream(ap, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 400, 400], Resources: { Font: { Helv: font.ref } } }));
    return ctx.register(
      ctx.obj({ Type: 'Annot', C: [1, 0, 0], Rect: [0, 0, 400, 400], DS: text('font: Helvetica 12pt; color:#FF0000'), AP: { N: form }, Measure: measure, Cap: true, MeasurementTypes: 129, ...dict } as never),
    );
  };
  const refs: PDFRef[] = [
    // 0: a 100 × 50 pt volume, 9000 mm deep: 705.5555 × 352.77775 × 9000 mm = 2.24 m³.
    add(
      { Subtype: 'Polygon', IT: 'PolygonVolume', MeasurementTypes: 132, Vertices: [20, 20, 120, 20, 120, 70, 20, 70], Depth: 9000, DepthUnit: [format('mm', 0.3527778)], Contents: text('2.24 cu m') },
      `20 20 100 50 re S ${line('2.24 cu m', 70, 45)}`,
    ),
    // 1: a 128 pt length (903.11 mm = 35.56"), shown in feet and quarter inches.
    add({ Subtype: 'Line', IT: 'LineDimension', MeasurementTypes: 130, L: [20, 100, 148, 100], Measure: feetInches, Contents: text('2\'-11 1/2"') }, `20 100 m 148 100 l S ${line('2\'-11 1/2"', 84, 100)}`),
    // 2: a 100 × 50 pt area that also shows each side's length, 6 pt outside the side.
    add(
      { Subtype: 'Polygon', IT: 'PolygonDimension', Vertices: [200, 200, 300, 200, 300, 250, 200, 250], Segments: true, Contents: text('248,903.92 sq mm') },
      `200 200 100 50 re S ${line('248,903.92 sq mm', 250, 225)} ${line('705.56 mm', 250, 194)} ${line('352.78 mm', 306, 225)} ${line('705.56 mm', 250, 256)} ${line('352.78 mm', 194, 225)}`,
    ),
    // 3: the same area without side lengths.
    add({ Subtype: 'Polygon', IT: 'PolygonDimension', Vertices: [200, 300, 300, 300, 300, 350, 200, 350], Contents: text('248,903.92 sq mm') }, `200 300 100 50 re S ${line('248,903.92 sq mm', 250, 325)}`),
    // 4: a 200 pt length: 1,411.11 mm.
    add({ Subtype: 'Line', IT: 'LineDimension', MeasurementTypes: 130, L: [20, 380, 220, 380], Contents: text('1,411.11 mm') }, `20 380 m 220 380 l S ${line('1,411.11 mm', 120, 380)}`),
  ];
  page.node.set(PDFName.of('Annots'), ctx.obj(refs));
  if (scaled) page.node.set(PDFName.of('VP'), ctx.obj([{ Type: 'Viewport', BBox: [0, 0, 400, 400], Measure: measure } as never]));
  return { bytes: await doc.save(), refs };
}

async function imported(scaled: boolean) {
  const { bytes, refs } = await file(scaled);
  const extras = (await readPdfExtras(bytes))!;
  const base = { rect: { x: 0, y: 0, w: 400, h: 400 }, color: '#ff0000', interior: null, opacity: 1, borderWidth: 1, contents: '', author: 'Pat', intent: '', cloudy: false, da: '', appData: '', flags: 4, vertices: [], ink: [], line: null, link: null };
  const subtypes = ['Polygon', 'Line', 'Polygon', 'Polygon', 'Line'];
  const annots: ImportableAnnotation[] = refs.map((ref, index) => ({ ...base, index, objectNumber: ref.objectNumber, subtype: subtypes[index]! }));
  const found = importAnnotations(0, annots, () => null, extras);
  const pageScale = found.scale ?? DEFAULT_SCALE;
  const scaleOf = (m: Markup) => scaleOfMarkup(m, pageScale, []);
  const at = (index: number) => found.markups.find((m) => m.pdfAnnot?.index === index)!;
  const reading = (m: Markup) => measurementLabel(m, scaleOf(m))!.text;
  return { bytes, found, scaleOf, at, reading, pageScale };
}

test('an imported volume has the depth Bluebeam stored', async () => {
  const { at, reading } = await imported(true);
  assert.equal(at(0).depth, 9);
  assert.equal(reading(at(0)), '2.24 cu m');
});

test('a measurement shown in feet and inches keeps them on a page scaled in millimetres', async () => {
  const { at, reading } = await imported(true);
  assert.equal(reading(at(1)), '2\'-11 1/2"');
  // The rest of the page still follows the page's scale.
  assert.equal(at(4).measureScale, undefined);
  assert.equal(reading(at(4)), '1,411.11 mm');
});

test("a measurement's own units give way to a different scale set on the page", async () => {
  const { at } = await imported(true);
  const twice = calibratedScale(100, 2 * 100 * MM, 'mm');
  assert.equal(scaleOfMarkup(at(1), twice, []), twice);
});

test('an imported area shows the length of each side where Bluebeam drew it', async () => {
  const { at, scaleOf } = await imported(true);
  const sides = segmentLabels(at(2), scaleOf(at(2)));
  assert.deepEqual(sides.map((l) => l.text), ['705.56 mm', '352.78 mm', '705.56 mm', '352.78 mm']);
  // Page space is user space with y flipped.
  const expected = [[250, 206], [306, 175], [250, 144], [194, 175]];
  sides.forEach((l, i) => expected[i]!.forEach((v, k) => assert.ok(Math.abs(l.at[k]! - v) < 0.1, `side ${i}: ${l.at} is not ${expected[i]}`)));
  assert.deepEqual(segmentLabels(at(3), scaleOf(at(3))), []);
});

test('on a page with no scale, a measurement reads at its own', async () => {
  const { at, reading, found } = await imported(false);
  assert.equal(found.scale, undefined);
  assert.equal(reading(at(4)), '1,411.11 mm');
  assert.equal(reading(at(1)), '2\'-11 1/2"');
  assert.equal(reading(at(0)), '2.24 cu m');
  // A scale set on the page afterwards wins.
  const set = calibratedScale(100, 1, 'm');
  assert.equal(scaleOfMarkup(at(4), set, []), set);
});

for (const scaled of [true, false]) {
  test(`unchanged measurements are saved exactly as they were (${scaled ? 'with' : 'without'} a page scale)`, async () => {
    const { bytes, found, pageScale } = await imported(scaled);
    const saved = await exportWithAnnotations(bytes.slice().buffer, found.markups, { imported: { 0: found.imported }, scaleFor: () => pageScale });
    assertValidPdf(saved);
    const dicts = async (data: Uint8Array) => {
      const doc = await PDFDocument.load(data);
      const page = doc.getPage(0);
      return { annots: page.node.lookup(PDFName.of('Annots'), PDFArray).asArray().map((r) => doc.context.lookup(r, PDFDict).toString()), vp: page.node.has(PDFName.of('VP')) };
    };
    assert.deepEqual(await dicts(saved), await dicts(bytes));
  });
}

test('an edited measurement keeps its depth, its units and its side lengths when saved', async () => {
  const { bytes, found, scaleOf, pageScale } = await imported(true);
  const edited = found.markups.map((m) => ({ ...m, comment: 'checked' }));
  const saved = await exportWithAnnotations(bytes.slice().buffer, edited, { imported: { 0: found.imported }, scaleFor: () => pageScale });
  assertValidPdf(saved);
  const doc = await PDFDocument.load(saved);
  const dicts = doc.getPage(0).node.lookup(PDFName.of('Annots'), PDFArray).asArray().map((r) => doc.context.lookup(r, PDFDict));
  const contents = (i: number) => (dicts[i]!.lookup(PDFName.of('Contents')) as PDFHexString).decodeText();
  assert.match(contents(0), /^2\.24 cu m/);
  assert.match(contents(1), /^2'-11 1\/2"/);
  const data = (i: number) => JSON.parse((dicts[i]!.lookup(PDFName.of('NBData')) as PDFHexString).decodeText()) as Markup;
  assert.equal(data(0).depth, 9);
  assert.equal(data(1).measureScale?.unit, 'ft');
  assert.equal(data(2).style.showSegmentLabels, true);
  assert.equal(segmentLabels(data(2), scaleOf(data(2))).length, 4);
});
