// A markup on one of the PDF's own layers (an annotation with /OC, as Revu saves them) hides with the
// layer when its eye is switched off in the Layers panel.
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFString } from 'pdf-lib';
import { expect, test } from '../support/app.ts';

/** One page, a "Markups LR" layer with a "Beams" layer under it, and a rectangle markup on Beams. */
async function layeredPdf(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([792, 612]);
  page.drawText('Layered test', { x: 40, y: 560, size: 18 });
  const ctx = doc.context;
  const ocg = (name: string) => ctx.register(ctx.obj({ Type: 'OCG', Name: PDFString.of(name) }));
  const parent = ocg('Markups LR');
  const beams = ocg('Beams');
  doc.catalog.set(PDFName.of('OCProperties'), ctx.obj({ OCGs: [parent, beams], D: { Order: [parent, [beams]], ON: [parent, beams] } }));
  const annot = ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Square', Rect: [200, 200, 500, 400], C: [1, 0, 0], BS: { W: 4 }, OC: beams, NM: PDFString.of('beam-1'), Subj: PDFString.of('Rectangle') }));
  page.node.set(PDFName.of('Annots'), ctx.obj([annot]));
  return Buffer.from(await doc.save());
}

test("switching a PDF layer off hides the markups on it, and on again shows them", async ({ app }) => {
  await app.page.locator('input[type=file][accept*="pdf"]').first().setInputFiles({ name: 'layered.pdf', mimeType: 'application/pdf', buffer: await layeredPdf() });
  await expect.poll(async () => (await app.markups().catch(() => [])).length, { timeout: 30_000 }).toBe(1);
  const hidden = () => app.page.evaluate(() => [...(window.__nb.tools as unknown as { hiddenLayers: Set<string> }).hiddenLayers]);
  await app.panel('Layers');
  // One "Beams" row: the PDF layer, with the markup on it counted there rather than listed again.
  await app.page.getByRole('button', { name: 'Hide Beams', exact: true }).click();
  await expect.poll(hidden).toEqual(['Beams']);
  await app.page.getByRole('button', { name: 'Show Beams', exact: true }).click();
  await expect.poll(hidden).toEqual([]);
});

/** One page with a single PDF layer, "Base", and nothing on it. */
async function basePdf(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([792, 612]);
  page.drawText('Base layer test', { x: 40, y: 560, size: 18 });
  const ctx = doc.context;
  const base = ctx.register(ctx.obj({ Type: 'OCG', Name: PDFString.of('Base') }));
  doc.catalog.set(PDFName.of('OCProperties'), ctx.obj({ OCGs: [base], D: { Order: [base], ON: [base] } }));
  return Buffer.from(await doc.save());
}

test('a markup layer saved and opened again is listed once, as the PDF layer it became, with its markups', async ({ app }) => {
  const { page } = app;
  const openPdf = (name: string, buffer: Buffer) =>
    page.locator('input[type=file][accept*="pdf"]').first().setInputFiles({ name, mimeType: 'application/pdf', buffer });
  const row = (name: string) => page.locator('.layers-grid tbody tr', { hasText: name });
  const hidden = () => page.evaluate(() => [...(window.__nb.tools as unknown as { hiddenLayers: Set<string> }).hiddenLayers]);

  await openPdf('base.pdf', await basePdf());
  await expect.poll(async () => (await app.documents()).find((d) => d.active)?.name, { timeout: 30_000 }).toMatch(/^base/);
  await app.panel('Layers');
  await expect(page.getByRole('button', { name: 'Hide Base', exact: true })).toBeVisible();

  // A markup layer "Electrical", made active so the rectangle drawn next goes on it.
  await page.locator('.layers-bar button[title="Add Layer"]').click();
  await page.getByRole('menuitem', { name: 'Add After…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add Layer' });
  await dialog.getByRole('textbox').fill('Electrical');
  await dialog.getByRole('button', { name: 'Add' }).click();
  await row('Electrical').locator('.layer-label').dblclick();
  await app.tool('rect');
  await app.drag([120, 120], [220, 200]);
  await expect.poll(async () => (await app.raw()).map((m) => m.layer)).toEqual(['Electrical']);

  // Saving makes "Electrical" a PDF layer, with the rectangle's annotation on it.
  await app.cmd('file.saveAs');
  await expect.poll(async () => (await app.saved()).length, { timeout: 30_000 }).toBeGreaterThan(0);
  const saved = (await app.saved()).at(-1)!;
  const doc = await PDFDocument.load(saved.bytes);
  const ocgs = doc.catalog.lookup(PDFName.of('OCProperties'), PDFDict).lookup(PDFName.of('OCGs'), PDFArray).asArray();
  const names = ocgs.map((r) => doc.context.lookup(r, PDFDict).lookup(PDFName.of('Name'), PDFString, PDFHexString).decodeText());
  expect(names).toEqual(['Base', 'Electrical']);

  await openPdf('reopened.pdf', saved.bytes);
  await expect.poll(async () => (await app.documents()).find((d) => d.active)?.name, { timeout: 30_000 }).toMatch(/^reopened/);
  await expect.poll(async () => (await app.markups()).length, { timeout: 30_000 }).toBe(1);
  await app.panel('Layers');
  // The PDF layers are read once the file is open; "Base" showing means they are listed.
  await expect(page.getByRole('button', { name: 'Hide Base', exact: true })).toBeVisible();

  // One "Electrical" row, counting the rectangle; its eye hides the rectangle and shows it again.
  await expect(page.getByRole('button', { name: 'Hide Electrical', exact: true })).toHaveCount(1);
  await expect(page.locator('.layers-grid tbody tr')).toHaveCount(2);
  await expect(row('Electrical').locator('td.layer-name')).toHaveAttribute('title', '1 markup');
  await page.getByRole('button', { name: 'Hide Electrical', exact: true }).click();
  await expect.poll(hidden).toEqual(['Electrical']);
  await expect(page.getByRole('button', { name: 'Show Electrical', exact: true })).toHaveCount(1);
  await page.getByRole('button', { name: 'Show Electrical', exact: true }).click();
  await expect.poll(hidden).toEqual([]);

  // A layer with markups offers Delete Layer greyed out, saying why on hover.
  await row('Electrical').click({ button: 'right' });
  const del = page.getByRole('menuitem', { name: 'Delete Layer' });
  await expect(del).toBeDisabled();
  await expect(del).toHaveAttribute('title', 'Layers with existing markups cannot be deleted.');
  await page.keyboard.press('Escape');
  expect(app.errors).toEqual([]);
});
