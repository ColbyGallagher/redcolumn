// Leaving the Process page of a project with edits not saved asks first, against a real redcolumn
// server. server-documents.spec.ts says how to run it.
import { randomUUID } from 'node:crypto';
import { expect, test, type Browser } from '@playwright/test';
import { PDFDocument } from 'pdf-lib';

const SERVER = process.env.E2E_SERVER_URL?.replace(/\/$/, '');
const EMAIL = process.env.E2E_SERVER_EMAIL ?? '';
const PASSWORD = process.env.E2E_SERVER_PASSWORD ?? '';

async function signedIn(browser: Browser, email: string, password: string) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'en-US' });
  await context.addInitScript(() => Reflect.deleteProperty(window, 'showOpenFilePicker'));
  const page = await context.newPage();
  await page.goto(`${SERVER}/`);
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  return { context, page };
}

test('leaving the Process page with changes not saved asks first', async ({ browser }, info) => {
  test.skip(!SERVER, 'E2E_SERVER_URL is not set');
  test.setTimeout(180_000);
  const errors: string[] = [];
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'en-US' });
  await context.addInitScript(() => Reflect.deleteProperty(window, 'showOpenFilePicker'));
  const page = await context.newPage();
  page.on('pageerror', (err) => errors.push(err.message));
  await page.goto(`${SERVER}/`);
  await page.getByLabel('Email').fill(EMAIL);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  const name = `Lock Gates ${randomUUID().slice(0, 6)}`;
  await page.getByRole('button', { name: 'New project' }).click();
  await page.getByLabel('Project name').fill(name);
  await page.getByRole('button', { name: 'Create project' }).click();
  await page.locator('.server-project-row', { hasText: name }).click();
  const doc = await PDFDocument.create();
  doc.addPage([842, 595]);
  await page.getByTestId('add-pdf-input').setInputFiles([{ name: 'B-1.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await doc.save()) }]);
  await page.getByRole('button', { name: 'B-1.pdf', exact: true }).click({ timeout: 120_000 });
  const projectTab = page.locator('.doc-tab.view-tab', { hasText: name });
  const documentTab = page.locator('.doc-tab:not(.view-tab)', { hasText: 'B-1' });
  await expect(documentTab).toBeVisible({ timeout: 60_000 });
  await projectTab.click();

  const tabs = page.getByRole('tablist', { name: 'Project sections' });
  const section = (title: string) => tabs.getByRole('tab', { name: title });
  const flag = page.getByLabel('Ticking a comment off closes it');
  const ask = page.getByRole('dialog', { name: 'Save changes?' });
  const answer = (button: string) => ask.getByRole('button', { name: button, exact: true }).click();
  const process = async () => {
    await section('Process').click();
    await expect(flag).toBeVisible();
  };

  // Nothing changed: nothing asked.
  await process();
  await section('Documents').click();
  await expect(ask).toHaveCount(0);

  // Another section: Stay keeps the change on screen, Discard loses it.
  await process();
  await flag.check();
  await section('Register').click();
  await expect(ask).toContainText('The review process has changes that are not saved.');
  await page.screenshot({ path: info.outputPath('process-leave.png') });
  await answer('Stay');
  await expect(section('Process')).toHaveAttribute('aria-selected', 'true');
  await expect(flag).toBeChecked();
  await section('Register').click();
  await answer('Discard');
  await expect(section('Register')).toHaveAttribute('aria-selected', 'true');
  await process();
  await expect(flag).not.toBeChecked();

  // "How this works" goes to the Help section, so it asks too.
  await flag.check();
  await page.locator('.server-view').getByRole('button', { name: 'How this works' }).click();
  await expect(ask).toContainText('The review process has changes that are not saved.');
  await answer('Discard');
  await expect(section('Help')).toHaveAttribute('aria-selected', 'true');
  await process();
  await expect(flag).not.toBeChecked();

  // A document's tab, the overview, closing the project's tab and signing out all ask.
  await flag.check();
  for (const leave of [
    () => documentTab.click(),
    () => page.getByRole('button', { name: 'All projects' }).first().click(),
    () => page.getByRole('button', { name: `Close ${name}` }).click(),
    () => page.getByRole('button', { name: 'Sign out' }).first().click(),
  ]) {
    await leave();
    await answer('Stay');
    await expect(ask).toHaveCount(0);
    await expect(flag).toBeChecked();
    await expect(projectTab).toBeVisible();
  }

  // Save on the way to a document: it is there, and so is the change on coming back.
  await documentTab.click();
  await answer('Save changes');
  await expect(projectTab).not.toHaveClass(/\bactive\b/, { timeout: 30_000 });
  await projectTab.click();
  await expect(flag).toBeChecked();

  // What cannot be saved says why, and is not offered.
  for (const closer of await page.getByRole('group', { name: 'Who can close a comment?' }).getByRole('checkbox').all()) await closer.uncheck();
  await expect(page.getByRole('button', { name: 'Save changes' })).toBeDisabled();
  await expect(page.locator('.process-banner.is-error')).toBeVisible();
  await section('Documents').click();
  await expect(ask).toContainText('cannot be saved as they stand:');
  await expect(ask.getByRole('button', { name: 'Save changes' })).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('process-leave-refused.png') });
  await answer('Discard');
  await expect(section('Documents')).toHaveAttribute('aria-selected', 'true');
  expect(errors, errors.join('\n')).toEqual([]);
  await context.close();
});

test('opening a notification with Process changes not saved asks before anything moves', async ({ browser }) => {
  test.skip(!SERVER, 'E2E_SERVER_URL is not set');
  test.setTimeout(240_000);
  const errors: string[] = [];
  const admin = await signedIn(browser, EMAIL, PASSWORD);
  const { page } = admin;
  page.on('pageerror', (err) => errors.push(err.message));
  const tag = randomUUID().slice(0, 6);
  const name = `Tide Lock ${tag}`;
  await page.getByRole('button', { name: 'New project' }).click();
  await page.getByLabel('Project name').fill(name);
  const made = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/projects');
  await page.getByRole('button', { name: 'Create project' }).click();
  const projectId = ((await (await made).json()) as { project: { id: string } }).project.id;

  // A second admin, whose added drawing is what the first is told of.
  const email = `kim.${tag}@tide.example`;
  const password = 'fictional-second-pass-86420';
  const invite = await admin.context.request.post(`${SERVER}/api/projects/${projectId}/invites`, { data: { email, name: 'Kim Second', role: 'project_admin' } });
  const { token } = (await invite.json()) as { token: string };
  const guest = await browser.newContext();
  const accepted = await guest.request.post(`${SERVER}/api/invites/${encodeURIComponent(token)}/accept`, { data: { email, name: 'Kim Second', password } });
  expect(accepted.ok()).toBe(true);
  await guest.close();

  await page.locator('.server-project-row', { hasText: name }).click();
  const tabs = page.getByRole('tablist', { name: 'Project sections' });
  await tabs.getByRole('tab', { name: 'Process' }).click();
  const flag = page.getByLabel('Ticking a comment off closes it');
  await flag.check();

  const second = await signedIn(browser, email, password);
  await second.page.locator('.server-project-row', { hasText: name }).click();
  const doc = await PDFDocument.create();
  doc.addPage([842, 595]);
  await second.page.getByTestId('add-pdf-input').setInputFiles([{ name: 'T-1.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await doc.save()) }]);
  await expect(second.page.getByRole('button', { name: 'T-1.pdf', exact: true })).toBeVisible({ timeout: 120_000 });
  await second.context.close();

  const item = page.locator('.notifications-panel .notifications-item', { hasText: name }).first();
  await expect(async () => {
    if (await page.locator('.notifications-panel').isVisible()) await page.keyboard.press('Escape');
    await page.locator('.notifications-trigger').click();
    await expect(item).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 90_000 });
  // The news arriving, and the quiet read that follows it, leave the change as it was.
  await expect(flag).toBeChecked();

  const ask = page.getByRole('dialog', { name: 'Save changes?' });
  const open = item.getByRole('button', { name: /^Open (project|document)$/ });
  const label = (await open.textContent())!.trim();
  await open.click();
  await ask.getByRole('button', { name: 'Stay', exact: true }).click();
  await expect(tabs.getByRole('tab', { name: 'Process' })).toHaveAttribute('aria-selected', 'true');
  await expect(flag).toBeChecked();
  await expect(page.locator('.doc-tab:not(.view-tab)')).toHaveCount(0);

  // Nothing was opened, so it is still unread.
  if (!(await open.isVisible())) await page.locator('.notifications-trigger').click();
  await expect(open).toBeVisible();
  await expect(item).toHaveClass(/is-unread/);
  await open.click();
  await ask.getByRole('button', { name: 'Discard', exact: true }).click();
  if (label === 'Open document') await expect(page.locator('.doc-tab.active:not(.view-tab)', { hasText: 'T-1' })).toBeVisible({ timeout: 60_000 });
  else await expect(tabs.getByRole('tab', { name: 'Documents' })).toHaveAttribute('aria-selected', 'true');
  await expect(ask).toHaveCount(0);
  // Opened this time, so read.
  if (label === 'Open document') await page.locator('.doc-tab.view-tab', { hasText: name }).click();
  await page.locator('.notifications-trigger').click();
  await expect(item).toBeVisible();
  await expect(item).not.toHaveClass(/is-unread/);
  expect(errors, errors.join('\n')).toEqual([]);
  await admin.context.close();
});
