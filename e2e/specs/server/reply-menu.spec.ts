// Right-click Reply on a server document: offered exactly when the register lets the person reply.
// Skipped unless E2E_SERVER_URL names a server.
import { randomUUID } from 'node:crypto';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { PDFDocument } from 'pdf-lib';
import { revisionAction, showEarlierRevisions } from '../../support/documents';

const SERVER = process.env.E2E_SERVER_URL?.replace(/\/$/, '');
const EMAIL = process.env.E2E_SERVER_EMAIL ?? '';
const PASSWORD = process.env.E2E_SERVER_PASSWORD ?? '';

const sheet = async (words: string) => {
  const pdf = await PDFDocument.create();
  pdf.addPage([842, 595]).drawText(words, { x: 60, y: 520, size: 18 });
  return { name: 'D-02 detail.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await pdf.save()) };
};

const documentsOf = (page: Page) => page.getByRole('region', { name: /^Documents in / });
/** The parts of a markup read here that the test hook does not type. */
type Shown = { replies?: { text: string }[]; status?: string };
const first = (page: Page) => page.evaluate(() => JSON.parse(JSON.stringify(window.__nb.tools.store!.all()[0] ?? {})) as Shown);
const replies = async (page: Page) => ((await first(page)).replies ?? []).map((r) => r.text);

async function ready(page: Page): Promise<void> {
  await expect(page.locator('.sync-status[data-sync-state="synced"]')).toBeVisible({ timeout: 30_000 });
  await page.waitForFunction(() => !!window.__nb?.tools?.store?.all().length);
}

/** Right-clicks the left edge of the rectangle and gives the menu's Reply entry. */
async function replyEntry(page: Page) {
  await page.keyboard.press('Escape');
  await page.evaluate(() => window.__nb.tools.setTool('select'));
  const [x, y] = await page.evaluate(() => {
    const m = window.__nb.tools.store!.all()[0] as unknown as { points: [number, number][]; pageIndex: number };
    const ys = m.points.map((p) => p[1]);
    const viewer = window.__nb.viewer as unknown as { pageToClient(p: [number, number], page: number): [number, number] };
    return viewer.pageToClient([Math.min(...m.points.map((p) => p[0])), (Math.min(...ys) + Math.max(...ys)) / 2], m.pageIndex);
  });
  await page.mouse.click(x, y, { button: 'right' });
  const entry = page.getByRole('menuitem', { name: 'Reply', exact: true });
  await expect(entry).toBeVisible();
  return entry;
}

async function replyFromDrawing(page: Page, text: string): Promise<void> {
  await (await replyEntry(page)).click();
  const dialog = page.getByRole('dialog', { name: /^Reply to / });
  await dialog.getByRole('textbox').fill(text);
  await dialog.getByRole('button', { name: 'OK' }).click();
}

async function member(browser: Browser, admin: Page, projectId: string, name: string, role: 'reviewer' | 'viewer') {
  const email = `${name.split(' ')[0]!.toLowerCase()}.${randomUUID().slice(0, 6)}@example.test`;
  const invite = await admin.request.post(`${SERVER}/api/projects/${projectId}/invites`, { headers: { origin: SERVER! }, data: { email, name, role } });
  const { token } = (await invite.json()) as { token: string };
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'en-US' });
  const accepted = await context.request.post(`${SERVER}/api/invites/${token}/accept`, { headers: { origin: SERVER! }, data: { email, name, password: PASSWORD } });
  expect(accepted.ok()).toBe(true);
  return context.newPage();
}

test('right-click Reply on a server comment is offered as in the register, and reaches the others', async ({ browser }) => {
  test.skip(!SERVER, 'E2E_SERVER_URL is not set');
  test.setTimeout(240_000);

  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'en-US' });
  await context.addInitScript(() => Reflect.deleteProperty(window, 'showOpenFilePicker'));
  const admin = await context.newPage();
  await admin.goto(`${SERVER}/`);
  await admin.getByLabel('Email').fill(EMAIL);
  await admin.getByLabel('Password').fill(PASSWORD);
  await admin.getByRole('button', { name: 'Sign in', exact: true }).click();

  const project = `Replies ${randomUUID().slice(0, 6)}`;
  const panel = admin.locator('.panel.side .server-projects');
  await panel.getByRole('button', { name: 'New project' }).click();
  await panel.getByLabel('Project name').fill(project);
  const made = admin.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/projects');
  await panel.getByRole('button', { name: 'Create project' }).click();
  const { project: created } = (await (await made).json()) as { project: { id: string } };
  await admin.getByTestId('add-pdf-input').setInputFiles(await sheet('First issue'));
  await expect(documentsOf(admin).getByRole('button', { name: 'Open' })).toBeVisible({ timeout: 30_000 });

  const rey = await member(browser, admin, created.id, 'Rey Reviewer', 'reviewer');
  const vic = await member(browser, admin, created.id, 'Vic Viewer', 'viewer');
  const join = async (page: Page) => {
    await page.goto(`${SERVER}/`);
    await page.getByRole('button', { name: 'Show projects' }).click();
    await page.locator('.server-project-row', { hasText: project }).click();
    await documentsOf(page).getByRole('button', { name: 'Open' }).click();
  };
  await join(rey);
  await expect(rey.locator('.sync-status[data-sync-state="synced"]')).toBeVisible({ timeout: 30_000 });
  await rey.waitForFunction(() => !!window.__nb?.tools?.store);
  await rey.evaluate(() => window.__nb.tools.setTool('rect'));
  const box = (await rey.locator('.pane canvas').first().boundingBox())!;
  await rey.mouse.move(box.x + box.width * 0.25, box.y + box.height * 0.25);
  await rey.mouse.down();
  await rey.mouse.move(box.x + box.width * 0.45, box.y + box.height * 0.45, { steps: 4 });
  await rey.mouse.up();

  await documentsOf(admin).getByRole('button', { name: 'Open' }).click();
  await ready(admin);

  // Someone else's comment: the reply is saved on the server and reaches its author.
  await replyFromDrawing(admin, 'Please confirm the weld size');
  await expect.poll(() => replies(rey), { timeout: 15_000 }).toEqual(['Please confirm the weld size']);

  // Still offered on a closed comment, as the register does.
  await admin.evaluate(() => {
    const store = window.__nb.tools.store!;
    store.update(store.all()[0]!.id, { status: 'closed' });
  });
  await expect.poll(async () => (await first(rey)).status, { timeout: 15_000 }).toBe('closed');
  await replyFromDrawing(rey, 'Six millimetres, as drawn');
  await expect.poll(() => replies(admin), { timeout: 15_000 }).toEqual(['Please confirm the weld size', 'Six millimetres, as drawn']);

  // Whoever may change other people's comments, each who can comment may reply.
  const url = `${SERVER}/api/projects/${created.id}/process`;
  for (const [reviewersMayEditAny, onlyAuthorMayEdit] of [[true, false], [false, false], [false, true]] as const) {
    const current = (await (await admin.request.get(url)).json()) as { version: string; settings: Record<string, unknown> };
    const saved = await admin.request.put(url, {
      headers: { origin: SERVER! },
      data: { settings: { ...current.settings, reviewersMayEditAny, onlyAuthorMayEdit }, baseVersion: current.version },
    });
    expect(saved.ok()).toBe(true);
    for (const page of [admin, rey]) await expect(await replyEntry(page)).toBeEnabled();
  }

  // A viewer is not offered it.
  await join(vic);
  await vic.waitForFunction(() => !!window.__nb?.tools?.store?.all().length, null, { timeout: 30_000 });
  await expect(await replyEntry(vic)).toBeDisabled();

  // An earlier revision takes replies too: the register lists its comments all the same.
  await rey.locator('.server-project-row', { hasText: project }).click();
  await admin.locator('.server-project-row', { hasText: project }).click();
  await revisionAction(admin, documentsOf(admin), '1', 'Add revision…');
  await admin.getByTestId('add-revision-input').setInputFiles(await sheet('Second issue'));
  await expect(documentsOf(admin).getByRole('button', { name: /^Confirm sheets \(.*, revision 2\)$/ })).toBeVisible({ timeout: 60_000 });
  await admin.locator('.doc-tab', { hasText: 'D-02' }).click();
  await ready(admin);
  await replyFromDrawing(admin, 'Noted on the first issue');
  await expect.poll(() => replies(admin), { timeout: 15_000 }).toContain('Noted on the first issue');

  // Signed out: nothing more is written as this person.
  await admin.context().clearCookies();
  await panel.getByRole('button', { name: 'Refresh' }).click();
  await expect(panel).toContainText('Sign in to see your server projects.');
  await expect(await replyEntry(admin)).toBeDisabled();

  await context.close();
  await rey.context().close();
  await vic.context().close();
});
