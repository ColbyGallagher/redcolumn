// A project admin changes a working copy of a revision and issues it as a new one, against a real
// redcolumn server. Skipped unless E2E_SERVER_URL names one; see server-documents.spec.ts.
import { randomUUID } from 'node:crypto';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFString, StandardFonts } from 'pdf-lib';
import { escapeRegExp } from '../../../scripts/lib/safe-node.mjs';
import { revisionAction, showEarlierRevisions } from '../../support/documents';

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
  // What issuing must not lose: a link, the page's scale and a bookmark.
  const { context } = pdf;
  page.node.addAnnot(context.register(context.obj({ Type: 'Annot', Subtype: 'Link', Rect: [60, 60, 160, 90], Border: [0, 0, 0], Dest: [page.ref, 'Fit'] })));
  const metres = (factor: number) => [{ Type: 'NumberFormat', U: PDFString.of('m'), C: factor, D: 100 }];
  page.node.set(PDFName.of('VP'), context.obj([{ Type: 'Viewport', BBox: [0, 0, 842, 595], Measure: { Type: 'Measure', Subtype: 'RL', R: PDFString.of('1:100'), X: metres(0.035278), D: metres(1), A: metres(1) } }]));
  const outlines = context.nextRef();
  const item = context.register(context.obj({ Title: PDFString.of('Slab plan'), Parent: outlines, Dest: [page.ref, 'Fit'] }));
  context.assign(outlines, context.obj({ Type: 'Outlines', First: item, Last: item, Count: 1 }));
  pdf.catalog.set(PDFName.of('Outlines'), outlines);
  return Buffer.from(await pdf.save());
}

/** What of the drawing's structure an issued file has. */
function structureOf(pdf: PDFDocument) {
  const page = pdf.getPage(0);
  const annots = page.node.lookupMaybe(PDFName.of('Annots'), PDFArray)?.asArray() ?? [];
  const first = pdf.catalog.lookupMaybe(PDFName.of('Outlines'), PDFDict)?.lookupMaybe(PDFName.of('First'), PDFDict);
  return {
    annotations: annots.map((a) => String(pdf.context.lookup(a, PDFDict).get(PDFName.of('Subtype')))),
    scales: page.node.lookupMaybe(PDFName.of('VP'), PDFArray)?.size() ?? 0,
    bookmark: first?.lookup(PDFName.of('Title'), PDFString, PDFHexString).decodeText(),
  };
}

/** The link is still the page's only annotation, beside its scale and the bookmark. */
const KEPT = { annotations: ['/Link'], scales: 1, bookmark: 'Slab plan' };

const issuedNotice = (page: Page) => page.getByText(/Issued as revision 2 of .*The draft was deleted from this device\./);

const draftDatabases = (page: Page) =>
  page.evaluate(async () => (await indexedDB.databases()).filter((d) => d.name?.startsWith('nb-markups-derived-draft:')).length);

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
  await expect(documents.getByRole('button', { name: 'Open', exact: true })).toBeVisible({ timeout: 30_000 });
  return { context, page, project, projectId, documents, original };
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

const modal = (page: Page, title: string) => page.locator('.modal').filter({ has: page.locator('h3', { hasText: new RegExp(`^${escapeRegExp(title)}$`) }) });

test('a project admin rotates a working copy and issues it as a new revision', async ({ browser }, info) => {
  test.skip(!SERVER, 'E2E_SERVER_URL is not set');
  test.setTimeout(120_000);
  const errors: string[] = [];
  const { context, page, projectId, documents, original } = await projectWithDrawing(browser, errors);

  await revisionAction(page, documents, '1', 'Edit as new revision…');
  const draft = page.getByRole('region', { name: 'Draft of a new revision' });
  await expect(draft).toContainText('made from revision 1. Not issued yet.');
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
  // The working copy goes once it is issued, and the project's documents come to the front.
  await expect(issuedNotice(page)).toBeVisible({ timeout: 30_000 });
  await expect(draft).toHaveCount(0);
  await expect.poll(() => draftDatabases(page)).toBe(0);

  await expect(documents).toContainText('Made from revision 1 by');
  await expect(documents).toContainText('Turned the sheet to portrait');
  await expect(documents.locator('.documents-expand')).toBeVisible({ timeout: 30_000 });
  await showEarlierRevisions(documents);
  await expect(documents.getByRole('button', { name: 'Open', exact: true })).toHaveCount(2, { timeout: 30_000 });
  await expect(documents.getByRole('button', { name: /^Confirm sheets \(/ })).toBeVisible();
  await page.screenshot({ path: info.outputPath('derived-listed.png') });

  const { revisions, fileOf } = await revisionsOf(page, projectId);
  const [first, second] = revisions;
  expect(second!.derivedFrom).toMatchObject({ revisionId: first!.id, label: '1' });
  // The source is exactly what was uploaded; the new revision is turned, without the draft's markup.
  expect(Buffer.compare(await fileOf(first!.id), original)).toBe(0);
  const derived = await PDFDocument.load(await fileOf(second!.id));
  expect(derived.getPage(0).getRotation().angle).toBe(90);
  expect(structureOf(derived)).toEqual(KEPT);

  // The server's own revision still offers no file changes, to an admin either. Revision 1, under revision 2.
  await showEarlierRevisions(documents);
  await documents.getByRole('button', { name: 'Open', exact: true }).nth(1).click();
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
  const derive = async () => {
    await showEarlierRevisions(documents);
    await revisionAction(page, documents, '1', 'Edit as new revision…');
  };
  const draft = page.getByRole('region', { name: 'Draft of a new revision' });

  await derive();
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
  await expect(issuedNotice(page)).toBeVisible({ timeout: 30_000 });
  await expect(documents.locator('.documents-expand')).toBeVisible({ timeout: 30_000 });
  await showEarlierRevisions(documents);
  await expect(documents.getByRole('button', { name: 'Open', exact: true })).toHaveCount(2, { timeout: 30_000 });

  const { revisions, fileOf } = await revisionsOf(page, projectId);
  expect(Buffer.compare(await fileOf(revisions[0]!.id), original)).toBe(0);
  const issued = await PDFDocument.load(await fileOf(revisions[1]!.id));
  // The flattened box is page content now, and what Unflatten would need is not sent along.
  expect(structureOf(issued)).toEqual(KEPT);
  expect(issued.catalog.has(PDFName.of('NBFlattened'))).toBe(false);

  // A second draft of revision 1, thrown away.
  await derive();
  await expect(draft).toContainText('made from revision 1. Not issued yet.');
  page.once('dialog', (dialog) => void dialog.accept());
  await draft.getByRole('button', { name: 'Discard draft' }).click();
  await expect(draft).toHaveCount(0);
  // Neither copy leaves its markups behind on this device.
  await expect.poll(() => draftDatabases(page)).toBe(0);

  // The redacted words are gone from the new revision, and the rest of the sheet is not.
  await expect(documents).toBeVisible();
  // Revision 2 is the row's own.
  await documents.getByRole('button', { name: 'Open', exact: true }).first().click();
  await expect(page.locator('.sync-status[data-sync-state="synced"]')).toBeVisible({ timeout: 30_000 });
  const words = () =>
    page.evaluate(async () => ((await window.__nb.assistant('get_page_text', { page: 1 })) as { words: { text: string }[] }).words.map((w) => w.text).join(' '));
  await expect.poll(words).toContain('S-601');
  expect(await words()).not.toContain('SLAB');

  expect(errors, errors.join('\n')).toEqual([]);
  await context.close();
});

test('signing out asks whether to keep or discard an unissued draft', async ({ browser }, info) => {
  test.skip(!SERVER, 'E2E_SERVER_URL is not set');
  test.setTimeout(120_000);
  const errors: string[] = [];
  const { context, page, project, documents } = await projectWithDrawing(browser, errors);
  const derive = () => revisionAction(page, documents, '1', 'Edit as new revision…');
  const draft = page.getByRole('region', { name: 'Draft of a new revision' });
  const signOut = page.getByRole('button', { name: 'Sign out', exact: true });
  const question = page.getByRole('dialog').filter({ hasText: '1 draft of a new revision is on this device' });
  const signIn = async () => {
    await page.getByLabel('Email').fill(EMAIL);
    await page.getByLabel('Password').fill(PASSWORD);
    await page.getByRole('main').getByRole('button', { name: 'Sign in', exact: true }).click();
  };

  await derive();
  await expect(draft).toContainText('made from revision 1. Not issued yet.');
  await expect.poll(() => commandEnabled(page, 'document.rotatePages')).toBe(true);
  await addMarkup(page, { id: 'kept-note', type: 'rect', points: [[100, 100], [200, 160]] });

  await signOut.click();
  await question.getByRole('button', { name: 'Cancel' }).click();
  await expect(signOut).toBeVisible();

  await signOut.click();
  await page.screenshot({ path: info.outputPath('sign-out-drafts.png') });
  await question.getByRole('button', { name: 'Keep on this device' }).click();
  await expect(signOut).toHaveCount(0);
  await expect(draft).toContainText('Sign in as the person who made this draft to issue it.');

  await page.goto(`${SERVER}/`);
  await signIn();
  // Asking for a derived revision again carries on with the copy that was kept.
  await page.locator('.server-project-row', { hasText: project }).click();
  await derive();
  await expect(draft).toContainText('made from revision 1. Not issued yet.');
  await expect.poll(() => markupTypes(page)).toEqual(['rect']);
  await signOut.click();
  await question.getByRole('button', { name: 'Discard' }).click();
  await expect(draft).toHaveCount(0);
  await expect.poll(() => draftDatabases(page)).toBe(0);

  expect(errors, errors.join('\n')).toEqual([]);
  await context.close();
});

test('a draft changed while it is being issued is kept', async ({ browser }) => {
  test.skip(!SERVER, 'E2E_SERVER_URL is not set');
  test.setTimeout(120_000);
  const errors: string[] = [];
  const { context, page, projectId, documents } = await projectWithDrawing(browser, errors);
  const draft = page.getByRole('region', { name: 'Draft of a new revision' });
  await revisionAction(page, documents, '1', 'Edit as new revision…');
  await expect.poll(() => commandEnabled(page, 'document.rotatePages')).toBe(true);

  // The upload's last request waits, so that the draft can be changed while it is under way.
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let waiting = false;
  await page.route('**/api/projects/*/uploads/*/complete', async (route) => {
    waiting = true;
    await held;
    await route.continue();
  });
  await draft.getByRole('button', { name: 'Issue as a new revision…' }).click();
  await expect(draft.getByLabel('Revision label')).toHaveValue('2');
  await draft.getByRole('button', { name: 'Issue revision' }).click();
  await expect.poll(() => waiting, { timeout: 30_000 }).toBe(true);
  await addMarkup(page, { id: 'too-late', type: 'rect', points: [[100, 100], [200, 160]] });
  release();

  await expect(draft).toContainText('Your later changes are not part of it, so this copy was kept.', { timeout: 30_000 });
  expect(await markupTypes(page)).toEqual(['rect']);
  expect((await revisionsOf(page, projectId)).revisions).toHaveLength(2);
  page.once('dialog', (dialog) => void dialog.accept());
  await draft.getByRole('button', { name: 'Delete this copy' }).click();
  await expect(draft).toHaveCount(0);
  await expect.poll(() => draftDatabases(page)).toBe(0);

  expect(errors, errors.join('\n')).toEqual([]);
  await context.close();
});
