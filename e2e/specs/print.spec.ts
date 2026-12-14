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
  await d.getByRole('button', { name: /^Print…?$/ }).click();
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
  await d.getByRole('button', { name: /^Print…?$/ }).click();
  await expect.poll(() => app.printed(), { timeout: 30_000 }).toEqual([{ pages: 1 }]);
});

test('Select window hides the dialog and prints the box dragged out', async ({ app }) => {
  const d = dialog(app);
  await d.getByRole('button', { name: 'Select window' }).click();
  await expect(d).toBeHidden();
  await app.drag([300, 200], [600, 400]);
  await expect(d).toBeVisible();
  await expect(d.getByRole('radio', { name: 'Selected window' })).toBeChecked();
  await expect(sheetCount(app)).toHaveText('Sheet 1 of 1');
  await d.getByRole('button', { name: /^Print…?$/ }).click();
  await expect.poll(() => app.printed(), { timeout: 30_000 }).toEqual([{ pages: 1 }]);
});

test('Esc leaves Select window, and Current view prints one sheet', async ({ app }) => {
  const d = dialog(app);
  await d.getByRole('button', { name: 'Select window' }).click();
  await expect(d).toBeHidden();
  // Keys go to the page while it is hidden, not to the button that was pressed.
  expect(await app.page.evaluate(() => !!document.activeElement?.closest('[role="dialog"]'))).toBe(false);
  await app.page.keyboard.press('Escape');
  await expect(d).toBeVisible();
  await expect(d.getByRole('button', { name: 'Select window' })).toBeFocused();
  await d.getByRole('radio', { name: 'Current view' }).check();
  await expect(sheetCount(app)).toHaveText('Sheet 1 of 1');
});

test('a saved preset brings its settings back', async ({ app }) => {
  const d = dialog(app);
  await d.getByLabel('Paper size').selectOption('A3');
  await d.getByRole('button', { name: 'Save as preset…' }).click();
  await d.getByLabel('Preset name').fill('Site set');
  await d.getByLabel('Preset name').press('Enter');
  await d.getByRole('button', { name: 'Cancel' }).click();
  await app.cmd('file.print');
  await expect(d.getByLabel('Paper size')).toHaveValue('A4');
  await d.getByRole('combobox', { name: 'Preset' }).selectOption('Site set');
  await expect(d.getByLabel('Paper size')).toHaveValue('A3');
});

test('the desktop app prints straight to the chosen printer', async ({ app }) => {
  test.skip(app.kind !== 'desktop', 'A browser cannot list printers.');
  const d = dialog(app);
  const printer = d.getByRole('combobox', { name: 'Printer' });
  await expect(printer).toHaveValue('e2e-b');
  await printer.selectOption('e2e-a');
  await d.getByRole('spinbutton', { name: 'Copies' }).fill('3');
  await d.getByRole('combobox', { name: 'Two-sided' }).selectOption({ label: 'Flip on long edge' });
  await d.getByRole('button', { name: 'Print', exact: true }).click();
  await expect.poll(() => app.printSettings(), { timeout: 30_000 }).toEqual({ deviceName: 'e2e-a', copies: 3, width: 595, height: 842, greyscale: false, duplex: 'long-edge' });
});
