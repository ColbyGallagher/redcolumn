// Where the comment register and the rest of the project view meet, against a real redcolumn server:
// coming back to a long register, a cell left half typed, and a register edit while the drawing is open
// in either pane. server-documents.spec.ts says how to run it.
import { randomUUID } from 'node:crypto';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { PDFDocument, StandardFonts } from 'pdf-lib';

const SERVER = process.env.E2E_SERVER_URL?.replace(/\/$/, '');
const EMAIL = process.env.E2E_SERVER_EMAIL ?? '';
const PASSWORD = process.env.E2E_SERVER_PASSWORD ?? '';

async function pdf(title: string): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  doc.addPage([842, 595]).drawText(title, { x: 60, y: 520, size: 18, font });
  return Buffer.from(await doc.save());
}

async function newProject(browser: Browser, errors: string[], before?: (page: Page) => Promise<void>) {
  const context = await browser.newContext({ viewport: { width: 1600, height: 900 }, locale: 'en-US' });
  await context.addInitScript(() => Reflect.deleteProperty(window, 'showOpenFilePicker'));
  const page = await context.newPage();
  page.on('pageerror', (err) => errors.push(err.message));
  await before?.(page);
  await page.goto(`${SERVER}/`);
  await page.getByLabel('Email').fill(EMAIL);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  const name = `Weir House ${randomUUID().slice(0, 6)}`;
  await page.getByRole('button', { name: 'New project' }).click();
  await page.getByLabel('Project name').fill(name);
  await page.getByRole('button', { name: 'Create project' }).click();
  await page.locator('.server-project-row', { hasText: name }).click();
  const sections = page.getByRole('tablist', { name: 'Project sections' });
  const section = (title: string) => sections.getByRole('tab', { name: title }).click();
  return { context, page, name, section, projectTab: page.locator('.doc-tab.view-tab', { hasText: name }) };
}

test('a register of more than a hundred rows comes back where it was left', async ({ browser }) => {
  test.skip(!SERVER, 'E2E_SERVER_URL is not set');
  test.setTimeout(120_000);
  const errors: string[] = [];
  const { context, page, section, projectTab } = await newProject(browser, errors);
  // The server's own register, lengthened on the way: three hundred comments need no drawing.
  await page.route('**/api/projects/*/register', async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { entries: unknown[]; documents: unknown[] };
    body.documents = [{ id: 'd1', number: 'W-1', title: 'W-1', discipline: null, latestRevisionId: 'r1' }];
    body.entries = Array.from({ length: 300 }, (_, i) => ({
      markupId: `m${i}`, issueId: null, issueNumber: null, statusId: 'none', checked: false,
      documentId: 'd1', documentNumber: 'W-1', documentTitle: 'W-1', discipline: null,
      revisionId: 'r1', revisionLabel: '1', pageIndex: 0, sheetNumber: 'W-1', markupType: 'rect',
      subject: 'Weir', label: '', comment: `Row ${i} of the register`, text: '', color: '#e53935',
      authorId: 'u1', authorName: 'Admin', createdAt: 1, modifiedAt: 1, replies: [],
      closedById: null, closedByName: null, closedAt: null,
    }));
    await route.fulfill({ response, json: body });
  });
  await section('Register');
  const wrap = page.locator('.server-register-table-wrap');
  await expect(page.getByText('Row 0 of the register')).toBeVisible();
  const place = () => wrap.evaluate((el) => el.scrollTop);
  /** The comment at the top of what can be seen. */
  const atTop = () =>
    wrap.evaluate((el) => {
      const top = el.getBoundingClientRect().top + 40;
      const row = [...el.querySelectorAll('tbody tr:not([aria-hidden])')].find((tr) => tr.getBoundingClientRect().bottom > top);
      return row?.textContent?.match(/Row \d+ of the register/)?.[0];
    });
  await wrap.hover();
  await page.mouse.wheel(0, 8000);
  await expect.poll(place).toBeGreaterThan(5000);
  await expect.poll(atTop).toMatch(/Row \d{2,}/);
  const [left, seen] = [await place(), await atTop()];

  for (const away of ['Documents', 'Process']) {
    await section(away);
    await section('Register');
    await expect.poll(place).toBe(left);
    await expect.poll(atTop).toBe(seen);
  }
  // By way of another tab too.
  await page.getByRole('button', { name: 'All projects' }).first().click();
  await page.locator('.project-card-open', { hasText: /Weir House/ }).first().waitFor();
  await projectTab.click();
  await expect.poll(place).toBe(left);
  await expect.poll(atTop).toBe(seen);
  expect(errors, errors.join('\n')).toEqual([]);
  await context.close();
});

test('a cell left by changing section is kept, and an edit waits for the drawing open in either pane', async ({ browser }) => {
  test.skip(!SERVER, 'E2E_SERVER_URL is not set');
  test.setTimeout(180_000);
  const errors: string[] = [];
  // What the page sends over its live connection can be held back, as a slow network would.
  let holding = false;
  const held: (() => void)[] = [];
  const { context, page, section, projectTab } = await newProject(browser, errors, (p) =>
    p.routeWebSocket(/.*/, (socket) => {
      const server = socket.connectToServer();
      socket.onMessage((message) => {
        if (holding) held.push(() => server.send(message));
        else server.send(message);
      });
    }),
  );
  await page.getByTestId('add-pdf-input').setInputFiles([
    { name: 'A-1.pdf', mimeType: 'application/pdf', buffer: await pdf('A-1') },
    { name: 'A-2.pdf', mimeType: 'application/pdf', buffer: await pdf('A-2') },
  ]);
  await page.getByRole('dialog', { name: 'Add PDFs' }).getByRole('button', { name: 'Upload 2 files' }).click();
  const documents = page.getByRole('region', { name: /^Documents in / });
  await expect(documents.getByRole('button', { name: 'Open', exact: true })).toHaveCount(2, { timeout: 120_000 });

  // A markup on A-1, drawn in its own tab.
  await documents.getByRole('button', { name: 'A-1.pdf', exact: true }).click();
  const synced = page.locator('.sync-status[data-sync-state="synced"]');
  await expect(synced).toBeVisible({ timeout: 60_000 });
  await page.evaluate(() => window.__nb.tools.setTool('rect'));
  const box = (await page.locator('.pane canvas').first().boundingBox())!;
  await page.mouse.move(box.x + box.width * 0.25, box.y + box.height * 0.3);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.4, box.y + box.height * 0.45, { steps: 5 });
  await page.mouse.up();
  const markups = () => page.evaluate(() => window.__nb.tools.store.all().map((m) => ({ id: m.id, comment: (m as { comment?: string }).comment })));
  await expect.poll(async () => (await markups()).length).toBe(1);
  const id = (await markups())[0]!.id;
  const inDrawing = (comment: string) =>
    page.evaluate(([markup, text]) => window.__nb.tools.store.update(markup!, { subject: 'Sill', comment: text! }), [id, comment]);
  await inDrawing('As drawn');
  await expect(synced).toBeVisible();

  const cell = page.locator('.server-register-comment').first();
  const type = async (text: string) => {
    await cell.locator('.reg-editable-surface').click();
    await cell.locator('textarea').fill(text);
  };
  await projectTab.click();
  await section('Register');
  await type('Typed, then left');
  await section('Documents');
  // The page is left once what was typed is saved, so that a save that failed could be asked about.
  await expect(page.getByRole('tablist', { name: 'Project sections' }).getByRole('tab', { name: 'Documents' })).toHaveAttribute('aria-selected', 'true');
  await section('Register');
  await expect(cell).toContainText('Typed, then left', { timeout: 15_000 });

  // A-1 ticked first or second decides its pane: A-2 first puts A-1 in the second.
  const bar = documents.getByRole('group', { name: 'Selected documents' });
  for (const pane of [1, 0]) {
    await section('Documents');
    // Each turn reverses the order: A-2 first, then A-1 first again.
    await documents.getByRole('button', { name: 'File' }).click();
    for (const number of ['A-1', 'A-2']) await page.getByRole('checkbox', { name: `Select ${number}`, exact: true }).check();
    await bar.getByRole('button', { name: 'Open side by side' }).click();
    const front = page.locator('.panes > .pane').nth(pane).locator('.doc-tab.active:not(.view-tab)');
    await expect(front).toContainText('A-1', { timeout: 60_000 });

    // With its connection held, a register edit can only stay unsent if it goes through the open
    // drawing's own queue: sent straight to the server it would be saved at once.
    await expect(synced.first()).toBeVisible();
    holding = true;
    await projectTab.click();
    await section('Register');
    await type(`Register, pane ${pane}`);
    await cell.locator('textarea').press('Enter');
    // Said after the queue has not moved for a while.
    await expect(cell.locator('.reg-cell-status.is-waiting')).toBeVisible({ timeout: 40_000 });
    holding = false;
    held.splice(0).forEach((send) => send());
    await expect(cell.locator('.reg-cell-status.is-waiting')).toHaveCount(0, { timeout: 60_000 });
    await expect(cell).toContainText(`pane ${pane}`);
  }
  expect(errors, errors.join('\n')).toEqual([]);
  await context.close();
});
