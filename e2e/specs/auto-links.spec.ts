import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { expect, test, type App } from '../support/app.ts';

// Sheet links are found again on their own when pages come in or get sheet numbers: a set put
// together from single sheets shows its references (SEE SHEET A-201) as links without Links › Re-detect.

/**
 * 17 x 11 in sheets, each with notes, its number in the title block and optionally a reference to
 * another sheet; `null` is a page with no text at all (a scan nobody has read yet).
 */
async function sheets(list: ({ number: string; see?: string } | null)[]): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const s of list) {
    const page = doc.addPage([1224, 792]);
    if (!s) continue;
    const text = (t: string, x: number, y: number, size: number) => page.drawText(t, { x, y: 792 - y, size, font, color: rgb(0, 0, 0) });
    text('FLOOR PLAN', 60, 60, 18);
    for (let i = 0; i < 30; i++) text('NOTE', 100 + (i % 10) * 60, 200 + Math.floor(i / 10) * 20, 8);
    if (s.see) text(`SEE SHEET ${s.see}`, 300, 300, 10);
    text('SHEET', 1010, 712, 8);
    text(s.number, 1010, 750, 24);
  }
  return Buffer.from(await doc.save());
}

const links = (app: App) =>
  app.page.evaluate(() =>
    (window.__nb.tools as unknown as { store: { allLinks(): { pageIndex: number; targetPage: number }[] } }).store
      .allLinks()
      .filter((l) => l.targetPage !== undefined && l.targetPage !== l.pageIndex)
      .map((l) => `${l.pageIndex + 1}>${l.targetPage + 1}`),
  );

const openPdf = async (app: App, name: string, buffer: Buffer, pages: number) => {
  await app.page.locator('input[type=file][accept*="pdf"]').first().setInputFiles({ name, mimeType: 'application/pdf', buffer });
  await expect.poll(async () => (await app.documents()).find((d) => d.active)?.pageCount, { timeout: 30_000 }).toBe(pages);
};

test('pages inserted into a sheet resolve its references without Re-detect', async ({ app }) => {
  await openPdf(app, 'A-101.pdf', await sheets([{ number: 'A-101', see: 'A-201' }]), 1);
  // A-201 is not in this file yet, so the reference links nowhere.
  await expect.poll(() => links(app)).toEqual([]);

  const chooser = app.page.waitForEvent('filechooser');
  await app.cmd('document.insertPages');
  await (await chooser).setFiles({ name: 'A-201.pdf', mimeType: 'application/pdf', buffer: await sheets([{ number: 'A-201' }]) });
  await expect.poll(async () => (await app.documents()).find((d) => d.active)?.pageCount, { timeout: 20_000 }).toBe(2);
  await expect.poll(() => links(app), { timeout: 20_000 }).toEqual(['1>2']);
});

test('a sheet number given by Page Labels (a scan with no text) becomes a link target without Re-detect', async ({ app }) => {
  await openPdf(app, 'set.pdf', await sheets([{ number: 'A-101', see: 'A-201' }, null]), 2);
  await expect.poll(() => links(app)).toEqual([]);

  // Typed and numbered from A-200: page 2 is A-201.
  await app.cmd('document.labelRegions');
  const panel = app.page.locator('.label-regions');
  await panel.getByLabel('Type it').check();
  await panel.getByRole('textbox', { name: 'Page label' }).fill('A-200');
  await panel.getByRole('textbox', { name: 'Page label' }).press('Enter');
  await expect.poll(() => links(app), { timeout: 20_000 }).toEqual(['1>2']);
});
