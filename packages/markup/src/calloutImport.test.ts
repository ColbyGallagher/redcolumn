import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFString } from 'pdf-lib';
import { assertValidPdf } from '../test/qpdf.ts';
import { exportWithAnnotations } from './export.ts';
import { importAnnotations, type ImportableAnnotation } from './import.ts';
import { contentBox, rotatePoint, rotationCentre, type Markup, type Point } from './model.ts';
import { readPdfExtras } from './pdfExtras.ts';

// Callouts as Bluebeam writes them, on a 400 × 300 page (so page y is 300 less user y).
// The text box is 100 × 20, at (150, 140)-(250, 160) in both (its middle at page y 150).

/** A PDF holding one callout with these keys, plus an appearance with this /BBox (and /Matrix). */
async function bluebeamPdf(keys: Record<string, unknown>, ap: { BBox: number[]; Matrix?: number[] }) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([400, 300]);
  const stream = doc.context.register(doc.context.stream('', { Type: 'XObject', Subtype: 'Form', ...ap }));
  const annot = doc.context.obj({
    Type: 'Annot',
    Subtype: 'FreeText',
    IT: 'FreeTextCallout',
    Subj: PDFString.of('Call-out'),
    Contents: PDFString.of('Example note'),
    NM: PDFString.of('EXAMPLECALLOUT'),
    DA: PDFString.of('1 0 0 rg /Helv 12 Tf'),
    BS: { W: 0, S: 'S' },
    LE: 'OpenArrow',
    F: 4,
    AP: { N: stream },
    ...(keys as Record<string, never>),
  });
  page.node.set(PDFName.of('Annots'), doc.context.obj([doc.context.register(annot)]));
  return (await doc.save({ useObjectStreams: false })).slice().buffer as ArrayBuffer;
}

const annotsOf = async (bytes: ArrayBuffer | Uint8Array) => {
  const doc = await PDFDocument.load(bytes);
  const refs = doc.getPage(0).node.lookup(PDFName.of('Annots'), PDFArray).asArray();
  return refs.map((ref) => ({ ref, dict: doc.context.lookup(ref, PDFDict) }));
};

/** The file's markups as read from another tool's annotations (our own data is not looked at). */
async function imported(bytes: ArrayBuffer): Promise<Markup[]> {
  const str = (d: PDFDict, k: string) => d.lookupMaybe(PDFName.of(k), PDFString, PDFHexString)?.decodeText() ?? '';
  const name = (d: PDFDict, k: string) => d.lookupMaybe(PDFName.of(k), PDFName)?.decodeText() ?? '';
  const found: ImportableAnnotation[] = (await annotsOf(bytes)).map(({ ref, dict }, index) => ({
    index,
    objectNumber: (ref as { objectNumber?: number }).objectNumber,
    subtype: name(dict, 'Subtype'),
    rect: { x: 0, y: 0, w: 0, h: 0 },
    color: null,
    interior: null,
    opacity: 1,
    borderWidth: 0,
    contents: str(dict, 'Contents'),
    author: 'Test',
    intent: name(dict, 'IT'),
    cloudy: false,
    da: '',
    appData: '',
    flags: 4,
    vertices: [],
    ink: [],
    line: null,
    link: null,
  }));
  return importAnnotations(0, found, undefined, await readPdfExtras(bytes)).markups;
}

const save = (bytes: ArrayBuffer, markups: Markup[]) => exportWithAnnotations(bytes, markups, { imported: { 0: [0] } });

const close = (actual: readonly Point[], expected: Point[], what = 'points') => {
  assert.equal(actual.length, expected.length, `${what}: ${JSON.stringify(actual)}`);
  actual.forEach((p, i) => assert.ok(Math.hypot(p[0] - expected[i]![0], p[1] - expected[i]![1]) < 1e-3, `${what} ${i}: ${JSON.stringify(p)} is not ${JSON.stringify(expected[i])}`));
};

const numbers = (d: PDFDict, k: string) => d.lookupMaybe(PDFName.of(k), PDFArray)?.asArray().map((x) => (x as PDFNumber).asNumber());

const BOX = { Rect: [30, 90, 370, 260], RD: [120, 50, 120, 100] };

/** Two leaders from one knee: /CL has the first, /CLEx the other's arrow tip. */
const sharedKnee = () => bluebeamPdf({ ...BOX, CL: [40, 100, 120, 150, 150, 150], CLEx: [100, 250] }, { BBox: BOX.Rect });

const LEFT = [40, 100, 120, 150, 150, 150];
const RIGHT = [360, 200, 280, 150, 250, 150];
/** A leader off each side: /BsiCLAux has both whole, and /CL has one's arrow tip on the other's knee. */
const twoKnees = () => bluebeamPdf({ ...BOX, CL: [360, 200, 120, 150, 150, 150], CLEx: [40, 100], BsiCLAux: [LEFT, RIGHT] }, { BBox: BOX.Rect });

test('a Bluebeam callout’s further arrow tips (/CLEx) each get a leader from its knee', async () => {
  const [m] = await imported(await sharedKnee());
  close(m!.points, [[40, 200], [120, 150], [150, 140], [250, 160], [100, 50], [120, 150]]);
});

test('Bluebeam leaders with their own knees (/BsiCLAux) are read whole', async () => {
  const [m] = await imported(await twoKnees());
  close(m!.points, [[40, 200], [120, 150], [150, 140], [250, 160], [360, 100], [280, 150]]);
});

test('/BsiCLAux that no longer matches the arrow tips is ignored', async () => {
  const bytes = await bluebeamPdf({ ...BOX, CL: [40, 100, 120, 150, 150, 150], CLEx: [100, 250], BsiCLAux: [LEFT, RIGHT] }, { BBox: BOX.Rect });
  const [m] = await imported(bytes);
  close(m!.points, [[40, 200], [120, 150], [150, 140], [250, 160], [100, 50], [120, 150]]);
});

test('a callout with several leaders is written back untouched when unchanged', async () => {
  const bytes = await twoKnees();
  const out = await save(bytes, await imported(bytes));
  assert.equal((await annotsOf(out))[0]!.dict.toString(), (await annotsOf(bytes))[0]!.dict.toString());
});

/** `m` with its box and knees (not its arrow tips) moved down the page, as dragging its box does. */
const moved = (m: Markup, dy: number): Markup => ({ ...m, points: m.points.map((p, i): Point => (i === 0 || (i >= 4 && i % 2 === 0) ? p : [p[0], p[1] + dy])) });

test('a moved callout saves every leader as Bluebeam keeps them', async () => {
  const bytes = await twoKnees();
  const [m] = await imported(bytes);
  const out = await save(bytes, [moved(m!, 5)]);
  await assertValidPdf(out);
  const d = (await annotsOf(out))[0]!.dict;
  assert.deepEqual(numbers(d, 'CL'), [40, 100, 120, 145, 150, 145]);
  assert.deepEqual(numbers(d, 'CLEx'), [360, 200]);
  const aux = d.lookup(PDFName.of('BsiCLAux'), PDFArray).asArray().map((a) => (a as PDFArray).asArray().map((x) => (x as PDFNumber).asNumber()));
  assert.deepEqual(aux, [[40, 100, 120, 145, 150, 145], [360, 200, 280, 145, 250, 145]]);
  const [back] = await imported(out.slice().buffer as ArrayBuffer);
  close(back!.points, [[40, 200], [120, 155], [150, 145], [250, 165], [360, 100], [280, 155]]);
});

test('leaders from one knee save without /BsiCLAux, and a removed leader leaves nothing behind', async () => {
  const bytes = await sharedKnee();
  const [m] = await imported(bytes);
  const both = (await annotsOf(await save(bytes, [moved(m!, 5)])))[0]!.dict;
  assert.deepEqual(numbers(both, 'CLEx'), [100, 250]);
  assert.equal(both.has(PDFName.of('BsiCLAux')), false);

  const two = await twoKnees();
  const [n] = await imported(two);
  const one = (await annotsOf(await save(two, [{ ...n!, points: n!.points.slice(0, 4) }])))[0]!.dict;
  assert.equal(one.has(PDFName.of('CLEx')), false);
  assert.equal(one.has(PDFName.of('BsiCLAux')), false);
});

const onPage = (m: Markup, p: Point): Point => (m.rotation ? rotatePoint(p, rotationCentre(m), m.rotation) : p);

// A turned callout: /CL and /RD describe it before its turn, inside the appearance's /BBox, and the
// appearance's /Matrix turns the whole of it about the middle of /Rect (the same as the /BBox's).
const UNTURNED = { CL: [60, 100, 120, 150, 150, 150], RD: [100, 50, 10, 10] };
const BBOX = [50, 90, 260, 170];

test('a Bluebeam callout turned a quarter has its box and leader where its appearance draws them', async () => {
  // Turned 90° clockwise about (155, 130), user (x, y) goes to (155 + y - 130, 130 - x + 155).
  const bytes = await bluebeamPdf({ ...UNTURNED, Rotation: 90, Rect: [115, 25, 195, 235] }, { BBox: BBOX, Matrix: [0, -1, 1, 0, 0, 0] });
  const [m] = await imported(bytes);
  assert.equal(m!.rotation, 90);
  const box = contentBox(m!);
  assert.deepEqual([box.w, box.h].map(Math.round), [100, 20]);
  // The box's middle (200, 150) goes to (175, 85); the tip (60, 100) to (125, 225); the knee (120, 150) to (175, 165).
  close([rotationCentre(m!)], [[175, 215]], 'box middle');
  close([onPage(m!, m!.points[0]!), onPage(m!, m!.points[1]!)], [[125, 75], [175, 135]], 'leader');
});

test('a Bluebeam callout turned half round is read from its turned appearance too', async () => {
  // Turned 180° about (155, 130), user (x, y) goes to (310 - x, 260 - y).
  const bytes = await bluebeamPdf({ ...UNTURNED, Rotation: 180, Rect: BBOX }, { BBox: BBOX, Matrix: [-1, 0, 0, -1, 0, 0] });
  const [m] = await imported(bytes);
  assert.equal(m!.rotation, 180);
  close([rotationCentre(m!)], [[110, 190]], 'box middle');
  close([onPage(m!, m!.points[0]!), onPage(m!, m!.points[1]!)], [[250, 140], [190, 190]], 'leader');
});
