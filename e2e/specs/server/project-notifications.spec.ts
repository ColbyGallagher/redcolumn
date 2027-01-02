// Project-level notifications end-to-end against a real redcolumn server:
// - two accounts (admin + reviewer)
// - admin adds several documents in quick succession
// - reviewer sees ONE grouped notification ("... added 3 documents"), opens it, and lands on the project
// - captures light and dark screenshots of the notifications popover
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { PDFDocument, StandardFonts } from 'pdf-lib';

const SERVER = process.env.E2E_SERVER_URL?.replace(/\/$/, '');
const EMAIL = process.env.E2E_SERVER_EMAIL ?? '';
const PASSWORD = process.env.E2E_SERVER_PASSWORD ?? '';
const SCREENSHOT_DIR = process.env.E2E_SCREENSHOT_DIR?.trim() || '';

async function sheetPdf(label: string): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const page = pdf.addPage([842, 595]);
  page.drawText(label, { x: 60, y: 520, size: 18, font });
  return Buffer.from(await pdf.save());
}

async function uploadPdfViaApi(
  request: APIRequestContext,
  projectId: string,
  filename: string,
  documentNumber: string,
  documentTitle: string,
  bytes: Buffer,
): Promise<{ documentId: string; revisionId: string }> {
  const sha = createHash('sha256').update(bytes).digest('hex');
  const createRes = await request.post(`${SERVER}/api/projects/${projectId}/uploads`, {
    data: { filename, totalBytes: bytes.length, expectedSha256: sha, documentNumber, documentTitle, revisionLabel: 'A' },
  });
  expect(createRes.ok()).toBe(true);
  const { uploadId } = (await createRes.json()) as { uploadId: string };
  const chunkRes = await request.put(`${SERVER}/api/projects/${projectId}/uploads/${uploadId}/chunks`, {
    headers: { 'content-type': 'application/octet-stream', 'x-upload-offset': '0' },
    data: bytes,
  });
  expect(chunkRes.ok()).toBe(true);
  const completeRes = await request.post(`${SERVER}/api/projects/${projectId}/uploads/${uploadId}/complete`);
  expect(completeRes.ok()).toBe(true);
  return (await completeRes.json()) as { documentId: string; revisionId: string };
}

async function setTheme(page: Page, theme: 'light' | 'navy'): Promise<void> {
  await page.evaluate((t) => {
    document.documentElement.setAttribute('data-theme', t);
  }, theme);
}

async function saveShot(page: Page, outputPath: string, name: string): Promise<void> {
  const buf = await page.screenshot({ path: outputPath });
  if (SCREENSHOT_DIR) {
    await mkdir(SCREENSHOT_DIR, { recursive: true });
    await writeFile(join(SCREENSHOT_DIR, name), buf);
  }
}

test('second member sees one grouped notification for multiple uploads and opens the project from it', async ({ browser }, info) => {
  test.skip(!SERVER, 'E2E_SERVER_URL is not set');
  test.setTimeout(120_000);

  const errors: string[] = [];
  const tag = randomUUID().slice(0, 6);
  const projectName = `Kestrel Wharf ${tag}`;
  const reviewerEmail = `sam.${tag}@kestrel.example`;
  const reviewerPassword = 'fictional-reviewer-pass-97531';

  const adminCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'en-US' });
  const adminPage = await adminCtx.newPage();
  adminPage.on('pageerror', (err) => errors.push(`admin: ${err.message}`));

  await adminPage.goto(`${SERVER}/`);
  await adminPage.getByLabel('Email').fill(EMAIL);
  await adminPage.getByLabel('Password').fill(PASSWORD);
  await adminPage.getByRole('button', { name: 'Sign in', exact: true }).click();

  await adminPage.getByRole('button', { name: 'New project' }).click();
  await adminPage.getByLabel('Project name').fill(projectName);
  const createRespPromise = adminPage.waitForResponse(
    (res) => res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/projects',
  );
  await adminPage.getByRole('button', { name: 'Create project' }).click();
  const createdProj = (await (await createRespPromise).json()) as { project: { id: string } };
  const projectId = createdProj.project.id;

  // Invite Sam as reviewer and accept via API.
  const inviteRes = await adminCtx.request.post(`${SERVER}/api/projects/${projectId}/invites`, {
    data: { email: reviewerEmail, name: 'Sam Reviewer', role: 'reviewer' },
  });
  expect(inviteRes.ok()).toBe(true);
  const { token } = (await inviteRes.json()) as { token: string };

  const guestCtx = await browser.newContext();
  const acceptRes = await guestCtx.request.post(`${SERVER}/api/invites/${encodeURIComponent(token)}/accept`, {
    data: { email: reviewerEmail, name: 'Sam Reviewer', password: reviewerPassword },
  });
  expect(acceptRes.ok()).toBe(true);
  await guestCtx.close();

  const reviewerCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'en-US' });
  const reviewerPage = await reviewerCtx.newPage();
  reviewerPage.on('pageerror', (err) => errors.push(`reviewer: ${err.message}`));
  await reviewerPage.goto(`${SERVER}/`);
  await reviewerPage.getByLabel('Email').fill(reviewerEmail);
  await reviewerPage.getByLabel('Password').fill(reviewerPassword);
  await reviewerPage.getByRole('button', { name: 'Sign in', exact: true }).click();
  await reviewerPage.getByRole('button', { name: 'All projects' }).click();
  await expect(reviewerPage.getByRole('heading', { level: 1, name: 'Projects' })).toBeVisible({ timeout: 15_000 });

  // Admin uploads 3 documents in quick succession.
  const [pdf1, pdf2, pdf3] = await Promise.all([
    sheetPdf(`Sheet 1 ${tag}`),
    sheetPdf(`Sheet 2 ${tag}`),
    sheetPdf(`Sheet 3 ${tag}`),
  ]);
  await Promise.all([
    uploadPdfViaApi(adminCtx.request, projectId, 'S-101.pdf', `S-101-${tag}`, 'Plan 1', pdf1),
    uploadPdfViaApi(adminCtx.request, projectId, 'S-102.pdf', `S-102-${tag}`, 'Plan 2', pdf2),
    uploadPdfViaApi(adminCtx.request, projectId, 'S-103.pdf', `S-103-${tag}`, 'Plan 3', pdf3),
  ]);

  // Reviewer opens Notifications popover without reloading and sees ONE grouped notification for the 3 documents.
  const notifTrigger = reviewerPage.locator('.notifications-trigger');
  await notifTrigger.click();
  const panel = reviewerPage.locator('.notifications-panel');
  await expect(panel).toBeVisible();

  const groupedItem = panel.locator('.notifications-item', { hasText: /added 3 documents/i });
  await expect(groupedItem).toHaveCount(1, { timeout: 10_000 });
  await expect(groupedItem).toContainText(`In ${projectName}`);

  // Activity from the new notification also refreshes the project card's document count.
  const projectCard = reviewerPage.locator('.project-card', { hasText: projectName });
  await expect(projectCard).toContainText('3 documents', { timeout: 10_000 });

  // Capture light and dark screenshots of the open notifications popover.
  await setTheme(reviewerPage, 'light');
  await saveShot(reviewerPage, info.outputPath('notifications-light.png'), 'notifications-light.png');
  await setTheme(reviewerPage, 'navy');
  await saveShot(reviewerPage, info.outputPath('notifications-dark.png'), 'notifications-dark.png');

  // Clicking the grouped notification opens the project and marks it read.
  await groupedItem.getByRole('button', { name: 'Open project' }).click();
  await expect(reviewerPage.getByRole('heading', { level: 1, name: projectName })).toBeVisible({ timeout: 15_000 });
  await expect(reviewerPage.getByText('Plan 1')).toBeVisible({ timeout: 15_000 });

  await adminCtx.close();
  await reviewerCtx.close();
  expect(errors).toEqual([]);
});
