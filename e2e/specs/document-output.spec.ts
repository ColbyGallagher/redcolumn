import { PDFArray, PDFDict, PDFDocument, PDFName, StandardFonts, rgb } from 'pdf-lib';
import { expect, test, type App } from '../support/app.ts';
import { PLAN } from '../support/driver.ts';

// Document › OCR, Archive as PDF/A, Security, Colour Processing and Revisions, and File › New PDF,
// Close All and About, each checked on what it produces.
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

const modal = (app: App, title: string) => app.page.locator('.modal').filter({ has: app.page.locator('h3', { hasText: title }) });

/** The colour of one pixel of a PNG, read by the browser. */
function pixel(app: App, png: Buffer, x: number, y: number) {
  return app.page.evaluate(
    async ([b64, x, y]) => {
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const bmp = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
      const c = new OffscreenCanvas(bmp.width, bmp.height);
      const ctx = c.getContext('2d')!;
      ctx.drawImage(bmp, 0, 0);
      return [...ctx.getImageData(x, y, 1, 1).data.slice(0, 3)];
    },
    [png.toString('base64'), x, y] as const,
  );
}

/** File › Export › Page Images of the current page at 72 dpi (a point is a pixel), with no markups. */
async function pageImage(app: App) {
  await app.cmd('file.exportImages');
  const dialog = modal(app, 'Export Page Images');
  await dialog.locator('select').nth(2).selectOption('72');
  await dialog.getByLabel('Include markups').uncheck();
  const before = (await app.saved()).length;
  await dialog.getByRole('button', { name: 'Export' }).click();
  return (await nextSaved(app, before)).bytes;
}

test.afterEach(async ({ app }) => {
  expect(app.errors).toEqual([]);
});

test('document.ocr makes a scanned page searchable', async ({ app }) => {
  // A "scan": a picture of the words DOOR SCHEDULE on a page with no text layer.
  const png = await app.page.evaluate(async () => {
    const c = new OffscreenCanvas(1200, 300);
    const ctx = c.getContext('2d')!;
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.fillStyle = '#000';
    ctx.font = 'bold 110px sans-serif';
    ctx.textBaseline = 'middle';
    ctx.fillText('DOOR SCHEDULE', 40, 150);
    const bytes = new Uint8Array(await (await c.convertToBlob({ type: 'image/png' })).arrayBuffer());
    let bin = '';
    for (const b of bytes) bin += String.fromCharCode(b);
    return btoa(bin);
  });
  const pdf = await PDFDocument.create();
  const image = await pdf.embedPng(Buffer.from(png, 'base64'));
  // 1200 x 300 px drawn at 600 x 150 pt is 144 dpi.
  pdf.addPage([792, 612]).drawImage(image, { x: 96, y: 231, width: 600, height: 150 });
  await openBytes(app, 'scan.pdf', await pdf.save());
  expect(await app.search('SCHEDULE')).toEqual([]);

  await app.cmd('document.ocr');
  const dialog = modal(app, 'OCR');
  await expect(dialog).toBeVisible();
  // The page has no text, so it is the one picked.
  await expect(dialog.getByLabel('Pages without text (1)')).toBeChecked();
  await dialog.getByRole('button', { name: 'Run OCR' }).click();
  await expect(dialog).toBeHidden();
  await expect.poll(() => app.search('SCHEDULE'), { timeout: 120_000, intervals: [2000] }).toEqual([1]);
  expect(await app.search('DOOR')).toEqual([1]);
});

test('document.ocr on a page that has text offers the current page instead', async ({ app }) => {
  await app.open('plan.pdf');
  await app.cmd('document.ocr');
  const dialog = modal(app, 'OCR');
  await expect(dialog.getByLabel('Pages without text (0)')).toBeDisabled();
  await expect(dialog.getByLabel('Current page (1)')).toBeChecked();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toBeHidden();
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

test('document.security saves a copy that needs its password, which opens again with it', async ({ app }) => {
  await app.open('plan.pdf');
  await drawRoom(app);
  await app.cmd('document.security');
  const dialog = modal(app, 'Security');
  await expect(dialog).toBeVisible();
  const save = dialog.getByRole('button', { name: 'Save Protected Copy…' });
  // Nothing protected yet: an open password or limits are needed.
  await expect(save).toBeDisabled();
  await dialog.getByLabel('Password', { exact: true }).fill('kestrel');
  await dialog.getByLabel('Again').fill('kestrel-typo');
  await expect(save).toBeDisabled();
  await dialog.getByLabel('Again').fill('kestrel');
  const before = (await app.saved()).length;
  await save.click();
  const file = await nextSaved(app, before);
  expect(file.name).toBe('plan (protected).pdf');
  // Encrypted with AES-256 (security handler revision 6).
  const text = file.bytes.toString('latin1');
  expect(text).toMatch(/\/Encrypt\s+\d+\s+0\s+R/);
  expect(text).toMatch(/\/R\s*6\b/);
  await expect(PDFDocument.load(file.bytes)).rejects.toThrow(/encrypted/i);

  // Opening it asks for the password; with it, the pages and the markup are back.
  await app.clearMarkups();
  await app.page.locator('input[type=file][accept*="pdf"]').first().setInputFiles({ name: 'protected.pdf', mimeType: 'application/pdf', buffer: file.bytes });
  const ask = app.page.locator('.modal').filter({ hasText: 'protected.pdf is protected' });
  await ask.locator('input[type=password]').fill('kestrel');
  await ask.getByRole('button', { name: 'Open' }).click();
  await expect.poll(async () => (await app.documents()).find((d) => d.active)?.name, { timeout: 30_000 }).toMatch(/^protected/);
  expect((await app.documents()).find((d) => d.active)?.pageCount).toBe(PLAN.pageCount);
  await expect.poll(async () => (await app.markups()).map((m) => m.page)).toEqual([1]);
});

test('document.colour turns a red line black, and document.revisions brings back the drawing before', async ({ app }) => {
  // A red bar across a white page, 20 pt thick, centred on y = 300 (from the top).
  const pdf = await PDFDocument.create();
  pdf.addPage([W, H]).drawRectangle({ x: 100, y: H - 310, width: 400, height: 20, color: rgb(1, 0, 0) });
  await openBytes(app, 'red.pdf', await pdf.save());
  const red = [255, 0, 0];
  const black = [0, 0, 0];
  expect(await pixel(app, await pageImage(app), 300, 300)).toEqual(red);

  await app.cmd('document.colour');
  const dialog = modal(app, 'Colour Processing');
  await dialog.getByLabel('Black (everything but white)').check();
  await dialog.getByRole('button', { name: 'OK' }).click();
  await expect(dialog).toBeHidden({ timeout: 30_000 });
  await expect(app.notice()).toContainText('Document › Revisions');
  await expect.poll(async () => pixel(app, await pageImage(app), 300, 300), { timeout: 30_000 }).toEqual(black);
  // White stays white.
  expect(await pixel(app, await pageImage(app), 600, 600)).toEqual([255, 255, 255]);

  await app.cmd('document.revisions');
  const revisions = modal(app, 'Revisions of red.pdf');
  await expect(revisions).toBeVisible();
  const rows = revisions.locator('.revision-list tr');
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('Before Colour Processing');
  // Restore asks first (the test fixture accepts) and keeps the current version as a revision.
  await rows.first().getByRole('button', { name: 'Restore' }).click();
  await expect(revisions).toBeHidden();
  await expect.poll(async () => pixel(app, await pageImage(app), 300, 300), { timeout: 30_000 }).toEqual(red);
  await app.cmd('document.revisions');
  await expect(modal(app, 'Revisions of red.pdf').locator('.revision-list tr')).toHaveCount(2);
});

test('file.newPdf makes a blank document of the chosen size and page count', async ({ app }) => {
  await app.cmd('file.newPdf');
  const dialog = modal(app, 'New PDF');
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Pages').fill('2');
  await dialog.getByRole('button', { name: 'Create' }).click();
  await expect(dialog).toBeHidden();
  await expect.poll(async () => (await app.documents()).find((d) => d.active)?.pageCount, { timeout: 20_000 }).toBe(2);
  // Letter, portrait: 8.5 x 11 in = 612 x 792 pt.
  for (const n of [1, 2]) {
    const p = await app.pageInfo(n);
    expect([Math.round(p.width), Math.round(p.height)]).toEqual([612, 792]);
  }
});

test('file.newFromTemplate starts a new document from a PDF kept as a template', async ({ app }) => {
  await app.open('plan.pdf');
  // Nothing is a template yet.
  expect((await app.command('file.newFromTemplate')).enabled).toBe(false);
  await app.cmd('file.newPdf');
  const dialog = modal(app, 'New PDF');
  await dialog.getByRole('button', { name: 'Save Open PDF as Template' }).click();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toBeHidden();
  await expect.poll(async () => (await app.command('file.newFromTemplate')).enabled).toBe(true);
  await app.cmd('file.newFromTemplate');
  // One template, so it is used straight away; the new document's name is asked for.
  const ask = app.page.locator('.modal').filter({ hasText: 'A new document from the template "plan.pdf".' });
  await expect(ask.locator('input')).toHaveValue('plan copy.pdf');
  await ask.locator('input').fill('Level 2 plan.pdf');
  await ask.getByRole('button', { name: 'Create' }).click();
  await expect.poll(async () => (await app.documents()).find((d) => d.active)?.name, { timeout: 20_000 }).toBe('Level 2 plan.pdf');
  expect((await app.documents()).find((d) => d.active)?.pageCount).toBe(PLAN.pageCount);
  // DOOR SCHEDULE is on the plan's second page.
  expect(await app.search('DOOR SCHEDULE')).toEqual([PLAN.search['DOOR SCHEDULE']!.firstPage + 1]);
});

test('file.closeAll closes every open document', async ({ app }) => {
  await app.open('plan.pdf', 'plan-rev1.pdf');
  expect(await app.documents()).toHaveLength(2);
  await app.cmd('file.closeAll');
  await expect.poll(async () => (await app.documents()).length).toBe(0);
  expect((await app.command('file.closeAll')).enabled).toBe(false);
});

test('file.about names the version and the licence', async ({ app }) => {
  const message = new Promise<string>((done) => app.page.once('dialog', (d) => done(d.message())));
  await app.cmd('file.about');
  const text = await message;
  expect(text).toMatch(/^redcolumn \S+: PDF markup and takeoff for construction drawings\./);
  expect(text).toContain('Apache License 2.0');
});
