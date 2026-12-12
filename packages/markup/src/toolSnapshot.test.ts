import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFRawStream, PDFStream, decodePDFRawStream } from 'pdf-lib';
import { exportWithAnnotations } from './export.ts';
import type { MarkupStyle, MarkupType } from './model.ts';
import { parseBtx } from './toolchest.ts';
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
  const content = new TextDecoder().decode(decodePDFRawStream(page.node.lookup(PDFName.of('Contents'), PDFArray).lookup(0, PDFRawStream)).decode());
  const name = /^q 1 0 0 1 -20 0 cm \/(\S+) Do Q$/.exec(content)?.[1];
  assert.ok(name, `placed as worked out above: ${content}`);
  const form = page.node.Resources()!.lookup(PDFName.of('XObject'), PDFDict).lookup(PDFName.of(name), PDFStream) as PDFRawStream;
  // The form as stored: still compressed, its own /Matrix, and what it points at copied too.
  assert.equal(form.dict.get(PDFName.of('Filter'))?.toString(), '/FlateDecode');
  assert.equal(form.dict.get(PDFName.of('Matrix'))?.toString(), '[ 0 0.5 -0.5 0 30 0 ]');
  assert.equal(new TextDecoder().decode(decodePDFRawStream(form).decode()), LINES);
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
  assert.match(new TextDecoder().decode(decodePDFRawStream(ap).decode()), /\/Fm0 Do/);
});

test('a snapshot whose form is missing places nothing rather than an empty picture', async () => {
  const xml = `<BluebeamRevuToolSet><Title>T</Title><ToolChestItem><Name>CopyItem</Name><Type>Bluebeam.PDF.Annotations.AnnotationBRXStamp</Type><Raw>${hexZ('<</Subtype/Stamp/IT/StampSnapshot/Rect[0 0 10 20]/AP<</N/BBObjPtr_GONE>>>>')}</Raw></ToolChestItem></BluebeamRevuToolSet>`;
  assert.equal((await parseBtx(xml, defaults)).items[0]!.template, undefined);
});
