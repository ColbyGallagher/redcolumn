// Server documents in the viewer, with two browser contexts against a real redcolumn server.
// Skipped unless E2E_SERVER_URL names one. To run it:
//   1. Build the web app with the test hook:  VITE_E2E=1 pnpm --filter @nb/web build
//   2. Start the server on a fresh database with WEB_DIST_DIR=apps/web/dist, and create an admin
//      (`redcolumn-admin create-admin`).
//   3. E2E_SERVER_URL=http://127.0.0.1:3000 E2E_SERVER_EMAIL=... E2E_SERVER_PASSWORD=... \
//        pnpm --filter @nb/e2e exec playwright test --project=web specs/server
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { expect, test, type Browser, type BrowserContext, type Page, type WebSocketRoute } from '@playwright/test';
import { PDFDict, PDFDocument, PDFName, StandardFonts } from 'pdf-lib';
import { revisionAction } from '../../support/documents';

const SERVER = process.env.E2E_SERVER_URL?.replace(/\/$/, '');
const EMAIL = process.env.E2E_SERVER_EMAIL ?? '';
const PASSWORD = process.env.E2E_SERVER_PASSWORD ?? '';

interface Markup {
  id: string;
  type: string;
  comment?: string;
  author: string;
  points: [number, number][];
}

async function drawingPdf(): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  for (const title of ['ROOF FRAMING PLAN  S-101', 'SECTIONS  S-102']) {
    const page = pdf.addPage([842, 595]);
    page.drawRectangle({ x: 30, y: 30, width: 782, height: 535, borderWidth: 1, opacity: 0 });
    page.drawText(title, { x: 60, y: 520, size: 18, font });
  }
  return Buffer.from(await pdf.save());
}

async function newPerson(browser: Browser, errors: string[], who: string): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'en-US' });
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

const markups = (page: Page): Promise<Markup[]> =>
  page.evaluate(() => JSON.parse(JSON.stringify(window.__nb.tools.store.all())) as Markup[]);

/** The documents of the project whose view is in the main area. */
const documentsList = (page: Page) => page.getByRole('region', { name: /^Documents in / });

/** Shows a project's view, from its row in the Collaborate panel. */
async function openProjectDocuments(page: Page, project: string): Promise<void> {
  await page.locator('.server-project-row', { hasText: project }).click();
  await expect(documentsList(page)).toBeVisible();
}

async function openFirstRevision(page: Page): Promise<void> {
  await documentsList(page).getByRole('button', { name: 'Open' }).click();
  await expect(page.locator('.sync-status[data-sync-state="synced"]')).toBeVisible();
  await page.waitForFunction(() => !!window.__nb.tools.store);
}

/** Lets a test cut this person's WebSockets, in every window of theirs, and let them back. */
async function cuttableSockets(context: BrowserContext): Promise<(cut: boolean) => Promise<void>> {
  let down = false;
  const open = new Set<WebSocketRoute>();
  await context.routeWebSocket(/\/ws$/,(socket) => {
    if (down) return void socket.close({ code: 4000 });
    socket.connectToServer();
    open.add(socket);
  });
  return async (cut) => {
    down = cut;
    if (!cut) return;
    await Promise.all([...open].map((socket) => socket.close({ code: 4000 })));
    open.clear();
  };
}

/** Another window of someone already signed in, on the same revision. */
async function anotherWindow(context: BrowserContext, errors: string[], project: string): Promise<Page> {
  const page = await context.newPage();
  page.on('pageerror', (err) => errors.push(`second window: ${err.message}`));
  await page.goto(`${SERVER}/`);
  await openProjectDocuments(page, project);
  await openFirstRevision(page);
  return page;
}

const armedTool = (page: Page) => page.evaluate(() => window.__nb.tools.getState().tool);

async function dragOnPage(page: Page, from: [number, number], to: [number, number]): Promise<void> {
  const box = (await page.locator('.pane canvas').first().boundingBox())!;
  await page.mouse.move(box.x + box.width * from[0], box.y + box.height * from[1]);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * to[0], box.y + box.height * to[1], { steps: 6 });
  await page.mouse.up();
}

const commandState = (page: Page, id: string) =>
  page.evaluate((commandId) => {
    const c = window.__nb.commands().get(commandId) as { enabled: boolean; managed?: boolean } | undefined;
    return c ? { enabled: c.enabled, hidden: !!c.managed } : null;
  }, id);

test('two people work on one server document', async ({ browser }, info) => {
  test.skip(!SERVER, 'E2E_SERVER_URL is not set');
  test.setTimeout(120_000);
  const errors: string[] = [];
  const project = `Wharf Pavilion ${randomUUID().slice(0, 6)}`;
  const reviewerEmail = `ben.${randomUUID().slice(0, 8)}@example.test`;

  // The admin signs in, makes a project, invites a reviewer and adds a PDF.
  const ada = await newPerson(browser, errors, 'admin');
  await ada.goto(`${SERVER}/`);
  await ada.getByLabel('Email').fill(EMAIL);
  await ada.getByLabel('Password').fill(PASSWORD);
  await ada.getByRole('button', { name: 'Sign in', exact: true }).click();
  await ada.getByRole('button', { name: 'New project' }).click();
  await ada.getByLabel('Project name').fill(project);
  await ada.getByRole('button', { name: 'Create project' }).click();

  await openProjectDocuments(ada, project);
  await ada.getByRole('button', { name: 'Members', exact: true }).click();
  const members = ada.locator('.review-invite-form');
  await expect(members).toBeVisible();
  await members.getByRole('button', { name: /invite/i }).click();
  const link = ada.locator('.review-invite-link-field input');
  await expect(link).toHaveValue(/\/invite\//);
  const inviteUrl = await link.inputValue();
  await ada.getByRole('dialog', { name: 'Members' }).getByRole('button', { name: 'Close' }).click();

  await ada.getByTestId('add-pdf-input').setInputFiles({ name: 'S-101 roof.pdf', mimeType: 'application/pdf', buffer: await drawingPdf() });
  await expect(documentsList(ada).getByRole('button', { name: 'Open' })).toBeVisible({ timeout: 30_000 });
  await openFirstRevision(ada);

  // The reviewer accepts the invitation and opens the same revision.
  const ben = await newPerson(browser, errors, 'reviewer');
  const cutBen = await cuttableSockets(ben.context());
  const token = inviteUrl.split('/').pop()!;
  await ben.goto(`${SERVER}/#/invite/${token}`);
  await ben.getByLabel('Email').fill(reviewerEmail);
  await ben.getByLabel('Display name').fill('Ben Reviewer');
  await ben.getByLabel('Password', { exact: true }).fill('fictional-pass-135790');
  await ben.getByLabel('Confirm password').fill('fictional-pass-135790');
  await ben.getByRole('button', { name: 'Create account & accept' }).click();
  await openProjectDocuments(ben, project);
  await openFirstRevision(ben);

  // Each sees the other, and the page they are on.
  await expect(ada.locator('.sync-presence')).toContainText('Ben Reviewer · page 1');
  await expect(ben.locator('.sync-presence')).toContainText('page 1');

  // The reviewer draws a rectangle with the mouse; the admin sees it appear.
  await ben.evaluate(() => window.__nb.tools.setTool('rect'));
  await dragOnPage(ben, [0.35, 0.4], [0.55, 0.55]);
  await expect.poll(async () => (await markups(ben)).length).toBe(1);
  await expect.poll(async () => (await markups(ada)).length).toBe(1);
  await expect(ben.locator('.sync-status[data-sync-state="synced"]')).toBeVisible();
  const [drawn] = await markups(ada);
  expect(drawn!.author).toBe('Ben Reviewer');

  // At the same moment the reviewer moves it and the admin writes its comment: both edits survive.
  const moved = drawn!.points.map(([x, y]) => [x + 60, y + 40] as [number, number]);
  await Promise.all([
    ben.evaluate(([id, points]) => window.__nb.tools.store.update(id, { points }), [drawn!.id, moved] as const),
    ada.evaluate((id) => window.__nb.tools.store.update(id, { comment: 'Confirm the bolt grade' }), drawn!.id),
  ]);
  for (const page of [ada, ben]) {
    await expect
      .poll(async () => {
        const [m] = await markups(page);
        return { comment: m?.comment, first: m?.points[0] };
      })
      .toEqual({ comment: 'Confirm the bolt grade', first: moved[0] });
    await expect(page.locator('.sync-status[data-sync-state="synced"]')).toBeVisible();
    await expect(page.locator('.sync-rejected-toggle')).toHaveCount(0);
  }

  // What a server document cannot do is gone, and its shortcut does nothing.
  for (const id of ['document.flatten', 'document.rotatePages', 'document.ocr', 'takeoff.portals', 'tools.takeoffReview', 'tool.length', 'tool.calibrate', 'file.save']) {
    expect(await commandState(ada, id), id).toEqual({ enabled: false, hidden: true });
  }
  expect(await commandState(ada, 'tool.cloud')).toEqual({ enabled: true, hidden: false });
  await expect(ada.locator('[data-ribbon-tab="measure"]')).toHaveCount(0);
  await expect(ada.locator('[data-ribbon-tab="takeoff"]')).toHaveCount(0);
  await expect(ada.locator('[data-ribbon-tab="markup"]')).toHaveCount(1);
  await ada.screenshot({ path: info.outputPath('server-document-admin.png') });

  // After a reload the reviewer opens it again, and the markup is still there.
  await ben.reload();
  await openProjectDocuments(ben, project);
  await openFirstRevision(ben);
  await expect.poll(async () => (await markups(ben)).map((m) => [m.id, m.comment])).toEqual([[drawn!.id, 'Confirm the bolt grade']]);
  await ben.screenshot({ path: info.outputPath('server-document-reviewer.png') });

  // Two windows of the reviewer's, both offline: each keeps its own unsent changes on the device.
  const second = await anotherWindow(ben.context(), errors, project);
  await cutBen(true);
  for (const page of [ben, second]) {
    await expect(page.locator('.sync-status[data-sync-state="synced"]')).toHaveCount(0);
  }
  await ben.evaluate((id) => window.__nb.tools.store.update(id, { comment: 'Changed in the first window' }), drawn!.id);
  await second.evaluate(() => window.__nb.tools.setTool('rect'));
  await dragOnPage(second, [0.6, 0.6], [0.75, 0.7]);
  for (const page of [ben, second]) {
    await expect(page.locator('.sync-status-main')).toContainText('pending');
    // Time for the change to reach the device before the window goes.
    await page.waitForTimeout(500);
  }
  await second.close();
  await ben.reload();
  expect((await markups(ada)).length).toBe(1);
  await cutBen(false);
  // One window comes back, and sends what both had.
  await openProjectDocuments(ben, project);
  await openFirstRevision(ben);
  await expect.poll(async () => (await markups(ada)).length, { timeout: 30_000 }).toBe(2);
  await expect.poll(async () => (await markups(ada)).find((m) => m.id === drawn!.id)?.comment).toBe('Changed in the first window');
  await expect.poll(async () => (await markups(ben)).length).toBe(2);
  await expect(ben.locator('.sync-status[data-sync-state="synced"]')).toBeVisible();
  await expect(ben.locator('.sync-rejected-toggle')).toHaveCount(0);

  // A tool that changes the file or measures, armed on a local file, is put down on coming to a
  // server document.
  const adaChooser = ada.waitForEvent('filechooser');
  await ada.evaluate(() => void (window.__nb.commands().get('file.open') as unknown as { run: () => void }).run());
  await (await adaChooser).setFiles({ name: 'site-notes.pdf', mimeType: 'application/pdf', buffer: await drawingPdf() });
  const localTab = ada.locator('.doc-tab', { hasText: 'site-notes' });
  const serverTab = ada.locator('.doc-tab', { hasText: 'S-101' });
  await expect(localTab).toHaveAttribute('aria-selected', 'true');
  for (const name of ['eraseContent', 'redaction', 'length'] as const) {
    await localTab.click();
    await expect.poll(() => commandState(ada, 'edit.eraseContent')).toEqual({ enabled: true, hidden: false });
    await ada.evaluate((armed) => window.__nb.tools.setTool(armed), name);
    expect(await armedTool(ada)).toBe(name);
    await serverTab.click();
    await expect.poll(() => armedTool(ada), name).toBe('select');
  }
  await dragOnPage(ada, [0.2, 0.2], [0.3, 0.3]);
  expect((await markups(ada)).length).toBe(2);
  await expect(ada.locator('.sync-status[data-sync-state="synced"]')).toBeVisible();

  // A local file opened in the same app keeps every command.
  await ben.keyboard.press('ControlOrMeta+w');
  await expect(ben.locator('.sync-status')).toHaveCount(0);
  // The project's view took the closed drawing's place; closing it leaves the start screen.
  await expect(documentsList(ben)).toBeVisible();
  await ben.keyboard.press('ControlOrMeta+w');
  const chooser = ben.waitForEvent('filechooser');
  await ben.getByRole('button', { name: 'Open a local file', exact: true }).click();
  await (await chooser).setFiles({ name: 'site-notes.pdf', mimeType: 'application/pdf', buffer: await drawingPdf() });
  await expect.poll(() => commandState(ben, 'document.flatten')).toEqual({ enabled: true, hidden: false });
  for (const id of ['document.rotatePages', 'tool.length', 'tool.calibrate', 'file.save', 'takeoff.portals']) {
    expect(await commandState(ben, id), id).toEqual({ enabled: true, hidden: false });
  }
  await expect(ben.locator('[data-ribbon-tab="measure"]')).toHaveCount(1);
  await expect(ben.locator('.sync-status')).toHaveCount(0);
  await ben.screenshot({ path: info.outputPath('local-file.png') });

  expect(errors, errors.join('\n')).toEqual([]);
  await ada.context().close();
  await ben.context().close();
});

/** One sheet numbered S-501 in its title block. `note` makes each revision's file differ. */
async function numberedSheetPdf(note: string): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const page = pdf.addPage([842, 595]);
  page.drawRectangle({ x: 30, y: 30, width: 782, height: 535, borderWidth: 1, opacity: 0 });
  page.drawText(note, { x: 60, y: 520, size: 12, font });
  page.drawText('SLAB PLAN', { x: 660, y: 90, size: 14, font });
  page.drawText('DRAWING NO.', { x: 660, y: 65, size: 8, font });
  page.drawText('S-501', { x: 660, y: 42, size: 20, font });
  return Buffer.from(await pdf.save());
}

test('a new revision is matched to the first one by sheet number and confirmed', async ({ browser }, info) => {
  test.skip(!SERVER, 'E2E_SERVER_URL is not set');
  test.setTimeout(120_000);
  const errors: string[] = [];
  const project = `Ferry Terminal ${randomUUID().slice(0, 6)}`;

  const ada = await newPerson(browser, errors, 'admin');
  await ada.goto(`${SERVER}/`);
  await ada.getByLabel('Email').fill(EMAIL);
  await ada.getByLabel('Password').fill(PASSWORD);
  await ada.getByRole('button', { name: 'Sign in', exact: true }).click();
  await ada.getByRole('button', { name: 'New project' }).click();
  await ada.getByLabel('Project name').fill(project);
  await ada.getByRole('button', { name: 'Create project' }).click();
  await openProjectDocuments(ada, project);

  const documents = documentsList(ada);
  await ada.getByTestId('add-pdf-input').setInputFiles({ name: 'S-501 slab.pdf', mimeType: 'application/pdf', buffer: await numberedSheetPdf('First issue') });
  await expect(documents.getByRole('button', { name: 'Open' })).toBeVisible({ timeout: 30_000 });

  await revisionAction(ada, documents, '1', 'Add revision…');
  await expect(documents.getByLabel('Revision label')).toHaveValue('2');
  await ada.getByTestId('add-revision-input').setInputFiles({ name: 'S-501 slab rev 2.pdf', mimeType: 'application/pdf', buffer: await numberedSheetPdf('Second issue') });

  // The row's pending mark opens the sheets, as the entry among its further actions does.
  const sheets = documents.getByRole('button', { name: /^Confirm sheets \(.*, revision 2\)$/ });
  await expect(sheets).toBeVisible({ timeout: 30_000 });
  await expect(sheets).toHaveAttribute('aria-expanded', 'false');
  await sheets.click();
  await expect(sheets).toHaveAttribute('aria-expanded', 'true');

  const match = documents.getByRole('region', { name: 'Sheets of this revision' });
  await expect(match.getByRole('row').filter({ hasText: 'S-501' })).toContainText('Same sheet number');
  await ada.screenshot({ path: info.outputPath('sheet-match-proposed.png') });
  await match.getByRole('button', { name: 'Confirm sheets' }).click();
  await expect(match).toContainText('These pages were matched to sheets when the revision was confirmed.');
  await expect(documents.getByRole('button', { name: /^Confirm sheets \(/ })).toHaveCount(0);
  await ada.screenshot({ path: info.outputPath('sheet-match-confirmed.png') });

  expect(errors, errors.join('\n')).toEqual([]);
  await ada.context().close();
});

/** How many rectangles the copy that File > Save As writes of the open revision has on its page. */
async function savedRectangles(page: Page): Promise<number> {
  // Without the native picker the copy is a download, which Playwright can read.
  await page.evaluate(() => Reflect.deleteProperty(window, 'showSaveFilePicker'));
  const download = page.waitForEvent('download');
  await page.evaluate(() => window.__nb.commands().get('file.saveAs')!.run());
  const pdf = await PDFDocument.load(await readFile(await (await download).path()));
  const annots = pdf.getPage(0).node.Annots();
  return Array.from({ length: annots?.size() ?? 0 }, (_, i) => annots!.lookup(i, PDFDict)).filter((a) => a.get(PDFName.of('Subtype')) === PDFName.of('Square')).length;
}

/** How many rectangles File > Export > Markups as XFDF writes for the open revision. */
async function exportedXfdfRectangles(page: Page): Promise<number> {
  await page.evaluate(() => Reflect.deleteProperty(window, 'showSaveFilePicker'));
  const download = page.waitForEvent('download');
  await page.evaluate(() => window.__nb.commands().get('file.exportXfdf')!.run());
  const xml = await readFile(await (await download).path(), 'utf8');
  return xml.match(/<square /g)?.length ?? 0;
}

/** A small plan with enough on it to line two issues up, drawn `dx`, `dy` points from where the first has it. */
async function planPdf(note: string, dx: number, dy: number, withOffice = true): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const page = pdf.addPage([842, 595]);
  const box = (x: number, y: number, width: number, height: number) => page.drawRectangle({ x: x + dx, y: y + dy, width, height, borderWidth: 2, opacity: 0 });
  const label = (text: string, x: number, y: number, size = 12) => page.drawText(text, { x: x + dx, y: y + dy, size, font });
  box(40, 40, 760, 515);
  box(90, 330, 250, 170);
  box(150, 380, 90, 60);
  if (withOffice) {
    box(420, 300, 180, 210);
    box(470, 350, 60, 90);
    label('OFFICE', 435, 485);
  }
  box(100, 100, 380, 150);
  box(220, 140, 110, 70);
  label('LOBBY', 105, 475);
  label('PLANT ROOM', 115, 225);
  label('STORE', 360, 120);
  label(note, 60, 535);
  label('SLAB PLAN', 660, 100, 14);
  label('DRAWING NO.', 660, 75, 8);
  label('S-601', 660, 52, 20);
  return Buffer.from(await pdf.save());
}

test('open comments are carried to a new revision: one suggested and confirmed, one placed by hand', async ({ browser }, info) => {
  test.skip(!SERVER, 'E2E_SERVER_URL is not set');
  test.setTimeout(120_000);
  const errors: string[] = [];
  const project = `Canal Lofts ${randomUUID().slice(0, 6)}`;

  const ada = await newPerson(browser, errors, 'admin');
  await ada.goto(`${SERVER}/`);
  await ada.getByLabel('Email').fill(EMAIL);
  await ada.getByLabel('Password').fill(PASSWORD);
  await ada.getByRole('button', { name: 'Sign in', exact: true }).click();
  await ada.getByRole('button', { name: 'New project' }).click();
  await ada.getByLabel('Project name').fill(project);
  await ada.getByRole('button', { name: 'Create project' }).click();
  await openProjectDocuments(ada, project);

  const documents = documentsList(ada);
  await ada.getByTestId('add-pdf-input').setInputFiles({ name: 'S-601 slab.pdf', mimeType: 'application/pdf', buffer: await planPdf('First issue', 0, 0) });
  await expect(documents.getByRole('button', { name: 'Open' })).toBeVisible({ timeout: 30_000 });
  await openFirstRevision(ada);
  await ada.evaluate(() => window.__nb.tools.setTool('rect'));
  await dragOnPage(ada, [0.3, 0.3], [0.5, 0.5]);
  await expect.poll(async () => (await markups(ada)).length).toBe(1);
  const [original] = await markups(ada);
  // A second comment, closely round the fitting in the office, which the next issue takes out. The
  // fitting is at PDF x 470..530, y 350..440; page y counts down from 595, so 155..245.
  await ada.evaluate((id) => {
    // The shared test typings do not list `add`.
    const store = window.__nb.tools.store as typeof window.__nb.tools.store & { add(markup: object): void };
    store.update(id, { comment: 'Lobby opening' });
    store.add({ ...store.all()[0], id: crypto.randomUUID(), comment: 'Office fitting', points: [[466, 151], [534, 249]] });
  }, original!.id);
  await expect.poll(async () => (await markups(ada)).length).toBe(2);
  await expect(ada.locator('.sync-status[data-sync-state="synced"]')).toBeVisible();

  await openProjectDocuments(ada, project);
  await revisionAction(ada, documents, '1', 'Add revision…');
  await ada.getByTestId('add-revision-input').setInputFiles({ name: 'S-601 slab rev 2.pdf', mimeType: 'application/pdf', buffer: await planPdf('Second issue', 18, -12, false) });
  await expect(documents.getByRole('button', { name: /^Confirm sheets \(.*, revision 2\)$/ })).toBeVisible({ timeout: 30_000 });
  await revisionAction(ada, documents, '2', 'Sheets…');
  const match = documents.getByRole('region', { name: 'Sheets of this revision' });
  await match.getByRole('button', { name: 'Confirm sheets' }).click();
  await expect(documents.getByRole('button', { name: /^Confirm sheets \(/ })).toHaveCount(0);

  await revisionAction(ada, documents, '2', 'Open comments…');
  const carried = documents.getByRole('region', { name: 'Open comments on revision 2' });
  const notPlaced = carried.getByRole('list', { name: 'Not placed' });
  await expect(notPlaced.getByRole('listitem')).toHaveText([/Not looked for yet/, /Not looked for yet/]);
  await carried.getByRole('button', { name: 'Find 2 positions' }).click();
  const toCheck = carried.getByRole('list', { name: 'To check' });
  await expect(toCheck.getByRole('listitem')).toContainText('Suggested position', { timeout: 60_000 });
  // The one whose fitting has gone is not guessed at: it is listed, with the reason.
  await expect(notPlaced.getByRole('listitem')).toHaveCount(1);
  await expect(notPlaced.getByRole('listitem')).toContainText('Office fitting');
  await expect(notPlaced.getByRole('listitem')).toContainText('No correct position');
  await ada.screenshot({ path: info.outputPath('carry-suggested.png') });

  // On the drawing the suggestion is the same markup, moved as far as the drawing moved.
  await toCheck.getByRole('button', { name: 'Show: Lobby opening' }).click();
  await expect(ada.locator('.sync-status[data-sync-state="synced"]')).toBeVisible();
  await expect.poll(async () => (await markups(ada)).map((m) => m.id)).toEqual([original!.id]);
  const [moved] = await markups(ada);
  // PDF y counts up and page y counts down, so 12 points down the sheet is +12 here.
  expect(Math.abs(moved!.points[0]![0] - original!.points[0]![0] - 18)).toBeLessThan(2);
  expect(Math.abs(moved!.points[0]![1] - original!.points[0]![1] - 12)).toBeLessThan(2);
  await ada.screenshot({ path: info.outputPath('carry-on-drawing.png') });
  // It is only a suggestion, so neither a saved copy nor an XFDF export has it.
  expect(await savedRectangles(ada)).toBe(0);
  expect(await exportedXfdfRectangles(ada)).toBe(0);

  /** Back to the project view, with the revision's open comments showing. */
  const reopenPanel = async () => {
    await openProjectDocuments(ada, project);
    // The view is read afresh, so what was open under the row is shut.
    await expect(documents.getByRole('button', { name: 'Open', exact: true })).toBeVisible();
    if (!(await carried.isVisible())) await revisionAction(ada, documents, '2', 'Open comments…');
  };
  await reopenPanel();
  await toCheck.getByRole('button', { name: 'Confirm: Lobby opening' }).click();
  await expect(carried.getByRole('list', { name: 'Confirmed' }).getByRole('listitem')).toHaveCount(1);
  await expect(toCheck).toHaveCount(0);

  // Placing the other by hand puts it in the middle of the page, still to be checked.
  await notPlaced.getByRole('button', { name: 'Place by hand: Office fitting' }).click();
  await expect(ada.locator('.sync-status[data-sync-state="synced"]')).toBeVisible();
  await expect.poll(async () => (await markups(ada)).length).toBe(2);
  const fitting = async () => (await markups(ada)).find((m) => m.comment === 'Office fitting')!;
  // 68 x 98 points centred on the 842 x 595 page: its first corner is at (421 - 34, 297.5 - 49).
  expect((await fitting()).points[0]).toEqual([387, 248.5]);
  // Dragging it by its left edge, 60 right and 40 down, confirms it where it is dropped.
  await ada.evaluate(() => window.__nb.tools.setTool('select'));
  const client = (x: number, y: number) => ada.evaluate(([x, y]) => window.__nb.viewer.pageToClient([x!, y!], 0), [x, y]);
  const [fromX, fromY] = await client(387, 273);
  const [toX, toY] = await client(447, 313);
  await ada.keyboard.down('Alt'); // no snapping
  await ada.mouse.move(fromX!, fromY!);
  await ada.mouse.down();
  await ada.mouse.move(toX!, toY!, { steps: 8 });
  await ada.mouse.up();
  await ada.keyboard.up('Alt');
  await expect.poll(async () => Math.abs((await fitting()).points[0]![0] - 447)).toBeLessThan(2);
  expect(Math.abs((await fitting()).points[0]![1] - 288.5)).toBeLessThan(2);
  await expect(ada.locator('.sync-status[data-sync-state="synced"]')).toBeVisible();

  await reopenPanel();
  await expect(carried.getByRole('list', { name: 'Confirmed' }).getByRole('listitem')).toHaveCount(2);
  await expect(notPlaced).toHaveCount(0);
  await expect(toCheck).toHaveCount(0);
  await ada.screenshot({ path: info.outputPath('carry-confirmed.png') });
  await carried.getByRole('list', { name: 'Confirmed' }).getByRole('button', { name: 'Show: Lobby opening' }).click();
  await expect.poll(async () => (await markups(ada)).length).toBe(2);
  expect(await savedRectangles(ada)).toBe(2);
  expect(await exportedXfdfRectangles(ada)).toBe(2);

  // A mistaken confirmation is taken back with "Not here": the comment is listed again, and kept.
  await reopenPanel();
  await carried.getByRole('button', { name: 'Not here: Office fitting' }).click();
  await expect(notPlaced.getByRole('listitem')).toContainText('Office fitting');
  await expect(notPlaced.getByRole('listitem')).toContainText('Marked as not here by a person');
  await expect(carried.getByRole('list', { name: 'Confirmed' }).getByRole('listitem')).toHaveCount(1);
  await ada.screenshot({ path: info.outputPath('carry-not-here.png') });
  await carried.getByRole('list', { name: 'Confirmed' }).getByRole('button', { name: 'Show: Lobby opening' }).click();
  await expect.poll(async () => (await markups(ada)).map((m) => m.id)).toEqual([original!.id]);
  expect(await savedRectangles(ada)).toBe(1);

  expect(errors, errors.join('\n')).toEqual([]);
  await ada.context().close();
});
