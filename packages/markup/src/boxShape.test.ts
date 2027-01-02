import { test } from 'node:test';
import assert from 'node:assert/strict';
import { degrees, PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFRawStream, PDFString } from 'pdf-lib';
import { paintedStyle } from './arrange.ts';
import { textArea } from './boxShape.ts';
import { calloutLanding, snapCalloutKnee } from './callout.ts';
import { autoSizedPoints } from './edits.ts';
import { exportWithAnnotations, pageMatrix } from './export.ts';
import { markupShape } from './geometry.ts';
import { importAnnotations, type ImportableAnnotation } from './import.ts';
import { decodePdfStream } from './inflateBounded.ts';
import { DEFAULT_STYLES, markupBounds, type BoxShape, type Markup, type MarkupType, type Point } from './model.ts';
import { textBoxLines } from './render.ts';
import { writeBtx } from './revuWrite.ts';
import { parseBtx } from './toolchest.ts';
import { markupsFromXfdf, markupsToXfdf } from './xfdf.ts';

function markup(type: MarkupType, points: Point[], boxShape?: BoxShape, extra: Partial<Markup> = {}): Markup {
  return { id: `${type}-1`, type, pageIndex: 0, points, style: { ...DEFAULT_STYLES[type], ...(boxShape ? { boxShape } : {}) }, status: 'none', author: 'Test', createdAt: 1, modifiedAt: 1, text: 'NOTE A', ...extra };
}

/** 200 × 100, its middle at (200, 150). */
const box = { x: 100, y: 100, w: 200, h: 100 };
const corners: Point[] = [[100, 100], [300, 200]];

const near = (actual: readonly number[], expected: readonly number[], tol = 1e-3) => {
  assert.equal(actual.length, expected.length);
  actual.forEach((v, i) => assert.ok(Math.abs(v - expected[i]!) <= tol, `[${actual.join(', ')}] is not [${expected.join(', ')}]`));
};

test('a leader meets the shape’s outline, not the box round it', () => {
  const end = (knee: Point, shape?: BoxShape) => calloutLanding(knee, box, shape).attach;
  // From the left, a quarter of the way down (y = 125, halfway from the middle to the top).
  near(end([60, 125]), [100, 125]);
  near(end([60, 125], 'ellipse'), [200 - 100 * Math.sqrt(0.75), 125]);
  // A triangle is a quarter as wide as its base there: half-width 25.
  near(end([60, 125], 'triangle'), [175, 125]);
  near(end([340, 125], 'triangle'), [225, 125]);
  // A hexagon's slanted side is half way from its point (x 100) to its flat top (x 150).
  near(end([60, 125], 'hexagon'), [125, 125]);
  near(end([340, 125], 'hexagon'), [275, 125]);
  // From above, at x = 150 (halfway from the middle to the left).
  near(end([150, 60], 'ellipse'), [150, 150 - 50 * Math.sqrt(0.75)]);
  near(end([150, 60], 'triangle'), [150, 150]);
  near(end([150, 60], 'hexagon'), [150, 100]);
  // At x = 125, halfway along the hexagon's slant.
  near(end([125, 60], 'hexagon'), [125, 125]);
  // From below, a triangle's base is the box's bottom.
  near(end([150, 260], 'triangle'), [150, 200]);
  // The knee stays where it was, and the guide of a snapped knee is on the outline too.
  near(calloutLanding([60, 125], box, 'triangle').knee, [60, 125]);
  near(snapCalloutKnee([60, 151], box, [], 3, 'triangle').snappedTo!, [150, 150]);
});

test('a shaped callout draws its outline and runs its leader to it', () => {
  const m = markup('callout', [[20, 20], [60, 150], ...corners], 'triangle');
  const [outline, leader] = markupShape(m);
  assert.deepEqual(outline!.path, [['M', 200, 100], ['L', 300, 200], ['L', 100, 200], ['Z']]);
  // At the triangle's middle height its left side is at x = 150.
  assert.deepEqual(leader!.path.at(-1), ['L', 150, 150]);
  const round = markupShape(markup('text', corners, 'ellipse'))[0]!;
  assert.equal(round.path.filter((c) => c[0] === 'C').length, 4);
});

test('text is laid out inside the shape', () => {
  const area = (shape?: BoxShape) => textArea(markup('text', corners, shape));
  assert.deepEqual(area(), box);
  const side = Math.SQRT1_2;
  near(Object.values(area('ellipse')), [200 - 100 * side, 150 - 50 * side, 200 * side, 100 * side]);
  assert.deepEqual(area('triangle'), { x: 150, y: 150, w: 100, h: 50 });
  near(Object.values(area('hexagon')), [140, 110, 120, 80]);
  // Other types ignore a shape they should not have.
  assert.deepEqual(textArea(markup('typewriter', corners, 'triangle')), box);
  const [line] = textBoxLines(markup('text', corners, 'triangle'), (s) => s.length * 6);
  const pad = DEFAULT_STYLES.text.textMargin ?? 4;
  assert.deepEqual([line!.x, line!.y], [150 + pad, 150 + pad]);
});

test('Auto-size fits the shape round its text, once', () => {
  const measure = (s: string) => s.length * 6;
  const m = markup('text', [[100, 100], [500, 400]], 'triangle', { text: 'NOTE A' });
  const points = autoSizedPoints(m, measure)!;
  assert.deepEqual(points[0], [100, 100]);
  const fitted = textArea({ ...m, points });
  const plain = autoSizedPoints({ ...m, style: DEFAULT_STYLES.text }, measure)!;
  // The text area is the size a rectangle would have been; the triangle is twice that each way.
  near([fitted.w, fitted.h], [plain[1]![0] - 100, plain[1]![1] - 100]);
  near(points[1]!, [100 + 2 * fitted.w, 100 + 2 * fitted.h]);
  autoSizedPoints({ ...m, points }, measure)!.forEach((p, i) => near(p, points[i]!));
});

test('a wide triangle’s bounds reach past its pointed corners', () => {
  const plain = markup('text', [[0, 0], [300, 50]]);
  const pointed = { ...plain, style: { ...plain.style, boxShape: 'triangle' as const, width: 8 } };
  // The base corners are sharp (atan(50 / 150) = 18°), so their stroke runs well past half the width.
  assert.ok(markupBounds(pointed).x < markupBounds({ ...plain, style: { ...plain.style, width: 8 } }).x - 5);
});

test('Format Painter carries the shape between text boxes and callouts only', () => {
  const hex = markup('text', corners, 'hexagon');
  const callout = markup('callout', [[20, 20], [60, 150], ...corners]);
  assert.equal(paintedStyle(hex, callout).boxShape, 'hexagon');
  assert.equal(paintedStyle(callout, hex).boxShape, undefined);
  // A rectangle says nothing of the shape; a shape is not painted onto one.
  assert.equal(paintedStyle(markup('rect', corners), hex).boxShape, 'hexagon');
  assert.equal(paintedStyle(hex, markup('rect', corners)).boxShape, undefined);
});

/** The markups saved on a page turned `turn`: the annotations, and what reading them back gives. */
async function roundTrip(markups: Markup[], turn: number) {
  const doc = await PDFDocument.create();
  doc.addPage([400, 300]).setRotation(degrees(turn));
  const out = await PDFDocument.load(await exportWithAnnotations((await doc.save()).buffer as ArrayBuffer, markups));
  const annots = out.getPage(0).node.lookup(PDFName.of('Annots'), PDFArray).asArray().map((r) => out.context.lookup(r, PDFDict));
  const str = (d: PDFDict, k: string) => d.lookupMaybe(PDFName.of(k), PDFString, PDFHexString)?.decodeText() ?? '';
  const found: ImportableAnnotation[] = annots.map((d, index) => ({
    index, subtype: 'FreeText', rect: { x: 0, y: 0, w: 0, h: 0 }, color: null, interior: null, opacity: 1, borderWidth: 1,
    contents: str(d, 'Contents'), author: 'Test', intent: '', cloudy: false, da: '', appData: str(d, 'NBData'), flags: 4, vertices: [], ink: [], line: null, link: null,
  }));
  const appearances = annots.map((d) => new TextDecoder().decode(decodePdfStream(d.lookup(PDFName.of('AP'), PDFDict).lookup(PDFName.of('N')) as PDFRawStream)));
  return { annots, appearances, back: importAnnotations(0, found).markups, matrix: pageMatrix(out.getPage(0)) };
}

test('a shaped text box and callout save their outline and come back shaped, on turned pages too', async () => {
  for (const turn of [0, 90, 180, 270]) {
    const text = markup('text', [[40, 40], [140, 90]], 'ellipse', { id: 't' });
    const callout = markup('callout', [[20, 20], [60, 150], ...corners], 'hexagon', { id: 'c', rotation: 30 });
    const { appearances, back } = await roundTrip([text, callout], turn);
    // An ellipse is drawn with Bézier curves.
    assert.match(appearances[0]!, /( [\d.]+){6} c\n|^([\d.]+ ){6}c$/m);
    // The hexagon's six corners, starting at its left point.
    assert.match(appearances[1]!, /100 150 m\n150 100 l\n250 100 l\n300 150 l\n250 200 l\n150 200 l\nh/);
    assert.deepEqual(back.map((m) => [m.type, m.style.boxShape, m.rotation, m.points]), [['text', 'ellipse', undefined, text.points], ['callout', 'hexagon', 30, callout.points]]);
  }
});

test('XFDF keeps the shape', () => {
  const m = markup('callout', [[20, 20], [60, 150], ...corners], 'triangle');
  const matrix: [number, number, number, number, number, number] = [1, 0, 0, -1, 0, 300];
  const inverse: [number, number, number, number, number, number] = [1, 0, 0, -1, 0, 300];
  const [back] = markupsFromXfdf(markupsToXfdf([m], () => matrix), () => inverse);
  assert.equal(back!.style.boxShape, 'triangle');
});

test('a Tool Library .btx keeps the shape under our own key', async () => {
  const style = { ...DEFAULT_STYLES.callout, boxShape: 'hexagon' as const };
  const words = markup('text', [[0, 0], [80, 40]], 'ellipse', { text: 'CHECK' });
  const xml = await writeBtx({
    title: 'T',
    items: [
      { id: '1', name: 'Hex', subject: 'Hex', type: 'callout', style, revuType: '' },
      { id: '2', name: 'Round', subject: 'Round', type: 'text', style: words.style, revuType: '', template: [words] },
      { id: '3', name: 'Square', subject: 'Square', type: 'text', style: DEFAULT_STYLES.text, revuType: '' },
    ],
  });
  const [hex, round, square] = (await parseBtx(xml, DEFAULT_STYLES)).items;
  assert.equal(hex!.style.boxShape, 'hexagon');
  assert.equal(round!.style.boxShape, 'ellipse');
  assert.equal(round!.template?.[0]?.style.boxShape, 'ellipse');
  assert.equal(square!.style.boxShape, undefined);
});
