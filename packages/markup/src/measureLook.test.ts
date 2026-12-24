import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PDFDict, PDFDocument, PDFHexString, PDFName, PDFRawStream, PDFString, StandardFonts, type PDFRef } from 'pdf-lib';
import { decodePdfStream } from './inflateBounded.ts';
import { exportWithAnnotations } from './export.ts';
import { importAnnotations, type ImportableAnnotation } from './import.ts';
import { readPdfExtras } from './pdfExtras.ts';
import { readAppearance } from './measureAppearance.ts';
import { dimensionText, lineGap, measurementLabel, segmentLabels } from './render.ts';
import { lineEnds } from './style.ts';
import { scaleFromMeasure } from './bluebeam.ts';
import { labelShiftsMapped, type Markup } from './model.ts';
import { assertValidPdf } from '../test/qpdf.ts';

const text = (s: string) => PDFHexString.fromText(s);
/** 1:20 on paper: one point is 20 × 0.35277775 mm. */
const MM = 7.055555;

const measure = {
  Type: 'Measure',
  Subtype: 'RL',
  R: PDFString.of('1 mm = 20 mm'),
  X: [{ Type: 'NumberFormat', U: PDFString.of('mm'), C: MM, D: 100 }],
  D: [{ Type: 'NumberFormat', U: PDFString.of('mm'), C: 1, D: 100 }],
  A: [{ Type: 'NumberFormat', U: PDFString.of('sq mm'), C: 1, D: 100 }],
  V: [{ Type: 'NumberFormat', U: PDFString.of('cu mm'), C: 1, D: 100 }],
};

/**
 * A page (400 × 400) of measurements as Revu writes them, each with an appearance that draws its
 * labels where Revu would. Page space is user space with y flipped.
 */
async function file() {
  const doc = await PDFDocument.create();
  const page = doc.addPage([400, 400]);
  const ctx = doc.context;
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const width = (s: string) => font.widthOfTextAtSize(s, 12);
  /** A line of text whose middle is at (x, y): the baseline sits 0.35 em below it. */
  const line = (s: string, x: number, y: number) => `1 0 0 1 ${x - width(s) / 2} ${y - 4.2} Tm (${s}) Tj`;
  const label = (...lines: string[]) => `BT /Helv 12 Tf ${lines.join(' ')} ET`;

  const add = (dict: Record<string, unknown>, ap: string) => {
    const form = ctx.register(ctx.stream(ap, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 400, 400], Resources: { Font: { Helv: font.ref } } }));
    return ctx.register(ctx.obj({ Type: 'Annot', C: [1, 0, 0], Rect: [0, 0, 400, 400], DS: text('font: Helvetica 12pt; color:#FF0000'), AP: { N: form }, ...dict } as never));
  };
  const measured = (dict: Record<string, unknown>, ap: string) => add({ Measure: measure, Cap: true, MeasurementTypes: 130, ...dict }, ap);

  const refs: PDFRef[] = [
    // 0: a length 200 pt long with a Label, its text on the line, arrowheads 8 long and 9 wide.
    measured(
      { Subtype: 'Line', IT: 'LineDimension', L: [100, 100, 300, 100], LE: ['ClosedArrow', 'ClosedArrow'], IC: [1, 0, 0], Label: text('Wall A'), Contents: text('Wall A\r1,411.11 mm') },
      `100 100 m 150 100 l S ${label(line('Wall A', 200, 107), line('1,411.11 mm', 200, 93))} 108 104.5 m 100 100 l 108 95.5 l b 292 95.5 m 300 100 l 292 104.5 l b`,
    ),
    // 1: a radius of 50 pt (352.78 mm), which the file rounds down; its text 6 pt above the line.
    measured({ Subtype: 'Polygon', IT: 'PolygonRadius', Vertices: [150, 200, 100, 200, 150, 200], Contents: text('352.77 mm') }, `100 200 m 150 200 l S ${label(line('352.77 mm', 125, 206))}`),
    // 2: a perimeter: only its total is drawn, along its last segment (reading up the page).
    measured(
      { Subtype: 'PolyLine', IT: 'PolyLineDimension', Vertices: [200, 20, 300, 20, 300, 90], Contents: text('1,199.44 mm') },
      `200 20 m 300 20 l 300 90 l S q 0 1 -1 0 0 0 cm ${label(line('1,199.44 mm', 55, -290))} Q`,
    ),
    // 3: a polylength: the total, then each segment's length 8 pt above or beside it.
    measured(
      { Subtype: 'PolyLine', IT: 'PolyLineDimension', Vertices: [200, 130, 300, 130, 300, 190], Contents: text('1,128.89 mm') },
      `200 130 m 300 130 l 300 190 l S q 0 1 -1 0 0 0 cm ${label(line('1,128.89 mm', 160, -280))} Q ${label(line('705.56 mm', 250, 138))} q 0 1 -1 0 0 0 cm ${label(line('423.33 mm', 160, -308))} Q`,
    ),
    // 4: Sketch to Scale: a measurement with no caption.
    add({ Subtype: 'Polygon', IT: 'PolygonSketchToScale', Measure: measure, MeasurementTypes: 129, Vertices: [20, 20, 80, 20, 80, 80], Contents: text('89,606.00 sq mm') }, '20 20 m 80 20 l 80 80 l s'),
    // 5: a right angle with its arc 20 pt out and its text inside.
    measured(
      { Subtype: 'PolyLine', IT: 'PolyLineAngle', Vertices: [360, 300, 300, 300, 300, 360], MeasurementTypes: 1152, Contents: text('90.00°') },
      `360 300 m 300 300 l 300 360 l S 320 300 m 320 311 311 320 300 320 c S ${label(`1 0 0 1 310 312 Tm (90.00\\260) Tj`)}`,
    ),
    // 6: a volume with no depth, written without decimals.
    measured({ Subtype: 'Polygon', IT: 'PolygonVolume', MeasurementTypes: 132, Vertices: [20, 120, 80, 120, 80, 180], Contents: text('0 cu mm') }, `20 120 m 80 120 l 80 180 l s ${label(line('0 cu mm', 60, 140))}`),
    // 7: an area whose text is upside down.
    measured(
      { Subtype: 'Polygon', IT: 'PolygonDimension', MeasurementTypes: 129, Vertices: [20, 220, 120, 220, 120, 320, 20, 320], Contents: text('497,808.55 sq mm') },
      `20 220 m 120 220 l 120 320 l 20 320 l s q -1 0 0 -1 0 0 cm ${label(line('497,808.55 sq mm', -70, -270))} Q`,
    ),
    // 8: a Dimension (no /Measure), its text on the line.
    add(
      { Subtype: 'Line', IT: 'LineDimension', L: [100, 360, 200, 360], Cap: true, Contents: text('50'), RC: text('<body xmlns:xfa="x" xfa:APIVersion="BluebeamPDFRevu:2018"><p>50</p></body>') },
      `100 360 m 140 360 l S ${label(line('50', 150, 360))}`,
    ),
    // 9: another program's area, with none of Bluebeam's keys.
    add({ Subtype: 'Polygon', IT: 'PolygonDimension', Measure: measure, Vertices: [220, 220, 280, 220, 280, 280], Contents: text('89,606.00 sq mm') }, '220 220 m 280 220 l 280 280 l s'),
    // 10: a polylength with a label line above its total, each line its own text, and no segment values drawn.
    measured(
      { Subtype: 'PolyLine', IT: 'PolyLineDimension', Vertices: [320, 20, 380, 20, 380, 60], Contents: text('Run A\r1,128.89 mm') },
      `320 20 m 380 20 l 380 60 l S ${label(line('Run A', 350, 40))} ${label(line('1,128.89 mm', 350, 28))}`,
    ),
    // 11: a polylength whose Show Segment Values is off, though its appearance draws them.
    measured(
      { Subtype: 'PolyLine', IT: 'PolyLineDimension', Vertices: [320, 80, 380, 80, 380, 120], Segments: false, Contents: text('1,128.89 mm') },
      `320 80 m 380 80 l 380 120 l S ${label(line('1,128.89 mm', 350, 100))} ${label(line('423.33 mm', 350, 88))} ${label(line('282.22 mm', 390, 100))}`,
    ),
    // 12: the same with Show Segment Values on.
    measured(
      { Subtype: 'PolyLine', IT: 'PolyLineDimension', Vertices: [320, 140, 380, 140, 380, 180], Segments: true, Contents: text('1,128.89 mm') },
      `320 140 m 380 140 l 380 180 l S ${label(line('1,128.89 mm', 350, 160))} ${label(line('423.33 mm', 350, 148))} ${label(line('282.22 mm', 390, 160))}`,
    ),
    // 13: Show Caption with no value ticked (/MeasurementTypes 128), Segments off, no /Contents: only the line is drawn.
    measured({ Subtype: 'PolyLine', IT: 'PolyLineDimension', Vertices: [320, 200, 380, 200, 380, 240], MeasurementTypes: 128, Segments: false }, '320 200 m 380 200 l 380 240 l S'),
    // 14: a length with no value ticked, its appearance drawing only the line.
    measured({ Subtype: 'Line', IT: 'LineDimension', L: [320, 260, 380, 260], MeasurementTypes: 128 }, '320 260 m 380 260 l S'),
    // 15: a length with its caption off (/Cap false), though its appearance draws the value.
    measured({ Subtype: 'Line', IT: 'LineDimension', L: [320, 300, 380, 300], Cap: false, Contents: text('423.33 mm') }, `320 300 m 380 300 l S ${label(line('423.33 mm', 350, 306))}`),    // 16: a polylength with no value ticked (/MeasurementTypes 128) but Show Segment Values on: only the segments' lengths, 8 pt off each.
    measured(
      { Subtype: 'PolyLine', IT: 'PolyLineDimension', Vertices: [200, 300, 300, 300, 300, 360], MeasurementTypes: 128, Segments: true },
      `200 300 m 300 300 l 300 360 l S ${label(line('705.56 mm', 250, 308))} ${label(line('423.33 mm', 308, 330))}`,
    ),
    // 17: an area with no value ticked but Show Segment Values on: only its sides' lengths, 8 pt outside each.
    measured(
      { Subtype: 'Polygon', IT: 'PolygonDimension', Vertices: [200, 360, 300, 360, 300, 300, 200, 300], MeasurementTypes: 128, Segments: true },
      `200 360 m 300 360 l 300 300 l 200 300 l s ${label(line('705.56 mm', 250, 368))} ${label(line('423.33 mm', 308, 330))} ${label(line('705.56 mm', 250, 292))} ${label(line('423.33 mm', 192, 330))}`,
    ),
  ];
  page.node.set(PDFName.of('Annots'), ctx.obj(refs));
  return { bytes: await doc.save(), refs, width };
}

async function imported() {
  const { bytes, refs, width } = await file();
  const extras = (await readPdfExtras(bytes))!;
  const base = { rect: { x: 0, y: 0, w: 400, h: 400 }, color: '#ff0000', interior: null, opacity: 1, borderWidth: 1, contents: '', author: 'Pat', intent: '', cloudy: false, da: '', appData: '', flags: 4, vertices: [], ink: [], line: null, link: null };
  const subtypes = ['Line', 'Polygon', 'PolyLine', 'PolyLine', 'Polygon', 'PolyLine', 'Polygon', 'Polygon', 'Line', 'Polygon', 'PolyLine', 'PolyLine', 'PolyLine', 'PolyLine', 'Line', 'Line', 'PolyLine', 'Polygon'];
  const annots: ImportableAnnotation[] = refs.map((ref, index) => ({ ...base, index, objectNumber: ref.objectNumber, subtype: subtypes[index]! }));
  const { markups } = importAnnotations(0, annots, () => null, extras);
  // The scale as the file's /Measure gives it.
  const scale = scaleFromMeasure({ X: [{ U: 'mm', C: MM, D: 100 }], A: [{ U: 'sq mm' }], V: [{ U: 'cu mm' }] })!;
  const at = (index: number) => markups.find((m) => m.pdfAnnot?.index === index)!;
  return { bytes, markups, scale, at, width };
}

const close = (actual: number, expected: number, within = 0.1) => assert.ok(Math.abs(actual - expected) <= within, `${actual} is not ${expected}`);
const near = (actual: readonly number[] | undefined, expected: readonly number[]) => {
  assert.ok(actual, 'no point');
  expected.forEach((v, i) => close(actual[i]!, v));
};

test('an imported Bluebeam measurement label is plain text with nothing behind it', async () => {
  const { at } = await imported();
  for (const i of [0, 1, 2, 3, 5, 6, 7, 8]) {
    assert.equal(at(i).style.bold, false, `annotation ${i}`);
    assert.equal(at(i).style.labelBackground, null, `annotation ${i}`);
  }
  // Another program's measurement keeps our look.
  assert.equal(at(9).style.bold, undefined);
  assert.equal(at(9).style.labelBackground, undefined);
});

test('an imported length has its text in a gap in the line, along it, and arrowheads the size drawn', async () => {
  const { at, scale, width } = await imported();
  const m = at(0);
  const label = measurementLabel(m, scale)!;
  assert.deepEqual(label.lines, ['Wall A', '1,411.11 mm']);
  near(label.at, [200, 300]);
  close(label.angle, 0, 0.001);
  // The gap is as wide as the longer line, with 2 pt either side at 12 pt.
  const gap = lineGap(m, scale, width)!;
  const half = width('1,411.11 mm') / 2 + 2;
  near(gap[0], [200 - half, 300 - 14.4]);
  near(gap[2], [200 + half, 300 + 14.4]);
  // Ours is 9·cos 30° long and 9 wide at this width; the file's is 8 by 9, so the same area is √(8/7.79) as big.
  close(m.style.capScale!, Math.sqrt(8 / (9 * Math.cos(Math.PI / 6))), 0.01);

  // Edited, it measures again and its text still follows the line: 100 pt, now straight up the page.
  const edited: Markup = { ...m, points: [[100, 300], [100, 200]] };
  const after = measurementLabel(edited, scale)!;
  assert.equal(after.text, '705.56 mm');
  close(Math.abs(after.angle), Math.PI / 2, 0.001);
});

test('an imported radius sits beside its bare line and reads as saved until the geometry changes', async () => {
  const { at, scale } = await imported();
  const m = at(1);
  assert.deepEqual(lineEnds(m), ['none', 'none']);
  const label = measurementLabel(m, scale)!;
  near(label.at, [125, 194]);
  assert.equal(label.text, '352.77 mm');
  // 60 pt of radius: 423.33 mm.
  assert.equal(measurementLabel({ ...m, points: [[100, 200], [160, 200], [160, 200]] }, scale)!.text, '423.33 mm');
  assert.equal(measurementLabel(at(6), scale)!.text, '0 cu mm');
});

test('a perimeter shows only its total; a polylength also its segments, where the file draws them', async () => {
  const { at, scale } = await imported();
  const perimeter = at(2);
  assert.deepEqual(segmentLabels(perimeter, scale), []);
  const total = measurementLabel(perimeter, scale)!;
  near(total.at, [290, 345]);
  close(total.angle, -Math.PI / 2, 0.001);

  const segments = segmentLabels(at(3), scale);
  assert.deepEqual(segments.map((s) => s.text), ['705.56 mm', '423.33 mm']);
  near(segments[0]!.at, [250, 262]);
  near(segments[1]!.at, [308, 240]);
  near(measurementLabel(at(3), scale)!.at, [280, 240]);
});

test("a polylength's label line is not a segment value", async () => {
  const { at, scale } = await imported();
  assert.equal(at(10).style.showSegmentLabels, false);
  assert.deepEqual(segmentLabels(at(10), scale), []);
  // The total still shows.
  assert.equal(measurementLabel(at(10), scale)!.text, '705.56 mm');
});

test("a polylength's Show Segment Values switch is honoured, on or off", async () => {
  const { at, scale } = await imported();
  assert.deepEqual(segmentLabels(at(11), scale), []);
  // The total still shows.
  assert.equal(measurementLabel(at(11), scale)!.text, '705.56 mm');
  assert.deepEqual(segmentLabels(at(12), scale).map((s) => s.text), ['423.33 mm', '282.22 mm']);
});

test('a measurement whose Show Caption ticks no value, or whose caption is off, shows no label', async () => {
  const { at, scale } = await imported();
  for (const i of [13, 14, 15]) {
    assert.equal(at(i).style.showLabel, false, `annotation ${i}`);
    assert.equal(measurementLabel(at(i), scale), null, `annotation ${i}`);
    assert.deepEqual(segmentLabels(at(i), scale), [], `annotation ${i}`);
  }
  // Revu's own defaults still show theirs.
  for (const i of [0, 1, 2, 3, 5, 6, 7]) assert.notEqual(at(i).style.showLabel, false, `annotation ${i}`);
});

test('a Sketch to Scale shape shows no label', async () => {
  const { at, scale } = await imported();
  assert.equal(measurementLabel(at(4), scale), null);
});

test('an imported angle has its arc and its label inside the angle, as drawn', async () => {
  const { at, scale, width } = await imported();
  const m = at(5);
  // The arc is drawn at 3 × the marker size: 20 pt.
  close(m.style.arcRadius! * 3, 20);
  near(measurementLabel(m, scale)!.at, [310 + width('90.00°') / 2, 400 - 316.2]);
});

test('an imported label turns with its markup, and a mirror leaves it reading the same way', async () => {
  const { at } = await imported();
  const { style } = at(0);
  // A quarter turn clockwise: level now runs down the page.
  assert.equal(labelShiftsMapped(style, ([x, y]) => [-y, x])!.labelAlong, 90);
  assert.equal(labelShiftsMapped(style, ([x, y]) => [-x, y])!.labelAlong, undefined);
});

test('a label turned in the file stays turned', async () => {
  const { at, scale } = await imported();
  const label = measurementLabel(at(7), scale)!;
  near(label.at, [70, 130]);
  close(Math.abs(label.angle), Math.PI, 0.001);
});

test('an imported Dimension has its text in the line', async () => {
  const { at } = await imported();
  const dim = dimensionText(at(8))!;
  assert.equal(dim.inline, true);
  near(dim.at, [150, 40]);
});

test('saving keeps untouched measurements exactly, and redraws an edited one the same way', async () => {
  const { bytes, markups } = await imported();
  const edited = markups.map((m) => (m.pdfAnnot?.index === 0 ? { ...m, points: [[100, 300], [280, 300]] as [number, number][] } : m));
  const out = await exportWithAnnotations(bytes.slice().buffer as ArrayBuffer, edited, { imported: { 0: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17] } });
  assertValidPdf(out, 'edited Bluebeam measurement');
  const dicts = async (b: Uint8Array) => {
    const doc = await PDFDocument.load(b);
    return { doc, dicts: doc.getPage(0).node.Annots()!.asArray().map((r) => doc.context.lookup(r, PDFDict)) };
  };
  const before = await dicts(bytes);
  const after = await dicts(out);
  assert.deepEqual(after.dicts.slice(1).map(String), before.dicts.slice(1).map(String));
  const ap = after.dicts[0]!.lookup(PDFName.of('AP'), PDFDict).lookup(PDFName.of('N')) as PDFRawStream;
  assert.match(new TextDecoder('latin1').decode(decodePdfStream(ap)), /W\* n/, 'the line is clipped around the text');
  const fonts = ap.dict.lookup(PDFName.of('Resources'), PDFDict).lookup(PDFName.of('Font'), PDFDict);
  assert.equal(String(fonts.lookup(PDFName.of('F0'), PDFDict).get(PDFName.of('BaseFont'))), '/Helvetica');
});

test('an appearance that draws through another form says nothing about what it shows', () => {
  assert.equal(readAppearance('q /Fm0 Do Q', [1, 0, 0, 1, 0, 0], () => 0), null);
  // Strings keep their escapes, and a matrix places them.
  const drawn = readAppearance('q 1 0 0 1 5 0 cm BT /Helv 10 Tf 1 0 0 1 10 20 Tm (a\\(b\\)\\260) Tj ET Q', [1, 0, 0, 1, 0, 0], () => 8)!;
  assert.deepEqual(drawn.texts, [{ text: 'a(b)°', at: [19, 23.5], dir: [1, 0] }]);
});

test("a Revu polylength showing only its segment values has its total turned off, its segments where drawn", async () => {
  const { at, scale } = await imported();
  const m = at(16);
  assert.equal(m.style.showTotalLabel, false);
  assert.notEqual(m.style.showLabel, false, 'the segments still show');
  // Page space flips y (400 - y): the first segment runs (200, 100) to (300, 100), middle (250, 100), its
  // text at (250, 92); the second (300, 100) to (300, 40), middle (300, 70), its text at (308, 70).
  assert.deepEqual(m.style.segmentLabelShifts, [[0, -8], [8, 0]]);
  assert.deepEqual(segmentLabels(m, scale).map((s) => s.text), ['705.56 mm', '423.33 mm']);
});

test('a Revu area showing only its side values has its total turned off and its sides on', async () => {
  const { at, scale } = await imported();
  const m = at(17);
  assert.equal(m.style.showTotalLabel, false);
  assert.equal(m.style.showSegmentLabels, true);
  // Page space flips y (400 - y): corners (200, 40), (300, 40), (300, 100), (200, 100). The top side's
  // middle is (250, 40) and its text (250, 32); the right side's (300, 70) and (308, 70); the bottom's
  // (250, 100) and (250, 108); the left's (200, 70) and (192, 70).
  assert.deepEqual(m.style.segmentLabelShifts, [[0, -8], [8, 0], [0, 8], [-8, 0]]);
  assert.equal(segmentLabels(m, scale).length, 4);
});
