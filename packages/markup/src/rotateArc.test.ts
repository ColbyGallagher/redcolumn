import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_STYLES, rotationCentre, turnedPoints, type Markup, type Point } from './model.ts';
import { rotateHandle } from './render.ts';
import { transformMarkup } from './cad.ts';
import { PDFDict, PDFDocument, PDFHexString, PDFName, PDFRef, PDFString } from 'pdf-lib';
import { exportWithAnnotations } from './export.ts';
import { importAnnotations, type ImportableAnnotation } from './import.ts';
import { readPdfExtras } from './pdfExtras.ts';
import { assertValidPdf } from '../test/qpdf.ts';

const arc = (points: Point[]): Markup => ({ id: 'a', type: 'arc', pageIndex: 0, points, style: { ...DEFAULT_STYLES.arc }, status: 'none', author: '', createdAt: 0, modifiedAt: 0 });

const near = (a: readonly number[], b: readonly number[]) => a.length === b.length && a.every((v, i) => Math.abs(v - b[i]!) < 1e-6);

test('a three-point arc has a rotate grip, straight above the middle it turns about', () => {
  // From the top of a circle about (10, 10), radius 10, round its left side to the bottom: it reaches
  // x = 0, past its points, which span x 10 - 10/√2 to 10.
  const s = 10 / Math.SQRT2;
  const m = arc([[10, 0], [10 - s, 10 + s], [10, 20]]);
  const knob = rotateHandle(m, 1);
  assert.ok(knob);
  const [cx] = rotationCentre(m);
  assert.ok(Math.abs(cx - (10 - s / 2)) < 1e-9);
  // Above the middle (the drawn arc's box is centred on x = 5, left of it), and above the arc.
  assert.ok(near([knob.at[0], knob.stem[0]], [cx, cx]), `${knob.at}`);
  assert.ok(knob.at[1] < knob.stem[1] && knob.stem[1] <= 0, `${knob.stem}`);
});

test('a locked arc has no rotate grip', () => {
  assert.equal(rotateHandle({ ...arc([[0, 10], [10, 0], [20, 10]]), locked: true }, 1), null);
});

test('the grip turns a three-point arc by turning its points about their middle, leaving it unturned', () => {
  // Points about (10, 5); a quarter turn clockwise on the page sends an offset (dx, dy) to (-dy, dx).
  const turned = turnedPoints(arc([[0, 10], [10, 0], [20, 10]]), 90);
  assert.deepEqual(turned.points, [[5, -5], [15, 5], [5, 15]]);
  assert.equal(turned.rotation, undefined);
});

// The arc above: up from (0, 10) over (10, 0) to (20, 10), the top half of a circle about (10, 10),
// radius 10, drawn 2 wide. Its points' box is x 0 to 20, y 0 to 10, so it turns about (10, 5). Its drawn
// box reaches half the line's width (1) past the arc, to y = -1, so unturned its grip (zoom 1) is 18
// above that, at (10, -19), on a stem from (10, -1).
const semicircle = (): Markup => {
  const m = arc([[0, 10], [10, 0], [20, 10]]);
  return { ...m, style: { ...m.style, width: 2 } };
};

test('after a turn the grip stays where it was let go, turned with the arc', () => {
  const m = { ...semicircle(), ...turnedPoints(semicircle(), 90) };
  assert.equal(m.pointsTurn, 90);
  const knob = rotateHandle(m, 1);
  assert.ok(knob);
  // A quarter turn clockwise about (10, 5) sends an offset (dx, dy) to (-dy, dx): the grip's (0, -24)
  // to (24, 0), at (34, 5); the stem's (0, -6) to (6, 0), at (16, 5), just past the arc's outermost point.
  assert.ok(near(knob.at, [34, 5]), `${knob.at}`);
  assert.ok(near(knob.stem, [16, 5]), `${knob.stem}`);
});

test('turning a turned arc again goes on from its turn, about the same middle', () => {
  const quarter = { ...semicircle(), ...turnedPoints(semicircle(), 90) };
  const half = turnedPoints(quarter, 180);
  // Half a turn about (10, 5) from the start sends (x, y) to (20 - x, 10 - y).
  assert.deepEqual(half.points, [[20, 0], [10, 10], [0, 0]]);
  assert.equal(half.pointsTurn, 180);
  // In two steps at an angle whose points' box is not square to the page, the middle still holds:
  // 30 then on to 90 lands where one quarter turn does.
  const thirty = { ...semicircle(), ...turnedPoints(semicircle(), 30) };
  const ninety = turnedPoints(thirty, 90);
  ninety.points.forEach((p, i) => assert.ok(near(p, [[5, -5], [15, 5], [5, 15]][i]!), `${ninety.points}`));
  assert.equal(ninety.pointsTurn, 90);
});

test('turning an arc with other markups turns its grip too', () => {
  // A quarter turn clockwise about the origin: (x, y) to (-y, x).
  const m = semicircle();
  const t = { a: 0, b: 1, c: -1, d: 0, e: 0, f: 0 };
  const turned = { ...m, ...transformMarkup(m, t) };
  assert.equal(turned.pointsTurn, 90);
  const knob = rotateHandle(turned, 1);
  assert.ok(knob);
  // The unturned grip (10, -19) and stem (10, -1) go to (19, 10) and (1, 10).
  assert.ok(near(knob.at, [19, 10]), `${knob.at}`);
  assert.ok(near(knob.stem, [1, 10]), `${knob.stem}`);
  // Moved only, it stays unturned.
  assert.equal(transformMarkup(m, { a: 1, b: 0, c: 0, d: 1, e: 5, f: 7 }).pointsTurn, undefined);
});

/** A blank 400 x 400 page with `markups` saved on it, checked as valid PDF. */
async function saved(markups: Markup[], what: string, onto?: Uint8Array, imported?: number[]) {
  const base = onto ?? (await (await PDFDocument.create()).addPage([400, 400]).doc.save());
  const out = await exportWithAnnotations(base.slice().buffer as ArrayBuffer, markups, imported ? { imported: { 0: imported } } : undefined);
  assertValidPdf(out, what);
  return out;
}

async function annotationDicts(bytes: Uint8Array): Promise<{ ref: PDFRef; d: PDFDict }[]> {
  const doc = await PDFDocument.load(bytes);
  return (doc.getPage(0).node.Annots()?.asArray() ?? []).map((e) => ({ ref: e as PDFRef, d: doc.context.lookup(e, PDFDict) }));
}

/** Opens a saved file as the app does: the annotations with our own data, plus their raw dictionaries. */
async function reopened(bytes: Uint8Array) {
  const list = (await annotationDicts(bytes)).map(({ ref, d }, index): ImportableAnnotation => ({
    index,
    objectNumber: ref.objectNumber,
    subtype: d.lookup(PDFName.of('Subtype'), PDFName).decodeText(),
    intent: d.lookupMaybe(PDFName.of('IT'), PDFName)?.decodeText() ?? '',
    appData: d.lookupMaybe(PDFName.of('NBData'), PDFString, PDFHexString)?.decodeText() ?? '',
    rect: { x: 0, y: 0, w: 0, h: 0 }, color: '#ff0000', interior: null, opacity: 1, borderWidth: 1, contents: '', author: '', cloudy: false, da: '', flags: 4, vertices: [], ink: [], line: null, link: null,
  }));
  const extras = await readPdfExtras(bytes);
  assert.ok(extras);
  return importAnnotations(0, list, () => null, extras);
}

test('a turned arc saved and opened again keeps its turn, and the turn adds nothing but our own data', async () => {
  // A quarter turn about (10, 5), as above, moved onto the page.
  const quarter = { ...semicircle(), ...turnedPoints(semicircle(), 90) };
  const m = { ...quarter, ...transformMarkup(quarter, { a: 1, b: 0, c: 0, d: 1, e: 100, f: 100 }) };
  assert.equal(m.pointsTurn, 90);
  const bytes = await saved([m], 'turned three-point arc');
  const opened = await reopened(bytes);
  assert.equal(opened.markups.length, 1);
  const back = opened.markups[0]!;
  assert.equal(back.pointsTurn, 90);
  assert.deepEqual(back.points, m.points);

  // The same arc with no turn kept is written with the same annotation, our own data aside.
  const plain = await saved([{ ...m, pointsTurn: undefined }], 'unturned three-point arc');
  const keys = async (b: Uint8Array) => {
    const [first] = await annotationDicts(b);
    assert.ok(first);
    first.d.delete(PDFName.of('NBData'));
    return first.d.toString();
  };
  assert.equal(await keys(bytes), await keys(plain));

  // Saved again unchanged, it is written back exactly as it was.
  const again = await saved(opened.markups, 'turned arc saved unchanged', bytes, opened.imported);
  assert.deepEqual((await annotationDicts(again)).map(({ d }) => d.toString()), (await annotationDicts(bytes)).map(({ d }) => d.toString()));
});
