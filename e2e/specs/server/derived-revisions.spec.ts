// A project admin changes a working copy of a revision and issues it as a new one, against a real
// redcolumn server. Skipped unless E2E_SERVER_URL names one; see server-documents.spec.ts.
import { randomUUID } from 'node:crypto';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { PDFArray, PDFDocument, PDFName, StandardFonts } from 'pdf-lib';

const SERVER = process.env.E2E_SERVER_URL?.replace(/\/$/, '');
const EMAIL = process.env.E2E_SERVER_EMAIL ?? '';
const PASSWORD = process.env.E2E_SERVER_PASSWORD ?? '';

async function drawingPdf(): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const page = pdf.addPage([842, 595]);
  page.drawRectangle({ x: 30, y: 30, width: 782, height: 535, borderWidth: 1, opacity: 0 });
  page.drawText('SLAB PLAN', { x: 660, y: 90, size: 14, font });
  page.drawText('DRAWING NO.', { x: 660, y: 65, size: 8, font });
  page.drawText('S-601', { x: 660, y: 42, size: 20, font });
  return Buffer.from(await pdf.save());
}

const commandEnabled = (page: Page, id: string) => page.evaluate((c) => window.__nb.commands().get(c)?.enabled ?? false, id);

interface Listed {
  documents: { id: string; revisions: { id: string; label: string; processingStatus: string; derivedFrom: { revisionId: string; label: string } | null }[] }[];
}

/** A new project of the admin's with one one-page drawing in it, revision 1. */
async function projectWithDrawing(browser: Browser, errors: string[]) {
  const project = `Ferry Depot ${randomUUID().slice(0, 6)}`;
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'en-US' });
  const page = await context.newPage();
  page.on('pageerror', (err) => errors.push(err.message));
  page.on('console', (message) => {
    // A signed-out visit asks who it is and hears 401.
    if (message.type() === 'error' && !message.text().includes('status of 401')) errors.push(message.text());
  });

  await page.goto(`${SERVER}/`);
  await page.getByLabel('Email').fill(EMAIL);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('button', { name: 'New project' }).click();
  await page.getByLabel('Project name').fill(project);
  // Registered before the click that causes it.
  const created = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/projects');
  await page.getByRole('button', { name: 'Create project' }).click();
  const projectId = ((await (await created).json()) as { project: { id: string } }).project.id;
  await page.locator('.server-project-row', { hasText: project }).click();
  const documents = page.getByRole('region', { name: /^Documents in / });

  const original = await drawingPdf();
  await page.getByTestId('add-pdf-input').setInputFiles({ name: 'S-601 slab.pdf', mimeType: 'application/pdf', buffer: original });
  await expect(documents.getByRole('button', { name: 'Open' })).toBeVisible({ timeout: 30_000 });
  return { context, page, projectId, documents, original };
}

async function revisionsOf(page: Page, projectId: string) {
  const listed = (await (await page.request.get(`${SERVER}/api/projects/${projectId}/documents`)).json()) as Listed;
  const [document] = listed.documents;
  const fileOf = async (revisionId: string) => (await page.request.get(`${SERVER}/api/projects/${projectId}/documents/${document!.id}/revisions/${revisionId}/file`)).body();
  return { revisions: document!.revisions, fileOf };
}

const addMarkup = (page: Page, markup: { id: string; type: string; points: [number, number][] }) =>
  page.evaluate((m) => {
    const store = window.__nb.tools.store as unknown as { add(markup: unknown): void };
    store.add({ ...m, pageIndex: 0, style: { stroke: '#dc2626', fill: null, width: 2, opacity: 1 }, author: 'Admin', createdAt: Date.now(), modifiedAt: Date.now(), status: 'none', comment: '', subject: '' });
  }, markup);

const markupTypes = (page: Page) => page.evaluate(() => (window.__nb.tools.store as unknown as { all(): { type: string }[] }).all().map((m) => m.type));

const run = (page: Page, id: string) => page.evaluate((c) => window.__nb.commands().get(c)!.run(), id);

const modal = (page: Page, title: string) => page.locator('.modal').filter({ has: page.locator('h3', { hasText: new RegExp(`^${title}$`) }) });

test('a project admin rotates a working copy and issues it as a new revision', async ({ browser }, info) => {
  test.skip(!SERVER, 'E2E_SERVER_URL is not set');
  test.setTimeout(120_000);
  const errors: string[] = [];
  const { context, page, projectId, documents, original } = await projectWithDrawing(browser, errors);

  await documents.getByRole('button', { name: /^Make a derived revision… \(.*, revision 1\)$/ }).click();
  const draft = page.getByRole('region', { name: 'Derived revision draft' });
  await expect(draft).toContainText('Unissued draft of revision 1 of');
  // The working copy is a local document: its pages can be changed.
  await expect.poll(() => commandEnabled(page, 'document.rotatePages')).toBe(true);
  await page.evaluate(() => window.__nb.commands().get('document.rotatePages')!.run());
  await expect.poll(() => page.evaluate(() => window.__nb.viewer.pageSize(0)?.width)).toBe(595);

  // A markup added to the draft and not flattened stays behind.
  await addMarkup(page, { id: 'draft-note', type: 'rect', points: [[100, 100], [200, 160]] });
  await draft.getByRole('button', { name: 'Issue as a new revision…' }).click();
  await expect(draft.getByLabel('Revision label')).toHaveValue('2');
  await expect(draft).toContainText('1 markup you added is not part of the file and will not be issued.');
  await draft.getByLabel('What changed').fill('Turned the sheet to portrait');
  await page.screenshot({ path: info.outputPath('derived-draft.png') });
  await draft.getByRole('button', { name: 'Issue revision' }).click();
  await expect(draft).toContainText('Issued as revision 2', { timeout: 30_000 });

  await draft.getByRole('button', { name: 'Show project documents' }).click();
  await expect(documents).toContainText('Derived from revision 1 by');
  await expect(documents).toContainText('Turned the sheet to portrait');
  await expect(documents.getByRole('button', { name: 'Open' })).toHaveCount(2, { timeout: 30_000 });
  await expect(documents.getByText('Sheets not confirmed')).toBeVisible();
  await page.screenshot({ path: info.outputPath('derived-listed.png') });

  const { revisions, fileOf } = await revisionsOf(page, projectId);
  const [first, second] = revisions;
  expect(second!.derivedFrom).toMatchObject({ revisionId: first!.id, label: '1' });
  // The source is exactly what was uploaded; the new revision is turned, without the draft's markup.
  expect(Buffer.compare(await fileOf(first!.id), original)).toBe(0);
  const derived = (await PDFDocument.load(await fileOf(second!.id))).getPage(0);
  expect(derived.getRotation().angle).toBe(90);
  expect(derived.node.lookupMaybe(PDFName.of('Annots'), PDFArray)?.size() ?? 0).toBe(0);

  // The server's own revision still offers no file changes, to an admin either.
  await documents.getByRole('button', { name: 'Open' }).first().click();
  await expect(page.locator('.sync-status[data-sync-state="synced"]')).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => commandEnabled(page, 'document.rotatePages')).toBe(false);
  await expect(draft).toHaveCount(0);

  expect(errors, errors.join('\n')).toEqual([]);
  await context.close();
});

test('redaction and flatten go into the issued file, and a draft can be thrown away', async ({ browser }) => {
  test.skip(!SERVER, 'E2E_SERVER_URL is not set');
  test.setTimeout(120_000);
  const errors: string[] = [];
  const { context, page, projectId, documents, original } = await projectWithDrawing(browser, errors);
  const derive = documents.getByRole('button', { name: /^Make a derived revision… \(.*, revision 1\)$/ });
  const draft = page.getByRole('region', { name: 'Derived revision draft' });

  await derive.click();
  await expect.poll(() => commandEnabled(page, 'document.flatten')).toBe(true);
  // Over the words SLAB PLAN, whose baseline is 90 pt above the foot of the 595 pt page.
  await addMarkup(page, { id: 'hide-title', type: 'redaction', points: [[650, 485], [780, 512]] });
  await draft.getByRole('button', { name: 'Issue as a new revision…' }).click();
  await expect(draft).toContainText('1 redaction is marked but not applied.');
  await expect(draft.getByRole('button', { name: 'Issue revision' })).toBeDisabled();
  await draft.getByRole('button', { name: 'Cancel' }).click();

  await run(page, 'tools.applyRedactions');
  await modal(page, 'Apply Redactions').locator('button[type=submit]').click();
  await expect.poll(() => markupTypes(page), { timeout: 30_000 }).toEqual([]);

  await addMarkup(page, { id: 'burnt-in', type: 'rect', points: [[100, 100], [200, 160]] });
  await run(page, 'document.flatten');
  await modal(page, 'Flatten').locator('button[type=submit]').click();
  await expect.poll(() => markupTypes(page), { timeout: 30_000 }).toEqual([]);

  await draft.getByRole('button', { name: 'Issue as a new revision…' }).click();
  await expect(draft.getByLabel('Revision label')).toHaveValue('2');
  await draft.getByRole('button', { name: 'Issue revision' }).click();
  await expect(draft).toContainText('Issued as revision 2', { timeout: 30_000 });
  await draft.getByRole('button', { name: 'Show project documents' }).click();
  await expect(documents.getByRole('button', { name: 'Open' })).toHaveCount(2, { timeout: 30_000 });

  const { revisions, fileOf } = await revisionsOf(page, projectId);
  expect(Buffer.compare(await fileOf(revisions[0]!.id), original)).toBe(0);
  const issued = await PDFDocument.load(await fileOf(revisions[1]!.id));
  // The flattened box is page content now, and what Unflatten would need is not sent along.
  expect(issued.getPage(0).node.lookupMaybe(PDFName.of('Annots'), PDFArray)?.size() ?? 0).toBe(0);
  expect(issued.catalog.has(PDFName.of('NBFlattened'))).toBe(false);

  // A second draft of revision 1, thrown away.
  await derive.click();
  await expect(draft).toContainText('Unissued draft of revision 1 of');
  page.once('dialog', (dialog) => void dialog.accept());
  await draft.getByRole('button', { name: 'Discard draft' }).click();
  // The tab behind it comes forward: the issued copy, which can go too.
  await expect(draft).toContainText('Issued as revision 2');
  await draft.getByRole('button', { name: 'Delete this copy' }).click();
  await expect(draft).toHaveCount(0);
  // Neither copy leaves its markups behind on this device.
  await expect.poll(() => page.evaluate(async () => (await indexedDB.databases()).filter((d) => d.name?.startsWith('nb-markups-derived-draft:')).length)).toBe(0);

  // The redacted words are gone from the new revision, and the rest of the sheet is not.
  await expect(documents).toBeVisible();
  await documents.getByRole('button', { name: 'Open' }).nth(1).click();
  await expect(page.locator('.sync-status[data-sync-state="synced"]')).toBeVisible({ timeout: 30_000 });
  const words = () =>
    page.evaluate(async () => ((await window.__nb.assistant('get_page_text', { page: 1 })) as { words: { text: string }[] }).words.map((w) => w.text).join(' '));
  await expect.poll(words).toContain('S-601');
  expect(await words()).not.toContain('SLAB');

  expect(errors, errors.join('\n')).toEqual([]);
  await context.close();
});
