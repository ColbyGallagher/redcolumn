import { expect, test } from '../support/app.ts';

// The tuning numbers in Preferences: one is changed, saved and kept; a value past its limit is
// held at the limit. (Connect Shapes: In-Line Tolerance is the first; later features add their own.)

const saved = (app: { page: import('@playwright/test').Page }, key: string) =>
  app.page.evaluate((k) => (JSON.parse(localStorage.getItem('nb.settings') ?? '{}') as Record<string, unknown>)[k], key);

test('a tuning number is saved and kept', async ({ app }) => {
  await app.cmd('file.preferences');
  const dialog = app.page.getByRole('dialog');
  await dialog.getByRole('tab', { name: 'Tools', exact: true }).click();
  await dialog.getByRole('tab', { name: 'Markup', exact: true }).click();
  const input = dialog.getByLabel('Connect Shapes: In-Line Tolerance', { exact: true });
  // It says what it does on hover.
  await expect(input.locator('xpath=..')).toHaveAttribute('title', /\w/);
  await input.fill('5');
  await expect(input).toHaveValue('5');
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(await saved(app, 'connectInLineTolerance')).toBe(5);

  // Opened again, the dialog shows the kept value.
  await app.cmd('file.preferences');
  await dialog.getByRole('tab', { name: 'Tools', exact: true }).click();
  await dialog.getByRole('tab', { name: 'Markup', exact: true }).click();
  await expect(dialog.getByLabel('Connect Shapes: In-Line Tolerance', { exact: true })).toHaveValue('5');
});

test('a tuning number past its limit is held at the limit, and 0 is allowed', async ({ app }) => {
  await app.cmd('file.preferences');
  const dialog = app.page.getByRole('dialog');
  await dialog.getByRole('tab', { name: 'Tools', exact: true }).click();
  await dialog.getByRole('tab', { name: 'Markup', exact: true }).click();
  const input = dialog.getByLabel('Connect Shapes: In-Line Tolerance', { exact: true });
  await input.fill('500');
  await expect(input).toHaveValue('72');
  await input.fill('0');
  await expect(input).toHaveValue('0');
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(await saved(app, 'connectInLineTolerance')).toBe(0);
});
