import { expect, test, type App } from '../support/app.ts';

// File › Print on plan.pdf: three 1224 x 792 pt sheets.
const dialog = (app: App) => app.page.getByRole('dialog', { name: 'Print' });
const sheetCount = (app: App) => dialog(app).locator('.print-pager span');

test.beforeEach(async ({ app }) => {
  await app.open('plan.pdf');
  await app.cmd('file.print');
  await expect(dialog(app)).toBeVisible();
});

test('file.print previews each sheet on A4 and prints them', async ({ app }) => {
  const d = dialog(app);
  await expect(d.getByLabel('Paper size')).toHaveValue('A4');
  await expect(sheetCount(app)).toHaveText('Sheet 1 of 3');
  await expect(d.locator('.print-preview-paper')).toHaveAttribute('aria-busy', 'false', { timeout: 30_000 });
  const preview = d.getByRole('img', { name: 'Print preview' });
  // A4 portrait is taller than wide.
  const shape = () => preview.evaluate((c: HTMLCanvasElement) => c.width < c.height);
  expect(await shape()).toBe(true);
  await d.getByRole('button', { name: 'Landscape' }).click();
  await expect.poll(shape).toBe(false);
  await d.getByRole('button', { name: 'Print…' }).click();
  await expect.poll(() => app.printed(), { timeout: 30_000 }).toEqual([{ pages: 3 }]);
});

test('pages per sheet, ranges and content choices change what prints', async ({ app }) => {
  const d = dialog(app);
  await d.getByLabel('Scaling').selectOption('multiple');
  await d.getByRole('combobox', { name: /^Pages per sheet/ }).selectOption('2');
  await expect(sheetCount(app)).toHaveText('Sheet 1 of 2');
  await d.getByLabel('Page range').fill('1-2');
  await expect(sheetCount(app)).toHaveText('Sheet 1 of 1');
  await d.getByLabel('Print in greyscale').check();
  await d.getByLabel('Dim page content').check();
  await expect(d.locator('.print-preview-paper')).toHaveAttribute('aria-busy', 'false', { timeout: 30_000 });
  await d.getByRole('button', { name: 'Print…' }).click();
  await expect.poll(() => app.printed(), { timeout: 30_000 }).toEqual([{ pages: 1 }]);
});
