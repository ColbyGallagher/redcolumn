import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFString } from 'pdf-lib';
import { exportWithAnnotations } from './export.ts';
import { importAnnotations, type ImportableAnnotation } from './import.ts';
import { markupShape, translated, type PathCmd } from './geometry.ts';
import { readPdfExtras } from './pdfExtras.ts';
import type { Markup, Point } from './model.ts';
import { assertValidPdf } from '../test/qpdf.ts';

// Bluebeam's /I 2 cloud has scallops of radius 8.565 pt, their centres 8.565 / 0.6 apart round the
// outline. This box is 5 steps by 3, so 16 scallops fit it exactly with one on every corner.
const STEP = 14.2747;
const R = 0.6 * STEP;
const W = 5 * STEP;
const H = 3 * STEP;
/** Page 400 × 400: the box is at x 100, y 100 from the top. */
const BOX = { x: 100, y: 100, w: W, h: H };

const base = { rect: { x: 0, y: 0, w: 0, h: 0 }, color: '#ff0000', interior: null, opacity: 1, borderWidth: 1, contents: '', author: 'Pat', intent: 'PolygonCloud', cloudy: true, da: '', appData: '', flags: 4, vertices: [], ink: [], line: null, link: null };

async function cloudFile(name: string) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([400, 400]);
  // As Bluebeam writes a rectangle: from the top left, down the left side first (user space, y up).
  const vertices = [100, 300, 100, 300 - H, 100 + W, 300 - H, 100 + W, 300];
  const cloud = doc.context.register(
    doc.context.obj({ Type: 'Annot', Subtype: 'Polygon', IT: 'PolygonCloud', BE: { S: 'C', I: 2 }, C: [1, 0, 0], NM: PDFString.of(name), Vertices: vertices, Rect: [85, 242, 187, 315] }),
  );
  page.node.set(PDFName.of('Annots'), doc.context.obj([cloud]));
  const bytes = await doc.save();
  const extras = await readPdfExtras(bytes);
  assert.ok(extras);
  const annotation: ImportableAnnotation = { ...base, index: 0, objectNumber: cloud.objectNumber, subtype: 'Polygon' };
  const [markup] = importAnnotations(0, [annotation], () => null, extras).markups;
  assert.ok(markup);
  return { bytes, markup };
}

const ends = (path: PathCmd[]): Point[] => path.flatMap((c): Point[] => (c[0] === 'C' ? [[c[5], c[6]]] : c[0] === 'M' ? [[c[1], c[2]]] : []));
const passes = (points: Point[], [x, y]: Point) => points.some(([px, py]) => Math.hypot(px - x, py - y) < 0.05);

/** Where the scallops' centres should be: every STEP along the box's outline. */
function centres({ x, y }: { x: number; y: number }): Point[] {
  const along = (n: number, f: (i: number) => Point) => Array.from({ length: n }, (_, i) => f(i));
  return [
    ...along(5, (i) => [x + i * STEP, y]),
    ...along(3, (i) => [x + W, y + i * STEP]),
    ...along(5, (i) => [x + W - i * STEP, y + H]),
    ...along(3, (i) => [x, y + H - i * STEP]),
  ];
}

function assertBluebeamScallops(m: Markup, at: { x: number; y: number }) {
  const path = markupShape(m)[0]!.path;
  const points = ends(path);
  // Every point drawn is on one of the 16 circles.
  for (const [px, py] of points) {
    const off = Math.min(...centres(at).map(([cx, cy]) => Math.abs(Math.hypot(px - cx, py - cy) - R)));
    assert.ok(off < 0.05, `(${px}, ${py}) is ${off} pt off every scallop`);
  }
  // Along the top, neighbouring scallops cross half way between their centres...
  const rise = Math.sqrt(R ** 2 - (STEP / 2) ** 2);
  // ...and the left one runs 21.2° further, into the right one, leaving the hook.
  const tip = Math.acos(STEP / 2 / R) - (21.2 * Math.PI) / 180;
  for (let i = 0; i < 5; i++) {
    const cx = at.x + i * STEP;
    assert.ok(passes(points, [cx + STEP / 2, at.y - rise]), `join ${i}`);
    assert.ok(passes(points, [cx + R * Math.cos(tip), at.y - R * Math.sin(tip)]), `hook ${i}`);
  }
}

test("a Bluebeam cloud is drawn with Bluebeam's hooked scallops, at its size and spacing", async () => {
  const { markup } = await cloudFile('QWERTYUIOPASDFGH');
  assert.equal(markup.type, 'cloud');
  assert.equal(markup.style.cloudHooks, true);
  assertBluebeamScallops(markup, BOX);
});

test("another tool's cloud keeps the plain scallops", async () => {
  const { markup } = await cloudFile('cloud-1');
  assert.equal(markup.style.cloudHooks, undefined);
  assert.equal(markup.style.arcRadius, 6);
});

test('an unchanged Bluebeam cloud is saved as it was; a moved one keeps its look when reopened', async () => {
  const { bytes, markup } = await cloudFile('QWERTYUIOPASDFGH');
  const options = { imported: { 0: [0] } };
  const annot = async (saved: Uint8Array) => {
    const doc = await PDFDocument.load(saved);
    return doc.getPage(0).node.Annots()!.lookup(0, PDFDict);
  };

  const same = await exportWithAnnotations(bytes.slice().buffer as ArrayBuffer, [markup], options);
  assert.equal((await annot(same)).toString(), (await annot(bytes)).toString());

  const saved = await exportWithAnnotations(bytes.slice().buffer as ArrayBuffer, [{ ...markup, points: translated(markup, 20, 30) }], options);
  assertValidPdf(saved, 'moved bluebeam cloud');
  const d = await annot(saved);
  assert.equal(d.lookup(PDFName.of('BE'), PDFDict).lookup(PDFName.of('I'), PDFNumber).asNumber(), 2);
  // Bluebeam cuts a cloud off at its Rect, so the scallops must be inside it.
  const [x0, y0, x1, y1] = d.lookup(PDFName.of('Rect'), PDFArray).asArray().map((n) => (n as PDFNumber).asNumber());
  assert.ok(x0! <= 120 - R && x1! >= 120 + W + R && y0! <= 270 - H - R && y1! >= 270 + R, `Rect ${[x0, y0, x1, y1]}`);

  const appData = d.lookup(PDFName.of('NBData'), PDFHexString).decodeText();
  const reopened = importAnnotations(0, [{ ...base, index: 0, subtype: 'Polygon', appData }], () => null).markups[0]!;
  assertBluebeamScallops(reopened, { x: 120, y: 130 });
});
