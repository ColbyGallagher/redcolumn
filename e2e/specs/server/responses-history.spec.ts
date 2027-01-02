// Replies as responses, and the history panel, on a server document with two browser contexts
// against a real redcolumn server. Skipped unless E2E_SERVER_URL names one; see
// server-documents.spec.ts for how to run it.
import { randomUUID } from 'node:crypto';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { PDFDocument, StandardFonts } from 'pdf-lib';

const SERVER = process.env.E2E_SERVER_URL?.replace(/\/$/, '');
const EMAIL = process.env.E2E_SERVER_EMAIL ?? '';
const PASSWORD = process.env.E2E_SERVER_PASSWORD ?? '';

interface Reply {
  id: string;
  author: string;
  text: string;
  parentId?: string;
}

interface Markup {
  id: string;
  author: string;
  replies?: Reply[];
}

interface ReplyStore {
  addReply?: (markupId: string, reply: { id: string; author: string; text: string; createdAt: number; parentId?: string }) => void;
  editReply?: (markupId: string, replyId: string, text: string) => void;
  deleteReply?: (markupId: string, replyId: string) => void;
  mayChangeReply?: (markupId: string, replyId: string) => boolean;
}

async function drawingPdf(): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const page = pdf.addPage([842, 595]);
  page.drawText('ROOF FRAMING PLAN  S-101', { x: 60, y: 520, size: 18, font });
  return Buffer.from(await pdf.save());
}

async function newPerson(browser: Browser, errors: string[], who: string): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'en-US' });
  await context.addInitScript(() => Reflect.deleteProperty(window, 'showOpenFilePicker'));
  const page = await context.newPage();
  page.on('pageerror', (err) => errors.push(`${who}: ${err.message}`));
  page.on('console', (message) => {
    if (message.type() === 'error' && !message.text().includes('status of 401')) errors.push(`${who}: ${message.text()}`);
  });
  return page;
}

const markups = (page: Page): Promise<Markup[]> =>
  page.evaluate(() => JSON.parse(JSON.stringify(window.__nb.tools.store.all())) as Markup[]);

const documentsList = (page: Page) => page.getByRole('region', { name: /^Documents in / });

async function openProjectDocuments(page: Page, project: string): Promise<void> {
  await page.locator('.server-project-row', { hasText: project }).click();
  await expect(documentsList(page)).toBeVisible();
}

async function openFirstRevision(page: Page): Promise<void> {
  await documentsList(page).getByRole('button', { name: 'Open' }).click();
  await expect(page.locator('.sync-status[data-sync-state="synced"]')).toBeVisible();
  await page.waitForFunction(() => !!window.__nb.tools.store);
}

async function dragOnPage(page: Page, from: [number, number], to: [number, number]): Promise<void> {
  const box = (await page.locator('.pane canvas').first().boundingBox())!;
  await page.mouse.move(box.x + box.width * from[0], box.y + box.height * from[1]);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * to[0], box.y + box.height * to[1], { steps: 6 });
  await page.mouse.up();
}

const reply = (page: Page, method: 'add' | 'edit' | 'delete', markupId: string, replyId: string, text = '', parentId?: string) =>
  page.evaluate(
    ([how, m, r, body, parent]) => {
      const store = window.__nb.tools.store as unknown as ReplyStore;
      if (how === 'add') store.addReply!(m, { id: r, author: 'ignored', text: body, createdAt: Date.now(), ...(parent ? { parentId: parent } : {}) });
      else if (how === 'edit') store.editReply!(m, r, body);
      else store.deleteReply!(m, r);
    },
    [method, markupId, replyId, text, parentId ?? ''] as const,
  );

const mayChange = (page: Page, markupId: string, replyId: string) =>
  page.evaluate(([m, r]) => (window.__nb.tools.store as unknown as ReplyStore).mayChangeReply!(m, r), [markupId, replyId] as const);

test('two people reply to a markup on a server document and read its history', async ({ browser }, info) => {
  test.skip(!SERVER, 'E2E_SERVER_URL is not set');
  test.setTimeout(120_000);
  const errors: string[] = [];
  const project = `Quay Annex ${randomUUID().slice(0, 6)}`;
  const reviewerEmail = `ben.${randomUUID().slice(0, 8)}@example.test`;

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
  await ada.locator('.review-invite-form').getByRole('button', { name: /invite/i }).click();
  const link = ada.locator('.review-invite-link-field input');
  await expect(link).toHaveValue(/\/invite\//);
  const inviteUrl = await link.inputValue();
  await ada.getByRole('dialog', { name: 'Members' }).getByRole('button', { name: 'Close' }).click();
  await ada.getByTestId('add-pdf-input').setInputFiles({ name: 'S-101 roof.pdf', mimeType: 'application/pdf', buffer: await drawingPdf() });
  await expect(documentsList(ada).getByRole('button', { name: 'Open' })).toBeVisible({ timeout: 30_000 });
  await openFirstRevision(ada);

  const adaName = await ada.evaluate(async () => ((await (await fetch('/auth/me')).json()) as { user: { name: string } }).user.name);
  const ben = await newPerson(browser, errors, 'reviewer');
  await ben.goto(`${SERVER}/#/invite/${inviteUrl.split('/').pop()!}`);
  await ben.getByLabel('Email').fill(reviewerEmail);
  await ben.getByLabel('Display name').fill('Ben Reviewer');
  await ben.getByLabel('Password', { exact: true }).fill('fictional-pass-135790');
  await ben.getByLabel('Confirm password').fill('fictional-pass-135790');
  await ben.getByRole('button', { name: 'Create account & accept' }).click();
  await openProjectDocuments(ben, project);
  await openFirstRevision(ben);

  // The admin draws a rectangle and replies to it; the first reply raises the markup's issue.
  await ada.evaluate(() => window.__nb.tools.setTool('rect'));
  await dragOnPage(ada, [0.35, 0.4], [0.55, 0.55]);
  await expect.poll(async () => (await markups(ben)).length).toBe(1);
  const [drawn] = await markups(ada);
  const first = randomUUID();
  await reply(ada, 'add', drawn!.id, first, 'Which bolt grade?');
  await expect.poll(async () => (await markups(ben))[0]?.replies?.map((r) => r.text)).toEqual(['Which bolt grade?']);
  await expect(ada.locator('.sync-status[data-sync-state="synced"]')).toBeVisible();

  // The reviewer answers it, and each sees the other's reply under the right author.
  const second = randomUUID();
  await reply(ben, 'add', drawn!.id, second, 'M20, grade 8.8', first);
  await expect
    .poll(async () => (await markups(ada))[0]?.replies?.map((r) => [r.author, r.text, r.parentId ?? null]))
    .toEqual([
      [adaName, 'Which bolt grade?', null],
      ['Ben Reviewer', 'M20, grade 8.8', first],
    ]);

  // Under the default open process, a reviewer may also edit others' replies; once locked down,
  // a reviewer may change only their own replies while an admin may change anyone's.
  expect(await mayChange(ben, drawn!.id, first)).toBe(true);
  const listRes = await ada.request.get(`${SERVER}/api/sessions`);
  const listJson = (await listRes.json()) as { projects: { id: string; name: string }[] };
  const projectId = listJson.projects.find((p) => p.name === project)!.id;
  const procRes = await ada.request.get(`${SERVER}/api/projects/${projectId}/process`);
  expect(procRes.status()).toBe(200);
  const proc = (await procRes.json()) as { version: string; settings: Record<string, unknown> };
  const lockRes = await ada.request.put(`${SERVER}/api/projects/${projectId}/process`, {
    headers: { Origin: SERVER! },
    data: { settings: { ...proc.settings, reviewersMayEditAny: false }, baseVersion: proc.version },
  });
  expect(lockRes.status()).toBe(200);
  await expect.poll(() => mayChange(ben, drawn!.id, first)).toBe(false);
  expect(await mayChange(ben, drawn!.id, second)).toBe(true);
  expect(await mayChange(ada, drawn!.id, second)).toBe(true);
  await reply(ben, 'edit', drawn!.id, second, 'M20, grade 10.9');
  await expect.poll(async () => (await markups(ada))[0]?.replies?.[1]?.text).toBe('M20, grade 10.9');

  // The history lists who did what, newest first, with what they said.
  await ben.locator('.sync-status').getByRole('button', { name: 'History' }).click();
  const history = ben.locator('.history-list');
  await expect(history).toContainText('Ben Reviewer edited a reply');
  await expect(history).toContainText('M20, grade 10.9');
  await expect(history).toContainText(`${adaName} replied`);
  await expect(history).toContainText('Which bolt grade?');
  await expect(history).toContainText('Ben Reviewer replied to a reply');
  await expect(history).toContainText(`${adaName} added a markup`);
  await ben.screenshot({ path: info.outputPath('history-panel.png') });

  // It is only for people who are signed in and may open the document.
  const historyUrl = await ben.evaluate(
    () => performance.getEntriesByType('resource').map((e) => e.name).filter((url) => /\/history/.test(url)).at(-1) ?? '',
  );
  expect(historyUrl).toContain('/history');
  const stranger = await browser.newContext();
  expect((await stranger.request.get(historyUrl)).status()).toBe(401);
  await stranger.close();

  // Deleting a reply leaves the ones under it, which then answer the markup.
  await reply(ada, 'delete', drawn!.id, first);
  await expect.poll(async () => (await markups(ben))[0]?.replies?.map((r) => [r.id, r.parentId ?? null])).toEqual([[second, null]]);
  await expect(ben.locator('.history-list')).toContainText(`${adaName} deleted a reply`);
  // What a deleted reply said is no longer listed, for anyone: not hidden by the page, not sent.
  await expect(ben.locator('.history-list')).toContainText(`${adaName} replied (since deleted)`);
  await expect(ben.locator('.history-list')).not.toContainText('Which bolt grade?');
  await expect(ben.locator('.history-list')).toContainText('M20, grade 10.9');
  const sentUrl = await ben.evaluate(
    () => performance.getEntriesByType('resource').map((e) => e.name).filter((url) => /\/history/.test(url)).at(-1) ?? '',
  );
  expect(await (await ben.request.get(sentUrl)).text()).not.toContain('Which bolt grade?');

  // A pasted markup brings its replies as new replies by the person pasting; the preference turns that off.
  const pasteCopy = () =>
    ada.evaluate((id) => {
      const tools = window.__nb.tools;
      tools.select([id]);
      tools.paste(tools.copySelected(), 0, [60, 60]);
    }, drawn!.id);
  await pasteCopy();
  await expect.poll(async () => (await markups(ada)).length).toBe(2);
  const pasted = (await markups(ada)).find((m) => m.id !== drawn!.id)!;
  expect(pasted.replies?.map((r) => [r.author, r.text])).toEqual([[adaName, 'M20, grade 10.9']]);
  await expect.poll(async () => (await markups(ben)).find((m) => m.id === pasted.id)?.replies?.length).toBe(1);
  // The reviewer deletes their own reply, which is allowed whoever has answered it.
  await reply(ben, 'delete', drawn!.id, second);
  await expect.poll(async () => (await markups(ada))[0]?.replies).toBeUndefined();

  // A local file in the same app keeps its replies in the markup, as before.
  const chooser = ada.waitForEvent('filechooser');
  await ada.evaluate(() => void (window.__nb.commands().get('file.open') as unknown as { run: () => void }).run());
  await (await chooser).setFiles({ name: 'site-notes.pdf', mimeType: 'application/pdf', buffer: await drawingPdf() });
  await expect(ada.locator('.sync-status')).toHaveCount(0);
  await ada.evaluate(() => window.__nb.tools.setTool('rect'));
  await dragOnPage(ada, [0.3, 0.3], [0.5, 0.45]);
  await expect.poll(async () => (await markups(ada)).length).toBe(1);
  const [local] = await markups(ada);
  await ada.evaluate((id) => {
    const store = window.__nb.tools.store;
    store.update(id, { replies: [{ id: 'local-reply', author: 'Ada', text: 'Kept on the markup', createdAt: Date.now() }] });
  }, local!.id);
  expect((await markups(ada))[0]!.replies?.map((r) => r.text)).toEqual(['Kept on the markup']);
  expect(await ada.evaluate(() => typeof (window.__nb.tools.store as unknown as ReplyStore).addReply)).toBe('undefined');

  expect(errors, errors.join('\n')).toEqual([]);
  await ada.context().close();
  await ben.context().close();
});
