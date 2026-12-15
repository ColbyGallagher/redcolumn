import { test } from 'node:test';
import assert from 'node:assert/strict';
import { degrees, PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFRef } from 'pdf-lib';
import { exportWithAnnotations, applyMatrix } from './export.ts';
import { importAnnotations, type ImportableAnnotation } from './import.ts';
import { countMarkerTurn, markupShape } from './geometry.ts';
import { readPdfExtras } from './pdfExtras.ts';
import { MarkupStore } from './store.ts';
import { planPageOps } from './pages.ts';
import type { Markup, Point } from './model.ts';
import { assertValidPdf } from '../test/qpdf.ts';

const text = (s: string) => PDFHexString.fromText(s);

/** A user-space offset (y up) turned `quarters` quarter turns anticlockwise. */
const turn = ([x, y]: Point, quarters: number): Point => {
  let p: Point = [x, y];
  for (let i = 0; i < quarters; i++) p = [-p[1], p[0]];
  return p;
};

/** Revu's check mark drawn upright, as offsets from its middle in user space (radius 9). */
const CHECK: Point[] = [[-9, -0.18], [-6.97, 1.85], [-2.45, -2.67], [6.96, 6.73], [9, 4.71], [-2.44, -6.74]];
const CHECK_AT: Point = [250, 200];
/** The image's middle, width and height before any turn. */
const IMAGE_AT: Point = [120, 150];
const [IW, IH] = [80, 40];

/**
 * A 400 × 400 page shown turned `rotate` degrees, with a Revu image markup and a check count whose
 * geometry is turned `drawn` degrees anticlockwise in user space: 0 for markups that turned with
 * their sheet, `rotate` for ones placed upright on the turned sheet. Neither has a rotation key.
 */
async function file(rotate: number, drawn: number) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([400, 400]);
  page.setRotation(degrees(rotate));
  const ctx = doc.context;
  const q = drawn / 90;
  const image = ctx.register(ctx.flateStream(new Uint8Array([255, 0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0]), { Type: 'XObject', Subtype: 'Image', Width: 2, Height: 2, ColorSpace: 'DeviceRGB', BitsPerComponent: 8 }));
  const [w, h] = q % 2 ? [IH, IW] : [IW, IH];
  const rect = [IMAGE_AT[0] - w / 2, IMAGE_AT[1] - h / 2, IMAGE_AT[0] + w / 2, IMAGE_AT[1] + h / 2];
  // The image's unit square: its right and top edges turned, from the corner that was bottom left.
  const right = turn([IW, 0], q);
  const top = turn([0, IH], q);
  const corner = turn([-IW / 2, -IH / 2], q);
  const cm = [...right, ...top, IMAGE_AT[0] + corner[0], IMAGE_AT[1] + corner[1]];
  const ap = ctx.register(ctx.flateStream(`q ${cm.join(' ')} cm /Image Do Q`, { Type: 'XObject', Subtype: 'Form', BBox: rect, Matrix: [1, 0, 0, 1, -rect[0]!, -rect[1]!], Resources: { XObject: { Image: image } } }));
  const picture = ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Square', IT: 'SquareImage', Subj: text('Image'), NM: text('PIC'), C: [1, 0, 0], BS: { W: 0 }, RD: [0, 0, 0, 0], Rect: rect, Image: image, AP: { N: ap } }));
  const verts = CHECK.map((p) => turn(p, q)).flatMap(([x, y]) => [CHECK_AT[0] + x, CHECK_AT[1] + y]);
  const count = ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Polygon', IT: 'PolygonCount', CountStyle: 'Checkmark', NM: text('TICK'), C: [1, 0, 0], IC: [1, 0, 0], BS: { W: 0 }, Vertices: verts, Rect: [CHECK_AT[0] - 12, CHECK_AT[1] - 12, CHECK_AT[0] + 12, CHECK_AT[1] + 12] }));
  page.node.set(PDFName.of('Annots'), ctx.obj([picture, count]));
  return { bytes: await doc.save(), refs: [picture, count], verts };
}

async function imported(rotate: number, drawn: number) {
  const made = await file(rotate, drawn);
  const extras = (await readPdfExtras(made.bytes))!;
  const base = { rect: { x: 0, y: 0, w: 0, h: 0 }, color: '#ff0000', interior: null, opacity: 1, borderWidth: 0, contents: '', author: 'Pat', cloudy: false, da: '', appData: '', flags: 4, vertices: [], ink: [], line: null, link: null };
  const annots: ImportableAnnotation[] = [
    { ...base, index: 0, objectNumber: made.refs[0]!.objectNumber, subtype: 'Square', intent: 'SquareImage' },
    { ...base, index: 1, objectNumber: made.refs[1]!.objectNumber, subtype: 'Polygon', intent: 'PolygonCount' },
  ];
  const { markups } = importAnnotations(0, annots, () => null, extras);
  const matrix = extras.pages[0]!.matrix;
  return { ...made, markups, matrix, image: markups.find((m) => m.type === 'image')!, count: markups.find((m) => m.type === 'count')! };
}

/** The corners of the check mark as we draw it. */
const drawnCheck = (m: Markup) => markupShape(m)[0]!.path.flatMap((c) => (c[0] === 'Z' ? [] : [[c[1], c[2]] as Point]));
const close = (a: readonly number[], b: readonly number[], eps: number, what: string) => {
  assert.equal(a.length, b.length, what);
  a.forEach((v, i) => assert.ok(Math.abs(v - b[i]!) < eps, `${what}: ${a.join(' ')} is not ${b.join(' ')}`));
};

async function saved(bytes: Uint8Array, markups: Markup[]) {
  const out = await exportWithAnnotations(bytes.slice().buffer as ArrayBuffer, markups, { imported: { 0: [0, 1] } });
  assertValidPdf(out, 'turned image and count');
  const doc = await PDFDocument.load(out);
  const dicts = doc.getPage(0).node.Annots()!.asArray().map((r) => doc.context.lookup(r as PDFRef, PDFDict));
  return { out, dicts, extras: (await readPdfExtras(out))! };
}

const numbers = (d: PDFDict, key: string) => d.lookup(PDFName.of(key), PDFArray).asArray().map((v) => (v as PDFNumber).asNumber());
/** The unit direction of the saved picture's right edge, in user space. */
const pictureRight = (axes: unknown) => {
  const [x, y] = axes as number[];
  const length = Math.hypot(x!, y!);
  return [x! / length, y! / length];
};

for (const rotate of [0, 90, 180, 270]) {
  for (const drawn of new Set([0, rotate])) {
    // What the sheet's turn adds, clockwise, less what the geometry already turns back.
    const shown = (rotate - drawn + 360) % 360;
    const name = `on a ${rotate}° sheet, drawn ${drawn}° in user space`;

    test(`an image and a check count ${name} are shown turned ${shown}°`, async () => {
      const { image, count, verts, matrix } = await imported(rotate, drawn);
      assert.equal(image.rotation ?? 0, shown);
      // The box before its turn keeps the picture's own width and height.
      const [a, b] = image.points as [Point, Point];
      close([Math.abs(b[0] - a[0]), Math.abs(b[1] - a[1])], [IW, IH], 0.01, 'image size');
      close(applyMatrix(matrix, [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]), IMAGE_AT, 0.01, 'image middle');
      assert.equal(count.markerRotation ?? 0, shown);
      // Every corner we draw lands on the corner the file has.
      drawnCheck(count).forEach((p, i) => close(applyMatrix(matrix, p), [verts[2 * i]!, verts[2 * i + 1]!], 0.2, `check corner ${i}`));
    });

    test(`an image and a check count ${name} keep their orientation when moved and saved`, async () => {
      const { bytes, markups, matrix, verts } = await imported(rotate, drawn);
      const before = await PDFDocument.load(bytes);
      const original = before.getPage(0).node.Annots()!.asArray().map((r) => before.context.lookup(r as PDFRef, PDFDict).toString());
      assert.deepEqual((await saved(bytes, markups)).dicts.map(String), original, 'unchanged markups are left as they were');

      const moved = markups.map((m) => ({ ...m, points: m.points.map(([x, y]) => [x + 10, y + 20] as Point) }));
      const { dicts, extras } = await saved(bytes, moved);
      const o = applyMatrix(matrix, [0, 0]);
      const d = applyMatrix(matrix, [10, 20]);
      close(numbers(dicts[1]!, 'Vertices'), verts.map((v, i) => v + (d[i % 2]! - o[i % 2]!)), 0.01, 'moved vertices');
      close(pictureRight(extras.pages[0]!.annots[0]!.APImageAxes), turn([1, 0], drawn / 90), 0.01, 'saved picture');
    });
  }
}

test('a resized turned check count is written with its marker still turned', async () => {
  const { bytes, markups, matrix, count } = await imported(180, 0);
  // A new size cannot reuse the file's vertices, so ours are written: the same check, twice as big.
  const bigger = markups.map((m) => (m === count ? { ...m, style: { ...m.style, arcRadius: 18 } } : m));
  const { dicts } = await saved(bytes, bigger);
  const centre = applyMatrix(matrix, count.points[0]!);
  close(numbers(dicts[1]!, 'Vertices'), CHECK.flatMap(([x, y]) => [centre[0] + 2 * x, centre[1] + 2 * y]), 0.4, 'resized vertices');
});

for (const quarterTurns of [1, 2, 3]) {
  test(`images and counts turn with their page when it is rotated ${quarterTurns * 90}°`, async () => {
    const { bytes, markups, verts } = await imported(0, 0);
    const store = await MarkupStore.open(`turned-${quarterTurns}`, { persist: false });
    try {
      for (const m of markups) store.add(m);
      store.remapPages(planPageOps(1, [{ type: 'rotate', pages: [0], quarterTurns }]), [{ width: 400, height: 400 }]);
      const turned = store.all();
      const image = turned.find((m) => m.type === 'image')!;
      const count = turned.find((m) => m.type === 'count')!;
      assert.equal(image.rotation, quarterTurns * 90);
      assert.equal(count.markerRotation, quarterTurns * 90);

      // Saved over the rotated file, both stay where they were in user space.
      const doc = await PDFDocument.load(bytes);
      doc.getPage(0).setRotation(degrees(quarterTurns * 90));
      const { dicts, extras } = await saved(await doc.save(), turned);
      close(numbers(dicts[1]!, 'Vertices'), verts, 0.01, 'vertices');
      close(numbers(dicts[0]!, 'Rect'), [IMAGE_AT[0] - IW / 2, IMAGE_AT[1] - IH / 2, IMAGE_AT[0] + IW / 2, IMAGE_AT[1] + IH / 2], 1, 'image rect');
      close(pictureRight(extras.pages[0]!.annots[0]!.APImageAxes), [1, 0], 0.01, 'saved picture');
    } finally {
      await store.destroy();
    }
  });
}

test('a symmetric marker, or one that is not ours, is left upright', () => {
  assert.equal(countMarkerTurn('square', [[-1, -1], [1, -1], [1, 1], [-1, 1]]), 0);
  assert.equal(countMarkerTurn('diamond', [[0, 1], [-1, 0], [0, -1], [1, 0]]), 0);
  assert.equal(countMarkerTurn('check', [[0, 0], [10, 0], [10, 10], [0, 10]]), 0);
  // A triangle pointing down is upside down (page space, y down).
  assert.equal(countMarkerTurn('triangle', [[0, 1], [-0.866, -0.5], [0.866, -0.5]]), 180);
});
