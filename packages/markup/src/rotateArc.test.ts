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

test("a mirror sends a turned arc’s grip to the mirror image of its old side", () => {
  // The quarter-turned arc: points (5, -5), (15, 5), (5, 15), middle (10, 5), grip east at (34, 5).
  const m = { ...semicircle(), ...turnedPoints(semicircle(), 90) };
  // Across the vertical line x = 50: x goes to 100 - x, so the arc bulges west, to x = 85, and its middle
  // is (90, 5). Its grip, east of the arc before, is west of it now: its offset (24, 0) from the middle
  // becomes (-24, 0) and its stem's (6, 0) becomes (-6, 0). A turn of 270 (90 anticlockwise) says so.
  const across = { a: -1, b: 0, c: 0, d: 1, e: 100, f: 0 };
  const mirrored = { ...m, ...transformMarkup(m, across) };
  assert.deepEqual(mirrored.points, [[95, -5], [85, 5], [95, 15]]);
  assert.equal(mirrored.pointsTurn, 270);
  const knob = rotateHandle(mirrored, 1);
  assert.ok(knob);
  assert.ok(near(knob.at, [66, 5]), `${knob.at}`);
  assert.ok(near(knob.stem, [84, 5]), `${knob.stem}`);
  assert.ok(near(rotationCentre(mirrored), [90, 5]));

  // An arc that was never turned, mirrored across a vertical line, keeps its grip above it: it is still unturned.
  assert.equal(transformMarkup(semicircle(), across).pointsTurn, undefined);
  // Across the horizontal line y = 200 (y goes to 400 - y), its bulge now points down, and its grip
  // goes below it, on the mirror image of its old side: a turn of 180.
  const flipped = { ...semicircle(), ...transformMarkup(semicircle(), { a: 1, b: 0, c: 0, d: -1, e: 0, f: 400 }) };
  assert.deepEqual(flipped.points, [[0, 390], [10, 400], [20, 390]]);
  assert.equal(flipped.pointsTurn, 180);
  // Its middle is (10, 395); its grip, 24 above the middle before, is 24 below it now, and its stem 6 below.
  const below = rotateHandle(flipped, 1);
  assert.ok(below);
  assert.ok(near(below.at, [10, 419]), `${below.at}`);
  assert.ok(near(below.stem, [10, 401]), `${below.stem}`);
  // A turn of 30 mirrored across a vertical line leans the other way: 360 - 30.
  const thirty = { ...semicircle(), ...turnedPoints(semicircle(), 30) };
  assert.ok(near([transformMarkup(thirty, across).pointsTurn!], [330]));
});

test("a turn that is not a quarter adds to a turned arc’s turn, about the same middle", () => {
  const thirty = { ...semicircle(), ...turnedPoints(semicircle(), 30) };
  // A quarter turn about the origin sends the frame's x-axis, at 30 degrees, to 120.
  const quarter = transformMarkup(thirty, { a: 0, b: 1, c: -1, d: 0, e: 0, f: 0 });
  assert.ok(near([quarter.pointsTurn!], [120]), `${quarter.pointsTurn}`);
  // 45 degrees clockwise about the arc's middle (10, 5): (x, y) goes to (10, 5) + R45 (x - 10, y - 5).
  const q = Math.SQRT1_2;
  const about = { a: q, b: q, c: -q, d: q, e: 10 - q * 10 + q * 5, f: 5 - q * 10 - q * 5 };
  const turned = { ...thirty, ...transformMarkup(thirty, about) };
  assert.ok(near([turned.pointsTurn!], [75]), `${turned.pointsTurn}`);
  assert.ok(near(rotationCentre(turned), [10, 5]), `${rotationCentre(turned)}`);
  // It is where the grip would have put it, 75 degrees from the start: the arc's offsets from its middle
  // (-10, 5), (0, -5), (10, 5) turned 75 degrees, cos 75 = 0.258819, sin 75 = 0.965926.
  const c = 0.2588190451;
  const s = 0.9659258263;
  const want = [[-10, 5], [0, -5], [10, 5]].map(([x, y]) => [10 + x! * c - y! * s, 5 + x! * s + y! * c]);
  turned.points.forEach((p, i) => assert.ok(near(p, want[i]!), `${p} vs ${want[i]}`));
  // Turning to 75 with the grip lands the same: the rest of the frame agrees with the points.
  turnedPoints(semicircle(), 75).points.forEach((p, i) => assert.ok(near(p, want[i]!), `${p}`));
});

test('a saved turn that is not a number is dropped when the arc is opened, so its middle is not NaN', () => {
  const [a, b, c]: Point[] = [[0, 10], [10, 0], [20, 10]];
  const data = { ...semicircle(), pointsTurn: 'x' as unknown as number };
  const open = (appData: string) =>
    importAnnotations(0, [{ index: 0, subtype: 'PolyLine', intent: '', appData, rect: { x: 0, y: 0, w: 20, h: 10 }, color: '#ff0000', interior: null, opacity: 1, borderWidth: 1, contents: '', author: '', cloudy: false, da: '', flags: 4, vertices: [], ink: [], line: null, link: null }], () => null).markups[0]!;
  const bad = open(JSON.stringify(data));
  assert.equal(bad.pointsTurn, undefined);
  assert.deepEqual(bad.points, [a, b, c]);
  assert.ok(near(rotationCentre(bad), [10, 5]), `${rotationCentre(bad)}`);
  assert.equal(open(JSON.stringify({ ...data, pointsTurn: 90 })).pointsTurn, 90);
  assert.equal(open(JSON.stringify({ ...data, pointsTurn: null })).pointsTurn, undefined);
});
