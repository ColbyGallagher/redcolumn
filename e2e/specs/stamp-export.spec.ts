import { PDFDocument, PDFName } from 'pdf-lib';
import { expect, test, type App } from '../support/app.ts';

/** Makes a stamp in the Stamps dialog: its name and wording, and a text field named `field` if given. */
async function makeStamp(app: App, name: string, lines: string, field?: string) {
  const dialog = app.page.getByRole('dialog', { name: 'Stamps' });
  await dialog.getByRole('button', { name: 'New…' }).click();
  await dialog.locator('#stamp-name').fill(name);
  await dialog.locator('#stamp-lines').fill(lines);
  if (field) {
    await dialog.getByRole('button', { name: 'Add Text Field' }).click();
    await dialog.getByLabel('Field name').fill(field);
  }
  await dialog.getByRole('button', { name: 'Save Stamp' }).click();
  await expect(dialog.locator('.stamp-list li.picked .name')).toHaveText(name);
}

/** Picks a stamp in the dialog and deletes it (the test answers "Delete?" with OK). */
async function deleteStamp(app: App, name: string) {
  const dialog = app.page.getByRole('dialog', { name: 'Stamps' });
  await dialog.locator('.stamp-list li').filter({ hasText: name }).click();
  await dialog.getByRole('button', { name: 'Delete' }).click();
  await expect(dialog.locator('.stamp-list li .name').filter({ hasText: name })).toHaveCount(0);
}

/** The next file the app saves, after `run` asks it to. */
async function nextSaved(app: App, run: () => Promise<void>) {
  const before = (await app.saved()).length;
  await run();
  await expect.poll(async () => (await app.saved()).length, { timeout: 20_000 }).toBe(before + 1);
  return (await app.saved()).at(-1)!;
}

test.describe('stamp export', () => {
  test.beforeEach(async ({ app }) => {
    await app.open('plan.pdf');
  });

  test.afterEach(async ({ app }) => {
    expect(app.errors).toEqual([]);
  });

  test('a stamp with a field exports as a stamp PDF and imports back with its field', async ({ app }) => {
    await app.cmd('tools.stamps');
    const dialog = app.page.getByRole('dialog', { name: 'Stamps' });
    await makeStamp(app, 'E2E Export', 'EXPORTED\nRef: {Field 1}', 'Ref');

    const file = await nextSaved(app, async () => {
      await dialog.getByRole('button', { name: 'Export ▾' }).click();
      await dialog.getByRole('menuitem', { name: 'This Stamp as PDF (Bluebeam Revu, Adobe Acrobat)…' }).click();
    });
    expect(file.name).toBe('E2E Export.pdf');
    // A one-page stamp PDF: its title, the art box Revu reads, and the field as a form field.
    const pdf = await PDFDocument.load(file.bytes);
    expect(pdf.getPageCount()).toBe(1);
    expect(pdf.getTitle()).toBe('E2E Export');
    expect(pdf.getPage(0).node.get(PDFName.of('ArtBox'))).toBeTruthy();
    expect(pdf.getForm().getFields()).toHaveLength(1);

    await deleteStamp(app, 'E2E Export');
    await dialog.locator('input[type=file]').setInputFiles({ name: 'E2E Export.pdf', mimeType: 'application/pdf', buffer: Buffer.from(file.bytes) });
    await expect(dialog.getByRole('status')).toHaveText('Imported 1 stamp.');
    await expect(dialog.locator('.stamp-list li.picked .name')).toHaveText('E2E Export');

    // Placing it asks for its field again.
    await dialog.getByRole('button', { name: 'Place' }).click();
    const fill = app.page.getByRole('dialog', { name: 'E2E Export' });
    await expect(fill.getByLabel('Ref')).toBeVisible();
    await fill.getByLabel('Ref').fill('R-1');
    await fill.getByRole('button', { name: 'Place' }).click();
    await app.drag([300, 450], [450, 520]);
    const [m] = (await app.raw()) as { stamp?: { lines: string[] } }[];
    expect(m!.stamp!.lines).toEqual(['EXPORTED', 'Ref: R-1']);
  });

  test('all my stamps export as a library file, and importing it brings them back', async ({ app }) => {
    await app.cmd('tools.stamps');
    const dialog = app.page.getByRole('dialog', { name: 'Stamps' });
    // With no stamps of your own there is nothing to put in a library file.
    await dialog.getByRole('button', { name: 'Export ▾' }).click();
    await expect(dialog.getByRole('menuitem', { name: 'All My Stamps as a Library File…' })).toBeDisabled();
    await dialog.getByRole('button', { name: 'Export ▾' }).click();

    await makeStamp(app, 'E2E One', 'FIRST');
    await makeStamp(app, 'E2E Two', 'SECOND\nBy {User}');
    const file = await nextSaved(app, async () => {
      await dialog.getByRole('button', { name: 'Export ▾' }).click();
      await dialog.getByRole('menuitem', { name: 'All My Stamps as a Library File…' }).click();
    });
    expect(file.name).toBe('RedColumn Stamps.json');
    const data = JSON.parse(file.bytes.toString('utf8')) as { format: string; version: number; stamps: { name: string; lines: string[] }[] };
    expect(data.format).toBe('redcolumn-stamps');
    expect(data.version).toBe(1);
    expect(data.stamps.map((s) => [s.name, s.lines])).toEqual([
      ['E2E One', ['FIRST']],
      ['E2E Two', ['SECOND', 'By {User}']],
    ]);

    await deleteStamp(app, 'E2E One');
    await deleteStamp(app, 'E2E Two');
    await dialog.locator('input[type=file]').setInputFiles({ name: 'RedColumn Stamps.json', mimeType: 'application/json', buffer: Buffer.from(file.bytes) });
    await expect(dialog.getByRole('status')).toHaveText('Imported 2 stamps.');
    await expect(dialog.locator('.stamp-list li .name').filter({ hasText: /^E2E (One|Two)$/ })).toHaveText(['E2E One', 'E2E Two']);
    // Imported again, they replace themselves rather than doubling up.
    await dialog.locator('input[type=file]').setInputFiles({ name: 'RedColumn Stamps.json', mimeType: 'application/json', buffer: Buffer.from(file.bytes) });
    await expect(dialog.getByRole('status')).toHaveText('Imported 2 stamps.');
    await expect(dialog.locator('.stamp-list li .name').filter({ hasText: /^E2E (One|Two)$/ })).toHaveCount(2);
  });

  test('Export Stamps saves the library file, or says there is nothing to save', async ({ app }) => {
    await app.cmd('tools.exportStamps');
    await expect(app.notice()).toHaveText(/^You have no stamps of your own to export\./);

    await app.cmd('tools.stamps');
    const dialog = app.page.getByRole('dialog', { name: 'Stamps' });
    await makeStamp(app, 'E2E Palette', 'FROM THE MENU');
    await dialog.getByRole('button', { name: 'Close' }).click();
    const file = await nextSaved(app, () => app.cmd('tools.exportStamps'));
    expect(file.name).toBe('RedColumn Stamps.json');
    expect((JSON.parse(file.bytes.toString('utf8')) as { stamps: { name: string }[] }).stamps.map((s) => s.name)).toEqual(['E2E Palette']);
  });
});
