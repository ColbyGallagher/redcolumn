// Adding a newer revision to a review session, against a real redcolumn server. Skipped unless
// E2E_SERVER_URL names one; server-documents.spec.ts says how to start it.
import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { revisionAction, showEarlierRevisions } from '../../support/documents';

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

/**
 * The panel's next read of the session's revisions. Ask before the action that causes it: until it
 * has answered there is no notice on the page whatever the answer will be.
 */
const nextRevisionsRead = (page: Page) =>
  page.waitForResponse((res) => res.request().method() === 'GET' && /\/scopes\/[^/]+\/revisions$/.test(new URL(res.url()).pathname));

interface RevisionsBody {
  documents: { included: unknown[]; newer: unknown[] }[];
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
  const firstRead = nextRevisionsRead(page);
  await page.getByRole('button', { name: 'Create project' }).click();
  await page.locator('.server-project-row', { hasText: project }).click();
  const empty = (await (await firstRead).json()) as RevisionsBody;
  expect(empty.documents.flatMap((d) => d.newer)).toEqual([]);

  const documents = page.getByRole('region', { name: /^Documents in / });
  await page.getByTestId('add-pdf-input').setInputFiles({ name: 'S-601 slab.pdf', mimeType: 'application/pdf', buffer: await sheetPdf('First issue') });
  await expect(documents.getByRole('button', { name: 'Open', exact: true })).toBeVisible({ timeout: 30_000 });
  const newer = page.getByRole('list', { name: 'Newer revisions' });
  await expect(newer).toHaveCount(0);

  await revisionAction(page, documents, '1', 'Add revision…');
  await page.getByTestId('add-revision-input').setInputFiles({ name: 'S-601 slab rev 2.pdf', mimeType: 'application/pdf', buffer: await sheetPdf('Second issue') });

  // The session says there is a newer revision, and cannot take it until its sheets are confirmed.
  await expect(newer).toContainText('revision 2', { timeout: 30_000 });
  await expect(newer).toContainText('This session is still on revision 1.');
  await expect(newer).toContainText('Confirm the sheets of this revision before adding it.', { timeout: 30_000 });
  const add = newer.getByRole('button', { name: /^Add revision 2 to this session/ });
  await expect(add).toHaveCount(0);

  await revisionAction(page, documents, '2', 'Sheets…');
  await documents.getByRole('region', { name: 'Sheets of this revision' }).getByRole('button', { name: 'Confirm sheets' }).click();
  await expect(add).toBeVisible();
  await page.screenshot({ path: info.outputPath('newer-revision-notice.png'), fullPage: true });

  await add.click();
  await expect(newer).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('newer-revision-added.png'), fullPage: true });
  // Still gone when the page is read afresh.
  const freshRead = nextRevisionsRead(page);
  await page.reload();
  await page.locator('.server-project-row', { hasText: project }).click();
  const fresh = (await (await freshRead).json()) as RevisionsBody;
  // One document, with both revisions included and none left over.
  expect(fresh.documents.map((d) => [d.included.length, d.newer.length])).toEqual([[2, 0]]);
  // The list is read after the revisions are: wait for it to have the earlier one.
  await expect(documents.locator('.documents-expand')).toHaveCount(1);
  await showEarlierRevisions(documents);
  await expect(documents.getByRole('button', { name: 'Open', exact: true })).toHaveCount(2);
  await expect(newer).toHaveCount(0);

  expect(errors, errors.join('\n')).toEqual([]);
  await context.close();
});
