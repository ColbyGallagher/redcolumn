import { expect, test, type App } from '../support/app.ts';
import { PLAN } from '../support/driver.ts';

// Exports never suggest an open drawing's name, and the Markup Summary is named
// "<drawing> - Markup Summary" and starts from the Markups list's columns.
const { room } = PLAN;

const summaryDialog = (app: App) =>
  app.page.locator('.modal').filter({ has: app.page.locator('h3', { hasText: 'Markup Summary' }) });

test.beforeEach(async ({ app }) => {
  await app.open('plan.pdf');
});

async function drawRoom(app: App) {
  await app.tool('rect');
  await app.drag([room.x, room.y], [room.x + room.w, room.y + room.h]);
  await app.tool('select');
  await expect.poll(async () => (await app.markups()).length).toBe(1);
}

test('file.exportSummary never suggests the drawing’s own name for its PDF', async ({ app }) => {
  await drawRoom(app);
  await app.cmd('file.exportSummary');
  const summary = summaryDialog(app);
  await summary.getByRole('tab', { name: 'Output' }).click();
  await expect(summary.getByLabel('File name')).toHaveValue('plan - Markup Summary');
  await summary.getByLabel('Export as').selectOption({ label: 'PDF' });
  const before = (await app.saved()).length;
  await summary.getByRole('button', { name: 'OK' }).click();
  await expect.poll(async () => (await app.saved()).length, { timeout: 30_000 }).toBe(before + 1);
  expect((await app.saved()).at(-1)!.name).toBe('plan - Markup Summary.pdf');
});

test('file.exportSummary starts from the list’s columns and remembers the last choice', async ({ app }) => {
  await app.calibrate();
  await app.tool('area');
  await app.clicks([[room.x, room.y], [room.x + room.w, room.y], [room.x + room.w, room.y + room.h], [room.x, room.y + room.h]], 'enter');
  await app.tool('select');
  await expect.poll(async () => (await app.markups()).length).toBe(1);
  const summary = summaryDialog(app);
  await app.cmd('file.exportSummary');
  // The Markups list shows Measurement, so the report starts with it ticked.
  await expect(summary.getByRole('checkbox', { name: 'Measurement', exact: true })).toBeChecked();
  await summary.getByRole('checkbox', { name: 'Author', exact: true }).uncheck();
  await summary.getByRole('tab', { name: 'Output' }).click();
  await summary.getByLabel('Export as').selectOption({ label: 'CSV' });
  let before = (await app.saved()).length;
  await summary.getByRole('button', { name: 'OK' }).click();
  await expect.poll(async () => (await app.saved()).length, { timeout: 30_000 }).toBe(before + 1);
  await expect(summary).toBeHidden();
  // Opened again: Author stays unticked, CSV stays chosen.
  await app.cmd('file.exportSummary');
  await expect(summary.getByRole('checkbox', { name: 'Author', exact: true })).not.toBeChecked();
  await expect(summary.getByRole('checkbox', { name: 'Measurement', exact: true })).toBeChecked();
  await summary.getByRole('tab', { name: 'Output' }).click();
  await expect(summary.getByLabel('File name')).toHaveValue('plan - Markup Summary');
  before = (await app.saved()).length;
  await summary.getByRole('button', { name: 'OK' }).click();
  await expect.poll(async () => (await app.saved()).length, { timeout: 30_000 }).toBe(before + 1);
  const file = (await app.saved()).at(-1)!;
  expect(file.name).toBe('plan - Markup Summary.csv');
  const header = file.bytes.toString('utf8').replace(/^﻿/, '').split(/\r?\n/)[0]!;
  expect(header).toContain('Measurement');
  expect(header).not.toContain('Author');
});

test('an export named like the open drawing is offered as a copy', async ({ app }) => {
  await drawRoom(app);
  await app.cmd('file.exportSummary');
  const summary = summaryDialog(app);
  await summary.getByRole('tab', { name: 'Output' }).click();
  await summary.getByLabel('Export as').selectOption({ label: 'PDF' });
  await summary.getByLabel('File name').fill('plan');
  const before = (await app.saved()).length;
  await summary.getByRole('button', { name: 'OK' }).click();
  await expect.poll(async () => (await app.saved()).length, { timeout: 30_000 }).toBe(before + 1);
  expect((await app.saved()).at(-1)!.name).toBe('plan (copy).pdf');
});
