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

// ---- Edge cases: malformed XFDF, rotated pages, dangling and orphan pop-ups, markups without one ----

const squareXml = (popup: string) => `<?xml version="1.0"?><xfdf xmlns="http://ns.adobe.com/xfdf/"><annots><square page="0" rect="100,300,200,350" color="#FF0000" width="1" name="SQ1" title="Pat"><contents>Clash</contents>${popup}</square></annots></xfdf>`;
const readXfdf = (xml: string) => markupsFromXfdf(xml, () => invertMatrix(matrix));

test('a malformed XFDF <popup> is ignored: the markup still loads, with no pop-up and no NaN', () => {
  const cases: Record<string, string> = {
    'NaN token': '<popup page="0" open="yes" rect="NaN,250,390,330"/>',
    'Infinity token': '<popup page="0" open="yes" rect="210,250,Infinity,330"/>',
    'non-numeric tokens': '<popup page="0" open="yes" rect="a,b,c,d"/>',
    'three coordinates': '<popup page="0" open="yes" rect="210,250,390"/>',
    'five coordinates': '<popup page="0" open="yes" rect="210,250,390,330,1"/>',
    'empty rect': '<popup page="0" open="yes" rect=""/>',
    'no rect attribute': '<popup page="0" open="yes"/>',
  };
  for (const [what, popup] of Object.entries(cases)) {
    const read = readXfdf(squareXml(popup));
    assert.equal(read.length, 1, `${what}: the markup is kept`);
    assert.equal(read[0]!.id, 'SQ1', what);
    assert.equal(read[0]!.popup, undefined, `${what}: no pop-up`);
    assert.ok(!('popup' in read[0]!), `${what}: no popup key at all`);
  }
});

test('an XFDF <popup> without open is closed; open="true" and open="yes" are open; anything else is closed', () => {
  const open = (attr: string) => readXfdf(squareXml(`<popup page="0" ${attr} rect="210,250,390,330"/>`))[0]!.popup;
  const box = { x: 210, y: 70, w: 180, h: 80 };
  assert.deepEqual(open(''), { rect: box, open: false });
  assert.deepEqual(open('open="true"'), { rect: box, open: true });
  assert.deepEqual(open('open="yes"'), { rect: box, open: true });
  assert.deepEqual(open('open="no"'), { rect: box, open: false });
  assert.deepEqual(open('open="1"'), { rect: box, open: false });
});

test('XFDF pop-ups on rotated pages: written in the page\'s user space and read back to the same page-space box', () => {
  // A 400 × 300 page. Page-space box 160,40 – 280,100.
  const m: Markup = { id: 'r1', type: 'rect', pageIndex: 0, points: [[50, 50], [150, 100]], style: { ...DEFAULT_STYLES.rect }, status: 'none', author: 'Ann', createdAt: 1000, modifiedAt: 2000, popup: { rect: { x: 160, y: 40, w: 120, h: 60 }, open: true } };
  // 90°: page (x, y) → user (y, x), so the corners are (40,160) and (100,280).
  const m90: Matrix = [0, 1, 1, 0, 0, 0];
  // 270°: page (x, y) → user (400 - y, 300 - x): (160,40) → (360,140) and (280,100) → (300,20).
  const m270: Matrix = [0, -1, -1, 0, 400, 300];
  for (const [matrixOf, rect] of [[m90, '40,160,100,280'], [m270, '300,20,360,140']] as const) {
    const xml = markupsToXfdf([m], () => matrixOf);
    assert.ok(xml.includes(`open="yes" rect="${rect}"/>`), `${rect} in ${xml}`);
    const back = markupsFromXfdf(xml, () => invertMatrix(matrixOf));
    assert.deepEqual(back[0]!.popup, m.popup);
  }
});

test('PDF pop-ups on rotated pages: a new pop-up and a moved existing one get the right /Rect', async () => {
  // Page-space box 160,40 – 280,100 on a 400 × 300 page.
  const popup = { rect: { x: 160, y: 40, w: 120, h: 60 }, open: true };
  const expected: Record<number, number[]> = {
    90: [40, 160, 100, 280], // page (x, y) → user (y, x)
    270: [300, 20, 360, 140], // page (x, y) → user (300 + 100 - y, 300 - x)
  };
  for (const rotation of [90, 270]) {
    const doc = await PDFDocument.create();
    const page = doc.addPage([400, 300]);
    page.setRotation({ type: 'degrees' as never, angle: rotation } as never);
    const bytes = await doc.save();
    const m: Markup = { id: 'n1', type: 'rect', pageIndex: 0, points: [[50, 50], [150, 100]], style: { ...DEFAULT_STYLES.rect }, status: 'none', author: 'Ann', createdAt: 1, modifiedAt: 1, popup };
    const { dicts } = await save(bytes, [m], []);
    assert.equal(dicts.length, 2, `${rotation}°`);
    const rect = rectOf(dicts[1]!);
    assert.deepEqual(rect, expected[rotation], `${rotation}° new pop-up`);
    assert.ok(rect.every(Number.isFinite));
  }

  // An existing pop-up on a rotated page is rewritten the same way and not duplicated.
  const doc = await PDFDocument.load(await withPopup());
  doc.getPage(0).setRotation({ type: 'degrees' as never, angle: 90 } as never);
  const bytes = await doc.save();
  const { markups } = await importPage(bytes);
  const moved = markups.map((m) => ({ ...m, popup: { rect: { x: 160, y: 40, w: 120, h: 60 }, open: false } }));
  const out = await save(bytes, moved, [0, 1]);
  assert.equal(out.dicts.length, 2);
  const pop = out.dicts.find((d) => d.lookup(PDFName.of('Subtype'), PDFName).decodeText() === 'Popup')!;
  // The page is 400 × 400 here, so 90° is still (x, y) → (y, x).
  assert.deepEqual(rectOf(pop), [40, 160, 100, 280]);
  assert.equal(openOf(pop), false);
});

/** A square whose /Popup entry is `popup`; `extra` annotations follow it in /Annots. */
async function oddPopups(popupEntry: (ctx: PDFDocument['context']) => unknown, extra: (ctx: PDFDocument['context'], square: PDFRef) => unknown[]) {
  const doc = await PDFDocument.create();
  doc.addPage([H, H]);
  const ctx = doc.context;
  const square = ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Square', Rect: [100, 300, 200, 350], C: [1, 0, 0], NM: PDFHexString.fromText('SQ1') }));
  const entry = popupEntry(ctx);
  if (entry) (ctx.lookup(square) as PDFDict).set(PDFName.of('Popup'), entry as PDFRef);
  doc.getPage(0).node.set(PDFName.of('Annots'), ctx.obj([square, ...extra(ctx, square)] as never));
  return doc.save();
}

test('a /Popup that points nowhere, or at no pop-up annotation, gives the markup no pop-up and does not throw', async () => {
  const dangling = await oddPopups((ctx) => PDFRef.of(999), () => []);
  const a = await importPage(dangling);
  assert.equal(a.markups.length, 1);
  assert.equal(a.markups[0]!.popup, undefined);
  // The markup is saved with a new pop-up in place of the dead reference.
  const withNew = a.markups.map((m) => ({ ...m, popup: { rect: { x: 210, y: 70, w: 180, h: 80 }, open: true } }));
  const saved = await save(dangling, withNew, [0]);
  assert.equal(saved.dicts.length, 2);
  assert.deepEqual(rectOf(saved.dicts[1]!), [210, 250, 390, 330]);
  assert.equal(saved.dicts[0]!.get(PDFName.of('Popup')), saved.annots.get(1));

  // /Popup naming a dictionary that is in /Annots but is not a Popup subtype.
  const wrong = await oddPopups(() => null, (ctx, square) => {
    const other = ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Text', Rect: [0, 0, 10, 10], Parent: square }));
    (ctx.lookup(square) as PDFDict).set(PDFName.of('Popup'), other);
    return [other];
  });
  const b = await importPage(wrong);
  assert.ok(b.markups.every((m) => m.popup === undefined));
});

test('an orphan /Popup (no /Parent, or a parent that is not on the page) is not a markup and gives nobody a pop-up', async () => {
  const noParent = await oddPopups(() => null, (ctx) => [ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Popup', Rect: [210, 250, 390, 330], Open: true }))]);
  const a = await importPage(noParent);
  assert.deepEqual(a.markups.map((m) => m.popup), [undefined]);
  // Saving leaves it as it was: two annotations, the orphan's rect untouched.
  const kept = await save(noParent, a.markups, a.imported);
  assert.equal(kept.dicts.length, 2);
  assert.deepEqual(rectOf(kept.dicts[1]!), [210, 250, 390, 330]);

  const strayParent = await oddPopups(() => null, (ctx) => [ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Popup', Rect: [210, 250, 390, 330], Parent: PDFRef.of(999), Open: true }))]);
  const b = await importPage(strayParent);
  assert.deepEqual(b.markups.map((m) => m.popup), [undefined]);
});

test('a /Popup with no /Open reads as closed', async () => {
  const bytes = await oddPopups(() => null, (ctx, square) => {
    const popup = ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Popup', Rect: [210, 250, 390, 330], Parent: square }));
    (ctx.lookup(square) as PDFDict).set(PDFName.of('Popup'), popup);
    return [popup];
  });
  assert.deepEqual((await importPage(bytes)).markups[0]!.popup, { rect: { x: 210, y: 70, w: 180, h: 80 }, open: false });
});

test('a markup without a pop-up writes none: no <popup> in XFDF, no /Popup annotation or key in the PDF', async () => {
  const m: Markup = { id: 'n1', type: 'rect', pageIndex: 0, points: [[50, 50], [150, 100]], style: { ...DEFAULT_STYLES.rect }, comment: 'New', status: 'none', author: 'Ann', createdAt: 1, modifiedAt: 1 };
  assert.ok(!markupsToXfdf([m], () => matrix).includes('<popup'));
  const doc = await PDFDocument.create();
  doc.addPage([H, H]);
  const { dicts } = await save(await doc.save(), [m], []);
  assert.equal(dicts.length, 1);
  assert.equal(dicts[0]!.get(PDFName.of('Popup')), undefined);
  assert.ok(!dicts.some((d) => nameOfSubtype(d) === 'Popup'));
});

const nameOfSubtype = (d: PDFDict) => d.lookupMaybe(PDFName.of('Subtype'), PDFName)?.decodeText();
