import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PDFArray, PDFBool, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFRef } from 'pdf-lib';
import { exportWithAnnotations, type Matrix } from './export.ts';
import { importAnnotations, type ImportableAnnotation } from './import.ts';
import { readPdfExtras } from './pdfExtras.ts';
import { DEFAULT_STYLES, type Markup } from './model.ts';
import { invertMatrix, markupsFromXfdf, markupsToXfdf } from './xfdf.ts';
import { assertValidPdf } from '../test/qpdf.ts';

// A 400 × 400 page: page space is y down from the top, so page y = 400 - user y.
const H = 400;

/** A rectangle markup (user space 100,300 – 200,350) with its pop-up at 210,250 – 390,330, open. */
async function withPopup() {
  const doc = await PDFDocument.create();
  doc.addPage([H, H]);
  const ctx = doc.context;
  const square = ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Square', Rect: [100, 300, 200, 350], C: [1, 0, 0], NM: PDFHexString.fromText('SQ1'), T: PDFHexString.fromText('Pat'), Contents: PDFHexString.fromText('Clash') }));
  const popup = ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Popup', Rect: [210, 250, 390, 330], Parent: square, Open: true, F: 28 }));
  (ctx.lookup(square) as PDFDict).set(PDFName.of('Popup'), popup);
  doc.getPage(0).node.set(PDFName.of('Annots'), ctx.obj([square, popup]));
  return doc.save();
}

/** What PDFium reports for a page's annotations (rects in page space), read from the file itself. */
async function pdfium(bytes: Uint8Array): Promise<ImportableAnnotation[]> {
  const doc = await PDFDocument.load(bytes);
  const base = { color: '#ff0000', interior: null, opacity: 1, borderWidth: 1, contents: '', author: '', intent: '', cloudy: false, da: '', appData: '', flags: 4, vertices: [], ink: [], line: null, link: null };
  return doc
    .getPage(0)
    .node.Annots()!
    .asArray()
    .map((r, index) => {
      const d = doc.context.lookup(r, PDFDict);
      const [x0, y0, x1, y1] = d.lookup(PDFName.of('Rect'), PDFArray).asArray().map((n) => (n as PDFNumber).asNumber()) as [number, number, number, number];
      const subtype = d.lookup(PDFName.of('Subtype'), PDFName).decodeText();
      return { ...base, index, objectNumber: (r as PDFRef).objectNumber, subtype, rect: { x: x0, y: H - y1, w: x1 - x0, h: y1 - y0 } };
    });
}

async function importPage(bytes: Uint8Array) {
  const extras = await readPdfExtras(bytes);
  assert.ok(extras);
  return importAnnotations(0, await pdfium(bytes), () => null, extras);
}

async function save(bytes: Uint8Array, markups: Markup[], imported: number[]) {
  const out = await exportWithAnnotations(bytes.slice().buffer as ArrayBuffer, markups, { imported: { 0: imported } });
  assertValidPdf(out, 'markups with pop-ups');
  const doc = await PDFDocument.load(out);
  const annots = doc.getPage(0).node.Annots()!;
  return { out, annots, dicts: annots.asArray().map((r) => doc.context.lookup(r, PDFDict)) };
}

const rectOf = (d: PDFDict) => d.lookup(PDFName.of('Rect'), PDFArray).asArray().map((n) => (n as PDFNumber).asNumber());
const openOf = (d: PDFDict) => d.lookupMaybe(PDFName.of('Open'), PDFBool)?.asBoolean();

test("a PDF markup's pop-up is read: its box in page space and whether it is open", async () => {
  const result = await importPage(await withPopup());
  assert.deepEqual(result.imported, [0, 1]);
  const [m] = result.markups;
  assert.equal(result.markups.length, 1, 'the pop-up is not a markup of its own');
  // User 210,250 – 390,330 → page x 210, y 400 - 330 = 70, 180 wide, 80 tall.
  assert.deepEqual(m!.popup, { rect: { x: 210, y: 70, w: 180, h: 80 }, open: true });
});

test('an unchanged markup keeps its pop-up annotation exactly; a moved or closed pop-up is written over it', async () => {
  const bytes = await withPopup();
  const before = await PDFDocument.load(bytes);
  const original = before.getPage(0).node.Annots()!.asArray().map((r) => before.context.lookup(r, PDFDict).toString());
  const { markups } = await importPage(bytes);
  const same = await save(bytes, markups, [0, 1]);
  assert.deepEqual(same.dicts.map((d) => d.toString()), original);

  // Moved to page 20,30 (180 × 80) and closed: user x 20 – 200, y 400 - 110 = 290 – 370.
  const moved = markups.map((m) => ({ ...m, popup: { rect: { x: 20, y: 30, w: 180, h: 80 }, open: false } }));
  const { out, annots, dicts } = await save(bytes, moved, [0, 1]);
  assert.equal(dicts.length, 2, 'no second pop-up is added');
  const pop = dicts.find((d) => d.lookup(PDFName.of('Subtype'), PDFName).decodeText() === 'Popup')!;
  assert.deepEqual(rectOf(pop), [20, 290, 200, 370]);
  assert.equal(openOf(pop), false);
  assert.equal(dicts[0]!.get(PDFName.of('Popup')), annots.get(1), 'the markup still points at its pop-up');
  // Read again: the same place and state.
  const again = await importPage(out);
  assert.deepEqual(again.markups[0]!.popup, { rect: { x: 20, y: 30, w: 180, h: 80 }, open: false });
});

test('a new markup with a pop-up gets a /Popup annotation pointing back at it', async () => {
  const doc = await PDFDocument.create();
  doc.addPage([H, H]);
  const bytes = await doc.save();
  const m: Markup = { id: 'n1', type: 'rect', pageIndex: 0, points: [[50, 50], [150, 100]], style: { ...DEFAULT_STYLES.rect }, comment: 'New', status: 'none', author: 'Ann', createdAt: 1, modifiedAt: 1, popup: { rect: { x: 160, y: 40, w: 120, h: 60 }, open: true } };
  const { out, annots, dicts } = await save(bytes, [m], []);
  assert.equal(dicts.length, 2);
  const [markup, pop] = dicts as [PDFDict, PDFDict];
  assert.equal(pop.lookup(PDFName.of('Subtype'), PDFName).decodeText(), 'Popup');
  assert.equal(markup.get(PDFName.of('Popup')), annots.get(1));
  assert.equal(pop.get(PDFName.of('Parent')), annots.get(0));
  // Page 160,40 – 280,100 → user y 400 - 100 = 300 to 400 - 40 = 360.
  assert.deepEqual(rectOf(pop), [160, 300, 280, 360]);
  assert.equal(openOf(pop), true);
  assert.equal(pop.lookup(PDFName.of('F'), PDFNumber).asNumber(), 28);
  const again = await importPage(out);
  assert.deepEqual(again.markups[0]!.popup, m.popup);
});

// XFDF: the same page in user space, y up.
const matrix: Matrix = [1, 0, 0, -1, 0, H];

test("an XFDF markup's <popup> is read in page space, and written back the same", () => {
  const xml = `<?xml version="1.0"?><xfdf xmlns="http://ns.adobe.com/xfdf/"><annots>
    <square page="0" rect="100,300,200,350" color="#FF0000" width="1" name="SQ1" title="Pat"><contents>Clash</contents><popup page="0" flags="print,nozoom,norotate" open="yes" rect="210,250,390,330"/></square>
    <circle page="0" rect="10,10,60,60" color="#0000FF" width="1" name="CI1" title="Pat"><contents>Note</contents><popup page="0" open="no" rect="70,10,250,90"/></circle>
  </annots></xfdf>`;
  const read = markupsFromXfdf(xml, () => invertMatrix(matrix));
  // 210,250 – 390,330 → page y 400 - 330 = 70; 70,10 – 250,90 → page y 400 - 90 = 310.
  assert.deepEqual(read.map((m) => [m.id, m.popup]), [
    ['SQ1', { rect: { x: 210, y: 70, w: 180, h: 80 }, open: true }],
    ['CI1', { rect: { x: 70, y: 310, w: 180, h: 80 }, open: false }],
  ]);
  const out = markupsToXfdf(read, () => matrix);
  assert.match(out, /<popup page="0" flags="print,nozoom,norotate" open="yes" rect="210,250,390,330"\/>/);
  assert.match(out, /<popup page="0" flags="print,nozoom,norotate" open="no" rect="70,10,250,90"\/>/);
  assert.deepEqual(markupsFromXfdf(out, () => invertMatrix(matrix)).map((m) => m.popup), read.map((m) => m.popup));
});

test("our own XFDF: the <popup> element wins over the markup data, as another tool may have moved it", () => {
  const m: Markup = { id: 'a1', type: 'rect', pageIndex: 0, points: [[50, 50], [150, 100]], style: { ...DEFAULT_STYLES.rect }, status: 'none', author: 'Ann', createdAt: 1000, modifiedAt: 2000, popup: { rect: { x: 160, y: 40, w: 120, h: 60 }, open: false } };
  const xml = markupsToXfdf([m], () => matrix);
  // Page 160,40 – 280,100 → user 160,300 – 280,360.
  assert.match(xml, /open="no" rect="160,300,280,360"/);
  assert.deepEqual(markupsFromXfdf(xml, () => invertMatrix(matrix)), [m]);
  const opened = xml.replace('open="no" rect="160,300,280,360"', 'open="yes" rect="0,0,100,50"');
  assert.deepEqual(markupsFromXfdf(opened, () => invertMatrix(matrix))[0]!.popup, { rect: { x: 0, y: 350, w: 100, h: 50 }, open: true });
});
