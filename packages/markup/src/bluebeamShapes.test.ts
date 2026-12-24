import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PDFDict, PDFDocument, PDFName, type PDFObject } from 'pdf-lib';
import { exportWithAnnotations } from './export.ts';
import { importAnnotations, type ImportableAnnotation } from './import.ts';
import { markupShape, translated, type PathCmd } from './geometry.ts';
import { readPdfExtras } from './pdfExtras.ts';
import type { Point } from './model.ts';
import { assertValidPdf } from '../test/qpdf.ts';

const base = { rect: { x: 0, y: 0, w: 0, h: 0 }, color: '#ff0000', interior: null, opacity: 1, borderWidth: 1, contents: '', author: 'Pat', intent: '', cloudy: false, da: '', appData: '', flags: 4, vertices: [], ink: [], line: null, link: null };

/** One annotation on a 400 × 400 page (page y = 400 - user y), imported as Bluebeam's. */
async function importOne(entries: Record<string, unknown>) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([400, 400]);
  const ref = doc.context.register(doc.context.obj({ Type: 'Annot', C: [1, 0, 0], ...entries } as Parameters<typeof doc.context.obj>[0]) as PDFObject);
  page.node.set(PDFName.of('Annots'), doc.context.obj([ref]));
  const bytes = await doc.save();
  const extras = await readPdfExtras(bytes);
  assert.ok(extras);
  const annotation: ImportableAnnotation = { ...base, index: 0, objectNumber: ref.objectNumber, subtype: String(entries.Subtype), intent: String(entries.IT ?? ''), cloudy: 'BE' in entries };
  const [markup] = importAnnotations(0, [annotation], () => null, extras).markups;
  assert.ok(markup);
  return { bytes, markup };
}

async function savedAnnot(bytes: Uint8Array) {
  const doc = await PDFDocument.load(bytes);
  return doc.getPage(0).node.Annots()!.lookup(0, PDFDict);
}

const save = (bytes: Uint8Array, markup: Parameters<typeof exportWithAnnotations>[1][number]) => exportWithAnnotations(bytes.slice().buffer as ArrayBuffer, [markup], { imported: { 0: [0] } });

async function assertKeptAsItWas(bytes: Uint8Array, markup: Parameters<typeof save>[1]) {
  assert.equal((await savedAnnot(await save(bytes, markup))).toString(), (await savedAnnot(bytes)).toString());
}

const rounded = (points: readonly Point[]) => points.map(([x, y]) => [Math.round(x * 1000) / 1000, Math.round(y * 1000) / 1000]);
const ends = (path: PathCmd[]): Point[] => path.flatMap((c): Point[] => (c[0] === 'C' ? [[c[5], c[6]]] : c[0] === 'Z' ? [] : [[c[1], c[2]]]));

// Bluebeam keeps a turned polygon's vertices as they were before the turn. A triangle whose box is
// centred on (150, 120) in user space, (150, 280) on the page, then turned 90° clockwise about it.
const TRIANGLE = [100, 100, 200, 100, 100, 140];
const TURNED = [
  [130, 230],
  [130, 330],
  [170, 230],
];

for (const [name, extra, type] of [
  ['polygon', {}, 'polygon'],
  ['cloud', { IT: 'PolygonCloud', BE: { S: 'C', I: 2 } }, 'polygonCloud'],
] as const) {
  test(`a turned Bluebeam ${name} is imported turned, and keeps its turn when edited`, async () => {
    const { bytes, markup } = await importOne({ Subtype: 'Polygon', Vertices: TRIANGLE, Rect: [125, 65, 175, 175], Rotation: 90, ...extra });
    assert.equal(markup.type, type);
    assert.deepEqual(rounded(markup.points), TURNED);
    await assertKeptAsItWas(bytes, markup);

    const saved = await save(bytes, { ...markup, points: translated(markup, 10, 0) });
    assertValidPdf(saved, `moved turned ${name}`);
    const d = await savedAnnot(saved);
    // The turn is in the vertices now: a /Rotation left behind would turn them again.
    assert.equal(d.get(PDFName.of('Rotation')), undefined);
    // Moved 10 right, back in user space.
    assert.deepEqual(
      String(d.lookup(PDFName.of('Vertices'))).match(/[\d.]+/g)!.map((n) => Math.round(Number(n))),
      [140, 170, 140, 70, 180, 170],
    );
  });
}

const SQUARE = [100, 300, 100, 200, 200, 200, 200, 300];

for (const name of ['QWERTYUIOPASDFGH', 'cloud-1']) {
  test(`an inverted cloud's scallops face inward (${name})`, async () => {
    const { bytes, markup } = await importOne({ Subtype: 'Polygon', IT: 'PolygonCloud', BE: { S: 'C', I: 2, Invert: true }, NM: name, Vertices: SQUARE, Rect: [99, 199, 201, 301] });
    assert.equal(markup.style.cloudInside, true);
    // The box runs from 100 to 200 both ways on the page; an outward cloud reaches past it.
    const points = ends(markupShape(markup)[0]!.path);
    const mid = points.filter(([x]) => x > 130 && x < 170);
    assert.ok(mid.length && mid.every(([, y]) => y > 99.9 && y < 200.1), 'top and bottom edges bulge in');
    await assertKeptAsItWas(bytes, markup);

    const saved = await save(bytes, { ...markup, points: translated(markup, 10, 0) });
    assertValidPdf(saved, 'moved inverted cloud');
    const be = (await savedAnnot(saved)).lookup(PDFName.of('BE'), PDFDict);
    assert.equal(String(be.get(PDFName.of('Invert'))), 'true');
  });
}

test('a PolygonCloud with no border effect has straight edges', async () => {
  const outline = [100, 300, 100, 200, 200, 200, 150, 250, 200, 300];
  const { bytes, markup } = await importOne({ Subtype: 'Polygon', IT: 'PolygonCloud', Vertices: outline, Rect: [99, 199, 201, 301] });
  assert.equal(markup.style.noCloud, true);
  assert.deepEqual(ends(markupShape(markup)[0]!.path), [
    [100, 100],
    [100, 200],
    [200, 200],
    [150, 150],
    [200, 100],
  ]);
  await assertKeptAsItWas(bytes, markup);
});

/** The points of a left-to-right line's end decoration, relative to its end at (200, 200) on the page. */
async function lineEnd(ending: string) {
  const { bytes, markup } = await importOne({ Subtype: 'Line', IT: 'LineArrow', L: [100, 200, 200, 200], LE: ['None', ending], IC: [1, 0, 0], Rect: [90, 190, 220, 210] });
  const [shaft, cap] = markupShape(markup);
  return { bytes, markup, shaft: ends(shaft!.path), cap: ends(cap!.path).map(([x, y]): Point => [x - 200, y - 200]) };
}

for (const ending of ['ROpenArrow', 'RClosedArrow']) {
  test(`${ending} points back along its line`, async () => {
    const { bytes, markup, shaft, cap } = await lineEnd(ending);
    // The point is on the line's end and the wings lie beyond it, one each side.
    assert.ok(cap.some(([x, y]) => x === 0 && y === 0));
    const wings = cap.filter(([x, y]) => x !== 0 || y !== 0);
    assert.equal(wings.length, 2);
    assert.ok(wings.every(([x]) => x > 0));
    assert.ok(wings[0]![1] * wings[1]![1] < 0);
    // The line reaches the point.
    assert.deepEqual(shaft.at(-1), [200, 200]);
    await assertKeptAsItWas(bytes, markup);

    const saved = await save(bytes, { ...markup, points: translated(markup, 10, 0) });
    assertValidPdf(saved, `moved ${ending}`);
    assert.equal(String((await savedAnnot(saved)).lookup(PDFName.of('LE'))), `[ /None /${ending} ]`);
  });
}

test('Slash leans forward, like "/"', async () => {
  const { cap } = await lineEnd('Slash');
  const [low, high] = [...cap].sort((a, b) => a[0] - b[0]);
  // Page y runs down: the left end is below the line, the right end above it.
  assert.ok(low![0] < 0 && low![1] > 0, `${low}`);
  assert.ok(high![0] > 0 && high![1] < 0, `${high}`);
});

const MEASURE_20 = {
  Type: 'Measure',
  Subtype: 'RL',
  X: [{ Type: 'NumberFormat', U: 'mm', C: 7.055555, D: 100 }],
  A: [{ Type: 'NumberFormat', U: 'sq m', C: 1e-6, D: 100 }],
  V: [{ Type: 'NumberFormat', U: 'cu m', C: 1e-9, D: 100 }],
};

// Vertical segment in user space (150, 100) -> (150, 200), centred at (150, 150) -> page (150, 250).
// Rotated 90° clockwise about (150, 250): (150, 300) -> (100, 250) and (150, 200) -> (200, 250).
for (const [name, extra, type] of [
  ['polyline', {}, 'polyline'],
  ['polylength measurement', { IT: 'PolyLineDimension', Measure: MEASURE_20 }, 'polylength'],
  ['sketch to scale polyline', { IT: 'PolyLineSketchToScale', Measure: MEASURE_20 }, 'polylength'],
] as const) {
  test(`a rotated Bluebeam ${name} is imported rotated and drops /Rotation when edited`, async () => {
    const { bytes, markup } = await importOne({ Subtype: 'PolyLine', Vertices: [150, 100, 150, 200], Rect: [95, 145, 205, 155], Rotation: 90, ...extra });
    assert.equal(markup.type, type);
    assert.deepEqual(rounded(markup.points), [[100, 250], [200, 250]]);
    await assertKeptAsItWas(bytes, markup);

    const saved = await save(bytes, { ...markup, points: translated(markup, 10, 0) });
    assertValidPdf(saved, `moved rotated ${name}`);
    const d = await savedAnnot(saved);
    assert.equal(d.get(PDFName.of('Rotation')), undefined);
  });
}

// Measured & Sketch-to-Scale polygons (Area, Volume, Sketch-to-Scale Polygon/Rectangle/Ellipse) rotated 90° clockwise.
for (const [name, intent, type] of [
  ['area measurement', 'PolygonDimension', 'area'],
  ['volume measurement', 'PolygonVolume', 'volume'],
  ['sketch to scale polygon', 'PolygonSketchToScale', 'area'],
  ['sketch to scale rectangle', 'RectangleSketchToScale', 'area'],
  ['sketch to scale ellipse', 'EllipseSketchToScale', 'area'],
] as const) {
  test(`a rotated Bluebeam ${name} is imported rotated (including cutouts) and drops /Rotation when edited`, async () => {
    const hole = [140, 110, 160, 110, 150, 130];
    const { bytes, markup } = await importOne({
      Subtype: 'Polygon',
      IT: intent,
      Measure: MEASURE_20,
      Vertices: TRIANGLE,
      Cutouts: [hole],
      Rect: [125, 65, 175, 175],
      Rotation: 90,
    });
    assert.equal(markup.type, type);
    assert.deepEqual(rounded(markup.points), TURNED);
    // Hole rotated 90° clockwise about (150, 280): (140, 290)->(140, 270), (160, 290)->(140, 290), (150, 270)->(160, 280).
    assert.deepEqual(rounded(markup.holes![0]!), [[140, 270], [140, 290], [160, 280]]);
    await assertKeptAsItWas(bytes, markup);

    const saved = await save(bytes, { ...markup, points: translated(markup, 10, 0) });
    assertValidPdf(saved, `moved rotated ${name}`);
    const d = await savedAnnot(saved);
    assert.equal(d.get(PDFName.of('Rotation')), undefined);
  });
}

test('a rotated Bluebeam angle and radius measurement are imported rotated', async () => {
  // Angle: vertices [150, 100, 150, 150, 200, 150], rect centred at (150, 150) -> page (150, 250).
  const angle = await importOne({ Subtype: 'PolyLine', IT: 'PolyLineAngle', Measure: MEASURE_20, Vertices: [150, 100, 150, 150, 200, 150], Rect: [100, 100, 200, 200], Rotation: 90 });
  assert.equal(angle.markup.type, 'angle');
  assert.deepEqual(rounded(angle.markup.points), [[100, 250], [150, 250], [150, 300]]);

  // Radius: [rim, centre, end] = [(150, 100), (150, 150), (200, 150)] -> model stores [centre, rim, end].
  const rad = await importOne({ Subtype: 'Polygon', IT: 'PolygonRadius', Measure: MEASURE_20, Vertices: [150, 100, 150, 150, 200, 150], Rect: [100, 100, 200, 200], Rotation: 90 });
  assert.equal(rad.markup.type, 'radius');
  assert.deepEqual(rounded(rad.markup.points), [[150, 250], [100, 250], [150, 300]]);
});

test('a Bluebeam filled shape with /CA < 1 and /FillOpacity keeps stroke and fill opacities independent', async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([400, 400]);
  const ref = doc.context.register(doc.context.obj({ Type: 'Annot', Subtype: 'Square', C: [1, 0, 0], IC: [1, 1, 0], CA: 0.5, FillOpacity: 1, Rect: [50, 50, 150, 150] }));
  page.node.set(PDFName.of('Annots'), doc.context.obj([ref]));
  const bytes = await doc.save();
  const extras = (await readPdfExtras(bytes))!;
  const [markup] = importAnnotations(0, [{ ...base, index: 0, objectNumber: ref.objectNumber, subtype: 'Square', interior: '#ffff00', opacity: 0.5 }], () => null, extras).markups;
  assert.equal(markup!.style.opacity, 1);
  assert.equal(markup!.style.strokeOpacity, 0.5);
  assert.equal(markup!.style.fillOpacity, undefined);
});
