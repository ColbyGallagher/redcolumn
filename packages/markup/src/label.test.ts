import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PDFBool, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFRawStream, PDFString } from 'pdf-lib';
import { decodePdfStream } from './inflateBounded.ts';
import { assertValidPdf } from '../test/qpdf.ts';
import { exportWithAnnotations } from './export.ts';
import { importAnnotations, type ImportableAnnotation } from './import.ts';
import { DEFAULT_STYLES, type Markup, type Point } from './model.ts';
import { readPdfExtras } from './pdfExtras.ts';
import { drawnLabels, labelHit, labelMoveKnob, measurementLabel, segmentLabelHit, segmentLabels, totalShown } from './render.ts';
import { flip, scaledAbout } from './arrange.ts';
import { reversedMarkup, rotationAbout, transformMarkup } from './cad.ts';

const base = (m: Partial<Markup> & Pick<Markup, 'id' | 'type' | 'points'>): Markup => ({ pageIndex: 0, style: { ...DEFAULT_STYLES[m.type] }, status: 'none', author: 'T', createdAt: 1, modifiedAt: 1, ...m });

async function blank() {
  const doc = await PDFDocument.create();
  doc.addPage([400, 400]);
  return (await doc.save()).buffer as ArrayBuffer;
}

const text = (d: PDFDict, key: string) => d.lookupMaybe(PDFName.of(key), PDFString, PDFHexString)?.decodeText();

test('a label is written as /Label, above the value in a count’s contents, and read back from another tool’s file', async () => {
  const count = base({ id: 'c1', type: 'count', points: [[20, 20]], text: 'Sockets' });
  const plain = base({ id: 'c2', type: 'count', points: [[60, 60]] });
  const bytes = await exportWithAnnotations(await blank(), [count, plain]);
  const out = await PDFDocument.load(bytes);
  const annots = out.getPage(0).node.Annots()!.asArray().map((r) => out.context.lookup(r, PDFDict));
  const withLabel = annots.find((a) => text(a, 'NM') === 'c1')!;
  assert.equal(text(withLabel, 'Label'), 'Sockets');
  assert.match(text(withLabel, 'Contents') ?? '', /^Sockets\r/);
  assert.equal(text(annots.find((a) => text(a, 'NM') === 'c2')!, 'Label') ?? '', '');

  // Without our own data, as Bluebeam's file would be: the label still comes back.
  const found: ImportableAnnotation[] = annots.map((a, index) => ({
    index, subtype: '', rect: { x: 0, y: 0, w: 10, h: 10 }, color: null, interior: null, opacity: 1, borderWidth: 1, contents: '', author: '', intent: '', cloudy: false, da: '', appData: '', flags: 4, vertices: [], ink: [], line: null, link: null,
    ...(text(a, 'NM') === 'c1' ? { subtype: 'Polygon', intent: 'PolygonCount', vertices: [[20, 20], [30, 20], [30, 30]] } : {}),
  }));
  const { markups } = importAnnotations(0, found, undefined, await readPdfExtras(bytes));
  assert.ok(markups.some((m) => m.text === 'Sockets'));
});

test('a measurement’s label is a line above its value, but a count shows none', () => {
  const length = base({ id: 'l1', type: 'length', points: [[0, 0], [100, 0]], text: 'Tile 1' });
  const lines = measurementLabel(length)!.lines;
  assert.equal(lines.length, 2);
  assert.equal(lines[0], 'Tile 1');
  assert.equal(measurementLabel(base({ id: 'l2', type: 'length', points: [[0, 0], [100, 0]] }))!.lines.length, 1);
  assert.equal(measurementLabel(base({ id: 'c1', type: 'count', points: [[5, 5]], text: 'Sockets' }))!.lines.length, 1);
});

test('a polylength labels each segment as well as the whole', () => {
  const m = base({ id: 'p1', type: 'polylength', points: [[0, 0], [100, 0], [100, 50]] });
  const segments = segmentLabels(m);
  assert.equal(segments.length, 2);
  assert.deepEqual(segments.map((s) => s.at), [[50, 0], [100, 25]]);
  assert.equal(segmentLabels(base({ id: 'p2', type: 'polylength', points: [[0, 0], [100, 0]] })).length, 0, 'one segment is the whole');
  assert.equal(segmentLabels(base({ id: 'l3', type: 'length', points: [[0, 0], [100, 0]] })).length, 0);
});

test('a polylength with segment lengths turned off shows only its total', () => {
  const m = base({ id: 'p5', type: 'polylength', points: [[0, 0], [100, 0], [100, 50]] });
  const totalOnly = { ...m, style: { ...m.style, showSegmentLabels: false } };
  assert.equal(segmentLabels(totalOnly).length, 0);
  assert.ok(measurementLabel(totalOnly), 'the total still shows');
});

test('the label and every segment label are drawn into the exported PDF', async () => {
  const m = base({ id: 'p3', type: 'polylength', points: [[20, 20], [120, 20], [120, 90]], text: 'Cable' });
  const bytes = await exportWithAnnotations(await blank(), [m]);
  assert.ok(bytes.byteLength > 0);
});

test('a curved polylength segment is labelled with its arc length, on the middle of the arc', () => {
  // Chord 80 points, half circle (bulge 1): the arc is 40 * pi long, its middle 40 points off the chord.
  const m = base({ id: 'p4', type: 'polylength', points: [[0, 0], [100, 0], [180, 0]], bulges: [0, 1] });
  const [straight, curved] = segmentLabels(m, { metersPerPoint: 1, unit: 'm', label: '1:1' } as never);
  assert.equal(straight!.text, '100 m');
  assert.match(curved!.text, /^125.66/);
  assert.equal(curved!.at[0], 140);
  assert.equal(Math.abs(curved!.at[1]), 40);
});

test('a dragged measurement label sits where it was moved to, with its knob under it', () => {
  const area = base({ id: 'a1', type: 'area', points: [[0, 0], [100, 0], [100, 100], [0, 100]] });
  const home = measurementLabel(area)!.at;
  const moved = { ...area, style: { ...area.style, labelShift: [30, -20] as [number, number] } };
  assert.deepEqual(measurementLabel(moved)!.at, [home[0] + 30, home[1] - 20]);
  const knob = labelMoveKnob(moved)!;
  assert.equal(knob[0], home[0] + 30);
  assert.ok(knob[1] > home[1] - 20, 'the knob sits under the text');
  // Lengths and dimensions have their own text knobs; locked markups and hidden labels have none.
  const length = base({ id: 'l4', type: 'length', points: [[0, 0], [100, 0]] });
  assert.equal(labelMoveKnob(length), null);
  assert.equal(labelMoveKnob({ ...area, locked: true }), null);
  assert.equal(labelMoveKnob({ ...area, style: { ...area.style, showLabel: false } }), null);
  assert.deepEqual(measurementLabel({ ...length, style: { ...length.style, labelShift: [10, 10] } })!.at, measurementLabel(length)!.at);
});

test('a polylength’s segment lengths are dragged one by one, and stay put when the path changes shape', () => {
  const poly = base({ id: 'p6', type: 'polylength', points: [[0, 0], [100, 0], [100, 50]] });
  const dragged = { ...poly, style: { ...poly.style, segmentLabelShifts: [null, [20, 0]] as ([number, number] | null)[] } };
  assert.deepEqual(segmentLabels(dragged).map((s) => s.at), [[50, 0], [120, 25]]);
  // The total's own shift does not move the segment lengths.
  assert.deepEqual(segmentLabels({ ...poly, style: { ...poly.style, labelShift: [10, 10] } }).map((s) => s.at), segmentLabels(poly).map((s) => s.at));
  // Offsets that no longer match the segments are ignored.
  assert.deepEqual(segmentLabels({ ...dragged, points: [...poly.points, [0, 50]] }).map((s) => s.at), [[50, 0], [100, 25], [50, 50]]);
  // Reversed, each offset stays with its segment.
  assert.deepEqual(reversedMarkup(dragged).style?.segmentLabelShifts, [[20, 0], null]);
});

test('dragged labels turn, mirror and scale with their measurement', () => {
  const area = base({ id: 'a2', type: 'area', points: [[0, 0], [100, 0], [100, 100], [0, 100]], style: { ...DEFAULT_STYLES.area, labelShift: [30, 0] } });
  // A quarter turn clockwise (y down) sends +x to +y.
  assert.deepEqual(transformMarkup(area, rotationAbout([50, 50], 90)).style?.labelShift, [0, 30]);
  assert.deepEqual(scaledAbout(area, [0, 0], 2).style?.labelShift, [60, 0]);
  assert.deepEqual((flip([area], 'horizontal').get('a2') as Partial<Markup>).style?.labelShift, [-30, 0]);
  assert.deepEqual((flip([area], 'vertical').get('a2') as Partial<Markup>).style?.labelShift, [30, 0]);
  const poly = base({ id: 'p7', type: 'polylength', points: [[0, 0], [100, 0], [100, 50]], style: { ...DEFAULT_STYLES.polylength, segmentLabelShifts: [[0, 10], null] } });
  assert.deepEqual(transformMarkup(poly, rotationAbout([0, 0], 90)).style?.segmentLabelShifts, [[-10, 0], null]);
  assert.deepEqual(scaledAbout(poly, [0, 0], 0.5).style?.segmentLabelShifts, [[0, 5], null]);
});

test('a click on a moved label is a click on its measurement', () => {
  // On 1 m per point with text 5 points a character at 10 pt, a '100 m' or '200 m' box is
  // 5 × 5 + 0.6 × 10 = 31 wide and 1.2 × 10 + 0.2 × 10 = 14 high.
  const metres = { metersPerPoint: 1, unit: 'm', label: '1:1' } as never;
  const widthOf = (s: string) => s.length * 5;
  const m = base({ id: 'p12', type: 'polylength', points: [[0, 0], [100, 0], [100, 100]] });
  const style = { ...m.style, fontSize: 10, labelShift: [60, 50] as [number, number], segmentLabelShifts: [[0, -40], [40, 0]] as [number, number][] };
  const moved = { ...m, style };
  const hit = (p: Point, mk: Markup = moved) => labelHit(mk, p, metres, 0, widthOf);
  // The first segment's length, moved to (50, -40): its box runs x 34.5 to 65.5, y -47 to -33.
  assert.ok(hit([50, -40]));
  assert.ok(hit([60, -35]));
  assert.equal(hit([70, -40]), false, '20 right of the middle: past 15.5');
  // The second segment runs down the page, so its length is turned a quarter: moved to (140, 50), its
  // 31 runs along y (34.5 to 65.5) and its 14 along x (133 to 147).
  assert.ok(hit([140, 62]), '12 along: inside 15.5');
  assert.equal(hit([132, 50]), false, '8 across: past 7');
  // The total, moved from halfway along the path (100, 0) to (160, 50).
  assert.ok(hit([160, 50]));
  // Nothing is hit with the labels hidden.
  assert.equal(hit([50, -40], { ...moved, style: { ...style, showLabel: false } }), false);
  // A total turned off is not drawn, so it is not there to click.
  assert.equal(hit([160, 50], { ...moved, style: { ...style, showTotalLabel: false } }), false);
  // An area's total, moved from the middle of a 100 × 50 rectangle (50, 25) to 100 left of it, (-100, 25).
  const area = base({ id: 'a3', type: 'area', points: [[0, 0], [100, 0], [100, 50], [0, 50]], style: { ...DEFAULT_STYLES.area, fontSize: 10, labelShift: [-150, 0] } });
  assert.ok(labelHit(area, [-100, 25], metres, 0, widthOf));
  assert.equal(labelHit(area, [-100, 50], metres, 0, widthOf), false, '25 below its middle');
});

test('a polylength with its total turned off draws only its segment lengths, but keeps its value', () => {
  // 100 + 50 = 150 points; on a 1 m per point scale the total reads 150 m.
  const m = base({ id: 'p6', type: 'polylength', points: [[0, 0], [100, 0], [100, 50]] });
  const metres = { metersPerPoint: 1, unit: 'm', label: '1:1' } as never;
  assert.deepEqual(drawnLabels(m, metres).map((l) => l.text), ['150 m', '100 m', '50 m']);
  const noTotal = { ...m, style: { ...m.style, showTotalLabel: false } };
  assert.equal(totalShown(noTotal), false);
  assert.deepEqual(drawnLabels(noTotal, metres).map((l) => l.text), ['100 m', '50 m']);
  assert.equal(measurementLabel(noTotal, metres)!.text, '150 m', 'the value is still the measurement');
  assert.equal(labelMoveKnob(noTotal), null, 'no knob for a label that is not drawn');
  // Both off: nothing is drawn.
  assert.deepEqual(drawnLabels({ ...noTotal, style: { ...noTotal.style, showSegmentLabels: false } }, metres), []);
  // Only a polylength has the switch.
  assert.equal(totalShown(base({ id: 'l4', type: 'length', points: [[0, 0], [100, 0]], style: { ...DEFAULT_STYLES.length, showTotalLabel: false } })), true);
});

test('a polylength saved with its total off: Revu flags, no total in its appearance, and read back', async () => {
  const shown = base({ id: 'p7', type: 'polylength', points: [[20, 20], [120, 20], [120, 90]] });
  const hidden = base({ id: 'p8', type: 'polylength', points: [[20, 200], [120, 200], [120, 270]], style: { ...DEFAULT_STYLES.polylength, showTotalLabel: false } });
  const bytes = await exportWithAnnotations(await blank(), [shown, hidden]);
  await assertValidPdf(bytes, 'polylength total off');
  const out = await PDFDocument.load(bytes);
  const annots = out.getPage(0).node.Annots()!.asArray().map((r) => out.context.lookup(r, PDFDict));
  const dictOf = (id: string) => annots.find((a) => text(a, 'NM') === id)!;
  const num = (d: PDFDict, k: string) => d.lookupMaybe(PDFName.of(k), PDFNumber)?.asNumber();
  const flag = (d: PDFDict, k: string) => d.lookupMaybe(PDFName.of(k), PDFBool)?.asBoolean();
  // Shown: Revu's length value (130) and no Segments key, as before.
  assert.equal(num(dictOf('p7'), 'MeasurementTypes'), 130);
  assert.equal(flag(dictOf('p7'), 'Segments'), undefined);
  // Hidden: no value ticked (128), Show Segment Values on.
  assert.equal(num(dictOf('p8'), 'MeasurementTypes'), 128);
  assert.equal(flag(dictOf('p8'), 'Segments'), true);
  // The value stays in /Contents for the markups lists.
  assert.ok(text(dictOf('p8'), 'Contents'));
  // The appearance draws the total and two segment lengths (3 texts), or only the two segments.
  const texts = (d: PDFDict) => (new TextDecoder('latin1').decode(decodePdfStream(d.lookup(PDFName.of('AP'), PDFDict).lookup(PDFName.of('N')) as PDFRawStream)).match(/ Tj/g) ?? []).length;
  assert.equal(texts(dictOf('p7')), 3);
  assert.equal(texts(dictOf('p8')), 2);

  // Reopened here, it keeps the setting.
  const found: ImportableAnnotation[] = annots.map((a, index) => ({
    index, subtype: 'PolyLine', intent: 'PolyLineDimension', rect: { x: 0, y: 0, w: 400, h: 400 }, color: null, interior: null, opacity: 1, borderWidth: 1, contents: '', author: '', cloudy: false, da: '', flags: 4, vertices: [], ink: [], line: null, link: null,
    appData: a.lookupMaybe(PDFName.of('NBData'), PDFString, PDFHexString)?.decodeText() ?? '',
  }));
  const { markups } = importAnnotations(0, found, undefined, await readPdfExtras(bytes));
  assert.equal(markups.find((m) => m.id === 'p8')?.style.showTotalLabel, false);
  assert.equal(markups.find((m) => m.id === 'p7')?.style.showTotalLabel, undefined);
});

test('a total hidden or shown in Revu after we saved is what reopens here', async () => {
  type Style = Partial<Markup['style']>;
  // What we saved, what Revu's Show Caption then wrote, and the
  // [showLabel, showTotalLabel, showSegmentLabels] that shows the same labels here.
  const cases: { type: 'polylength' | 'area'; style: Style; revu: Record<string, number | boolean>; want: (boolean | undefined)[] | null }[] = [
    // The total hidden: with Show Segment Values on the segments stay; without it nothing shows.
    { type: 'polylength', style: {}, revu: { MeasurementTypes: 128, Segments: true }, want: [undefined, false, true] },
    { type: 'polylength', style: {}, revu: { MeasurementTypes: 128 }, want: [undefined, false, false] },
    { type: 'area', style: {}, revu: { MeasurementTypes: 128, Segments: true }, want: [undefined, false, true] },
    { type: 'area', style: {}, revu: { MeasurementTypes: 128 }, want: [undefined, false, false] },
    // Shown again: the length (130) or area (129) ticked, Segments left as it was.
    { type: 'polylength', style: { showTotalLabel: false }, revu: { MeasurementTypes: 130 }, want: [undefined, undefined, undefined] },
    { type: 'area', style: { showTotalLabel: false, showSegmentLabels: true }, revu: { MeasurementTypes: 129 }, want: [undefined, undefined, true] },
    // The whole caption turned off and on.
    { type: 'area', style: {}, revu: { Cap: false }, want: [false, undefined, undefined] },
    { type: 'polylength', style: { showLabel: false }, revu: { Cap: true }, want: [undefined, undefined, undefined] },
    // Left alone in Revu: our own settings stay exactly as saved (null).
    ...(['polylength', 'area'] as const).flatMap((type) =>
      [{}, { showTotalLabel: false }, { showSegmentLabels: false }, { showSegmentLabels: true }, { showTotalLabel: false, showSegmentLabels: false }, { showTotalLabel: false, showSegmentLabels: true }, { showLabel: false }, { showLabel: false, showTotalLabel: false }].map((style) => ({ type, style, revu: {}, want: null })),
    ),
  ];
  const saved = cases.map(({ type, style }, i) => {
    const y = 10 + i * 15;
    return base({ id: `r${i}`, type, points: [[20, y], [120, y], [120, y + 10]], style: { ...DEFAULT_STYLES[type], ...style } });
  });
  const doc = await PDFDocument.load(await exportWithAnnotations(await blank(), saved));
  const dicts = doc.getPage(0).node.Annots()!.asArray().map((r) => doc.context.lookup(r, PDFDict));
  cases.forEach(({ revu }, i) => {
    const d = dicts.find((x) => text(x, 'NM') === `r${i}`)!;
    for (const [key, value] of Object.entries(revu)) d.set(PDFName.of(key), typeof value === 'number' ? PDFNumber.of(value) : value ? PDFBool.True : PDFBool.False);
  });
  const bytes = (await doc.save()).slice().buffer as ArrayBuffer;
  const found: ImportableAnnotation[] = dicts.map((d, index) => ({
    index, subtype: '', intent: '', rect: { x: 0, y: 0, w: 400, h: 400 }, color: null, interior: null, opacity: 1, borderWidth: 1, contents: '', author: '', cloudy: false, da: '', flags: 4, vertices: [], ink: [], line: null, link: null,
    appData: text(d, 'NBData') ?? '',
  }));
  const { markups } = importAnnotations(0, found, undefined, await readPdfExtras(bytes));
  const back = (i: number) => markups.find((m) => m.id === `r${i}`)!;
  cases.forEach(({ type, style, revu, want }, i) => {
    const name = `${type} ${JSON.stringify(style)} then ${JSON.stringify(revu)}`;
    const s = back(i).style;
    if (want) assert.deepEqual([s.showLabel, s.showTotalLabel, s.showSegmentLabels], want, name);
    else assert.deepEqual(s, saved[i]!.style, name);
    // Only a changed one is written again on the next save.
    assert.equal(back(i).pdfAnnot?.digest === '', !!want, name);
  });

  // Saved again, Revu's choice is what is written.
  const resaved = await exportWithAnnotations(await blank(), markups);
  await assertValidPdf(resaved, 'total changed in Revu');
  const again = await PDFDocument.load(resaved);
  const out = again.getPage(0).node.Annots()!.asArray().map((r) => again.context.lookup(r, PDFDict));
  const types = [0, 1, 2, 3, 4, 5].map((i) => out.find((d) => text(d, 'NM') === `r${i}`)!.lookupMaybe(PDFName.of('MeasurementTypes'), PDFNumber)?.asNumber());
  assert.deepEqual(types, [128, 128, 128, 128, 130, 129]);
});

test('an area with its total turned off draws only its side lengths, and is saved for Revu that way', async () => {
  // A 100 × 50 rectangle on 1 m per point: sides 100, 50, 100, 50 m; 5,000 m² inside.
  const metres = { metersPerPoint: 1, unit: 'm', label: '1:1' } as never;
  const m = base({ id: 'a1', type: 'area', points: [[20, 20], [120, 20], [120, 70], [20, 70]], style: { ...DEFAULT_STYLES.area, showSegmentLabels: true } });
  assert.equal(drawnLabels(m, metres).length, 5, 'the total and four sides');
  const noTotal = { ...m, style: { ...m.style, showTotalLabel: false } };
  assert.equal(totalShown(noTotal), false);
  assert.deepEqual(drawnLabels(noTotal, metres).map((l) => l.text), ['100 m', '50 m', '100 m', '50 m']);
  assert.ok(measurementLabel(noTotal, metres), 'the value is still the measurement');

  const bytes = await exportWithAnnotations(await blank(), [noTotal, { ...m, id: 'a2', points: [[20, 200], [120, 200], [120, 250], [20, 250]] }]);
  await assertValidPdf(bytes, 'area total off');
  const out = await PDFDocument.load(bytes);
  const annots = out.getPage(0).node.Annots()!.asArray().map((r) => out.context.lookup(r, PDFDict));
  const dictOf = (id: string) => annots.find((a) => text(a, 'NM') === id)!;
  // Revu's area value is 129; with the total off, no value (128) and Show Segment Values on.
  assert.equal(dictOf('a2').lookupMaybe(PDFName.of('MeasurementTypes'), PDFNumber)?.asNumber(), 129);
  assert.equal(dictOf('a1').lookupMaybe(PDFName.of('MeasurementTypes'), PDFNumber)?.asNumber(), 128);
  assert.equal(dictOf('a1').lookupMaybe(PDFName.of('Segments'), PDFBool)?.asBoolean(), true);
});

test('perimeter edge lengths are off by default, show all closed edges when enabled, and support total off + segmentLabelHit', () => {
  const metres = { metersPerPoint: 1, unit: 'm', label: '1:1' } as never;
  const perim = base({ id: 'p-edge', type: 'perimeter', points: [[0, 0], [200, 0], [200, 100], [0, 100]] });
  assert.deepEqual(segmentLabels(perim, metres), []);
  assert.equal(totalShown(perim), true);

  const withEdges = { ...perim, style: { ...perim.style, showSegmentLabels: true } };
  assert.deepEqual(segmentLabels(withEdges, metres).map((l) => l.text), ['200 m', '100 m', '200 m', '100 m']);
  assert.equal(drawnLabels(withEdges, metres).length, 5, 'total + 4 closed edges');

  const noTotal = { ...withEdges, style: { ...withEdges.style, showTotalLabel: false } };
  assert.equal(totalShown(noTotal), false);
  assert.deepEqual(drawnLabels(noTotal, metres).map((l) => l.text), ['200 m', '100 m', '200 m', '100 m']);

  const widthOf = (s: string) => s.length * 6;
  assert.equal(segmentLabelHit(withEdges, [100, 0], metres, 2, widthOf), 0);
  assert.equal(segmentLabelHit(withEdges, [200, 50], metres, 2, widthOf), 1);
  assert.equal(segmentLabelHit(withEdges, [100, 100], metres, 2, widthOf), 2);
  assert.equal(segmentLabelHit(withEdges, [0, 50], metres, 2, widthOf), 3);
  assert.equal(segmentLabelHit(withEdges, [100, 50], metres, 2, widthOf), -1, 'centroid is not a segment label');
});
