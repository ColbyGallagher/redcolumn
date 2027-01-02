// A server's projects against a real redcolumn server: the Collaborate side panel, the overview of
// projects and a project's view in the main area, opening a document from there and moving back,
// what a viewer is offered, and what is shown once the session has ended.
// Skipped unless E2E_SERVER_URL names a server; see server-documents.spec.ts for how to run it.
import { randomUUID } from 'node:crypto';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { documentRows } from '../../support/documents';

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
const allProjects = (page: Page) => panel(page).getByRole('button', { name: 'All projects' });
/** The overview or a project's view, in the main area. */
const view = (page: Page) => page.locator('.server-view');
const viewHeading = (page: Page) => view(page).getByRole('heading', { level: 1 });
const documents = (page: Page, project: string) => view(page).getByRole('region', { name: `Documents in ${project}` });
const documentItem = (page: Page, project: string, number: string) => documentRows(documents(page, project), number);
const openButton = (page: Page, project: string, number: string) => documentItem(page, project, number).getByRole('button', { name: 'Open' });
/** The documents whose revisions are marked as open in a tab. */
const markedOpen = (page: Page) => view(page).locator('tbody.server-document:has(.review-revision-tabbed) .server-document-title');
const card = (page: Page, project: string) => view(page).locator('.project-card', { hasText: project });
const docTab = (page: Page, name: string) => page.locator('.doc-tab:not(.view-tab)', { hasText: name });
const viewTab = (page: Page, name: string) => page.locator('.doc-tab.view-tab', { hasText: name });
const viewTabs = (page: Page) => page.locator('.doc-tab.view-tab');
const synced = (page: Page) => page.locator('.sync-status[data-sync-state="synced"]');
const markupCount = (page: Page) => page.evaluate(() => window.__nb.tools.store?.all().length ?? null);

const run = (page: Page, id: string) =>
  page.evaluate((commandId) => (window.__nb.commands().get(commandId) as unknown as { run: () => void }).run(), id);
const enabled = (page: Page, id: string) =>
  page.evaluate((commandId) => !!(window.__nb.commands().get(commandId) as { enabled?: boolean } | undefined)?.enabled, id);

async function addPdf(page: Page, project: string, number: string, title: string): Promise<void> {
  const chooser = page.waitForEvent('filechooser');
  await documents(page, project).getByRole('button', { name: 'Add PDFs…' }).click();
  await (await chooser).setFiles({ name: `${number}.pdf`, mimeType: 'application/pdf', buffer: await drawingPdf(title) });
  await expect(openButton(page, project, number)).toBeVisible({ timeout: 30_000 });
}

test('sidebar, projects overview, project view and documents', async ({ browser }, info) => {
  test.skip(!SERVER, 'E2E_SERVER_URL is not set');
  test.setTimeout(240_000);
  const errors: string[] = [];
  const tag = randomUUID().slice(0, 6);
  const project = `Ferry Terminal ${tag}`;
  const other = `Lighthouse Annex ${tag}`;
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
  await expect(viewTabs(ada)).toHaveCount(0);

  // A server's Projects are not marked experimental. Sessions still is.
  await expect(railButton(ada, 'projects')).toHaveAttribute('title', 'Collaborate');
  await expect(railButton(ada, 'projects').locator('.rail-exp')).toHaveCount(0);
  await expect(railButton(ada, 'sessions').locator('.rail-exp')).toHaveCount(1);

  // All projects opens the overview where documents are shown, with a tab.
  await allProjects(ada).click();
  await expect(viewHeading(ada)).toHaveText('Projects');
  await expect(view(ada)).toBeFocused();
  await expect(viewTab(ada, 'All projects')).toHaveAttribute('aria-selected', 'true');
  await expect(allProjects(ada)).toHaveAttribute('aria-current', 'page');

  // A project made from the side panel opens full window, and takes two drawings.
  await panel(ada).getByRole('button', { name: 'New project' }).click();
  await panel(ada).getByLabel('Project name').fill(project);
  await panel(ada).getByRole('button', { name: 'Create project' }).click();
  await expect(viewHeading(ada)).toHaveText(project);
  await expect(viewTab(ada, project)).toHaveAttribute('aria-selected', 'true');
  await expect(viewTab(ada, 'All projects')).toHaveAttribute('aria-selected', 'false');
  await expect(projectRow(ada, project)).toHaveAttribute('aria-current', 'page');
  await expect(projectRow(ada, project)).toContainText('Admin');
  // The side panel lists projects only.
  await expect(panel(ada).getByRole('button', { name: 'Add PDFs…' })).toHaveCount(0);
  await expect(documents(ada, project)).toContainText('No documents yet.');
  await expect(view(ada).getByRole('heading', { name: 'Review sessions' })).toBeVisible();
  await addPdf(ada, project, 'A-101', 'GROUND FLOOR PLAN  A-101');
  await addPdf(ada, project, 'A-102', 'ROOF PLAN  A-102');
  await ada.screenshot({ path: info.outputPath('project-view.png') });

  // From another side panel, the view stays in front.
  await railButton(ada, 'pages').click();
  await expect(panel(ada)).toHaveCount(0);
  await expect(viewHeading(ada)).toHaveText(project);
  await railButton(ada, 'projects').click();
  await expect(projectRow(ada, project)).toHaveAttribute('aria-current', 'page');

  // The overview says what each project holds, and makes new ones.
  await view(ada).getByRole('navigation', { name: 'Back' }).getByRole('button', { name: 'All projects' }).click();
  await expect(viewHeading(ada)).toHaveText('Projects');
  await expect(card(ada, project)).toContainText('Admin');
  await expect(card(ada, project)).toContainText('2 documents');
  await expect(card(ada, project)).toContainText('Latest revision added');
  await view(ada).getByRole('button', { name: 'New project' }).click();
  await view(ada).getByLabel('Project name').fill(other);
  await view(ada).getByRole('button', { name: 'Create project' }).click();
  await expect(viewHeading(ada)).toHaveText(other);
  await viewTab(ada, 'All projects').click();
  await expect(card(ada, other)).toContainText('0 documents');
  await ada.screenshot({ path: info.outputPath('projects-overview.png') });

  // The overview works from the keyboard: arrows move between projects and Enter opens one.
  const cardButtons = view(ada).locator('.project-card-open:not(:disabled)');
  await cardButtons.first().focus();
  await ada.keyboard.press('End');
  await expect(cardButtons.last()).toBeFocused();
  await ada.keyboard.press('Home');
  await expect(cardButtons.first()).toBeFocused();
  await ada.keyboard.press('ArrowDown');
  await expect(cardButtons.nth(1)).toBeFocused();
  const second = (await cardButtons.nth(1).innerText()).trim();
  await ada.keyboard.press('Enter');
  await expect(viewHeading(ada)).toHaveText(second);
  // A view's tab can be reached and chosen from the keyboard too, as can the whole of a card.
  await viewTab(ada, 'All projects').focus();
  await ada.keyboard.press('Space');
  await expect(viewHeading(ada)).toHaveText('Projects');
  await card(ada, project).click({ position: { x: 20, y: 50 } });
  await expect(viewHeading(ada)).toHaveText(project);

  // A drawing opens in the viewer, in the view's place.
  await openButton(ada, project, 'A-101').click();
  await expect(synced(ada)).toBeVisible();
  await expect(docTab(ada, 'A-101')).toHaveAttribute('aria-selected', 'true');
  await expect(view(ada)).toHaveCount(0);
  await expect(viewTab(ada, project)).toHaveAttribute('aria-selected', 'false');
  await expect(panel(ada)).toBeVisible();
  await expect(projectRow(ada, project)).not.toHaveAttribute('aria-current', 'page');
  await ada.waitForFunction(() => !!window.__nb.tools.store);
  await ada.evaluate(() => window.__nb.tools.setTool('rect'));
  const box = (await ada.locator('.pane canvas').first().boundingBox())!;
  await ada.mouse.move(box.x + box.width * 0.3, box.y + box.height * 0.3);
  await ada.mouse.down();
  await ada.mouse.move(box.x + box.width * 0.45, box.y + box.height * 0.45, { steps: 6 });
  await ada.mouse.up();
  await expect.poll(() => markupCount(ada)).toBe(1);
  await run(ada, 'edit.selectAll');
  await expect.poll(() => enabled(ada, 'edit.delete')).toBe(true);

  // Back to the project's view. The drawing is out of sight, so nothing acts on it from here.
  await viewTab(ada, project).click();
  await expect(viewHeading(ada)).toHaveText(project);
  await expect(docTab(ada, 'A-101')).toHaveAttribute('aria-selected', 'false');
  await expect(synced(ada)).toHaveCount(0);
  await expect(markedOpen(ada)).toHaveText(['A-101.pdf']);
  for (const id of ['edit.delete', 'edit.undo', 'edit.selectAll']) await expect.poll(() => enabled(ada, id), id).toBe(false);
  await ada.keyboard.press('Delete');
  await ada.keyboard.press('ControlOrMeta+z');
  await docTab(ada, 'A-101').click();
  await expect(view(ada)).toHaveCount(0);
  await expect(synced(ada)).toBeVisible();
  expect(await markupCount(ada)).toBe(1);

  // Opening the other drawing, then the first again: it comes to the front without a second fetch.
  await projectRow(ada, project).click();
  await openButton(ada, project, 'A-102').click();
  await expect(docTab(ada, 'A-102')).toHaveAttribute('aria-selected', 'true');
  await expect(synced(ada)).toBeVisible();
  expect(fetched).toHaveLength(2);
  await viewTab(ada, project).click();
  await expect(markedOpen(ada)).toHaveText(['A-101.pdf', 'A-102.pdf']);
  await openButton(ada, project, 'A-101').click();
  await expect(docTab(ada, 'A-101')).toHaveAttribute('aria-selected', 'true');
  await expect(view(ada)).toHaveCount(0);
  await expect(ada.locator('.doc-tab:not(.view-tab)')).toHaveCount(2);
  expect(fetched).toHaveLength(2);
  await expect.poll(() => markupCount(ada)).toBe(1);

  // Next Document goes along the whole row, views then documents.
  const front = ada.locator('.doc-tab[aria-selected="true"] .name').first();
  const row: string[] = await ada.locator('.doc-tabs .doc-tab').allInnerTexts();
  await viewTab(ada, 'All projects').click();
  for (let i = 1; i <= row.length; i++) {
    await run(ada, 'view.nextDocument');
    await expect(ada.locator('.doc-tabs .doc-tab').nth(i % row.length)).toHaveAttribute('aria-selected', 'true');
  }
  await expect(front).toHaveText('All projects');

  // Close closes the view in front and goes to the next tab. The side panel opens it again.
  await ada.keyboard.press('ControlOrMeta+w');
  await expect(viewTab(ada, 'All projects')).toHaveCount(0);
  await expect(ada.locator('.doc-tabs .doc-tab').first()).toHaveAttribute('aria-selected', 'true');
  await expect(ada.locator('.doc-tab:not(.view-tab)')).toHaveCount(2);
  await allProjects(ada).click();
  await expect(viewTab(ada, 'All projects')).toHaveAttribute('aria-selected', 'true');
  await viewTab(ada, 'All projects').getByRole('button', { name: 'Close All projects' }).click();
  await expect(viewTab(ada, 'All projects')).toHaveCount(0);

  // A view shown over a mirrored split closes the split; the drawing keeps its tab.
  await docTab(ada, 'A-102').click();
  await docTab(ada, 'A-102').locator('.close').click();
  await docTab(ada, 'A-101').click();
  await run(ada, 'view.split');
  await expect(ada.locator('.pane')).toHaveCount(2);
  await projectRow(ada, project).click();
  await expect(ada.locator('.pane')).toHaveCount(1);
  await expect(viewHeading(ada)).toHaveText(project);
  await expect(docTab(ada, 'A-101')).toHaveCount(1);

  // Members are managed from the project's view, by its admin. A viewer is invited.
  await view(ada).getByRole('button', { name: 'Members', exact: true }).click();
  const members = ada.getByRole('dialog', { name: 'Members' });
  // Each role says what it may do, where it is chosen.
  await expect(members.getByRole('combobox', { name: /^Role for / }).first()).toHaveAccessibleDescription(/Invites and removes people/);
  const inviteRole = members.locator('.review-invite-form select');
  await expect(inviteRole).toHaveAccessibleDescription(/Adds PDFs and revisions/);
  // A new project lets reviewers change each other's comments, and the description says so.
  await expect(inviteRole).toHaveAccessibleDescription(/Can also change and delete the comments of other people/);
  await inviteRole.selectOption('viewer');
  await expect(inviteRole).toHaveAccessibleDescription(/Cannot add, change or reply/);
  await expect(members).toContainText('Process settings decide who may close issues');
  await members.getByRole('button', { name: 'Create invite link' }).click();
  const link = members.locator('.review-invite-link-field input');
  await expect(link).toHaveValue(/\/invite\//);
  const token = (await link.inputValue()).split('/').pop()!;
  await ada.screenshot({ path: info.outputPath('project-view-members.png') });
  await members.getByRole('button', { name: 'Close' }).click();
  await expect(members).toHaveCount(0);

  // A local file takes the front like any document, and the view's tab leads back.
  const chooser = ada.waitForEvent('filechooser');
  await run(ada, 'file.open');
  await (await chooser).setFiles({ name: 'site-notes.pdf', mimeType: 'application/pdf', buffer: await drawingPdf('SITE NOTES') });
  await expect(docTab(ada, 'site-notes')).toHaveAttribute('aria-selected', 'true');
  await expect(view(ada)).toHaveCount(0);

  // A viewer sees the project and opens its drawings, with no way to add one or manage members.
  const vic = await newPerson(browser, errors, 'viewer');
  await vic.goto(`${SERVER}/#/invite/${token}`);
  await vic.getByLabel('Email').fill(`vic.${randomUUID().slice(0, 8)}@example.test`);
  await vic.getByLabel('Display name').fill('Vic Observer');
  await vic.getByLabel('Password', { exact: true }).fill('fictional-pass-135790');
  await vic.getByLabel('Confirm password').fill('fictional-pass-135790');
  await vic.getByRole('button', { name: 'Create account & accept' }).click();
  await expect(projectRow(vic, project)).toContainText('Viewer');
  // "Show projects" on the start screen opens the overview.
  await vic.getByRole('button', { name: 'Show projects' }).click();
  await expect(card(vic, project)).toContainText('Viewer');
  await expect(card(vic, project)).toContainText('2 documents');
  await card(vic, project).getByRole('button', { name: project }).click();
  await expect(openButton(vic, project, 'A-101')).toBeVisible();
  await expect(view(vic).getByRole('button', { name: 'Add PDFs…' })).toHaveCount(0);
  await expect(view(vic).getByRole('button', { name: 'Members' })).toHaveCount(0);
  await openButton(vic, project, 'A-101').click();
  await expect(synced(vic)).toBeVisible();

  // Closing the document goes back to the view; closing the views goes back to the start screen,
  // which does not offer the used invitation.
  await vic.keyboard.press('ControlOrMeta+w');
  await expect(viewHeading(vic)).toHaveText(project);
  await vic.keyboard.press('ControlOrMeta+w');
  await expect(viewHeading(vic)).toHaveText('Projects');
  await vic.keyboard.press('ControlOrMeta+w');
  await expect(viewTabs(vic)).toHaveCount(0);
  await expect(vic.getByRole('heading', { name: 'Server workspace' })).toBeVisible();

  // Refresh in the view brings in what others have added since.
  await projectRow(vic, project).click();
  await expect(documentItem(vic, project, 'A-101')).toBeVisible();
  await projectRow(ada, project).click();
  await addPdf(ada, project, 'A-103', 'SECTIONS  A-103');
  await view(vic).getByRole('button', { name: 'Refresh' }).click();
  await expect(documentItem(vic, project, 'A-103')).toBeVisible();

  // A session that has ended is met with a prompt to sign in, in both places, not an error. The
  // project's name goes with it. Signing in again brings the view back, with documents open.
  await ada.context().clearCookies();
  await panel(ada).getByRole('button', { name: 'Refresh' }).click();
  await expect(panel(ada)).toContainText('Sign in to see your server projects.');
  await expect(view(ada)).toContainText('Sign in to see your server projects.');
  await expect(panel(ada).getByRole('alert')).toHaveCount(0);
  await expect(view(ada).getByRole('alert')).toHaveCount(0);
  await expect(viewHeading(ada)).toHaveText('Project');
  await expect(ada.getByText(project)).toHaveCount(0);
  await ada.screenshot({ path: info.outputPath('signed-out.png') });
  await view(ada).getByRole('button', { name: 'Sign in', exact: true }).click();
  await view(ada).getByLabel('Email').fill(EMAIL);
  await view(ada).getByLabel('Password').fill(PASSWORD);
  await view(ada).getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(viewHeading(ada)).toHaveText(project);
  await expect(documentItem(ada, project, 'A-103')).toBeVisible();
  await expect(docTab(ada, 'site-notes')).toHaveCount(1);

  // Signing out from the side panel closes the views and gives the pane its documents back.
  await panel(ada).getByRole('button', { name: 'Sign out' }).click();
  await expect(panel(ada)).toContainText('Sign in to see your server projects.');
  await expect(panel(ada).getByRole('button', { name: 'Sign in', exact: true })).toBeFocused();
  await expect(viewTabs(ada)).toHaveCount(0);
  await expect(view(ada)).toHaveCount(0);
  await expect(ada.locator('.doc-tab.active')).toHaveCount(1);

  // On a narrow screen the side panel is a drawer: choosing a project closes it to show the view.
  await vic.setViewportSize({ width: 600, height: 900 });
  await vic.reload();
  // The project's view comes back with the drawer closed; the drawer's overview row opens the overview over it.
  await expect(viewHeading(vic)).toHaveText(project);
  await expect(panel(vic)).toHaveCount(0);
  await railButton(vic, 'projects').click();
  await allProjects(vic).click();
  await expect(card(vic, project)).toBeVisible();
  await expect(panel(vic)).toHaveCount(0);

  expect(errors, errors.join('\n')).toEqual([]);
  for (const page of [ada, vic]) await page.context().close();
});

test('the overview and project tabs come back after a reload, in order, with the one that was in front', async ({ browser }) => {
  test.skip(!SERVER, 'E2E_SERVER_URL is not set');
  test.setTimeout(180_000);
  const errors: string[] = [];
  const project = `Quay Store ${randomUUID().slice(0, 6)}`;
  const ada = await newPerson(browser, errors, 'admin');
  await ada.goto(`${SERVER}/`);
  await ada.getByLabel('Email').fill(EMAIL);
  await ada.getByLabel('Password').fill(PASSWORD);
  await ada.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(panel(ada)).toBeVisible();

  // The overview, then a project made from the side panel, which is in front.
  await allProjects(ada).click();
  await panel(ada).getByRole('button', { name: 'New project' }).click();
  await panel(ada).getByLabel('Project name').fill(project);
  await panel(ada).getByRole('button', { name: 'Create project' }).click();
  await expect(viewHeading(ada)).toHaveText(project);
  await expect(viewTabs(ada)).toHaveCount(2);

  // After a reload both tabs are there, in the same order, with the project in front.
  await ada.reload();
  await expect(viewTabs(ada)).toHaveCount(2);
  await expect(viewTabs(ada).nth(0)).toContainText('All projects');
  await expect(viewTabs(ada).nth(1)).toContainText(project);
  await expect(viewTab(ada, project)).toHaveAttribute('aria-selected', 'true');
  await expect(viewHeading(ada)).toHaveText(project);

  // The overview in front stays in front, and a project the person can no longer see is dropped
  // without a word.
  await viewTab(ada, 'All projects').click();
  await expect(viewHeading(ada)).toHaveText('Projects');
  await ada.evaluate(() => {
    const key = Object.keys(localStorage).find((k) => k.startsWith('redcolumn.serverViews:'))!;
    const kept = JSON.parse(localStorage.getItem(key)!) as { tabs: unknown[] };
    kept.tabs.push({ kind: 'project', projectId: '00000000-0000-4000-8000-000000000000' });
    localStorage.setItem(key, JSON.stringify(kept));
  });
  await ada.reload();
  await expect(viewTabs(ada)).toHaveCount(2);
  await expect(viewTab(ada, 'All projects')).toHaveAttribute('aria-selected', 'true');
  await expect(viewHeading(ada)).toHaveText('Projects');
  await expect(view(ada).getByRole('alert')).toHaveCount(0);

  // A tab that was closed stays closed.
  await viewTab(ada, 'All projects').getByRole('button', { name: 'Close All projects' }).click();
  await ada.reload();
  await expect(viewTabs(ada)).toHaveCount(1);
  await expect(viewTab(ada, project)).toHaveCount(1);

  expect(errors, errors.join('\n')).toEqual([]);
  await ada.context().close();
});
