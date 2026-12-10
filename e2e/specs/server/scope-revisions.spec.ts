// Adding a newer revision to a review session, against a real redcolumn server. Skipped unless
// E2E_SERVER_URL names one; server-documents.spec.ts says how to start it.
import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { PDFDocument, StandardFonts } from 'pdf-lib';

const SERVER = process.env.E2E_SERVER_URL?.replace(/\/$/, '');
const EMAIL = process.env.E2E_SERVER_EMAIL ?? '';
const PASSWORD = process.env.E2E_SERVER_PASSWORD ?? '';

async function sheetPdf(note: string): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const page = pdf.addPage([842, 595]);
  page.drawText(`SLAB PLAN  ${note}`, { x: 60, y: 520, size: 18, font });
  return Buffer.from(await pdf.save());
}

test('a newer revision is added to a session only when someone adds it', async ({ browser }, info) => {
  test.skip(!SERVER, 'E2E_SERVER_URL is not set');
  test.setTimeout(120_000);
  const errors: string[] = [];
  const project = `Harbour Walk ${randomUUID().slice(0, 6)}`;
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'en-US' });
  const page = await context.newPage();
  page.on('pageerror', (err) => errors.push(err.message));

  await page.goto(`${SERVER}/`);
  await page.getByLabel('Email').fill(EMAIL);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('button', { name: 'New project' }).click();
  await page.getByLabel('Project name').fill(project);
  await page.getByRole('button', { name: 'Create project' }).click();
  await page.locator('.server-project-row', { hasText: project }).click();

  const documents = page.getByRole('region', { name: /^Documents in / });
  await page.getByTestId('add-pdf-input').setInputFiles({ name: 'S-601 slab.pdf', mimeType: 'application/pdf', buffer: await sheetPdf('First issue') });
  await expect(documents.getByRole('button', { name: 'Open' })).toBeVisible({ timeout: 30_000 });
  const newer = page.getByRole('list', { name: 'Newer revisions' });
  await expect(newer).toHaveCount(0);

  await documents.getByRole('button', { name: /^Add revision… \(/ }).click();
  await page.getByTestId('add-revision-input').setInputFiles({ name: 'S-601 slab rev 2.pdf', mimeType: 'application/pdf', buffer: await sheetPdf('Second issue') });

  // The session says there is a newer revision, and cannot take it until its sheets are confirmed.
  await expect(newer).toContainText('revision 2', { timeout: 30_000 });
  await expect(newer).toContainText('This session is still on revision 1.');
  await expect(newer).toContainText('Confirm the sheets of this revision before adding it.', { timeout: 30_000 });
  const add = newer.getByRole('button', { name: /^Add revision 2 to this session/ });
  await expect(add).toHaveCount(0);

  await documents.getByRole('button', { name: /^Sheets… \(.*, revision 2\)$/ }).click();
  await documents.getByRole('region', { name: 'Sheets of this revision' }).getByRole('button', { name: 'Confirm sheets' }).click();
  await expect(add).toBeVisible();
  await page.screenshot({ path: info.outputPath('newer-revision-notice.png'), fullPage: true });

  await add.click();
  await expect(newer).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('newer-revision-added.png'), fullPage: true });
  // Still gone when the page is read afresh.
  await page.reload();
  await page.locator('.server-project-row', { hasText: project }).click();
  await expect(documents.getByRole('button', { name: 'Open' })).toHaveCount(2);
  await expect(newer).toHaveCount(0);

  expect(errors, errors.join('\n')).toEqual([]);
  await context.close();
});
