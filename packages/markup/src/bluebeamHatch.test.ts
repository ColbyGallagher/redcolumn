import { test } from 'node:test';
import assert from 'node:assert/strict';
import { degrees, PDFDict, PDFDocument, PDFName, PDFRawStream, PDFRef, PDFString } from 'pdf-lib';
import { decodePdfStream } from './inflateBounded.ts';
import { exportWithAnnotations } from './export.ts';
import { importAnnotations, type ImportableAnnotation } from './import.ts';
import { readPdfExtras } from './pdfExtras.ts';
import type { HatchElement } from './hatches.ts';
import type { Markup } from './model.ts';
import { assertValidPdf } from '../test/qpdf.ts';

/** Tile content streams in PDF user space (y up), the way a hatched annotation's /Pattern holds them. */
const DIAGONAL_DOWN = '0 0 1 RG 1 w -1 19.00001 m 19.00001 -1 l -1 1 m 1 -1 l 17 19.00001 m 19.00001 17 l S';
const HORIZONTAL = '0 0 1 RG 1 w -1 13.5 m 19.00001 13.5 l -1 4.5 m 19.00001 4.5 l S';
/** One 2 pt line a quarter of the way up a 12 pt tile: no Standard hatch. */
const STRIPE = '0 0 1 RG 2 w 0 3 m 12 3 l S';
const circle = (x: number, y: number) =>
  `${x + 0.5} ${y} m ${x + 0.5} ${y + 0.276} ${x + 0.276} ${y + 0.5} ${x} ${y + 0.5} c ${x - 0.276} ${y + 0.5} ${x - 0.5} ${y + 0.276} ${x - 0.5} ${y} c ` +
  `${x - 0.5} ${y - 0.276} ${x - 0.276} ${y - 0.5} ${x} ${y - 0.5} c ${x + 0.276} ${y - 0.5} ${x + 0.5} ${y - 0.276} ${x + 0.5} ${y} c h`;
/** The 10% Dots tile: a 4.5 pt lattice of 1 pt dots, and the same lattice shifted by half a step. */
const DOTS10 = (() => {
  const dots: string[] = [];
  for (let i = 0; i <= 4; i++) for (let j = 0; j <= 4; j++) dots.push(circle(i * 4.5, j * 4.5));
  for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) dots.push(circle((i + 0.5) * 4.5, (j + 0.5) * 4.5));
  return `0 0 1 RG 1 w ${dots.join(' ')} f`;
})();

interface Shape {
  subtype: 'Square' | 'Circle' | 'Polygon';
  name: string;
  content: string;
  size?: number;
}

async function file(shapes: Shape[], rotate = 0) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([400, 400]);
  page.setRotation(degrees(rotate));
  const ctx = doc.context;
  const refs = shapes.map((s) => {
    const size = s.size ?? 18;
    const pattern = ctx.register(
      ctx.flateStream(s.content, { Type: 'Pattern', PatternType: 1, PaintType: 1, TilingType: 1, Matrix: [1, 0, 0, 1, 0, 0], BBox: [0, 0, size, size], XStep: size, YStep: size, Resources: {} }),
    );
    return ctx.register(
      ctx.obj({
        Type: 'Annot',
        Subtype: s.subtype,
        Rect: [100, 100, 220, 180],
        ...(s.subtype === 'Polygon' ? { Vertices: [100, 100, 220, 100, 160, 180] } : { RD: [0.5, 0.5, 0.5, 0.5] }),
        C: [1, 0, 0],
        F: 4,
        Pattern: pattern,
        PatternName: PDFString.of(s.name),
        PatternColor: [0, 0, 1],
      }),
    );
  });
  page.node.set(PDFName.of('Annots'), ctx.obj(refs));
  return { bytes: await doc.save(), refs };
}

async function imported(shapes: Shape[], rotate = 0) {
  const { bytes, refs } = await file(shapes, rotate);
  const annots: ImportableAnnotation[] = refs.map((ref: PDFRef, index) => ({
    index,
    objectNumber: ref.objectNumber,
    subtype: shapes[index]!.subtype,
    rect: { x: 100, y: 220, w: 120, h: 80 },
    color: '#ff0000',
    interior: null,
    opacity: 1,
    borderWidth: 1,
    contents: '',
    author: 'Sam',
    intent: '',
    cloudy: false,
    da: '',
    appData: '',
    flags: 4,
    vertices: [],
    ink: [],
    line: null,
    link: null,
  }));
  const extras = await readPdfExtras(bytes);
  assert.ok(extras);
  return { bytes, markups: importAnnotations(0, annots, () => null, extras).markups };
}

async function save(bytes: Uint8Array, markups: Markup[]) {
  const out = await exportWithAnnotations(bytes.slice().buffer as ArrayBuffer, markups, { imported: { 0: markups.map((_, i) => i) } });
  assertValidPdf(out, 'saved hatched shapes');
  const doc = await PDFDocument.load(out);
  return { doc, dicts: doc.getPage(0).node.Annots()!.asArray().map((r) => doc.context.lookup(r, PDFDict)) };
}

const decoded = (s: PDFRawStream) => Buffer.from(decodePdfStream(s)).toString('latin1');
const moved = (m: Markup): Markup => ({ ...m, points: m.points.map(([x, y]) => [x + 10, y + 10] as [number, number]) });
const lines = (m: Markup) => (m.style.hatchSpec?.elements ?? []).filter((e): e is Extract<HatchElement, { type: 'line' }> => e.type === 'line');

test("a Bluebeam shape's hatch is imported on every closed shape, in its pattern colour", async () => {
  const { markups } = await imported([
    { subtype: 'Square', name: 'Diagonal Down', content: DIAGONAL_DOWN },
    { subtype: 'Circle', name: 'Horizontal', content: HORIZONTAL },
    { subtype: 'Polygon', name: '10% Dots', content: DOTS10 },
  ]);
  assert.deepEqual(
    markups.map((m) => [m.type, m.style.hatch, m.style.hatchColor, m.style.fill]),
    [
      ['rect', 'diagonalDown', '#0000ff', null],
      ['ellipse', 'horizontal', '#0000ff', null],
      ['polygon', 'dots10', '#0000ff', null],
    ],
  );
});

test("a pattern that is no Standard hatch keeps its own tile, whatever its name", async () => {
  const { markups } = await imported([{ subtype: 'Square', name: 'Sample Stripe', content: STRIPE, size: 12 }]);
  const { style } = markups[0]!;
  assert.equal(style.hatch, 'set:Bluebeam/Sample Stripe');
  assert.deepEqual(style.hatchSpec, { scaleX: 1, scaleY: 1, size: 12, lineWidth: 2, elements: [{ type: 'line', x1: 0, y1: 0.25, x2: 1, y2: 0.25 }] });
});

test('the pattern stream decides the geometry when it disagrees with its name', async () => {
  const { markups } = await imported([{ subtype: 'Square', name: 'Horizontal', content: DIAGONAL_DOWN }]);
  assert.equal(markups[0]!.style.hatch, 'set:Bluebeam/Horizontal');
  assert.equal(lines(markups[0]!).length, 3);
});

test('on a sheet turned 270°, horizontal hatch lines run up the page, as the sheet turns them', async () => {
  const { markups } = await imported([{ subtype: 'Square', name: 'Horizontal', content: HORIZONTAL }], 270);
  assert.equal(markups[0]!.style.hatch, 'set:Bluebeam/Horizontal');
  const drawn = lines(markups[0]!);
  assert.equal(drawn.length, 2);
  for (const l of drawn) assert.equal(l.x1, l.x2);
  assert.deepEqual(drawn.map((l) => l.x1).sort(), [0.25, 0.75]);
});

test('unchanged hatched shapes are saved exactly as they were', async () => {
  const { bytes, markups } = await imported([
    { subtype: 'Square', name: 'Diagonal Down', content: DIAGONAL_DOWN },
    { subtype: 'Polygon', name: 'Sample Stripe', content: STRIPE, size: 12 },
  ]);
  const before = await PDFDocument.load(bytes);
  const original = before.getPage(0).node.Annots()!.asArray().map((r) => before.context.lookup(r, PDFDict).toString());
  const { dicts } = await save(bytes, markups);
  assert.deepEqual(dicts.map((d) => d.toString()), original);
});

for (const rotate of [0, 90, 180, 270]) {
  test(`a moved hatched shape is saved with its pattern the same way up (sheet turned ${rotate}°)`, async () => {
    const { bytes, markups } = await imported([{ subtype: 'Square', name: 'Diagonal Down', content: DIAGONAL_DOWN }], rotate);
    const { dicts } = await save(bytes, markups.map(moved));
    const annot = dicts[0]!;
    assert.equal(annot.lookup(PDFName.of('PatternName'), PDFString).decodeText(), 'Diagonal Down');
    const appearance = annot.lookup(PDFName.of('AP'), PDFDict).lookup(PDFName.of('N')) as PDFRawStream;
    const shown = appearance.dict.lookup(PDFName.of('Resources'), PDFDict).lookup(PDFName.of('Pattern'), PDFDict).lookup(PDFName.of('P0')) as PDFRawStream;
    for (const pattern of [annot.lookup(PDFName.of('Pattern')) as PDFRawStream, shown]) {
      // The long diagonal still falls from the tile's top left to its bottom right in user space
      // (either end first).
      assert.match(decoded(pattern), /(?<![\d.])(-1 19 m 19 -1|19 -1 m -1 19) l/);
    }
  });
}

test('taking the hatch off an imported shape removes its pattern keys', async () => {
  const { bytes, markups } = await imported([{ subtype: 'Square', name: 'Diagonal Down', content: DIAGONAL_DOWN }]);
  const { dicts } = await save(
    bytes,
    markups.map((m) => ({ ...m, style: { ...m.style, hatch: undefined } })),
  );
  for (const key of ['Pattern', 'PatternName', 'PatternColor']) assert.equal(dicts[0]!.has(PDFName.of(key)), false, key);
});

test('a pattern that cannot be read stays on the annotation when the shape is edited', async () => {
  // A filled square is nothing a hatch tile of ours can draw.
  const { bytes, markups } = await imported([{ subtype: 'Square', name: 'Blocks', content: '0 0 9 9 re f' }]);
  assert.equal(markups[0]!.style.hatch, undefined);
  const { dicts } = await save(bytes, markups.map(moved));
  assert.equal(dicts[0]!.lookup(PDFName.of('PatternName'), PDFString).decodeText(), 'Blocks');
  assert.ok(dicts[0]!.has(PDFName.of('Pattern')));
});
