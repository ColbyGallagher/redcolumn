// A server's projects in the Projects side panel, against a real redcolumn server: signing in,
// opening a document from the panel, moving to another while one is open, what a viewer is
// offered, and what the panel shows once the session has ended.
// Skipped unless E2E_SERVER_URL names a server; see server-documents.spec.ts for how to run it.
import { randomUUID } from 'node:crypto';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { PDFDocument, StandardFonts } from 'pdf-lib';

const SERVER = process.env.E2E_SERVER_URL?.replace(/\/$/, '');
const EMAIL = process.env.E2E_SERVER_EMAIL ?? '';
const PASSWORD = process.env.E2E_SERVER_PASSWORD ?? '';

async function drawingPdf(title: string): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const page = pdf.addPage([842, 595]);
  page.drawRectangle({ x: 30, y: 30, width: 782, height: 535, borderWidth: 1, opacity: 0 });
  page.drawText(title, { x: 60, y: 520, size: 18, font });
  return Buffer.from(await pdf.save());
}

async function newPerson(browser: Browser, errors: string[], who: string): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 }, locale: 'en-US' });
  // Open a local file through a file input, which Playwright can answer, not the native picker.
  await context.addInitScript(() => Reflect.deleteProperty(window, 'showOpenFilePicker'));
  const page = await context.newPage();
  page.on('pageerror', (err) => errors.push(`${who}: ${err.message}`));
  page.on('console', (message) => {
    // A signed-out visit asks who it is and hears 401.
    if (message.type() === 'error' && !message.text().includes('status of 401')) errors.push(`${who}: ${message.text()}`);
  });
  return page;
}

const panel = (page: Page) => page.locator('.panel.side .server-projects');
const railButton = (page: Page, id: string) => page.locator(`nav button[data-panel="${id}"]`);
const projectRow = (page: Page, project: string) => panel(page).locator('.server-project-row', { hasText: project });
const documents = (page: Page, project: string) => panel(page).getByRole('region', { name: `Documents in ${project}` });
const documentItem = (page: Page, project: string, number: string) => documents(page, project).locator('li.server-document', { hasText: number });
/** The revisions marked as the document in front. */
const inFront = (page: Page) => panel(page).locator('li.server-document:has([aria-current="true"]) .server-document-title');
const docTab = (page: Page, name: string) => page.locator('.doc-tab', { hasText: name });
const synced = (page: Page) => page.locator('.sync-status[data-sync-state="synced"]');

test('the Projects panel lists server projects and moves between their documents', async ({ browser }, info) => {
  test.skip(!SERVER, 'E2E_SERVER_URL is not set');
  test.setTimeout(180_000);
  const errors: string[] = [];
  const project = `Ferry Terminal ${randomUUID().slice(0, 6)}`;
  const ada = await newPerson(browser, errors, 'admin');
  /** Revision PDFs fetched, to see that one already in a tab is not fetched again. */
  const fetched: string[] = [];
  ada.on('request', (request) => {
    if (/\/revisions\/[^/]+\/file$/.test(new URL(request.url()).pathname)) fetched.push(request.url());
  });

  // Signing in on the start screen turns the side panel to Projects.
  await ada.goto(`${SERVER}/`);
  await ada.getByLabel('Email').fill(EMAIL);
  await ada.getByLabel('Password').fill(PASSWORD);
  await ada.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(panel(ada)).toBeVisible();
  await expect(ada.getByRole('button', { name: 'Show projects' })).toBeVisible();

  // A project made from the panel opens in it, and takes two drawings.
  await panel(ada).getByRole('button', { name: 'New project' }).click();
  await panel(ada).getByLabel('Project name').fill(project);
  await panel(ada).getByRole('button', { name: 'Create project' }).click();
  await expect(projectRow(ada, project)).toHaveAttribute('aria-expanded', 'true');
  await expect(projectRow(ada, project)).toContainText('Admin');
  await expect(documents(ada, project)).toContainText('No documents yet.');
  for (const [number, title] of [['A-101', 'GROUND FLOOR PLAN  A-101'], ['A-102', 'ROOF PLAN  A-102']] as const) {
    await documents(ada, project)
      .getByTestId('add-pdf-input')
      .setInputFiles({ name: `${number}.pdf`, mimeType: 'application/pdf', buffer: await drawingPdf(title) });
    await expect(documentItem(ada, project, number).getByRole('button', { name: 'Open' })).toBeVisible({ timeout: 30_000 });
  }

  // From another side panel, the Projects tab shows the project as it was left.
  await railButton(ada, 'pages').click();
  await expect(panel(ada)).toHaveCount(0);
  await railButton(ada, 'projects').click();
  await expect(projectRow(ada, project)).toBeVisible();

  await documentItem(ada, project, 'A-101').getByRole('button', { name: 'Open' }).click();
  await expect(synced(ada)).toBeVisible();
  await expect(docTab(ada, 'A-101')).toHaveAttribute('aria-selected', 'true');
  await expect(panel(ada)).toBeVisible();
  await expect(inFront(ada)).toHaveText(['A-101.pdf']);
  await expect(railButton(ada, 'projects')).toHaveCount(1);

  // With one open, the panel opens the other beside it, and goes back to the first.
  await documentItem(ada, project, 'A-102').getByRole('button', { name: 'Open' }).click();
  await expect(docTab(ada, 'A-102')).toHaveAttribute('aria-selected', 'true');
  await expect(synced(ada)).toBeVisible();
  await expect(inFront(ada)).toHaveText(['A-102.pdf']);
  await ada.screenshot({ path: info.outputPath('projects-panel-two-open.png') });
  expect(fetched).toHaveLength(2);
  await documentItem(ada, project, 'A-101').getByRole('button', { name: 'Open' }).click();
  await expect(docTab(ada, 'A-101')).toHaveAttribute('aria-selected', 'true');
  await expect(inFront(ada)).toHaveText(['A-101.pdf']);
  await expect(ada.locator('.doc-tab')).toHaveCount(2);
  expect(fetched).toHaveLength(2);
  // A document tab moves the mark too.
  await docTab(ada, 'A-102').click();
  await expect(inFront(ada)).toHaveText(['A-102.pdf']);

  // Members are managed from the panel, with a document open. A viewer is invited.
  await panel(ada).getByRole('button', { name: 'Members', exact: true }).click();
  const members = ada.getByRole('dialog', { name: 'Members' });
  await members.locator('.review-invite-form select').selectOption('viewer');
  await members.getByRole('button', { name: 'Create invite link' }).click();
  const link = members.locator('.review-invite-link-field input');
  await expect(link).toHaveValue(/\/invite\//);
  const token = (await link.inputValue()).split('/').pop()!;
  await ada.screenshot({ path: info.outputPath('projects-panel-members.png') });
  await members.getByRole('button', { name: 'Close' }).click();
  await expect(members).toHaveCount(0);

  // A local file in front marks nothing, and the panel is still there to go back from.
  const chooser = ada.waitForEvent('filechooser');
  await ada.evaluate(() => void (window.__nb.commands().get('file.open') as unknown as { run: () => void }).run());
  await (await chooser).setFiles({ name: 'site-notes.pdf', mimeType: 'application/pdf', buffer: await drawingPdf('SITE NOTES') });
  await expect(docTab(ada, 'site-notes')).toHaveAttribute('aria-selected', 'true');
  await expect(projectRow(ada, project)).toBeVisible();
  await expect(inFront(ada)).toHaveCount(0);

  // A viewer sees the project and opens its drawings, with no way to add one.
  const vic = await newPerson(browser, errors, 'viewer');
  await vic.goto(`${SERVER}/#/invite/${token}`);
  await vic.getByLabel('Email').fill(`vic.${randomUUID().slice(0, 8)}@example.test`);
  await vic.getByLabel('Display name').fill('Vic Observer');
  await vic.getByLabel('Password', { exact: true }).fill('fictional-pass-135790');
  await vic.getByLabel('Confirm password').fill('fictional-pass-135790');
  await vic.getByRole('button', { name: 'Create account & accept' }).click();
  await expect(projectRow(vic, project)).toContainText('Viewer');
  await projectRow(vic, project).click();
  await expect(documentItem(vic, project, 'A-101').getByRole('button', { name: 'Open' })).toBeVisible();
  await expect(documents(vic, project).getByRole('button', { name: 'Add PDF…' })).toHaveCount(0);
  await documentItem(vic, project, 'A-101').getByRole('button', { name: 'Open' }).click();
  await expect(synced(vic)).toBeVisible();
  await expect(inFront(vic)).toHaveText(['A-101.pdf']);

  // Refresh brings in what others have added since.
  await documents(ada, project)
    .getByTestId('add-pdf-input')
    .setInputFiles({ name: 'A-103.pdf', mimeType: 'application/pdf', buffer: await drawingPdf('SECTIONS  A-103') });
  await expect(documentItem(ada, project, 'A-103').getByRole('button', { name: 'Open' })).toBeVisible({ timeout: 30_000 });
  await panel(vic).getByRole('button', { name: 'Refresh' }).click();
  await expect(documentItem(vic, project, 'A-103')).toBeVisible();

  // Closing the last tab goes back to the start screen, which does not offer the used invitation.
  await vic.keyboard.press('Control+w');
  await expect(vic.getByRole('heading', { name: 'Server workspace' })).toBeVisible();
  await expect(projectRow(vic, project)).toBeVisible();

  // A session that has ended is met with a prompt to sign in, not an error, and signing in
  // from the panel brings the projects back with a document still open.
  await ada.context().clearCookies();
  await panel(ada).getByRole('button', { name: 'Refresh' }).click();
  await expect(panel(ada)).toContainText('Sign in to see your server projects.');
  await expect(panel(ada).getByRole('alert')).toHaveCount(0);
  await expect(projectRow(ada, project)).toHaveCount(0);
  await ada.screenshot({ path: info.outputPath('projects-panel-signed-out.png') });
  await panel(ada).getByRole('button', { name: 'Sign in', exact: true }).click();
  await panel(ada).getByLabel('Email').fill(EMAIL);
  await panel(ada).getByLabel('Password').fill(PASSWORD);
  await panel(ada).getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(projectRow(ada, project)).toHaveAttribute('aria-expanded', 'true');
  await expect(documentItem(ada, project, 'A-103')).toBeVisible();
  await expect(docTab(ada, 'site-notes')).toHaveCount(1);

  // Signing out on the start screen leaves the panel asking to sign in.
  await vic.getByRole('button', { name: 'Sign out' }).click();
  await expect(vic.getByRole('heading', { name: 'Sign in to redcolumn' })).toBeVisible();
  await expect(panel(vic)).toContainText('Sign in to see your server projects.');

  expect(errors, errors.join('\n')).toEqual([]);
  for (const page of [ada, vic]) await page.context().close();
});
