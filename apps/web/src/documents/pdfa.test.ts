import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import fontkit from '@pdf-lib/fontkit';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRawStream, StandardFonts } from 'pdf-lib';
import { archiveAsPdfA, pdfaPart, srgbProfile } from './pdfa.ts';
import { assertValidPdf } from '@nb/markup/test/qpdf';

test('the sRGB profile is a well-formed ICC display profile', () => {
  const p = srgbProfile();
  const view = new DataView(p.buffer);
  assert.equal(view.getUint32(0), p.length);
  assert.equal(new TextDecoder().decode(p.subarray(36, 40)), 'acsp');
  assert.equal(new TextDecoder().decode(p.subarray(12, 20)), 'mntrRGB ');
  const count = view.getUint32(128);
  assert.equal(count, 9);
  for (let i = 0; i < count; i++) {
    const off = view.getUint32(132 + i * 12 + 4);
    const size = view.getUint32(132 + i * 12 + 8);
    assert.ok(off % 4 === 0 && off + size <= p.length);
  }
});

/** A square annotation with an (empty) appearance, so it is drawn the same everywhere. */
function square(doc: PDFDocument, f: number) {
  const ap = doc.context.register(doc.context.flateStream('', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 40, 40] }));
  return doc.context.register(doc.context.obj({ Type: 'Annot', Subtype: 'Square', Rect: [10, 10, 50, 50], F: f, AP: { N: ap } }));
}

test('archiving adds the output intent, PDF/A metadata and file ID, and fixes annotations', async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([200, 200]);
  const attachment = doc.context.register(doc.context.obj({ Type: 'Annot', Subtype: 'FileAttachment', Rect: [0, 0, 10, 10], F: 4 }));
  page.node.set(PDFName.of('Annots'), doc.context.obj([square(doc, 0), square(doc, 2), attachment]));
  doc.catalog.set(PDFName.of('OpenAction'), doc.context.obj({ S: 'JavaScript', JS: 'app.alert(1)' }));
  const { bytes, changes, blocking } = await archiveAsPdfA(await doc.save(), 'Test');
  assertValidPdf(bytes, 'archiveAsPdfA basic');
  const out = await PDFDocument.load(bytes);
  assert.deepEqual(blocking, []);
  assert.equal(new TextDecoder().decode(bytes.subarray(0, 8)), '%PDF-1.7');
  assert.equal(await pdfaPart(bytes), 'PDF/A-2b');
  const intent = out.catalog.lookup(PDFName.of('OutputIntents'), PDFArray).lookup(0, PDFDict);
  assert.equal(intent.get(PDFName.of('S'))?.toString(), '/GTS_PDFA1');
  assert.ok(intent.lookup(PDFName.of('DestOutputProfile')) instanceof PDFRawStream);
  assert.ok(out.context.trailerInfo.ID);
  assert.equal(out.catalog.has(PDFName.of('OpenAction')), false);
  // The screen-only one now prints; the hidden one and the attachment are gone.
  const annots = out.getPage(0).node.lookup(PDFName.of('Annots'), PDFArray);
  assert.equal(annots.size(), 1);
  assert.equal(annots.lookup(0, PDFDict).lookup(PDFName.of('F'), PDFNumber).asNumber(), 4);
  assert.ok(changes.some((c) => /Left out 1 hidden/.test(c)));
  assert.ok(changes.some((c) => /Set 1 annotation .*print/.test(c)));
  assert.ok(changes.some((c) => /Removed 1 attached file/.test(c)));
  assert.equal(out.getTitle(), 'Test');
});

test('a file with fonts it does not embed, or annotations without appearances, is not marked PDF/A', async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([200, 200]);
  page.drawText('Hello', { font: await doc.embedFont(StandardFonts.Helvetica) });
  page.node.set(PDFName.of('Annots'), doc.context.obj([doc.context.obj({ Type: 'Annot', Subtype: 'Square', Rect: [10, 10, 50, 50], F: 4 })]));
  const { bytes, blocking } = await archiveAsPdfA(await doc.save(), 'Test');
  assertValidPdf(bytes, 'archiveAsPdfA blocked');
  assert.ok(blocking.some((b) => /does not embed: Helvetica/.test(b)));
  assert.ok(blocking.some((b) => /no appearance/.test(b)));
  assert.equal(await pdfaPart(bytes), null);
});

/** The Liberation file standing in for each standard font, as the app serves them. */
const LIBERATION: Record<string, string> = {
  Helvetica: 'LiberationSans-Regular.ttf',
  'Helvetica-Bold': 'LiberationSans-Bold.ttf',
  'Times-Roman': 'LiberationSerif-Regular.ttf',
  'Times-Bold': 'LiberationSerif-Bold.ttf',
  Courier: 'LiberationMono-Regular.ttf',
};
const standardFont = async (name: string) => (LIBERATION[name] ? new Uint8Array(await readFile(new URL(`../../public/fonts/${LIBERATION[name]}`, import.meta.url))) : null);

test('a drawing in the standard fonts, not embedded, archives as PDF/A with them embedded', async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([400, 200]);
  page.drawText('SHEET A-101', { x: 10, y: 150, font: await doc.embedFont(StandardFonts.Helvetica) });
  page.drawText('FLOOR PLAN', { x: 10, y: 100, font: await doc.embedFont(StandardFonts.TimesRomanBold) });
  page.drawText('NOTE 1', { x: 10, y: 50, font: await doc.embedFont(StandardFonts.Courier) });
  const { bytes, blocking, changes } = await archiveAsPdfA(await doc.save(), 'Test', { standardFont });
  assertValidPdf(bytes, 'archiveAsPdfA standard fonts embedded');
  assert.deepEqual(blocking, []);
  assert.equal(await pdfaPart(bytes), 'PDF/A-2b');
  assert.ok(changes.some((c) => /Embedded 3 standard fonts/.test(c)), changes.join(' '));
  const out = await PDFDocument.load(bytes);
  const fonts = [...out.context.enumerateIndirectObjects()].map(([, o]) => o).filter((o): o is PDFDict => o instanceof PDFDict && o.get(PDFName.of('Type')) === PDFName.of('Font'));
  assert.equal(fonts.length, 3);
  for (const f of fonts) {
    assert.equal(f.get(PDFName.of('Subtype')), PDFName.of('TrueType'));
    assert.ok(f.lookup(PDFName.of('FontDescriptor'), PDFDict).has(PDFName.of('FontFile2')));
  }
  // The widths are Helvetica's (the Liberation fonts match them): H is 722, a space 278, in thousandths of the size.
  const sans = fonts.find((f) => f.get(PDFName.of('BaseFont'))?.toString() === '/LiberationSans')!;
  const widths = sans.lookup(PDFName.of('Widths'), PDFArray);
  const at = (c: string) => (widths.lookup(c.charCodeAt(0) - 32, PDFNumber) as PDFNumber).asNumber();
  assert.deepEqual([at('H'), at(' ')], [722, 278]);
});

test('a standard font keeps its own encoding when embedded: none (StandardEncoding) and MacRoman read the same characters after', async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([400, 200]);
  const plain = await doc.embedFont(StandardFonts.Helvetica);
  const mac = await doc.embedFont(StandardFonts.Helvetica);
  page.drawText("IT'S", { x: 10, y: 150, font: plain });
  page.drawText('CAFE', { x: 10, y: 100, font: mac });
  const saved = await PDFDocument.load(await doc.save());
  const fontDicts = () => [...saved.context.enumerateIndirectObjects()].map(([, o]) => o).filter((o): o is PDFDict => o instanceof PDFDict && o.get(PDFName.of('Type')) === PDFName.of('Font'));
  const [a, b] = fontDicts();
  // One font names no encoding (so it reads as StandardEncoding), the other MacRomanEncoding.
  a!.delete(PDFName.of('Encoding'));
  b!.set(PDFName.of('Encoding'), PDFName.of('MacRomanEncoding'));
  const { bytes, blocking } = await archiveAsPdfA(await saved.save(), 'Test', { standardFont });
  assertValidPdf(bytes, 'archiveAsPdfA standard and MacRoman encodings');
  assert.deepEqual(blocking, []);
  const out = await PDFDocument.load(bytes);
  const fonts = [...out.context.enumerateIndirectObjects()].map(([, o]) => o).filter((o): o is PDFDict => o instanceof PDFDict && o.get(PDFName.of('Type')) === PDFName.of('Font'));
  const width = (f: PDFDict, code: number) => (f.lookup(PDFName.of('Widths'), PDFArray).lookup(code - 32, PDFNumber) as PDFNumber).asNumber();
  const standard = fonts.find((f) => f.lookup(PDFName.of('Encoding')) instanceof PDFDict)!;
  const enc = standard.lookup(PDFName.of('Encoding'), PDFDict);
  assert.equal(enc.get(PDFName.of('BaseEncoding')), PDFName.of('WinAnsiEncoding'));
  // In StandardEncoding code 39 is quoteright (’), Helvetica width 222; WinAnsi's quotesingle (') is 191.
  const diffs = enc.lookup(PDFName.of('Differences'), PDFArray).asArray().map((x) => (x instanceof PDFNumber ? x.asNumber() : x.toString()));
  assert.deepEqual(diffs.slice(diffs.indexOf(39), diffs.indexOf(39) + 2), [39, '/quoteright']);
  assert.equal(width(standard, 39), 222);
  const macFont = fonts.find((f) => f.get(PDFName.of('Encoding')) === PDFName.of('MacRomanEncoding'))!;
  // MacRoman's 0x8E is é (Helvetica 556); read as WinAnsi it would be Ž (611).
  assert.equal(width(macFont, 0x8e), 556);
});

test('standard fonts stand for Arial, Times New Roman and Courier New too, but not Symbol', async () => {
  const { standardFontOf } = await import('./pdfa.ts');
  assert.deepEqual(
    ['Helvetica', 'Helvetica-BoldOblique', 'ArialMT', 'Arial,Bold', 'ABCDEF+Arial-BoldItalicMT', 'Times-Roman', 'TimesNewRomanPS-ItalicMT', 'Courier', 'CourierNewPS-BoldMT', 'Symbol', 'ZapfDingbats', 'Futura'].map(standardFontOf),
    ['Helvetica', 'Helvetica-BoldOblique', 'Helvetica', 'Helvetica-Bold', 'Helvetica-BoldOblique', 'Times-Roman', 'Times-Italic', 'Courier', 'Courier-Bold', null, null, null],
  );
});

test('fonts only used by the OCR text layer, and embedded fonts, pass', async () => {
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  const page = doc.addPage([200, 200]);
  const ocr = await doc.embedFont(StandardFonts.Helvetica);
  page.node.newFontDictionary('NBOCR', ocr.ref);
  const sans = await doc.embedFont(await readFile(new URL('../../public/fonts/LiberationSans-Regular.ttf', import.meta.url)));
  page.drawText('Hello', { font: sans });
  const { bytes, blocking } = await archiveAsPdfA(await doc.save(), 'Test');
  assertValidPdf(bytes, 'archiveAsPdfA embedded fonts + OCR');
  assert.deepEqual(blocking, []);
  assert.equal(await pdfaPart(bytes), 'PDF/A-2b');
});

test('markups exported with their fonts embedded archive as valid PDF/A, without the hidden ones', async () => {
  const { exportWithAnnotations } = await import('@nb/markup/export');
  const { DEFAULT_STYLES } = await import('@nb/markup');
  type M = import('@nb/markup').Markup;
  const mk = (m: Partial<M> & Pick<M, 'id' | 'type' | 'points'>): M => ({ pageIndex: 0, style: { ...DEFAULT_STYLES[m.type] }, status: 'none', author: 'Ann', createdAt: 1000, modifiedAt: 2000, ...m });
  const doc = await PDFDocument.create();
  doc.addPage([400, 300]);
  const markups = [mk({ id: 't', type: 'text', points: [[50, 50], [150, 90]], text: 'Hello' }), mk({ id: 'l', type: 'length', points: [[50, 150], [250, 150]] })];
  const files: Record<string, string> = { Helvetica: 'LiberationSans-Regular.ttf', 'Helvetica-Bold': 'LiberationSans-Bold.ttf' };
  const embedFont = async (d: PDFDocument, name: StandardFonts) => {
    d.registerFontkit(fontkit);
    return d.embedFont(await readFile(new URL(`../../public/fonts/${files[name]}`, import.meta.url)));
  };
  const exported = await exportWithAnnotations((await doc.save()).buffer as ArrayBuffer, markups, { embedFont });
  assertValidPdf(exported, 'exportWithAnnotations embedded fonts');
  const { bytes, blocking } = await archiveAsPdfA(exported, 'Test');
  assertValidPdf(bytes, 'archiveAsPdfA exported markups');
  assert.deepEqual(blocking, []);
  assert.equal(await pdfaPart(bytes), 'PDF/A-2b');
  // With the standard fonts instead, the same markups are blocked.
  const plain = await archiveAsPdfA(await exportWithAnnotations((await doc.save()).buffer as ArrayBuffer, markups), 'Test');
  assert.ok(plain.blocking.some((b) => /Helvetica/.test(b)));
});

test('an unembedded CID font stays blocking: only simple fonts are replaced by standard fonts', async () => {
  const doc = await PDFDocument.create();
  doc.addPage([200, 200]);
  const cid = doc.context.register(doc.context.obj({ Type: 'Font', Subtype: 'CIDFontType2', BaseFont: 'ArialMT', CIDSystemInfo: { Registry: 'Adobe', Ordering: 'Identity', Supplement: 0 } }));
  doc.context.register(doc.context.obj({ Type: 'Font', Subtype: 'Type0', BaseFont: 'ArialMT', Encoding: 'Identity-H', DescendantFonts: [cid] }));
  const { bytes, blocking } = await archiveAsPdfA(await doc.save(), 'Test', { standardFont });
  assert.ok(blocking.some((b) => /does not embed: ArialMT/.test(b)), blocking.join(' '));
  assert.equal(await pdfaPart(bytes), null);
  const out = await PDFDocument.load(bytes);
  const subtypes = [...out.context.enumerateIndirectObjects()].map(([, o]) => o).filter((o): o is PDFDict => o instanceof PDFDict && o.get(PDFName.of('Type')) === PDFName.of('Font')).map((f) => f.get(PDFName.of('Subtype'))?.toString());
  assert.deepEqual(subtypes.sort(), ['/CIDFontType2', '/Type0']);
});

test('names for faces the Liberation fonts do not match (narrow, black, light, ...) have no standard font', async () => {
  const { standardFontOf } = await import('./pdfa.ts');
  assert.deepEqual(
    ['Helvetica-Narrow', 'Helvetica-Narrow-Bold', 'Arial-Black', 'Arial,Narrow', 'Helvetica-Light', 'Helvetica-Condensed', 'Times-Semibold', 'Courier-Light'].map(standardFontOf),
    [null, null, null, null, null, null, null, null],
  );
});

test('a standard font with an encoding that cannot be placed (MacExpertEncoding) is not embedded', async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([200, 200]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  page.drawText('Hello', { font });
  const saved = await PDFDocument.load(await doc.save());
  for (const [, o] of saved.context.enumerateIndirectObjects()) if (o instanceof PDFDict && o.get(PDFName.of('Type')) === PDFName.of('Font')) o.set(PDFName.of('Encoding'), PDFName.of('MacExpertEncoding'));
  const { blocking } = await archiveAsPdfA(await saved.save(), 'Test', { standardFont });
  assert.ok(blocking.some((b) => /does not embed: Helvetica/.test(b)), blocking.join(' '));
});

test('fonts sharing a standard font share one embedded font file', async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([200, 200]);
  page.drawText('A', { font: await doc.embedFont(StandardFonts.Helvetica) });
  page.drawText('B', { font: await doc.embedFont(StandardFonts.Helvetica) });
  const { bytes, blocking } = await archiveAsPdfA(await doc.save(), 'Test', { standardFont });
  assert.deepEqual(blocking, []);
  const out = await PDFDocument.load(bytes);
  const files = new Set<string>();
  for (const [, o] of out.context.enumerateIndirectObjects()) if (o instanceof PDFDict && o.get(PDFName.of('FontFile2'))) files.add(o.get(PDFName.of('FontFile2'))!.toString());
  assert.equal(files.size, 1);
});
