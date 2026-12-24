import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync, inflateSync } from 'node:zlib';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFOperator, PDFRawStream, PDFStream, degrees } from 'pdf-lib';
import type { Dropped } from './diagnostics.ts';
import { decodePdfStream, MAX_INFLATED_BYTES } from './inflateBounded.ts';
import { exportWithAnnotations } from './export.ts';
import type { MarkupStyle, MarkupType } from './model.ts';
import { writeBtx } from './revuWrite.ts';
import { parseBtx, type ToolChestItem } from './toolchest.ts';
import { formPlacement } from './toolSnapshot.ts';
import { base64ToBytes, hasVector } from './vectorPicture.ts';
import { assertValidPdf } from '../test/qpdf.ts';

const base: MarkupStyle = { stroke: '#e11d48', fill: null, width: 1, opacity: 1 };
const defaults = new Proxy({} as Record<MarkupType, MarkupStyle>, { get: () => base });
const hexZ = (b: Buffer | string) => deflateSync(typeof b === 'string' ? Buffer.from(b, 'latin1') : b).toString('hex').toUpperCase();
const withStream = (dict: string, bytes: Buffer) => Buffer.concat([Buffer.from(`<<${dict}/Length ${bytes.length}>>\nstream\n`, 'latin1'), bytes, Buffer.from('\nendstream', 'latin1')]);
const resource = (id: string, body: Buffer) => `<Resources><ID>${hexZ(id)}</ID><Data>${hexZ(body)}</Data></Resources>`;

/** Line work only (no picture to paint), as Revu stores a snapshot of a drawing. */
const LINES = '0 0 1 RG 0.5 w 0 0 m 40 20 l S 0 20 m 40 0 l S';
// Revu keeps a snapshot's turn and size in the form's /Matrix: this one is the 40 × 20 area turned
// a quarter and halved. Its /BBox corners through the matrix (x' = -0.5·y + 30, y' = 0.5·x):
// (0,0) → (30,0), (40,0) → (30,20), (40,20) → (20,20), (0,20) → (20,0): the box x 20..30, y 0..20.
const FORM = '/Type/XObject/Subtype/Form/BBox[0 0 40 20]/Matrix[0 0.5 -0.5 0 30 0]/Resources<</ExtGState<</G0/BBObjPtr_GS>>>>/Filter/FlateDecode';
const GS = '<</Type/ExtGState/CA 1>>';

async function snapshotTool(rect = '[0 0 10 20]') {
  const lines = deflateSync(Buffer.from(LINES, 'latin1'));
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<BluebeamRevuToolSet Version="1"><Title>T</Title>
<ToolChestItem Version="1"><Name>CopyItem</Name><Type>Bluebeam.PDF.Annotations.AnnotationBRXStamp</Type><Raw>${hexZ(`<</Subtype/Stamp/IT/StampSnapshot/Subj(Snapshot)/Rotation 90/Rect${rect}/C[1 0 0]/AP<</N/BBObjPtr_SHOT>>>>`)}</Raw>${resource('SHOT', withStream(FORM, lines))}${resource('GS', Buffer.from(GS, 'latin1'))}</ToolChestItem>
</BluebeamRevuToolSet>`;
  return (await parseBtx(xml, defaults)).items[0]!;
}

test('a form lands in the annotation box through its /Matrix (PDF 12.5.5)', () => {
  // The turned box above is x 20..30, y 0..20; the annotation box is 10 × 20, so no stretch, moved left 20.
  assert.deepEqual(formPlacement({ BBox: [0, 0, 40, 20], Matrix: [0, 0.5, -0.5, 0, 30, 0] }, 10, 20), [1, 0, 0, 1, -20, 0]);
  // Unturned, a 0 0 40 20 box into 20 × 5: halved across, a quarter up.
  assert.deepEqual(formPlacement({ BBox: [0, 0, 40, 20] }, 20, 5), [0.5, 0, 0, 0.25, 0, 0]);
  assert.equal(formPlacement({ BBox: [0, 0, 0, 20] }, 10, 20), null);
});

test('a snapshot tool of line work places a vector Snapshot of its form', async () => {
  const tool = await snapshotTool();
  assert.equal(tool.type, 'image');
  const m = tool.template?.[0];
  assert.ok(m && hasVector(m), 'the snapshot is kept as vector');
  assert.deepEqual(m.points, [[0, 0], [10, 20]]);
  assert.deepEqual([m.vector.width, m.vector.height], [10, 20]);

  const bytes = base64ToBytes(m.vector.pdf);
  assertValidPdf(bytes, 'tool snapshot');
  const pdf = await PDFDocument.load(bytes);
  assert.equal(pdf.getPageCount(), 1);
  const page = pdf.getPage(0);
  assert.deepEqual(page.getSize(), { width: 10, height: 20 });
  const content = new TextDecoder().decode(decodePdfStream(page.node.lookup(PDFName.of('Contents'), PDFArray).lookup(0, PDFRawStream)));
  const name = /^q 1 0 0 1 -20 0 cm \/(\S+) Do Q$/.exec(content)?.[1];
  assert.ok(name, `placed as worked out above: ${content}`);
  const form = page.node.Resources()!.lookup(PDFName.of('XObject'), PDFDict).lookup(PDFName.of(name), PDFStream) as PDFRawStream;
  // The form as stored: still compressed, its own /Matrix, and what it points at copied too.
  assert.equal(form.dict.get(PDFName.of('Filter'))?.toString(), '/FlateDecode');
  assert.equal(form.dict.get(PDFName.of('Matrix'))?.toString(), '[ 0 0.5 -0.5 0 30 0 ]');
  assert.equal(new TextDecoder().decode(decodePdfStream(form)), LINES);
  const gs = form.dict.lookup(PDFName.of('Resources'), PDFDict).lookup(PDFName.of('ExtGState'), PDFDict).lookup(PDFName.of('G0'), PDFDict);
  assert.equal(gs.get(PDFName.of('CA'))?.toString(), '1');
});

test('a placed tool snapshot is written to PDF as vector, and the file is valid', async () => {
  const m = (await snapshotTool()).template![0]!;
  const doc = await PDFDocument.create();
  doc.addPage([200, 200]);
  const placed = { ...m, id: 'a', points: [[50, 50], [60, 70]] as [number, number][] };
  const out = await exportWithAnnotations((await doc.save()).buffer as ArrayBuffer, [placed]);
  assertValidPdf(out, 'exported tool snapshot');
  const back = await PDFDocument.load(out);
  const annot = back.context.lookup(back.getPage(0).node.Annots()!.get(0), PDFDict);
  const ap = annot.lookup(PDFName.of('AP'), PDFDict).lookup(PDFName.of('N'), PDFStream) as PDFRawStream;
  assert.match(new TextDecoder().decode(decodePdfStream(ap)), /\/Fm0 Do/);
});

test('a snapshot whose form is missing places nothing rather than an empty picture', async () => {
  const xml = `<BluebeamRevuToolSet><Title>T</Title><ToolChestItem><Name>CopyItem</Name><Type>Bluebeam.PDF.Annotations.AnnotationBRXStamp</Type><Raw>${hexZ('<</Subtype/Stamp/IT/StampSnapshot/Rect[0 0 10 20]/AP<</N/BBObjPtr_GONE>>>>')}</Raw></ToolChestItem></BluebeamRevuToolSet>`;
  assert.equal((await parseBtx(xml, defaults)).items[0]!.template, undefined);
});

type M6 = [number, number, number, number, number, number];
const mul = (m: M6, n: M6): M6 => [m[0] * n[0] + m[1] * n[2], m[0] * n[1] + m[1] * n[3], m[2] * n[0] + m[3] * n[2], m[2] * n[1] + m[3] * n[3], m[4] * n[0] + m[5] * n[2] + n[4], m[4] * n[1] + m[5] * n[3] + n[5]];
const apply = (m: M6, [x, y]: [number, number]): [number, number] => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];

/** Where a vector picture's line work lands on its page: the forms' /Matrix and `cm`s down to the stream that strokes. */
async function strokeMatrix(pdf: string): Promise<M6> {
  const doc = await PDFDocument.load(base64ToBytes(pdf));
  const page = doc.getPage(0);
  const walk = (content: string, resources: PDFDict | undefined, ctm: M6): M6 | null => {
    if (/ l\s+S/.test(content)) return ctm;
    for (const op of content.matchAll(/((?:-?[\d.]+\s+){6})cm\s+\/(\S+)\s+Do/g)) {
      const cm = op[1]!.trim().split(/\s+/).map(Number) as M6;
      const form = resources?.lookup(PDFName.of('XObject'), PDFDict).lookup(PDFName.of(op[2]!), PDFStream) as PDFRawStream;
      const fm = (form.dict.lookupMaybe(PDFName.of('Matrix'), PDFArray)?.asArray().map((n) => Number(n.toString())) ?? [1, 0, 0, 1, 0, 0]) as M6;
      const found = walk(new TextDecoder('latin1').decode(decodePdfStream(form)), form.dict.lookupMaybe(PDFName.of('Resources'), PDFDict), mul(fm, mul(cm, ctm)));
      if (found) return found;
    }
    return null;
  };
  const c = page.node.Contents()!;
  const first = (c instanceof PDFArray ? c.lookup(0, PDFRawStream) : c) as PDFRawStream;
  const m = walk(new TextDecoder('latin1').decode(decodePdfStream(first)), page.node.Resources(), [1, 0, 0, 1, 0, 0]);
  assert.ok(m, 'the line work is reached');
  return m;
}

test('a vector snapshot tool is written back to .btx as a snapshot stamp and reads back the same', async () => {
  const tool = await snapshotTool();
  const { source: _, ...item } = tool;
  const dropped: Dropped[] = [];
  const xml = await writeBtx({ title: 'T', items: [item] }, dropped);
  assert.deepEqual(dropped, []);
  assert.match(inflateSync(Buffer.from(/<Raw>([0-9a-f]+)<\/Raw>/.exec(xml)![1]!, 'hex'), { maxOutputLength: MAX_INFLATED_BYTES }).toString('latin1'), /\/Subtype\/Stamp\/IT\/StampSnapshot/);
  const back = (await parseBtx(xml, defaults)).items[0]!;
  assert.equal(back.type, 'image');
  assert.equal(back.subject, 'Snapshot');
  assert.deepEqual(back.style, tool.style);
  const m = back.template?.[0];
  assert.ok(m && hasVector(m), 'still vector');
  assert.deepEqual([m.vector.width, m.vector.height], [10, 20]);
  assertValidPdf(base64ToBytes(m.vector.pdf), 'written-back snapshot');
  // The lines land where they did: the original's (0,0), (40,20) and (0,20) through both pictures.
  const before = await strokeMatrix(tool.template![0]!.vector!.pdf);
  const after = await strokeMatrix(m.vector.pdf);
  for (const p of [[0, 0], [40, 20], [0, 20]] as [number, number][]) {
    const [a, b] = [apply(before, p), apply(after, p)];
    assert.ok(Math.abs(a[0] - b[0]) < 1e-6 && Math.abs(a[1] - b[1]) < 1e-6, `${p} → ${a} before, ${b} after`);
  }
});

test('a Snapshot taken on a turned, flipped page is written to .btx as it is shown', async () => {
  // A 20 × 10 page turned a quarter clockwise shows 10 wide and 20 high. Its line from user (0,0) to
  // (20,10) shows from the top left to the bottom right: (0,20) to (10,0) with y up. Flipped across, (10,20) to (0,0).
  const src = await PDFDocument.create();
  const page = src.addPage([20, 10]);
  page.setRotation(degrees(90));
  page.pushOperators(PDFOperator.of('m' as never, [PDFNumber.of(0), PDFNumber.of(0)]), PDFOperator.of('l' as never, [PDFNumber.of(20), PDFNumber.of(10)]), PDFOperator.of('S' as never));
  const pdf = Buffer.from(await src.save()).toString('base64');
  const image = (flipX: boolean): ToolChestItem => ({
    id: 't',
    name: 'Picture',
    subject: 'Picture',
    revuType: '',
    type: 'image',
    style: base,
    template: [{ id: '', type: 'image', pageIndex: 0, points: [[0, 0], [10, 20]], style: base, status: 'none', author: '', createdAt: 0, modifiedAt: 0, vector: { pdf, width: 10, height: 20, ...(flipX ? { flipX } : {}) } }],
  });
  for (const [flip, ends] of [[false, [[0, 20], [10, 0]]], [true, [[10, 20], [0, 0]]]] as const) {
    const back = (await parseBtx(await writeBtx({ title: 'T', items: [image(flip)] }), defaults)).items[0]!;
    const m = back.template?.[0];
    assert.ok(m && hasVector(m));
    const at = await strokeMatrix(m.vector.pdf);
    const got = [apply(at, [0, 0]), apply(at, [20, 10])].map((p) => p.map((n) => Math.round(n * 1e6) / 1e6 + 0));
    assert.deepEqual(got, ends, `flipped: ${flip}`);
  }
});

/** A one-page PDF whose only content stream is `bytes` with the given /Filter and optional /DecodeParms. */
async function pictureWithContents(bytes: Uint8Array, filter: string | string[], parms?: Record<string, number>): Promise<string> {
  const src = await PDFDocument.create();
  const page = src.addPage([20, 10]);
  const ctx = src.context;
  const dict = ctx.obj({ Filter: Array.isArray(filter) ? filter.map((f) => PDFName.of(f)) : PDFName.of(filter), ...(parms ? { DecodeParms: parms } : {}) });
  page.node.set(PDFName.of('Contents'), ctx.register(PDFRawStream.of(dict as PDFDict, bytes)));
  return Buffer.from(await src.save()).toString('base64');
}

const pictureTool = (id: string, pdf: string): ToolChestItem => ({
  id,
  name: id,
  subject: id,
  revuType: '',
  type: 'image',
  style: base,
  template: [{ id: '', type: 'image', pageIndex: 0, points: [[0, 0], [20, 10]], style: base, status: 'none', author: '', createdAt: 0, modifiedAt: 0, vector: { pdf, width: 20, height: 10 } }],
});

test('a vector picture that repeats one unfiltered content stream past the limit drops from .btx', async () => {
  const src = await PDFDocument.create();
  const page = src.addPage([20, 10]);
  const ctx = src.context;
  const stream = ctx.register(PDFRawStream.of(ctx.obj({}) as PDFDict, new Uint8Array(1024 * 1024).fill(0x20)));
  page.node.set(PDFName.of('Contents'), ctx.obj(Array(MAX_INFLATED_BYTES / (1024 * 1024) + 1).fill(stream)));
  const dropped: Dropped[] = [];
  const bad = pictureTool('Bad', Buffer.from(await src.save()).toString('base64'));
  const good = await PDFDocument.create();
  good.addPage([20, 10]);
  const btx = await writeBtx({ title: 'T', items: [bad, pictureTool('Good', Buffer.from(await good.save()).toString('base64'))] }, dropped);
  assert.deepEqual((await parseBtx(btx, defaults)).items.map((i) => i.name), ['Good']);
  assert.equal(dropped.length, 1);
});

test('a vector picture whose content stream cannot be read drops only that tool from .btx', async () => {
  const goodPdf = await (async () => {
    const d = await PDFDocument.create();
    d.addPage([20, 10]);
    return Buffer.from(await d.save()).toString('base64');
  })();
  const flate = deflateSync(Buffer.from('0 0 m 20 10 l S'));
  const cases: [string, string][] = [
    ['corrupt', await pictureWithContents(Uint8Array.of(1, 2, 3, 4), 'FlateDecode')],
    ['unsupported filter', await pictureWithContents(flate, 'LZWDecode')],
    ['predictor', await pictureWithContents(flate, 'FlateDecode', { Predictor: 12, Columns: 4 })],
    ['long chain', await pictureWithContents(flate, Array(5).fill('FlateDecode'))],
    ['expands past the limit', await pictureWithContents(deflateSync(Buffer.alloc(MAX_INFLATED_BYTES + 1, ' ')), 'FlateDecode')],
  ];
  for (const [label, pdf] of cases) {
    const dropped: Dropped[] = [];
    const btx = await writeBtx({ title: 'T', items: [pictureTool('Bad', pdf), pictureTool('Good', goodPdf)] }, dropped);
    const back = await parseBtx(btx, defaults);
    assert.deepEqual(back.items.map((i) => i.name), ['Good'], label);
    assert.equal(dropped.length, 1, label);
  }
});
