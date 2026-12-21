import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inflateSync } from 'node:zlib';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFRawStream } from 'pdf-lib';
import { exportWithAnnotations } from './export.ts';
import { markupShape } from './geometry.ts';
import { lineArt, type CustomLine } from './lineStyle.ts';
import { DEFAULT_STYLES, type Markup } from './model.ts';
import { segmentLabels } from './render.ts';

// How Revu lays dashes, line styles and side-length labels out, in page space (y down).

const markup = (type: Markup['type'], points: [number, number][], style: Partial<Markup['style']> = {}): Markup => ({ id: 'm', type, pageIndex: 0, points, style: { ...DEFAULT_STYLES[type], ...style }, status: 'none', author: '', createdAt: 0, modifiedAt: 0 });

/** 9 points wide at size 6. */
const measure = (text: string, _f: string, _b: boolean, _i: boolean, size: number) => text.length * size * 0.5;
const PIPE: CustomLine = { name: 'Pipe', spec: [true, [0, 18, -2, ['ABC', 'Helvetica', 6, false, false, true], -2]] };
const round = (n: number) => Math.round(n * 100) / 100;

test('a rectangle starts at its bottom-left corner and runs along the bottom first, so dashes fall as in Revu', () => {
  const path = markupShape(markup('rect', [[10, 20], [110, 80]]))[0]!.path;
  assert.deepEqual(path, [['M', 10, 80], ['L', 110, 80], ['L', 110, 20], ['L', 10, 20], ['Z']]);
});

test('an ellipse starts at the bottom and runs right first', () => {
  const path = markupShape(markup('ellipse', [[0, 0], [100, 60]]))[0]!.path;
  assert.deepEqual(path[0], ['M', 50, 60]);
  assert.deepEqual(path[1]!.slice(5), [100, 30]);
  assert.deepEqual(path[2]!.slice(5), [50, 0]);
  assert.deepEqual(path[3]!.slice(5), [0, 30]);
  assert.deepEqual(path[4]!.slice(5), [50, 60]);
});

test('text that would run over a corner is left out, and tried again its own width further on', () => {
  // The first text would take 20 to 29, over the corner at 25: it goes at 29 to 38 instead, centred 8.5 down the second leg.
  const art = lineArt([['M', 0, 0], ['L', 25, 0], ['L', 25, 60]], PIPE, 1, measure)!;
  assert.deepEqual([round(art.texts[0]!.x), round(art.texts[0]!.y)], [25, 8.5]);
  // Dashes turn the corner: the first covers 0 to 18, the next 40 to 58.
  const starts = art.stroke.filter((c) => c[0] === 'M').map((c) => [c[1], c[2]]);
  assert.deepEqual(starts.slice(0, 2), [[0, 0], [25, 15]]);
});

test('a symbol over a corner keeps its place, turned the way the line heads where it ends', () => {
  const tick: CustomLine = { name: 'Tick', spec: [true, [0, [5, 5, 1, false, 0, 0, -2, 1, 0, 2]]] };
  // 10 wide each. The one from 10 to 20 has its origin on the corner at 15, and ends going down.
  const art = lineArt([['M', 0, 0], ['L', 15, 0], ['L', 15, 25]], tick, 1, measure)!;
  const ticks = art.stroke.filter((c) => c[0] === 'M').map((c) => [round(c[1]!), round(c[2]!)]);
  assert.deepEqual(ticks, [[5, -2], [17, 0], [17, 10], [17, 20]]);
});

test('a symbol the line ends part way through is drawn only if its origin is at its start', () => {
  const fromStart: CustomLine = { name: 'Flag', spec: [true, [0, [0, 10, 1, false, 0, 0, 0, 1, 0, -3]]] };
  const starts = lineArt([['M', 0, 0], ['L', 25, 0]], fromStart, 1, measure)!.stroke.filter((c) => c[0] === 'M').map((c) => c[1]);
  assert.deepEqual(starts, [0, 10, 20]);
  // A zig zag is the line itself, so a plain line finishes the path.
  const zigzag: CustomLine = { name: 'Zig', spec: [true, [0, [5, 5, 1, false, 0, -5, 0, 1, 0, -3, 1, 5, 0]]] };
  const art = lineArt([['M', 0, 0], ['L', 25, 0]], zigzag, 1, measure)!;
  assert.deepEqual(art.stroke.slice(-2).map((c) => [c[0], c[1], c[2]]), [['M', 20, 0], ['L', 25, 0]]);
  assert.equal(art.stroke.length, 8, 'two whole zig zags and the plain end');
});

test('a curve drawn as many short pieces has no corners to leave text out at', () => {
  const arc = markup('ellipticalArc', [[0, 0], [200, 100]], { lineStyle: PIPE });
  const part = markupShape(arc)[0]!;
  const art = lineArt(part.path, PIPE, 1, measure, part.smooth)!;
  // A quarter and more of the ellipse is well over 31 points a repeat: every repeat keeps its text.
  assert.ok(art.texts.length >= 6, `${art.texts.length} texts`);
});

test('upright text on a vertical line reads from the bottom up, whichever way the line was drawn', () => {
  for (const [from, to] of [[0, 100], [100, 0]] as const) {
    const art = lineArt([['M', 0, from], ['L', 0, to]], PIPE, 1, measure)!;
    assert.equal(round(art.texts[0]!.angle), round(-Math.PI / 2));
  }
});

test('positive symbol y and line offsets are to the right of the way the line runs', () => {
  const parallel: CustomLine = { name: 'Two', spec: [true, [-3], [3]] };
  const art = lineArt([['M', 0, 100], ['L', 50, 100]], parallel, 1, measure)!;
  assert.deepEqual(art.stroke.filter((c) => c[0] === 'M').map((c) => c[2]), [97, 103]);
  const mark: CustomLine = { name: 'Mark', spec: [true, [0, [5, 5, 1, false, 0, 0, 0, 1, 0, -4]]] };
  assert.deepEqual(lineArt([['M', 0, 100], ['L', 10, 100]], mark, 1, measure)!.stroke[1], ['L', 5, 96]);
});

test("an area's side labels read along the side, and on a vertical side in the way it runs", () => {
  // Down the left, right along the bottom, up the right, left along the top.
  const m = markup('area', [[100, 100], [100, 300], [300, 300], [300, 100]], { showSegmentLabels: true });
  assert.deepEqual(segmentLabels(m).map((l) => Math.round((l.angle * 180) / Math.PI)), [90, 0, -90, 0]);
});

/** The stroked straight pieces in the appearance written for a markup, in page space, as "x0,y0 x1,y1". */
async function writtenLines(m: Markup): Promise<string[]> {
  const doc = await PDFDocument.create();
  doc.addPage([400, 400]);
  const out = await PDFDocument.load(await exportWithAnnotations((await doc.save()).buffer as ArrayBuffer, [m]));
  const annot = out.getPage(0).node.lookup(PDFName.of('Annots'), PDFArray).lookup(0, PDFDict);
  const stream = annot.lookup(PDFName.of('AP'), PDFDict).lookup(PDFName.of('N')) as PDFRawStream;
  const raw = Buffer.from(stream.contents);
  const ops = (stream.dict.has(PDFName.of('Filter')) ? inflateSync(raw, { maxOutputLength: 64 * 1024 * 1024 }) : raw).toString('latin1').split(/\s+/);
  const lines: string[] = [];
  let at = '';
  let start = '';
  ops.forEach((op, i) => {
    if (op !== 'm' && op !== 'l' && op !== 'h') return;
    const to = op === 'h' ? start : `${round(Number(ops[i - 2]))},${round(Number(ops[i - 1]))}`;
    if (op === 'm') start = to;
    else lines.push(`${at} ${to}`);
    at = to;
  });
  return lines;
}

test('the line is broken around a side label that fits on it, and runs through one that does not', async () => {
  // The long legs (200) hold their label; the 12-point middle leg is too short for one.
  const m = markup('polylength', [[50, 50], [250, 50], [250, 62], [50, 62]], { fontSize: 10, startCap: 'none', endCap: 'none' });
  const lines = await writtenLines(m);
  const along = (y: number) => lines.filter((l) => l.split(' ').every((p) => p.endsWith(`,${y}`)));
  for (const y of [50, 62]) {
    const pieces = along(y).map((l) => l.split(' ').map((p) => Number(p.split(',')[0])).sort((a, b) => a - b));
    assert.equal(pieces.length, 2, `two pieces at y=${y}: ${lines.join(' | ')}`);
    pieces.sort((a, b) => a[0]! - b[0]!);
    const [left, right] = pieces as [number[], number[]];
    assert.deepEqual([left[0], right[1]], [50, 250]);
    // The gap is centred on the leg.
    assert.ok(Math.abs((left[1]! + right[0]!) / 2 - 150) < 0.01);
    assert.ok(right[0]! - left[1]! > 20);
  }
  assert.ok(lines.includes('250,50 250,62'), lines.join(' | '));
});

test('a dashed line starts its dashes again from each end of a broken side', async () => {
  const m = markup('polylength', [[50, 50], [250, 50], [250, 250]], { fontSize: 10, startCap: 'none', endCap: 'none', dashArray: [8, 4] });
  const lines = await writtenLines(m);
  // Each piece is drawn from its vertex towards the label.
  assert.ok(lines.some((l) => l.startsWith('50,50 ')), lines.join(' | '));
  assert.ok(lines.some((l) => l.startsWith('250,50 ') && l.endsWith(',50')), lines.join(' | '));
  assert.ok(lines.some((l) => l.startsWith('250,250 ')), lines.join(' | '));
});

test('with side labels turned off the line is whole', async () => {
  const m = markup('polylength', [[50, 50], [250, 50], [250, 250]], { showSegmentLabels: false, startCap: 'none', endCap: 'none' });
  const lines = await writtenLines(m);
  assert.deepEqual(lines.slice(0, 2), ['50,50 250,50', '250,50 250,250']);
});
