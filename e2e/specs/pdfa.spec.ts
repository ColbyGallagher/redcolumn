import { PDFArray, PDFDict, PDFDocument, PDFName, StandardFonts, rgb } from 'pdf-lib';
import { expect, test, type App } from '../support/app.ts';
import { PLAN } from '../support/driver.ts';

// Document › Archive as PDF/A, checked on the file it saves.
const { room } = PLAN;
const W = PLAN.page.width;
const H = PLAN.page.height;

/** Opens PDF bytes made by the test through the app's file input. */
async function openBytes(app: App, name: string, bytes: Uint8Array) {
  await app.page.locator('input[type=file][accept*="pdf"]').first().setInputFiles({ name, mimeType: 'application/pdf', buffer: Buffer.from(bytes) });
  const base = name.replace(/\.pdf$/i, '');
  await expect.poll(async () => (await app.documents()).some((d) => d.active && d.name.startsWith(base) && d.pageCount > 0), { timeout: 30_000 }).toBe(true);
  await app.fit();
}

async function drawRoom(app: App) {
  await app.tool('rect');
  await app.drag([room.x, room.y], [room.x + room.w, room.y + room.h]);
  await app.tool('select');
  await expect.poll(async () => (await app.markups()).length).toBe(1);
}

/** Waits for the next file the app saves. */
async function nextSaved(app: App, before: number) {
  await expect.poll(async () => (await app.saved()).length, { timeout: 60_000 }).toBe(before + 1);
  return (await app.saved()).at(-1)!;
}

test.afterEach(async ({ app }) => {
  expect(app.errors).toEqual([]);
});

test('document.pdfa saves a PDF/A-2b copy that keeps the markups', async ({ app }) => {
  // A drawing with no text, so no font to embed: lines only.
  const pdf = await PDFDocument.create();
  pdf.addPage([W, H]).drawRectangle({ x: 100, y: 100, width: 400, height: 200, borderColor: rgb(0, 0, 0), borderWidth: 2 });
  await openBytes(app, 'lines.pdf', await pdf.save());
  await drawRoom(app);
  const before = (await app.saved()).length;
  await app.cmd('document.pdfa');
  const file = await nextSaved(app, before);
  expect(file.name).toBe('lines (PDF-A).pdf');
  const text = file.bytes.toString('latin1');
  // Its XMP metadata names the part and conformance, and an output intent gives its colours.
  expect(text).toMatch(/<pdfaid:part>2<\/pdfaid:part>|pdfaid:part="2"/);
  expect(text).toMatch(/<pdfaid:conformance>B<\/pdfaid:conformance>|pdfaid:conformance="B"/);
  const doc = await PDFDocument.load(file.bytes, { updateMetadata: false });
  expect(doc.catalog.has(PDFName.of('OutputIntents'))).toBe(true);
  // The rectangle is kept as an annotation with its own appearance (PDF/A needs one).
  const annots = doc.getPage(0).node.lookupMaybe(PDFName.of('Annots'), PDFArray)?.asArray().map((r) => doc.context.lookup(r, PDFDict)) ?? [];
  const square = annots.filter((a) => a.get(PDFName.of('Subtype'))?.toString() === '/Square');
  expect(square).toHaveLength(1);
  expect(square[0]!.has(PDFName.of('AP'))).toBe(true);
  await expect(app.notice()).toContainText('as PDF/A-2b');
  // The document here is unchanged.
  expect(await app.markups()).toHaveLength(1);
});

test('document.pdfa on a drawing with fonts it does not embed saves an archive copy not marked PDF/A', async ({ app }) => {
  // Words in Helvetica and in Symbol, both standard fonts the file does not embed. Helvetica has a
  // stand-in with the same widths (Liberation Sans) that the archive embeds; Symbol has none.
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([W, H]);
  page.drawText('DOOR SCHEDULE', { x: 100, y: H - 100, size: 24, font: await pdf.embedFont(StandardFonts.Helvetica) });
  page.drawText('\u0394\u03a3', { x: 100, y: H - 150, size: 24, font: await pdf.embedFont(StandardFonts.Symbol) });
  await openBytes(app, 'symbols.pdf', await pdf.save());
  await drawRoom(app);
  const before = (await app.saved()).length;
  // Its confirm() ("Save an archive copy anyway?") is accepted by the test fixture.
  await app.cmd('document.pdfa');
  const file = await nextSaved(app, before);
  expect(file.name).toBe('symbols (archive).pdf');
  expect(file.bytes.toString('latin1')).not.toMatch(/pdfaid:part/);
  // Helvetica's words now use Liberation Sans, embedded in its place.
  const fonts = (await PDFDocument.load(file.bytes, { updateMetadata: false })).context.enumerateIndirectObjects()
    .map(([, o]) => (o instanceof PDFDict && o.get(PDFName.of('Type')) === PDFName.of('Font') ? o.get(PDFName.of('BaseFont'))?.toString() : undefined))
    .filter(Boolean);
  expect(fonts).toContain('/LiberationSans');
  await expect(app.errorBar()).toContainText('The drawing uses fonts it does not embed: Symbol.');
  // The markup's appearance is written, so it is not one of the reasons.
  await expect(app.errorBar()).not.toContainText('no appearance');
});
