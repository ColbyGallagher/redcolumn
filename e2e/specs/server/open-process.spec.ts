// Default "Everyone sees everything" process option: hides Sides/Routes/View as in Process
// and hides checking/release controls in Register, while restoring them for multi-side projects.
// Skipped unless E2E_SERVER_URL names a server.
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { expect, test, type Locator } from '@playwright/test';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { offerSides } from '../../support/sides';

const SERVER = process.env.E2E_SERVER_URL?.replace(/\/$/, '');
const EMAIL = process.env.E2E_SERVER_EMAIL ?? '';
const PASSWORD = process.env.E2E_SERVER_PASSWORD ?? '';
const SHOT_DIR = process.env.OPEN_PROCESS_SCREENSHOT_DIR?.trim() ?? '';

test('Everyone sees everything is the default, hides checking/release UI, and links to help', async ({ browser }) => {
  test.skip(!SERVER, 'E2E_SERVER_URL is not set');
  test.setTimeout(120_000);

  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'en-US' });
  await context.addInitScript(() => Reflect.deleteProperty(window, 'showOpenFilePicker'));
  await offerSides(context);
  const page = await context.newPage();

  await page.goto(`${SERVER}/`);
  await page.getByLabel('Email').fill(EMAIL);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();

  const project = `Open Process ${randomUUID().slice(0, 6)}`;
  const panel = page.locator('.panel.side .server-projects');
  await panel.getByRole('button', { name: 'New project' }).click();
  await panel.getByLabel('Project name').fill(project);
  await panel.getByRole('button', { name: 'Create project' }).click();

  // Upload a PDF, open it, draw a markup, and give it a comment + status so the Register has an issue row.
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  pdf.addPage([842, 595]).drawText('FLOOR PLAN  A-101', { x: 60, y: 520, size: 18, font });
  await page.getByTestId('add-pdf-input').setInputFiles({
    name: 'A-101 plan.pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.from(await pdf.save()),
  });
  await page.getByRole('region', { name: /^Documents in / }).getByRole('button', { name: 'Open' }).click();
  await expect(page.locator('.sync-status[data-sync-state="synced"]')).toBeVisible({ timeout: 30_000 });
  await page.waitForFunction(() => !!window.__nb.tools.store);
  await page.evaluate(() => window.__nb.tools.setTool('rect'));
  const box = (await page.locator('.pane canvas').first().boundingBox())!;
  await page.mouse.move(box.x + box.width * 0.3, box.y + box.height * 0.3);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.5, { steps: 6 });
  await page.mouse.up();
  await expect.poll(() => page.evaluate(() => window.__nb.tools.store.all().length)).toBe(1);
  await page.evaluate(() => {
    const [first] = window.__nb.tools.store.all();
    window.__nb.tools.store.update(first!.id, { comment: 'Check door swing clearance', status: 'open' });
  });
  await expect(page.locator('.sync-status[data-sync-state="synced"]')).toBeVisible();

  // Open the project and check the Process tab.
  await page.locator('.server-project-row', { hasText: project }).click();
  const view = page.locator('.server-view');
  await view.getByRole('tab', { name: 'Process' }).click();

  const openRadio = view.getByRole('radio', { name: /Everyone sees everything/ });
  await expect(openRadio).toBeChecked({ timeout: 15_000 });
  await expect(view.getByRole('heading', { name: 'Who can close a comment?' })).toBeVisible();
  await expect(view.getByLabel('Any admin or reviewer')).toBeChecked();
  await expect(view.getByLabel('A project admin')).toBeChecked();
  await expect(view.getByLabel('Anyone on Team')).toHaveCount(0);
  await expect(view.getByLabel('Ticking a comment off closes it')).toBeVisible();
  // With nothing to save, the Save bar sits after the settings and covers none of them.
  const covered = () =>
    view.evaluate((el) => Math.max(0, Math.round(el.querySelector('.process-fieldset')!.getBoundingClientRect().bottom - el.querySelector('.process-status')!.getBoundingClientRect().top)));
  expect(await covered()).toBe(0);

  // Sides, Routes, View as, and Advanced are hidden on Everyone sees everything.
  await expect(view.getByRole('heading', { name: 'Sides' })).toHaveCount(0);
  await expect(view.getByRole('heading', { name: 'Routes between sides' })).toHaveCount(0);
  await expect(view.getByRole('heading', { name: 'View as' })).toHaveCount(0);
  await expect(view.locator('.process-advanced')).toHaveCount(0);

  // Unchecking "Any admin or reviewer" shows the one-click button without turning the project into Custom.
  await view.getByLabel('Any admin or reviewer').uncheck();
  await expect(openRadio).toBeChecked();
  // Nor does it in a window this short once there is something to save.
  expect(await covered()).toBe(0);
  await expect(view.getByRole('button', { name: 'Let every reviewer close and edit comments' })).toBeVisible();
  await view.getByRole('button', { name: 'Let every reviewer close and edit comments' }).click();
  await expect(view.getByLabel('Any admin or reviewer')).toBeChecked();
  await expect(view.getByRole('radio', { name: 'Anyone who can comment' })).toBeChecked();

  if (SHOT_DIR) {
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'navy'));
    await page.screenshot({ path: join(SHOT_DIR, 'process-dark.png') });
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
    await page.screenshot({ path: join(SHOT_DIR, 'process-light.png') });
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'navy'));
  }

  // "How this works" in Process opens the Help tab at the comment lifecycle section.
  await view.getByRole('button', { name: 'How this works' }).click();
  await expect(view.getByRole('tab', { name: 'Help' })).toHaveAttribute('aria-selected', 'true');
  await expect(view.getByRole('navigation', { name: 'Help contents' })).toBeVisible({ timeout: 15_000 });
  await expect(view.getByRole('heading', { name: 'How a comment moves from raised to closed' })).toBeVisible();

  // Parity check: visible text and heading anchors match the standalone Help window (help/index.html#review-projects).
  const tabHelpData = await view.locator('.project-help-body').evaluate((el) => ({
    text: (el as HTMLElement).innerText.replace(/\s+/g, ' ').trim(),
    anchors: [...el.querySelectorAll('[data-help-anchor]')].map((h) => h.getAttribute('data-help-anchor')),
  }));
  const standaloneHelp = await context.newPage();
  await standaloneHelp.goto(`${SERVER}/help/index.html#review-projects`);
  await expect(standaloneHelp.locator('#content h1')).toBeVisible({ timeout: 15_000 });
  const winHelpData = await standaloneHelp.locator('#content').evaluate((el) => ({
    text: (el as HTMLElement).innerText.replace(/\s+/g, ' ').trim(),
    anchors: [...el.querySelectorAll('h2[id], h3[id], h4[id]')].map((h) => h.id),
  }));
  await standaloneHelp.close();
  expect(tabHelpData.anchors).toEqual(winHelpData.anchors);
  expect(tabHelpData.text).toEqual(winHelpData.text);

  if (SHOT_DIR) {
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'navy'));
    await page.screenshot({ path: join(SHOT_DIR, 'help-dark.png') });
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
    await page.screenshot({ path: join(SHOT_DIR, 'help-light.png') });
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'navy'));
  }

  // Open the Register tab: checking bar, Checking column, checkboxes, and Submit/Approve/Return/Release are hidden.
  await view.getByRole('tab', { name: 'Register' }).click();
  const table = view.getByRole('table');
  await expect(table.getByRole('row')).toHaveCount(2, { timeout: 30_000 });
  await expect(view.getByRole('region', { name: 'Checking and release actions' })).toHaveCount(0);
  await expect(view.getByRole('button', { name: 'Submit for check' })).toHaveCount(0);
  await expect(view.getByRole('button', { name: 'Release…' })).toHaveCount(0);
  await expect(table.getByRole('columnheader', { name: 'Checking' })).toHaveCount(0);
  // The register's own select column, for setting a status or tick on several rows, stays.
  await expect(table.getByRole('checkbox', { name: 'Select all visible items' })).toBeVisible();

  if (SHOT_DIR) {
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'navy'));
    await page.screenshot({ path: join(SHOT_DIR, 'register-dark.png') });
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
    await page.screenshot({ path: join(SHOT_DIR, 'register-light.png') });
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'navy'));
  }

  // "How this works" in Register also opens the Help tab at the right section.
  await view.getByRole('button', { name: 'How this works' }).click();
  await expect(view.getByRole('tab', { name: 'Help' })).toHaveAttribute('aria-selected', 'true');
  await expect(view.getByRole('heading', { name: 'How a comment moves from raised to closed' })).toBeVisible();

  // Switch Process to "Firm and client (2 sides)": Sides, Routes, View as, and Advanced appear immediately.
  await view.getByRole('tab', { name: 'Process' }).click();
  await view.getByRole('radio', { name: /Firm and client \(2 sides\)/ }).click();
  await expect(view.getByRole('heading', { name: 'Sides', exact: true })).toBeVisible({ timeout: 15_000 });
  await expect(view.getByRole('heading', { name: 'Routes between sides' })).toBeVisible();
  await expect(view.getByRole('heading', { name: 'View as' })).toBeVisible();
  await expect(view.locator('.process-advanced')).toBeVisible();

  await context.close();
});

test('two reviewers can reword and delete each other’s comments live until an admin locks it down', async ({ browser }) => {
  test.skip(!SERVER, 'E2E_SERVER_URL is not set');
  test.setTimeout(240_000);

  const adminCtx = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'en-US' });
  await adminCtx.addInitScript(() => Reflect.deleteProperty(window, 'showOpenFilePicker'));
  const adminPage = await adminCtx.newPage();

  // Sign in as admin and create a project + PDF.
  await adminPage.goto(`${SERVER}/`);
  await adminPage.getByLabel('Email').fill(EMAIL);
  await adminPage.getByLabel('Password').fill(PASSWORD);
  await adminPage.getByRole('button', { name: 'Sign in', exact: true }).click();

  const suffix = randomUUID().slice(0, 6);
  const project = `Free For All ${suffix}`;
  const panel = adminPage.locator('.panel.side .server-projects');
  await panel.getByRole('button', { name: 'New project' }).click();
  await panel.getByLabel('Project name').fill(project);
  await panel.getByRole('button', { name: 'Create project' }).click();

  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  pdf.addPage([842, 595]).drawText('DETAIL  D-01', { x: 60, y: 520, size: 18, font });
  await adminPage.getByTestId('add-pdf-input').setInputFiles({
    name: 'D-01 detail.pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.from(await pdf.save()),
  });
  await expect(adminPage.getByRole('region', { name: /^Documents in / }).getByRole('button', { name: 'Open' })).toBeVisible({ timeout: 30_000 });

  // Invite two reviewers via API using the admin's authenticated session.
  const sessionsRes = await adminCtx.request.get(`${SERVER}/api/sessions`);
  expect(sessionsRes.ok()).toBe(true);
  const sessionsData = (await sessionsRes.json()) as { projects: { id: string; name: string }[] };
  const projectId = sessionsData.projects.find((p) => p.name === project)!.id;

  async function makeReviewer(name: string, email: string) {
    const inviteRes = await adminCtx.request.post(`${SERVER}/api/projects/${encodeURIComponent(projectId)}/invites`, {
      headers: { origin: SERVER! },
      data: { email, name, role: 'reviewer' },
    });
    expect(inviteRes.ok()).toBe(true);
    const { token } = (await inviteRes.json()) as { token: string };
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'en-US' });
    const acceptRes = await ctx.request.post(`${SERVER}/api/invites/${encodeURIComponent(token)}/accept`, {
      headers: { origin: SERVER! },
      data: { email, name, password: PASSWORD },
    });
    expect(acceptRes.ok()).toBe(true);
    const page = await ctx.newPage();
    await page.goto(`${SERVER}/`);
    await page.getByRole('button', { name: 'Show projects' }).click();
    return { ctx, page };
  }

  const revA = await makeReviewer('Rey Reviewer', `rey.${suffix}@example.test`);
  const revB = await makeReviewer('Sam Second', `sam.${suffix}@example.test`);

  // Both reviewers open the same drawing.
  for (const r of [revA, revB]) {
    await r.page.locator('.server-project-row', { hasText: project }).click();
    await r.page.getByRole('region', { name: /^Documents in / }).getByRole('button', { name: 'Open' }).click();
    await expect(r.page.locator('.sync-status[data-sync-state="synced"]')).toBeVisible({ timeout: 30_000 });
    await r.page.waitForFunction(() => !!window.__nb?.tools?.store);
  }

  // Reviewer A draws two markups with comments.
  await revA.page.evaluate(() => window.__nb.tools.setTool('rect'));
  const box = (await revA.page.locator('.pane canvas').first().boundingBox())!;
  await revA.page.mouse.move(box.x + box.width * 0.25, box.y + box.height * 0.25);
  await revA.page.mouse.down();
  await revA.page.mouse.move(box.x + box.width * 0.4, box.y + box.height * 0.4, { steps: 4 });
  await revA.page.mouse.up();
  await expect.poll(() => revA.page.evaluate(() => window.__nb.tools.store.all().length)).toBe(1);
  await revA.page.evaluate(() => {
    const store = window.__nb.tools.store as typeof window.__nb.tools.store & { add(m: unknown): void };
    const [first] = store.all();
    store.update(first!.id, { comment: 'First comment by Rey' });
    store.add({ ...store.all()[0]!, id: crypto.randomUUID(), comment: 'Second comment by Rey' });
  });
  await expect(revA.page.locator('.sync-status[data-sync-state="synced"]')).toBeVisible();

  // Reviewer B sees both markups live, rewords the first, and deletes the second.
  await expect.poll(() => revB.page.evaluate(() => window.__nb.tools.store.all().length), { timeout: 15_000 }).toBe(2);
  await revB.page.evaluate(() => {
    const store = window.__nb.tools.store;
    const all = store.all() as { id: string; comment?: string }[];
    const first = all.find((m) => m.comment === 'First comment by Rey')!;
    const second = all.find((m) => m.comment === 'Second comment by Rey')!;
    store.update(first.id, { comment: 'Reworded live by Sam' });
    store.remove([second.id]);
  });
  await expect(revB.page.locator('.sync-status[data-sync-state="synced"]')).toBeVisible();
  await expect
    .poll(
      () =>
        revA.page.evaluate(() =>
          (window.__nb.tools.store.all() as { comment?: string }[]).map((m) => m.comment),
        ),
      { timeout: 15_000 },
    )
    .toEqual(['Reworded live by Sam']);

  // Admin locks down "Who can change other people's comments?" to "Only project admins" in Process.
  await adminPage.locator('.server-project-row', { hasText: project }).click();
  const adminView = adminPage.locator('.server-view');
  await adminView.getByRole('tab', { name: 'Process' }).click();
  await adminView.getByRole('radio', { name: 'Only project admins' }).click();
  await adminView.getByRole('button', { name: 'Save changes' }).click();
  await expect(adminView.getByText(/Saved\./)).toBeVisible({ timeout: 15_000 });

  // What the Members window says of a Reviewer follows that setting.
  await adminView.getByRole('button', { name: 'Members', exact: true }).click();
  const members = adminPage.getByRole('dialog', { name: 'Members' });
  await expect(members).toContainText('Cannot change the comments of other people');
  await expect(members).not.toContainText('Can also change and delete');
  await members.getByRole('button', { name: 'Close' }).click();

  // Live update: Reviewer B can no longer edit Rey's markup (mayEdit flips to false live).
  await expect
    .poll(
      () =>
        revB.page.evaluate(() => {
          const store = window.__nb.tools.store as typeof window.__nb.tools.store & { mayEdit(m: unknown): boolean };
          const m = store.all()[0];
          return m ? store.mayEdit(m) : true;
        }),
      { timeout: 15_000 },
    )
    .toBe(false);

  // The register says who reworded it, in the cell that can be edited by those who may.
  await revB.page.locator('.doc-tab.view-tab', { hasText: project }).click();
  const tabs = revB.page.getByRole('tablist', { name: 'Project sections' });
  await tabs.getByRole('tab', { name: 'Register' }).click();
  const row = revB.page.locator('.server-register-row', { hasText: 'Reworded live by Sam' });
  await expect(row.locator('.server-register-comment')).toContainText('Edited by Sam Second', { timeout: 30_000 });

  // Closing is locked down while the register is on screen: its cells follow, and say why.
  const status = row.locator('.reg-status-select');
  await expect(status.getByRole('option', { name: 'Closed' })).toBeEnabled();
  await adminView.getByLabel('Any admin or reviewer').uncheck();
  await adminView.getByRole('button', { name: 'Save changes' }).click();
  const why = 'Only project admins can close comments. A project admin can change this in Process settings.';
  await expect(status).toHaveAttribute('title', why, { timeout: 90_000 });
  await expect(status.getByRole('option', { name: 'Closed' })).toBeDisabled();

  await revA.ctx.close();
  await revB.ctx.close();
  await adminCtx.close();
});

test('a project with one side shows who can change other people’s comments, preset or not', async ({ browser }) => {
  test.skip(!SERVER, 'E2E_SERVER_URL is not set');
  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();
  await page.goto(`${SERVER}/`);
  await page.getByLabel('Email').fill(EMAIL);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();

  const project = `One Side ${randomUUID().slice(0, 6)}`;
  const panel = page.locator('.panel.side .server-projects');
  await panel.getByRole('button', { name: 'New project' }).click();
  await panel.getByLabel('Project name').fill(project);
  const made = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/projects');
  await panel.getByRole('button', { name: 'Create project' }).click();
  const { project: created } = (await (await made).json()) as { project: { id: string } };
  await expect(panel.locator('.server-project-row', { hasText: project })).toBeVisible();

  // Private drafts: still one side, but no longer the "Everyone sees everything" preset.
  await page.evaluate(async (id) => {
    const url = `/api/projects/${id}/process`;
    const current = (await (await fetch(url)).json()) as { version: string; settings: Record<string, unknown> };
    const saved = await fetch(url, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ settings: { ...current.settings, defaultDraftVisibility: 'private' }, baseVersion: current.version }),
    });
    if (!saved.ok) throw new Error(`save failed: ${saved.status} ${await saved.text()}`);
  }, created.id);

  await panel.locator('.server-project-row', { hasText: project }).click();
  const view = page.locator('.server-view');
  await view.getByRole('tab', { name: 'Process' }).click();
  await expect(view.getByRole('radio', { name: /Everyone sees everything/ })).not.toBeChecked();
  await expect(view.getByRole('radio', { name: 'Anyone who can comment' })).toBeChecked({ timeout: 15_000 });
  await view.getByRole('radio', { name: 'Only project admins' }).check();
  await expect(view.getByRole('radio', { name: 'Only project admins' })).toBeChecked();
  await context.close();
});

test('with “Only the author”, an admin can no longer change or delete a reviewer’s markup, as soon as it is saved', async ({ browser }) => {
  test.skip(!SERVER, 'E2E_SERVER_URL is not set');
  test.setTimeout(180_000);

  const adminCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'en-US' });
  await adminCtx.addInitScript(() => Reflect.deleteProperty(window, 'showOpenFilePicker'));
  const admin = await adminCtx.newPage();
  await admin.goto(`${SERVER}/`);
  await admin.getByLabel('Email').fill(EMAIL);
  await admin.getByLabel('Password').fill(PASSWORD);
  await admin.getByRole('button', { name: 'Sign in', exact: true }).click();

  const suffix = randomUUID().slice(0, 6);
  const project = `Authors Only ${suffix}`;
  const panel = admin.locator('.panel.side .server-projects');
  await panel.getByRole('button', { name: 'New project' }).click();
  await panel.getByLabel('Project name').fill(project);
  const made = admin.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/projects');
  await panel.getByRole('button', { name: 'Create project' }).click();
  const { project: created } = (await (await made).json()) as { project: { id: string } };

  const pdf = await PDFDocument.create();
  pdf.addPage([842, 595]).drawText('DETAIL  D-02', { x: 60, y: 520, size: 18 });
  await admin.getByTestId('add-pdf-input').setInputFiles({ name: 'D-02 detail.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await pdf.save()) });
  const openDrawing = (page: typeof admin) => page.getByRole('region', { name: /^Documents in / }).getByRole('button', { name: 'Open' });
  await expect(openDrawing(admin)).toBeVisible({ timeout: 30_000 });

  const invite = await adminCtx.request.post(`${SERVER}/api/projects/${encodeURIComponent(created.id)}/invites`, {
    headers: { origin: SERVER! },
    data: { email: `rey.${suffix}@example.test`, name: 'Rey Reviewer', role: 'reviewer' },
  });
  const { token } = (await invite.json()) as { token: string };
  const reyCtx = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'en-US' });
  const accepted = await reyCtx.request.post(`${SERVER}/api/invites/${encodeURIComponent(token)}/accept`, {
    headers: { origin: SERVER! },
    data: { email: `rey.${suffix}@example.test`, name: 'Rey Reviewer', password: PASSWORD },
  });
  expect(accepted.ok()).toBe(true);
  const rey = await reyCtx.newPage();
  await rey.goto(`${SERVER}/`);
  await rey.getByRole('button', { name: 'Show projects' }).click();
  await rey.locator('.server-project-row', { hasText: project }).click();

  for (const page of [rey, admin]) {
    await openDrawing(page).click();
    await expect(page.locator('.sync-status[data-sync-state="synced"]')).toBeVisible({ timeout: 30_000 });
    await page.waitForFunction(() => !!window.__nb?.tools?.store);
  }

  await rey.evaluate(() => window.__nb.tools.setTool('rect'));
  const drawn = (await rey.locator('.pane canvas').first().boundingBox())!;
  await rey.mouse.move(drawn.x + drawn.width * 0.25, drawn.y + drawn.height * 0.25);
  await rey.mouse.down();
  await rey.mouse.move(drawn.x + drawn.width * 0.45, drawn.y + drawn.height * 0.45, { steps: 4 });
  await rey.mouse.up();

  const mayEdit = (page: typeof admin) =>
    page.evaluate(() => {
      const store = window.__nb.tools.store as typeof window.__nb.tools.store & { mayEdit(m: unknown): boolean };
      const [first] = store.all();
      return first ? store.mayEdit(first) : null;
    });
  await expect.poll(() => mayEdit(admin), { timeout: 15_000 }).toBe(true);

  // Resting on a markup someone else made says who made it; on one's own, nothing.
  const note = admin.locator('.markup-note');
  /** Rests the pointer on the rectangle's left edge. */
  const hover = async (page: typeof admin) => {
    const [x, y] = await page.evaluate(() => {
      const m = window.__nb.tools.store.all()[0] as unknown as { points: [number, number][]; pageIndex: number };
      const xs = m.points.map((p) => p[0]);
      const ys = m.points.map((p) => p[1]);
      const viewer = window.__nb.viewer as unknown as { pageToClient(p: [number, number], page: number): [number, number] };
      return viewer.pageToClient([Math.min(...xs), (Math.min(...ys) + Math.max(...ys)) / 2], m.pageIndex);
    });
    await page.mouse.move(x - 60, y);
    await page.mouse.move(x, y, { steps: 3 });
  };
  await hover(admin);
  await expect(note).toHaveText('Rey Reviewer');
  await rey.evaluate(() => window.__nb.tools.setTool('select'));
  await hover(rey);
  await rey.waitForTimeout(800);
  await expect(rey.locator('.markup-note')).toHaveCount(0);

  await admin.locator('.server-project-row', { hasText: project }).click();
  const view = admin.locator('.server-view');
  await view.getByRole('tab', { name: 'Process' }).click();
  await view.getByRole('radio', { name: 'Only the author' }).click();
  await view.getByRole('button', { name: 'Save changes' }).click();
  await expect(view.getByText(/Saved\./)).toBeVisible({ timeout: 15_000 });
  // A project with one side is not told of firms or sides.
  const NO_SIDES = /\b(sides?|firms?)\b/i;
  await expect(view.locator('.process-ok', { hasText: 'Saved' })).not.toHaveText(NO_SIDES);
  await expect(view).not.toContainText(NO_SIDES, { useInnerText: true });
  if (SHOT_DIR) {
    const section = view.locator('section[aria-labelledby="process-edit-others-heading"]');
    for (const theme of ['light', 'navy']) {
      await admin.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
      await section.screenshot({ path: join(SHOT_DIR, `only-author-${theme}.png`) });
    }
    await admin.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
  }

  await view.getByRole('button', { name: 'Members', exact: true }).click();
  const members = admin.getByRole('dialog', { name: 'Members' });
  await expect(members).toContainText('Cannot change or delete the comments of other people.');
  await expect(members).not.toContainText(NO_SIDES, { useInnerText: true });
  await members.getByRole('button', { name: 'Close' }).click();

  // Back on the drawing that was already open: the change has reached it without a reload.
  await admin.locator('.doc-tab', { hasText: 'D-02' }).click();
  await expect.poll(() => mayEdit(admin), { timeout: 15_000 }).toBe(false);
  expect(await mayEdit(rey)).toBe(true);

  await admin.evaluate(() => {
    window.__nb.tools.setTool('select');
    window.__nb.tools.select([window.__nb.tools.store.all()[0]!.id]);
  });
  // Without the right to edit it, a second line says so, and the note takes no clicks.
  await hover(admin);
  await expect(note).toHaveText('Rey ReviewerYou don’t have permission to edit this markup.');
  await expect(note).toHaveCSS('pointer-events', 'none');
  if (SHOT_DIR) {
    for (const theme of ['light', 'navy']) {
      await admin.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
      await hover(admin);
      await expect(note).toBeVisible();
      await admin.screenshot({ path: join(SHOT_DIR, `hover-note-${theme}.png`) });
    }
  }
  await admin.mouse.down();
  await expect(note).toHaveCount(0);
  await admin.mouse.up();

  await admin.keyboard.press('Delete');
  await admin.waitForTimeout(500);
  expect(await admin.evaluate(() => window.__nb.tools.store.all().length)).toBe(1);
  expect(await admin.evaluate(() => (window.__nb.tools as unknown as { canDeleteSelected(): boolean }).canDeleteSelected())).toBe(false);

  // Nothing offers a change that would not be saved: no handles, and no field that takes one.
  const ribbon = admin.getByRole('tabpanel', { name: 'Markup Format' });
  await expect(ribbon.getByRole('combobox', { name: 'Subject' })).toBeDisabled();
  /** The names of the controls in `root` that would take a change. */
  const takingChanges = (root: Locator) =>
    root.locator('input, select, textarea, button:not(.props-section-toggle)').evaluateAll((els) =>
      els
        .filter((el) => !el.matches(':disabled') && (el as HTMLElement).offsetParent !== null)
        .map((el) => el.getAttribute('aria-label') || el.closest('label')?.textContent || el.getAttribute('title') || el.textContent || (el as HTMLInputElement).type),
    );
  expect(await takingChanges(ribbon.locator('.rb-props'))).toEqual([]);

  await admin.evaluate(() => window.__nb.commands().get('window.properties')!.run());
  const properties = admin.locator('.props-panel');
  await expect(properties.locator('.prop-row', { hasText: 'Subject' }).locator('input')).toBeDisabled();
  // The status and the tick are the comment's issue, open to all who can comment. "Set as default" changes no markup.
  const stillOpen = (await takingChanges(properties)).filter((name) => !/Not applicable|^checkbox$|^Use this style/.test(name));
  expect(stillOpen).toEqual([]);

  expect(await admin.evaluate(() => (window.__nb.tools as unknown as { handleTargets(): unknown[] }).handleTargets().length)).toBe(0);

  // The Register says who may edit, without offering an admin.
  await admin.evaluate(() => window.__nb.commands().get('window.projects')!.run());
  await admin.locator('.server-project-row', { hasText: project }).click();
  await view.getByRole('tab', { name: 'Register' }).click();
  await expect(view.getByRole('table').getByRole('row')).toHaveCount(2, { timeout: 30_000 });
  await expect(view.getByTitle('Only the author can edit this.')).not.toHaveCount(0);
  await expect(view.getByTitle(/project admin can edit/)).toHaveCount(0);
  await expect(view).not.toContainText(NO_SIDES, { useInnerText: true });

  // A checker is no author. A comment submitted for check while the project had two sides keeps its checker
  // when the project is saved with one.
  const api = `${SERVER}/api/projects/${encodeURIComponent(created.id)}`;
  const headers = { origin: SERVER! };
  type Lane = { id: string; members: unknown[] };
  type Process = { lanes: Lane[]; gates: { fromLaneId: string; toLaneIds: string[]; itemKinds: string[]; checkers?: unknown[]; requiresCheck: boolean }[] };
  const read = async () => (await (await adminCtx.request.get(`${api}/process`)).json()) as { version: string; settings: Process };
  const save = async (change: (now: Process) => object) => {
    const { version, settings } = await read();
    const res = await adminCtx.request.put(`${api}/process`, { headers, data: { settings: { ...settings, ...change(settings) }, baseVersion: version } });
    expect(res.ok(), await res.text()).toBe(true);
  };
  const { directory } = (await (await adminCtx.request.get(`${api}/process`)).json()) as { directory: { people: { userId: string; role: string }[] } };
  const adminId = directory.people.find((p) => p.role === 'project_admin')!.userId;
  const preset = (await (await adminCtx.request.post(`${api}/process/validate`, { headers, data: { preset: 'two_sides' } })).json()) as { settings: Process };
  const oneSide = (await read()).settings;
  await save((now) => {
    for (const lane of preset.settings.lanes) lane.members = now.lanes[0]!.members;
    // The side the project has, which holds the comment already made, stays the first.
    const kept = now.lanes[0]!.id;
    preset.settings.lanes.sort((x, y) => Number(y.id === kept) - Number(x.id === kept));
    const kinds = [...new Set(preset.settings.gates.flatMap((g) => g.itemKinds))];
    for (const gate of preset.settings.gates) Object.assign(gate, { itemKinds: kinds, requiresCheck: true, checkers: [{ kind: 'user', id: adminId }] });
    return preset.settings;
  });

  type Item = { kind: string; id: string; checkingState: string; canCheckEdit?: boolean; canCheckDelete?: boolean; actions: { canSubmit: boolean; canApprove: boolean; canReturn: boolean } };
  const itemsOf = async (ctx: typeof adminCtx) => ((await (await ctx.request.get(`${api}/workflow/items`)).json()) as { items: Item[] }).items;
  const check = async (ctx: typeof adminCtx, action: string, data: object) => {
    const res = await ctx.request.post(`${api}/checking/${action}`, { headers, data });
    return { status: res.status(), body: (await res.json()) as { error?: string; results?: { ok: boolean }[] } };
  };
  await rey.reload();
  await rey.getByRole('button', { name: 'Show projects' }).click();
  await rey.locator('.server-project-row', { hasText: project }).click();
  await openDrawing(rey).click();
  await expect(rey.locator('.sync-status[data-sync-state="synced"]')).toBeVisible({ timeout: 30_000 });
  await rey.waitForFunction(() => window.__nb?.tools?.store?.all().length === 1);
  await rey.evaluate(() => window.__nb.tools.setTool('rect'));
  const again = (await rey.locator('.pane canvas').first().boundingBox())!;
  await rey.mouse.move(again.x + again.width * 0.6, again.y + again.height * 0.6);
  await rey.mouse.down();
  await rey.mouse.move(again.x + again.width * 0.7, again.y + again.height * 0.7, { steps: 4 });
  await rey.mouse.up();
  await expect.poll(async () => (await itemsOf(reyCtx)).filter((i) => i.checkingState === 'draft').length, { timeout: 30_000 }).toBe(1);
  const theirs = (await itemsOf(reyCtx)).find((i) => i.checkingState === 'draft')!;
  const ref = { kind: theirs.kind, id: theirs.id };
  expect((await check(reyCtx, 'submit', { items: [ref] })).body.results?.[0]?.ok).toBe(true);
  await save(() => ({ ...oneSide, onlyAuthorMayEdit: true }));

  const offered = (await itemsOf(adminCtx)).find((i) => i.id === ref.id)!;
  expect([offered.canCheckEdit, offered.canCheckDelete], 'may reword, may delete').toEqual([false, false]);
  expect([offered.actions.canApprove, offered.actions.canReturn], 'may approve, may send back').toEqual([true, true]);
  for (const [action, data] of [['edit', { itemKind: ref.kind, itemId: ref.id, patch: { text: 'Reworded' } }], ['delete', { itemKind: ref.kind, itemId: ref.id }]] as const) {
    const refused = await check(adminCtx, action, data);
    expect([refused.status, refused.body.error], action).toEqual([403, 'only_author']);
  }

  expect((await check(adminCtx, 'approve', { items: [ref] })).body.results?.[0]?.ok).toBe(true);
  expect((await check(adminCtx, 'return', { items: [ref] })).body.results?.[0]?.ok).toBe(true);

  await adminCtx.close();
  await reyCtx.close();
});
