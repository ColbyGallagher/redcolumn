/**
 * Markups are drawn as Bluebeam Revu draws them: where a shape's border sits, flat line ends and
 * pointed corners, and the size of line endings. The expected values are Revu's rules applied to
 * made-up shapes.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFRawStream } from 'pdf-lib';
import { decodePdfStream } from './inflateBounded.ts';
import { exportWithAnnotations } from './export.ts';
import { importAnnotations } from './import.ts';
import { markupShape } from './geometry.ts';
import { markupBounds, type Markup, type MarkupStyle, type MarkupType, type Point } from './model.ts';
import { readPdfExtras } from './pdfExtras.ts';
import { drawMarkup } from './render.ts';
import type { LineEnding } from './style.ts';
import { assertValidPdf } from '../test/qpdf.ts';

const blank = { rect: { x: 0, y: 0, w: 0, h: 0 }, color: null, interior: null, opacity: 1, borderWidth: 1, author: '', intent: '', cloudy: false, da: '', appData: '', flags: 4, vertices: [], ink: [], line: null, link: null, contents: '' };

/** The markups read from a 400 × 400 page holding these annotations, without any data of ours. */
async function importDicts(annots: Record<string, unknown>[]): Promise<Markup[]> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([400, 400]);
  const refs = annots.map((a, i) => doc.context.register(doc.context.obj({ Type: 'Annot', NM: PDFHexString.fromText(`A${i}`), C: [1, 0, 0], ...a } as never)));
  page.node.set(PDFName.of('Annots'), doc.context.obj(refs));
  const extras = (await readPdfExtras(await doc.save()))!;
  const list = refs.map((r, index) => ({ ...blank, index, objectNumber: r.objectNumber, subtype: String(annots[index]!.Subtype), intent: String(annots[index]!.IT ?? '') }));
  return importAnnotations(0, list, () => null, extras).markups;
}

const near = (actual: readonly (readonly number[])[], expected: readonly (readonly number[])[], what: string) => {
  assert.equal(actual.length, expected.length, `${what}: ${JSON.stringify(actual)}`);
  actual.forEach((p, i) => p.forEach((v, k) => assert.ok(Math.abs(v - expected[i]![k]!) < 0.01, `${what}: ${JSON.stringify(actual)} should be ${JSON.stringify(expected)}`)));
};

const markup = (type: MarkupType, points: Point[], style: Partial<MarkupStyle> = {}, extra: Partial<Markup> = {}): Markup => ({
  id: `${type}-1`,
  type,
  pageIndex: 0,
  points,
  style: { stroke: '#ff0000', fill: null, width: 1, opacity: 1, ...style },
  status: 'none',
  author: 'Pat',
  createdAt: 1,
  modifiedAt: 1,
  ...extra,
});

// /Rect less /RD is the outer edge of the border, so its middle is half the width further in.
test("a Square or Circle's border sits inside /Rect less /RD, as Revu draws it, thick or thin", async () => {
  const border = (w: number) => ({ BS: { W: w, S: 'S' }, RD: [w / 2, w / 2, w / 2, w / 2] });
  const [thick, thin, oval, arc, bare] = await importDicts([
    { Subtype: 'Square', Rect: [100, 100, 220, 180], ...border(6) },
    { Subtype: 'Square', Rect: [10, 10, 50, 40], ...border(1) },
    { Subtype: 'Circle', Rect: [100, 200, 220, 280], ...border(8), IC: [1, 0, 0] },
    { Subtype: 'Circle', IT: 'CircleArc', Rect: [250, 100, 370, 180], Angle1: 90, Angle2: 180, ...border(6) },
    // No /RD: the border is drawn just inside /Rect.
    { Subtype: 'Square', Rect: [250, 200, 370, 280], BS: { W: 6, S: 'S' } },
  ]);
  near(thick!.points, [[106, 226], [214, 294]], 'thick square');
  near(thin!.points, [[11, 361], [49, 389]], 'thin square');
  near(oval!.points, [[108, 128], [212, 192]], 'circle');
  assert.equal(arc!.type, 'ellipticalArc');
  near(arc!.points, [[256, 226], [364, 294]], 'arc');
  near(bare!.points, [[253, 123], [367, 197]], 'no /RD');
});

test("a turned Square's border sits inside its box before the turn", async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([400, 400]);
  const ap = doc.context.register(doc.context.stream('', { Type: 'XObject', Subtype: 'Form', BBox: [100, 100, 220, 180] }));
  const ref = doc.context.register(doc.context.obj({ Type: 'Annot', Subtype: 'Square', NM: PDFHexString.fromText('T'), C: [1, 0, 0], BS: { W: 6, S: 'S' }, RD: [3, 3, 3, 3], Rotation: 90, Rect: [120, 80, 200, 200], AP: { N: ap } }));
  page.node.set(PDFName.of('Annots'), doc.context.obj([ref]));
  const extras = (await readPdfExtras(await doc.save()))!;
  const [m] = importAnnotations(0, [{ ...blank, index: 0, objectNumber: ref.objectNumber, subtype: 'Square' }], () => null, extras).markups;
  assert.equal(m!.rotation, 90);
  // 120 × 80 less 6 each side, about the middle (160, 140) of /Rect: 260 down the page.
  near(m!.points, [[106, 226], [214, 294]], 'turned square');
});

/** The annotations a save writes for these markups on a blank 400 × 400 page. */
async function saved(markups: Markup[]) {
  const doc = await PDFDocument.create();
  doc.addPage([400, 400]);
  const bytes = await exportWithAnnotations((await doc.save()).slice().buffer as ArrayBuffer, markups);
  await assertValidPdf(bytes);
  const out = await PDFDocument.load(bytes);
  const annots = out.getPage(0).node.Annots()!;
  return markups.map((_, i) => {
    const dict = annots.lookup(i, PDFDict);
    const nums = (key: string) => dict.lookup(PDFName.of(key), PDFArray).asArray().map((n) => (n as PDFNumber).asNumber());
    const ap = dict.lookup(PDFName.of('AP'), PDFDict).lookup(PDFName.of('N')) as PDFRawStream;
    return { dict, nums, content: Buffer.from(decodePdfStream(ap)).toString('latin1') };
  });
}

test('a rectangle, ellipse or arc is saved where Revu draws it, and reads back the same size', async () => {
  const points: Point[] = [[100, 100], [200, 160]];
  const list = [
    markup('rect', points, { width: 6 }),
    markup('ellipse', points, { width: 6 }, { id: 'e' }),
    markup('ellipticalArc', points, { width: 6 }, { id: 'a', arcAngles: [0, 90] }),
  ];
  const out = await saved(list);
  for (const { dict, nums } of out) {
    // As Revu writes them: /Rect a whole width outside the middle of the border, /RD half of it.
    near([nums('Rect')], [[94, 234, 206, 306]], 'Rect');
    near([nums('RD')], [[3, 3, 3, 3]], 'RD');
    dict.delete(PDFName.of('NBData'));
  }
  const again = await importDicts(
    out.map(({ dict, nums }, i) => ({
      Subtype: ['Square', 'Circle', 'Circle'][i]!,
      ...(i === 2 ? { IT: 'CircleArc', Angle1: (dict.lookup(PDFName.of('Angle1')) as PDFNumber).asNumber(), Angle2: (dict.lookup(PDFName.of('Angle2')) as PDFNumber).asNumber() } : {}),
      Rect: nums('Rect'),
      RD: nums('RD'),
      BS: { W: 6, S: 'S' },
    })),
  );
  for (const m of again) near(m.points, points, m.type);
});

test('lines are saved and drawn with flat ends and pointed corners; ink and clouds as Revu rounds them', async () => {
  const path: Point[] = [[100, 100], [200, 100], [150, 180]];
  const cases: [MarkupType, string, CanvasLineCap, CanvasLineJoin][] = [
    ['rect', '0 J 0 j', 'butt', 'miter'],
    ['polyline', '0 J 0 j', 'butt', 'miter'],
    ['polygon', '0 J 0 j', 'butt', 'miter'],
    ['arc', '0 J 0 j', 'butt', 'miter'],
    ['pen', '1 J 1 j', 'round', 'round'],
    ['highlighter', '1 J 1 j', 'round', 'round'],
    ['polygonCloud', '0 J 1 j', 'butt', 'round'],
  ];
  const markups = cases.map(([type]) => markup(type, type === 'rect' ? path.slice(0, 2).map(([x, y], i): Point => [x, y + i * 50]) : path, { width: 6 }));
  const out = await saved(markups);
  cases.forEach(([type, ops, cap, join], i) => {
    assert.ok(out[i]!.content.includes(`${ops} 10 M`), `${type}: ${out[i]!.content}`);
    assert.deepEqual(strokes(markups[i]!).at(-1), { cap, join }, type);
  });
});

test('a dotted line keeps round ends, without which its dots would not show', async () => {
  const m = markup('rect', [[10, 10], [100, 80]], { width: 4, dash: 'dotted' });
  assert.deepEqual(strokes(m), [{ cap: 'round', join: 'miter' }]);
  const [out] = await saved([m]);
  assert.match(out!.content, /1 J\n/);
  // Read back from the standard keys alone, the dots arrive as a dash array with no length.
  const read = markup('rect', [[10, 10], [100, 80]], { width: 4, dash: 'dotted', dashArray: [0, 10] });
  assert.deepEqual(strokes(read), [{ cap: 'round', join: 'miter' }]);
  const [again] = await saved([read]);
  assert.match(again!.content, /1 J\n/);
});

/** The cap and join in force at each stroke when a markup is drawn on a canvas. */
function strokes(m: Markup): { cap: unknown; join: unknown }[] {
  const seen: { cap: unknown; join: unknown }[] = [];
  const stack: Record<string, unknown>[] = [];
  const state: Record<string, unknown> = { lineCap: 'butt', lineJoin: 'miter' };
  const ctx = new Proxy(state, {
    get(target, key: string) {
      if (key === 'save') return () => stack.push({ ...target });
      if (key === 'restore') return () => Object.assign(target, stack.pop());
      if (key === 'stroke') return () => seen.push({ cap: target.lineCap, join: target.lineJoin });
      if (key === 'measureText') return () => ({ width: 10 });
      if (key === 'getTransform') return undefined;
      return key in target ? target[key] : () => {};
    },
  });
  drawMarkup(ctx as unknown as CanvasRenderingContext2D, m);
  return seen;
}

// Revu's line endings grow with the line width: arrow sides 9 widths long at 30° to the line; circles,
// squares, diamonds and butts reaching 3 widths from the end; slashes 4.5 widths each way.
test('line endings are the size Revu draws them at every width', () => {
  for (const w of [0.5, 1, 4]) {
    const ending = (kind: LineEnding, type: MarkupType = 'line') => {
      const parts = markupShape(markup(type, [[0, 0], [200, 0]], { width: w, startCap: 'none', endCap: kind }));
      const pts = parts[1]!.path.flatMap((c) => (c.length > 1 ? [[c.at(-2) as number, c.at(-1) as number]] : []));
      const xs = pts.map((p) => p[0]!);
      const ys = pts.map((p) => p[1]!);
      return { part: parts[1]!, shaft: parts[0]!.path, box: [Math.min(...xs) - 200, Math.max(...xs) - 200, Math.min(...ys), Math.max(...ys)] };
    };
    const box = (kind: LineEnding, expected: number[], type?: MarkupType) => near([ending(kind, type).box], [expected.map((v) => v * w)], `${kind} at width ${w}`);
    const back = 9 * Math.cos(Math.PI / 6);
    for (const kind of ['openArrow', 'closedArrow', 'filledArrow'] as const) box(kind, [-back, 0, -4.5, 4.5]);
    for (const kind of ['reverseOpenArrow', 'reverseClosedArrow', 'filledReverseArrow'] as const) box(kind, [0, back, -4.5, 4.5]);
    for (const kind of ['circle', 'filledCircle', 'square', 'filledSquare', 'diamond', 'filledDiamond'] as const) box(kind, [-3, 3, -3, 3]);
    box('tick', [0, 0, -3, 3]);
    box('slash', [-4.5, 4.5, -4.5, 4.5]);
    // A measurement's arrowheads are the same size as an arrow's.
    box('filledArrow', [-back, 0, -4.5, 4.5], 'length');
    // A filled arrowhead is outlined too, and the line runs on to its point, as Revu draws it.
    const filled = ending('filledArrow');
    assert.equal(filled.part.stroke, true);
    assert.deepEqual(filled.shaft.at(-1), ['L', 200, 0]);
  }
});

test("a markup's bounds hold its pointed corners, so a saved appearance does not cut them off", () => {
  // A corner of 21.8°: its point reaches 5 / sin(10.9°) = 26.44 past it, 25.97 of that to the right.
  const b = markupBounds(markup('polyline', [[0, 0], [100, 0], [0, 40]], { width: 10 }));
  assert.ok(b.x + b.w >= 125.9, `${b.x + b.w}`);
  // Sharper than the miter limit of 10 the corner is cut off flat, and needs no more room.
  const flat = markupBounds(markup('polyline', [[0, 0], [100, 0], [0, 10]], { width: 10 }));
  assert.ok(flat.x + flat.w <= 106, `${flat.x + flat.w}`);
});

test("an imported Bluebeam rectangle is written back as it was, and keeps its size when moved and reopened", async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([400, 400]);
  const ref = doc.context.register(doc.context.obj({ Type: 'Annot', Subtype: 'Square', NM: PDFHexString.fromText('R1'), C: [1, 0, 0], BS: { W: 6, S: 'S' }, RD: [3, 3, 3, 3], Rect: [100, 100, 220, 180] }));
  page.node.set(PDFName.of('Annots'), doc.context.obj([ref]));
  const bytes = await doc.save();
  const read = async (file: Uint8Array) => (await readPdfExtras(file))!;
  const [m] = importAnnotations(0, [{ ...blank, index: 0, objectNumber: ref.objectNumber, subtype: 'Square' }], () => null, await read(bytes)).markups;
  const save = async (markup: Markup) => {
    const out = await exportWithAnnotations(bytes.slice().buffer as ArrayBuffer, [markup], { imported: { 0: [0] } });
    await assertValidPdf(out);
    const loaded = await PDFDocument.load(out);
    return loaded.getPage(0).node.Annots()!.lookup(0, PDFDict);
  };
  const original = (await PDFDocument.load(bytes)).getPage(0).node.Annots()!.lookup(0, PDFDict);
  assert.equal((await save(m!)).toString(), original.toString());

  const moved = await save({ ...m!, points: m!.points.map(([x, y]): Point => [x + 10, y]) });
  const nums = (key: string) => moved.lookup(PDFName.of(key), PDFArray).asArray().map((n) => (n as PDFNumber).asNumber());
  near([nums('Rect')], [[110, 100, 230, 180]], 'Rect');
  near([nums('RD')], [[3, 3, 3, 3]], 'RD');
});
