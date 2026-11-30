// Working offline on a server document: a day without a connection (the clock moved on), an app
// restart with no server to ask, and the reconnect, with nothing lost or sent twice; and the inbox
// of changes the server refused. Against a real redcolumn server, skipped unless E2E_SERVER_URL
// names one; see server-documents.spec.ts for how to run it.
import { randomUUID } from 'node:crypto';
import { expect, test, type Browser, type BrowserContext, type Page, type WebSocketRoute } from '@playwright/test';
import { PDFDocument, StandardFonts } from 'pdf-lib';

const SERVER = process.env.E2E_SERVER_URL?.replace(/\/$/, '');
const EMAIL = process.env.E2E_SERVER_EMAIL ?? '';
const PASSWORD = process.env.E2E_SERVER_PASSWORD ?? '';

interface Markup {
  id: string;
  comment?: string;
  replies?: { id: string; text: string }[];
}

interface ReplyStore {
  addReply?: (markupId: string, reply: { id: string; author: string; text: string; createdAt: number }) => void;
}

async function drawingPdf(): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const page = pdf.addPage([842, 595]);
  page.drawText('ROOF FRAMING PLAN  S-101', { x: 60, y: 520, size: 18, font });
  return Buffer.from(await pdf.save());
}

async function newPerson(browser: Browser, errors: string[], who: string): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'en-US', permissions: ['clipboard-read', 'clipboard-write'] });
  await context.addInitScript(() => Reflect.deleteProperty(window, 'showOpenFilePicker'));
  const page = await context.newPage();
  page.on('pageerror', (err) => errors.push(`${who}: ${err.message}`));
  page.on('console', (message) => {
    // A signed-out visit hears 401, and going offline fails the requests it was making.
    const text = message.text();
    if (message.type() === 'error' && !/status of 401|Failed to load resource|net::ERR|Failed to fetch/.test(text)) errors.push(`${who}: ${text}`);
  });
  return page;
}

/** Takes a person's connection away, and gives it back. Going offline alone leaves open sockets open. */
async function connection(context: BrowserContext): Promise<(up: boolean) => Promise<void>> {
  let down = false;
  const open = new Set<WebSocketRoute>();
  await context.routeWebSocket(/\/ws$/, (socket) => {
    if (down) return void socket.close({ code: 4000 });
    socket.connectToServer();
    open.add(socket);
  });
  return async (up) => {
    down = !up;
    await context.setOffline(!up);
    if (up) return;
    await Promise.all([...open].map((socket) => socket.close({ code: 4000 })));
    open.clear();
  };
}

const markups = (page: Page): Promise<Markup[]> =>
  page.evaluate(() => JSON.parse(JSON.stringify(window.__nb.tools.store.all())) as Markup[]);

const documentsList = (page: Page) => page.getByRole('region', { name: /^Documents in / });

async function signIn(page: Page): Promise<void> {
  await page.goto(`${SERVER}/`);
  await page.getByLabel('Email').fill(EMAIL);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
}

async function openProjectDocuments(page: Page, project: string): Promise<void> {
  await page.locator('.server-project-row', { hasText: project }).click();
  await expect(documentsList(page)).toBeVisible();
}

async function openFirstRevision(page: Page, synced = true): Promise<void> {
  await documentsList(page).getByRole('button', { name: 'Open' }).click();
  await expect(page.locator(synced ? '.sync-status[data-sync-state="synced"]' : '.sync-status')).toBeVisible();
  await page.waitForFunction(() => !!window.__nb.tools.store);
}

async function dragOnPage(page: Page, from: [number, number], to: [number, number]): Promise<void> {
  const box = (await page.locator('.pane canvas').first().boundingBox())!;
  await page.mouse.move(box.x + box.width * from[0], box.y + box.height * from[1]);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * to[0], box.y + box.height * to[1], { steps: 6 });
  await page.mouse.up();
}

async function makeProject(page: Page, project: string): Promise<void> {
  await page.getByRole('button', { name: 'New project' }).click();
  await page.getByLabel('Project name').fill(project);
  await page.getByRole('button', { name: 'Create project' }).click();
  await openProjectDocuments(page, project);
  await page.getByTestId('add-pdf-input').setInputFiles({ name: 'S-101 roof.pdf', mimeType: 'application/pdf', buffer: await drawingPdf() });
  await expect(documentsList(page).getByRole('button', { name: 'Open' })).toBeVisible({ timeout: 30_000 });
}

test('a day offline, an app restart with no server, and the reconnect lose and duplicate nothing', async ({ browser }) => {
  test.skip(!SERVER, 'E2E_SERVER_URL is not set');
  test.setTimeout(180_000);
  const errors: string[] = [];
  const project = `Quay Offices ${randomUUID().slice(0, 6)}`;

  const ada = await newPerson(browser, errors, 'ada');
  const adaLink = await connection(ada.context());
  await ada.clock.install({ time: new Date() });
  await signIn(ada);
  await makeProject(ada, project);
  await openFirstRevision(ada);
  await ada.evaluate(() => window.__nb.tools.setTool('rect'));
  await dragOnPage(ada, [0.3, 0.3], [0.45, 0.4]);
  await expect.poll(async () => (await markups(ada)).length).toBe(1);
  await expect(ada.locator('.sync-status[data-sync-state="synced"]')).toBeVisible();
  const [first] = await markups(ada);
  // The app's shell is kept by its service worker, so it can start with no server.
  await ada.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
  await ada.reload();
  await openProjectDocuments(ada, project);
  await openFirstRevision(ada);

  // The connection goes, and a day passes by the device's clock.
  await adaLink(false);
  await expect(ada.locator('.sync-status[data-sync-state="synced"]')).toHaveCount(0);
  await ada.clock.fastForward('24:00:00');
  await ada.evaluate((id) => {
    const store = window.__nb.tools.store as unknown as ReplyStore & { update: (id: string, patch: object) => void };
    store.update(id, { comment: 'Changed a day ago, offline' });
    store.addReply!(id, { id: crypto.randomUUID(), author: 'ignored', text: 'Answered offline', createdAt: Date.now() });
  }, first!.id);
  await ada.evaluate(() => window.__nb.tools.setTool('rect'));
  await dragOnPage(ada, [0.6, 0.6], [0.75, 0.7]);
  await expect.poll(async () => (await markups(ada)).length).toBe(2);
  await expect(ada.locator('.sync-status-main')).toContainText('pending');
  // Time for the changes to reach the device before the app goes.
  await ada.waitForTimeout(800);

  // The app starts again with no server to ask: the project, the document and the work are all there.
  await ada.reload();
  await expect(ada.getByTestId('offline-notice').first()).toBeVisible();
  await expect(ada.locator('.server-project-row', { hasText: project })).toBeVisible();
  await openProjectDocuments(ada, project);
  // Anything that needs the server waits for it.
  await expect(ada.getByRole('button', { name: 'Add PDF…' })).toBeDisabled();
  await openFirstRevision(ada, false);
  await expect.poll(async () => (await markups(ada)).length).toBe(2);
  const offlineView = (await markups(ada)).find((m) => m.id === first!.id);
  expect(offlineView?.comment).toBe('Changed a day ago, offline');
  expect(offlineView?.replies?.map((r) => r.text)).toEqual(['Answered offline']);
  await expect(ada.locator('.sync-status-main')).toContainText('pending');

  // The connection comes back: it is sent, once.
  await adaLink(true);
  await expect(ada.locator('.sync-status[data-sync-state="synced"]')).toBeVisible({ timeout: 60_000 });
  await expect(ada.getByTestId('offline-notice')).toHaveCount(0);
  await expect(ada.locator('.sync-rejected-toggle')).toHaveCount(0);

  // Someone else opening the revision sees each change once.
  const ben = await newPerson(browser, errors, 'second window');
  await signIn(ben);
  await openProjectDocuments(ben, project);
  await openFirstRevision(ben);
  await expect.poll(async () => (await markups(ben)).length).toBe(2);
  const seen = (await markups(ben)).find((m) => m.id === first!.id);
  expect(seen?.comment).toBe('Changed a day ago, offline');
  expect(seen?.replies?.map((r) => r.text)).toEqual(['Answered offline']);

  expect(errors, errors.join('\n')).toEqual([]);
  await ada.context().close();
  await ben.context().close();
});

test('a change the server refused can be copied, and then discarded', async ({ browser }) => {
  test.skip(!SERVER, 'E2E_SERVER_URL is not set');
  test.setTimeout(180_000);
  const errors: string[] = [];
  const project = `Wharf Pavilion ${randomUUID().slice(0, 6)}`;

  const ada = await newPerson(browser, errors, 'ada');
  const adaLink = await connection(ada.context());
  await signIn(ada);
  await makeProject(ada, project);
  await openFirstRevision(ada);
  await ada.evaluate(() => window.__nb.tools.setTool('rect'));
  await dragOnPage(ada, [0.3, 0.3], [0.45, 0.4]);
  await expect.poll(async () => (await markups(ada)).length).toBe(1);
  await expect(ada.locator('.sync-status[data-sync-state="synced"]')).toBeVisible();
  const [made] = await markups(ada);

  const other = await newPerson(browser, errors, 'other window');
  await signIn(other);
  await openProjectDocuments(other, project);
  await openFirstRevision(other);
  await expect.poll(async () => (await markups(other)).length).toBe(1);

  // One window goes offline and words the markup; the other deletes it meanwhile.
  await adaLink(false);
  await expect(ada.locator('.sync-status[data-sync-state="synced"]')).toHaveCount(0);
  await ada.evaluate((id) => window.__nb.tools.store.update(id, { comment: 'Check the bolt grade before ordering' }), made!.id);
  await other.evaluate((id) => window.__nb.tools.store.remove([id]), made!.id);
  await expect.poll(async () => (await markups(other)).length).toBe(0);
  await expect(other.locator('.sync-status[data-sync-state="synced"]')).toBeVisible();

  await adaLink(true);
  const toggle = ada.locator('.sync-rejected-toggle');
  await expect(toggle).toBeVisible({ timeout: 60_000 });
  // It is shown as it arrives, with why and what it said.
  const entry = ada.locator('.sync-rejected li');
  await expect(entry).toContainText('The markup is no longer there.');
  await expect(entry).toContainText('Check the bolt grade before ordering');

  await entry.getByRole('button', { name: 'Copy' }).click();
  await expect(entry.getByRole('button', { name: 'Copied' })).toBeVisible();
  const copied = await ada.evaluate(() => navigator.clipboard.readText());
  expect(copied).toContain('Check the bolt grade before ordering');
  expect(copied).toContain('no longer there');

  await entry.getByRole('button', { name: 'Discard' }).click();
  await expect(toggle).toHaveCount(0);

  expect(errors, errors.join('\n')).toEqual([]);
  await ada.context().close();
  await other.context().close();
});
