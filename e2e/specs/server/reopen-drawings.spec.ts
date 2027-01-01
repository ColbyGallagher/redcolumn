// Preferences > General > Reopen project drawings on startup. A new page in the same browser
// profile stands for the next start of the app. Skipped unless E2E_SERVER_URL names a server.
import { randomUUID } from 'node:crypto';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { PDFDocument } from 'pdf-lib';

const SERVER = process.env.E2E_SERVER_URL?.replace(/\/$/, '');
const EMAIL = process.env.E2E_SERVER_EMAIL ?? '';
const PASSWORD = process.env.E2E_SERVER_PASSWORD ?? '';
const KEPT = 'redcolumn.serverDrawings:';

const tabs = (page: Page) => page.locator('.doc-tab:not(.empty):not(.view-tab) .name');
const front = (page: Page) => page.locator('.doc-tab.active:not(.view-tab) .name');
const kept = (page: Page) =>
  page.evaluate((prefix) => Object.keys(localStorage).filter((k) => k.startsWith(prefix)).map((k) => localStorage.getItem(k)!), KEPT);

async function signIn(page: Page, email: string, password: string) {
  await page.goto(`${SERVER}/`);
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.locator('button.connect-submit', { hasText: 'Sign in' }).first().click();
  await expect(page.getByRole('button', { name: 'New project' }).first()).toBeVisible();
}

/** The next start: the old page is closed and a new one opened on the same profile. */
async function restart(context: BrowserContext, page: Page): Promise<Page> {
  await page.close();
  const next = await context.newPage();
  await next.goto(`${SERVER}/`);
  return next;
}

async function preference(page: Page, on: boolean) {
  await page.evaluate(() => window.__nb.commands().get('file.preferences')!.run());
  const dialog = page.getByRole('dialog', { name: 'Preferences' });
  await dialog.getByRole('checkbox', { name: 'Reopen project drawings on startup' }).setChecked(on);
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(dialog).toBeHidden();
}

test('project drawings open again at the next start, for the same account only', async ({ browser }) => {
  test.skip(!SERVER, 'E2E_SERVER_URL is not set');
  test.setTimeout(180_000);
  const context = await browser.newContext({ viewport: { width: 1600, height: 900 }, locale: 'en-US' });
  await context.addInitScript(() => Reflect.deleteProperty(window, 'showOpenFilePicker'));
  let page = await context.newPage();
  const project = `Reopen ${randomUUID().slice(0, 6)}`;
  await signIn(page, EMAIL, PASSWORD);
  await page.getByRole('button', { name: 'New project' }).first().click();
  await page.getByLabel('Project name').fill(project);
  await page.getByRole('button', { name: 'Create project' }).click();
  const pdf = async (pages: number) => {
    const doc = await PDFDocument.create();
    for (let i = 0; i < pages; i++) doc.addPage([842, 595]);
    return Buffer.from(await doc.save());
  };
  await page.getByTestId('add-pdf-input').setInputFiles([
    { name: 'A-1 plan.pdf', mimeType: 'application/pdf', buffer: await pdf(1) },
    { name: 'A-2 section.pdf', mimeType: 'application/pdf', buffer: await pdf(2) },
  ]);
  await page.getByRole('button', { name: 'Upload 2 files' }).click();
  const openDrawing = async (name: string) => {
    await page.locator('.server-project-row', { hasText: project }).click();
    await page.getByRole('region', { name: /^Documents in / }).locator('tbody.server-document', { hasText: name }).getByRole('button', { name: 'Open', exact: true }).click({ timeout: 30_000 });
    await expect(front(page)).toHaveText(new RegExp(name.slice(0, 3)), { timeout: 30_000 });
  };

  // Off, as it is until asked for: nothing is kept and nothing comes back.
  await openDrawing('A-1');
  expect(await kept(page)).toEqual([]);
  page = await restart(context, page);
  await expect(page.locator('.server-project-row', { hasText: project })).toBeVisible({ timeout: 30_000 });
  await expect(tabs(page)).toHaveCount(0);

  await preference(page, true);
  await openDrawing('A-1');
  await openDrawing('A-2');
  await tabs(page).filter({ hasText: 'A-1' }).click();
  await expect(front(page)).toHaveText(/A-1/);
  const order = await tabs(page).allInnerTexts();

  page = await restart(context, page);
  await expect(tabs(page)).toHaveText(order, { timeout: 30_000 });
  await expect(front(page)).toHaveText(/A-1/);
  await expect(page.locator('.sync-status[data-sync-state="synced"]')).toBeVisible({ timeout: 30_000 });
  // Ids alone are kept.
  expect((await kept(page)).join()).toContain('"documentId"');
  expect((await kept(page)).join()).not.toMatch(/A-1|A-2|Reopen/);

  // The document list out of reach: no dialog, one notice at most, and the list is not lost.
  await context.route('**/api/projects/*/documents', (route) => route.abort());
  await page.evaluate(() => indexedDB.databases().then((all) => all.forEach((db) => indexedDB.deleteDatabase(db.name!))));
  page = await restart(context, page);
  await expect(page.getByText('2 project drawings could not be reopened.')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(tabs(page)).toHaveCount(0);
  expect((await kept(page)).join().match(/documentId/g)).toHaveLength(2);
  await context.unroute('**/api/projects/*/documents');
  page = await restart(context, page);
  await expect(tabs(page)).toHaveText(order, { timeout: 30_000 });

  // Signing out forgets them, and another account is shown none.
  const email = `kim.${randomUUID().slice(0, 8)}@example.test`;
  const password = 'fictional-reopen-pass-24680';
  const projects = (await (await page.request.get(`${SERVER}/api/sessions`)).json()) as { projects: { id: string; name: string }[] };
  const id = projects.projects.find((p) => p.name === project)!.id;
  const invite = await page.request.post(`${SERVER}/api/projects/${id}/invites`, { headers: { origin: SERVER! }, data: { role: 'reviewer' } });
  const { token } = (await invite.json()) as { token: string };
  const other = await browser.newContext();
  const accepted = await other.request.post(`${SERVER}/api/invites/${token}/accept`, { headers: { origin: SERVER! }, data: { email, name: 'Kim Other', password } });
  expect(accepted.ok()).toBe(true);
  await other.close();

  await page.locator('.server-project-row', { hasText: project }).click();
  await page.getByRole('button', { name: 'Sign out' }).first().click();
  await expect(page.getByRole('button', { name: 'Sign in', exact: true }).first()).toBeVisible();
  expect(await kept(page)).toEqual([]);
  page = await restart(context, page);
  await signIn(page, email, password);
  await expect(page.locator('.server-project-row', { hasText: project })).toBeVisible();
  await expect(tabs(page)).toHaveCount(0);

  // Turning it off forgets what was kept.
  await openDrawing('A-2');
  await expect.poll(async () => (await kept(page)).length).toBe(1);
  await preference(page, false);
  await expect.poll(() => kept(page)).toEqual([]);
  await context.close();
});
