import assert from 'node:assert/strict';
import test from 'node:test';
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, degrees } from 'pdf-lib';
import { APP_DATA_KEY, PdfName, type PageMatrix, type PdfDictValue, type PdfExtras } from './bluebeam.ts';
import { importAnnotations, type ImportableAnnotation } from './import.ts';
import { DEFAULT_STYLES, rotatePoint, rotationCentre, type Markup, type Point } from './model.ts';
import { ellipticalArcPoints } from './geometry.ts';
import { exportWithAnnotations } from './export.ts';
import { readPdfExtras } from './pdfExtras.ts';
import { assertValidPdf } from '../test/qpdf.ts';

// A page 100 high: page (x, y) is user (x, 100 - y).
const matrix: PageMatrix = [1, 0, 0, -1, 0, 100];
const toPage = (x: number, y: number): [number, number] => [x, 100 - y];

/** A Bluebeam arc turned clockwise by `rotation`: `box` is its ellipse's box before turning, about the middle of `rect`. */
function arc(rect: number[], box: number[], rotation: number): Markup {
  const raw: PdfDictValue = { Type: new PdfName('Annot'), Subtype: new PdfName('Circle'), IT: new PdfName('CircleArc'), C: [1, 0, 0], Rect: rect, APBBox: box, Rotation: rotation, Angle1: 0, Angle2: 90, RD: [0, 0, 0, 0], BS: { W: 0 } };
  const extras: PdfExtras = { pages: [{ matrix, width: 100, height: 100, annots: [raw], objectNumbers: [0], viewports: [], spaces: [] }], ocgNames: new Map(), columns: [], images: new Map() };
  const [x0, y0] = toPage(rect[0]!, rect[3]!);
  const a: ImportableAnnotation = {
    index: 0,
    subtype: 'Circle',
    rect: { x: x0, y: y0, w: rect[2]! - rect[0]!, h: rect[3]! - rect[1]! },
    color: '#ff0000',
    interior: null,
    opacity: 1,
    borderWidth: 1,
    contents: '',
    author: '',
    intent: 'CircleArc',
    cloudy: false,
    da: '',
    appData: '',
    flags: 4,
    vertices: [],
    ink: [],
    line: null,
    link: null,
  };
  const { markups } = importAnnotations(0, [a], () => null, extras);
  assert.equal(markups.length, 1);
  return markups[0]!;
}

const round6 = (v: number) => Math.round(v * 1e6) / 1e6 + 0;
const rounded = (ps: readonly Point[]): Point[] => ps.map(([x, y]) => [round6(x), round6(y)]);

/** Where an arc starts and ends as drawn on the page: its path on its box, turned about the box's middle. */
function drawnEnds(m: Markup): Point[] {
  const path = ellipticalArcPoints(m);
  const c = rotationCentre(m);
  return rounded([path[0]!, path[path.length - 1]!].map((p) => rotatePoint(p, c, m.rotation ?? 0)));
}

/** The middle of an arc as drawn on the page. */
function drawnMiddle(m: Markup): Point {
  const [a1, a2] = m.arcAngles!;
  const mid = a1 + ((((a2 - a1) % 360) + 360) % 360) / 2;
  const path = ellipticalArcPoints({ ...m, arcAngles: [mid, mid] });
  return rounded([rotatePoint(path[0]!, rotationCentre(m), m.rotation ?? 0)])[0]!;
}

test('a quarter-turned Bluebeam arc is an elliptical arc turned a quarter', () => {
  // A 10 x 20 ellipse about user (10, 5), page (10, 95), turned 90° clockwise. Its arc from 0° to
  // 90° starts 5 from the centre along user x turned clockwise (user down, page down) and ends 10
  // along user y turned (user right).
  const m = arc([0, 0, 20, 10], [0, 0, 10, 20], 90);
  assert.equal(m.type, 'ellipticalArc');
  assert.equal(m.rotation, 90);
  assert.deepEqual(rounded(m.points), [[5, 85], [15, 105]]);
  assert.deepEqual(m.arcAngles!.map(round6), [0, 90]);
  assert.deepEqual(drawnEnds(m), [toPage(10, 0), toPage(20, 5)]);
});

test('a turned arc of a circle keeps its turn', () => {
  const h = Math.SQRT1_2;
  // A circle of radius 5 about (5, 5), turned 45° clockwise: the arc from 0° to 90° now runs from
  // (5h, -5h) to (5h, 5h) from the centre.
  const m = arc([0, 0, 10, 10], [0, 0, 10, 10], 45);
  assert.equal(m.type, 'ellipticalArc');
  assert.equal(m.rotation, 45);
  assert.deepEqual(m.arcAngles!.map(round6), [0, 90]);
  assert.deepEqual(drawnEnds(m), rounded([toPage(5 + 5 * h, 5 - 5 * h), toPage(5 + 5 * h, 5 + 5 * h)]));
});

test('an ellipse arc at any turn is an elliptical arc with that turn', () => {
  // A 10 x 20 ellipse (radii 5 and 10) turned 45° clockwise about the middle of its bounds, (s, s).
  const s = 15 / Math.SQRT2;
  const h = Math.SQRT1_2;
  const m = arc([0, 0, 2 * s, 2 * s], [0, 0, 10, 20], 45);
  assert.equal(m.type, 'ellipticalArc');
  assert.equal(m.rotation, 45);
  // Its box before the turn, about page (s, 100 - s).
  assert.deepEqual(rounded(m.points), rounded([[s - 5, 100 - s - 10], [s + 5, 100 - s + 10]]));
  assert.deepEqual(m.arcAngles!.map(round6), [0, 90]);
  // 0° is (5, 0) from the centre, turned to (5h, -5h); 90° is (0, 10), turned to (10h, 10h).
  assert.deepEqual(drawnEnds(m), rounded([toPage(s + 5 * h, s - 5 * h), toPage(s + 10 * h, s + 10 * h)]));
});

const turnedArc = (rotation: number): Markup => ({
  id: 'arc1',
  type: 'ellipticalArc',
  pageIndex: 0,
  points: [[100, 100], [140, 120]],
  arcAngles: [0, 90],
  rotation,
  style: { ...DEFAULT_STYLES.ellipticalArc },
  status: 'none',
  author: '',
  createdAt: 1,
  modifiedAt: 1,
});

async function exportedArc(m: Markup, pageTurn = 0) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([400, 400]);
  if (pageTurn) page.setRotation(degrees(pageTurn));
  const bytes = await exportWithAnnotations((await doc.save()).buffer as ArrayBuffer, [m]);
  assertValidPdf(bytes, `turned arc ${m.rotation ?? 0}° on a page turned ${pageTurn}°`);
  const out = await PDFDocument.load(bytes);
  const annot = out.context.lookup(out.getPage(0).node.Annots()!.get(0), PDFDict);
  const num = (k: string) => annot.lookup(PDFName.of(k), PDFNumber).asNumber();
  const nums = (k: string) => annot.lookup(PDFName.of(k), PDFArray).asArray().map((n) => (n as PDFNumber).asNumber());
  return { bytes, annot, num, nums };
}

/** Reads an exported arc back as a Bluebeam one: from its PDF keys, without our own copy of it. */
async function reimported(bytes: Uint8Array): Promise<Markup> {
  const extras = (await readPdfExtras(bytes))!;
  const page = extras.pages[0]!;
  const raw = { ...page.annots[0]! };
  delete raw[APP_DATA_KEY];
  const [a, b, c, d, e, f] = page.matrix;
  const det = a * d - b * c;
  // User space → page space: the page's matrix undone.
  const toPage = (x: number, y: number): Point => [(d * (x - e) - c * (y - f)) / det, (-b * (x - e) + a * (y - f)) / det];
  const rect = raw.Rect as number[];
  const [p, q] = [toPage(rect[0]!, rect[1]!), toPage(rect[2]!, rect[3]!)];
  const annotation: ImportableAnnotation = {
    index: 0,
    subtype: 'Circle',
    rect: { x: Math.min(p[0], q[0]), y: Math.min(p[1], q[1]), w: Math.abs(q[0] - p[0]), h: Math.abs(q[1] - p[1]) },
    color: '#ff0000',
    interior: null,
    opacity: 1,
    borderWidth: DEFAULT_STYLES.ellipticalArc.width,
    contents: '',
    author: '',
    intent: 'CircleArc',
    cloudy: false,
    da: '',
    appData: '',
    flags: 4,
    vertices: [],
    ink: [],
    line: null,
    link: null,
  };
  const { markups } = importAnnotations(0, [annotation], () => null, { ...extras, pages: [{ ...page, annots: [raw] }] });
  assert.equal(markups.length, 1);
  return markups[0]!;
}

test('a turned arc is written as Bluebeam keeps one: its ellipse before the turn, the turn and its angles', async () => {
  // A 40 x 20 box about page (120, 110), user (120, 290), turned a quarter clockwise.
  const { num, nums } = await exportedArc(turnedArc(90));
  assert.equal(num('Rotation'), 90);
  assert.equal(round6(num('Angle1')), 0);
  assert.equal(round6(num('Angle2')), 90);
  // Rect less RD is the outer edge of the line round the ellipse before the turn, about the same middle.
  const rect = nums('Rect');
  const rd = nums('RD');
  const half = DEFAULT_STYLES.ellipticalArc.width / 2;
  assert.deepEqual([rect[0]! + rd[0]!, rect[1]! + rd[3]!, rect[2]! - rd[2]!, rect[3]! - rd[1]!].map(round6), [100 - half, 280 - half, 140 + half, 300 + half]);
  // And holds the turned arc, 20 wide and 40 high on the page.
  assert.ok(rect[1]! <= 270 && rect[3]! >= 310, `${rect}`);
});

for (const [turn, pageTurn] of [[90, 0], [30, 0], [200, 0], [30, 90], [90, 90]] as const) {
  test(`a turned arc reads back the same from Bluebeam's keys (turned ${turn}°, page turned ${pageTurn}°)`, async () => {
    const m = turnedArc(turn);
    const back = await reimported((await exportedArc(m, pageTurn)).bytes);
    assert.equal(back.type, 'ellipticalArc');
    assert.deepEqual(drawnEnds(back), drawnEnds(m));
    // The same curve between them: its middle as drawn. (An arc turned with its page comes back
    // upright on it, its box's sides swapped, which draws the same.)
    assert.deepEqual(drawnMiddle(back), drawnMiddle(m));
    if ((turn - pageTurn) % 360) assert.equal(back.rotation, turn);
  });
}

/**
 * A turned arc as Bluebeam Revu writes one (page 400 x 400): a 40 x 20 ellipse about user (120, 290),
 * turned 30° clockwise, from 0° to 90°. Its /Rect holds the turned arc; its appearance's /BBox is the
 * ellipse's box before the turn.
 */
async function revuTurnedArc() {
  const doc = await PDFDocument.create();
  const page = doc.addPage([400, 400]);
  const ctx = doc.context;
  const ap = ctx.register(ctx.flateStream('', { Type: 'XObject', Subtype: 'Form', BBox: [100, 280, 140, 300] }));
  const arc = ctx.register(
    ctx.obj({ Type: 'Annot', Subtype: 'Circle', IT: 'CircleArc', C: [1, 0, 0], NM: PDFHexString.fromText('ARC'), Angle1: 0, Angle2: 90, Rotation: 30, RD: [0, 0, 0, 0], Rect: [97, 268, 143, 312], AP: { N: ap } }),
  );
  page.node.set(PDFName.of('Annots'), ctx.obj([arc]));
  const bytes = await doc.save();
  const extras = (await readPdfExtras(bytes))!;
  const annotation: ImportableAnnotation = {
    index: 0,
    objectNumber: arc.objectNumber,
    subtype: 'Circle',
    // Rect on the page (y down): 46 x 44 from (97, 400 - 312).
    rect: { x: 97, y: 88, w: 46, h: 44 },
    color: '#ff0000',
    interior: null,
    opacity: 1,
    borderWidth: 1,
    contents: '',
    author: '',
    intent: 'CircleArc',
    cloudy: false,
    da: '',
    appData: '',
    flags: 4,
    vertices: [],
    ink: [],
    line: null,
    link: null,
  };
  const { markups } = importAnnotations(0, [annotation], () => null, extras);
  assert.equal(markups.length, 1);
  return { bytes, markup: markups[0]! };
}

const annots = (d: PDFDocument) => d.getPage(0).node.Annots()!.asArray().map((r) => d.context.lookup(r, PDFDict));

test('a turned Bluebeam arc saved unchanged is written back exactly as it was', async () => {
  const { bytes, markup } = await revuTurnedArc();
  assert.equal(markup.type, 'ellipticalArc');
  assert.equal(markup.rotation, 30);
  const same = await exportWithAnnotations(bytes.slice().buffer as ArrayBuffer, [markup], { imported: { 0: [0] } });
  assertValidPdf(same, 'unchanged turned Bluebeam arc');
  const before = await PDFDocument.load(bytes);
  const after = await PDFDocument.load(same);
  assert.deepEqual(annots(after).map((d) => d.toString()), annots(before).map((d) => d.toString()));
});

test('a turned Bluebeam arc moved keeps its turn, its angles and its name', async () => {
  const { bytes, markup } = await revuTurnedArc();
  const moved: Markup = { ...markup, points: markup.points.map(([x, y]) => [x + 10, y] as Point) };
  const out = await exportWithAnnotations(bytes.slice().buffer as ArrayBuffer, [moved], { imported: { 0: [0] } });
  assertValidPdf(out, 'moved turned Bluebeam arc');
  const [arc] = annots(await PDFDocument.load(out));
  const num = (k: string) => arc!.lookup(PDFName.of(k), PDFNumber).asNumber();
  assert.equal(arc!.lookup(PDFName.of('NM'), PDFHexString).decodeText(), 'ARC');
  assert.equal(num('Rotation'), 30);
  assert.equal(round6(num('Angle1')), 0);
  assert.equal(round6(num('Angle2')), 90);
  // Rect less RD: the ellipse before the turn, 10 to the right.
  const rect = arc!.lookup(PDFName.of('Rect'), PDFArray).asArray().map((n) => (n as PDFNumber).asNumber());
  const rd = arc!.lookup(PDFName.of('RD'), PDFArray).asArray().map((n) => (n as PDFNumber).asNumber());
  assert.deepEqual([rect[0]! + rd[0]!, rect[1]! + rd[3]!, rect[2]! - rd[2]!, rect[3]! - rd[1]!].map(round6), [110, 280, 150, 300]);
});
