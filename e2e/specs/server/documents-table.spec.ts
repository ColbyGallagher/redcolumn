// A project's documents table against a real redcolumn server: adding several files by picker and by
// drop, ticking several and exporting or opening them. server-documents.spec.ts says how to run it.
import { createHash, randomUUID } from 'node:crypto';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { documentRows, moreActions, showEarlierRevisions } from '../../support/documents';

const SERVER = process.env.E2E_SERVER_URL?.replace(/\/$/, '');
const EMAIL = process.env.E2E_SERVER_EMAIL ?? '';
const PASSWORD = process.env.E2E_SERVER_PASSWORD ?? '';

async function pdf(title: string, pages = 1): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < pages; i++) doc.addPage([842, 595]).drawText(`${title} ${i + 1}`, { x: 60, y: 520, size: 18, font });
  return Buffer.from(await doc.save());
}

const file = async (name: string, pages = 1) => ({ name, mimeType: 'application/pdf', buffer: await pdf(name, pages) });

async function newProject(browser: Browser, errors: string[], beforeOpening?: (page: Page) => Promise<void>) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'en-US', acceptDownloads: true });
  await context.addInitScript(() => Reflect.deleteProperty(window, 'showOpenFilePicker'));
  const page = await context.newPage();
  page.on('pageerror', (err) => errors.push(err.message));
  await beforeOpening?.(page);
  await page.goto(`${SERVER}/`);
  await page.getByLabel('Email').fill(EMAIL);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  const name = `Ferry Depot ${randomUUID().slice(0, 6)}`;
  await page.getByRole('button', { name: 'New project' }).click();
  await page.getByLabel('Project name').fill(name);
  const created = page.waitForResponse((res) => res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/projects');
  await page.getByRole('button', { name: 'Create project' }).click();
  const projectId = ((await (await created).json()) as { project: { id: string } }).project.id;
  await page.locator('.server-project-row', { hasText: name }).click();
  const documents = page.getByRole('region', { name: `Documents in ${name}` });
  await expect(documents.getByText('No documents yet.')).toBeVisible();
  return { context, page, name, documents, projectId };
}

const rowNumbers = (page: Page) => page.locator('.documents-table .server-document-number').allTextContents();
const box = (page: Page, number: string) => page.getByRole('checkbox', { name: `Select ${number}`, exact: true });

/** Files held over, then let go on, an element: what a drag from the computer's file manager does. */
async function drop(page: Page, selector: ReturnType<Page['getByRole']>, files: { name: string; mimeType: string; buffer: Buffer }[]) {
  const dataTransfer = await page.evaluateHandle(
    (list) => {
      const transfer = new DataTransfer();
      for (const f of list) transfer.items.add(new File([Uint8Array.from(atob(f.data), (c) => c.charCodeAt(0))], f.name, { type: f.mimeType }));
      return transfer;
    },
    files.map((f) => ({ name: f.name, mimeType: f.mimeType, data: f.buffer.toString('base64') })),
  );
  await selector.dispatchEvent('dragenter', { dataTransfer });
  await selector.dispatchEvent('dragover', { dataTransfer });
  await expect(selector.getByText(/^Drop PDFs here to add them to /)).toBeVisible();
  await selector.dispatchEvent('drop', { dataTransfer });
}

test('several files are added from the picker and by drop, checked first, and one that fails is retried', async ({ browser }, info) => {
  test.skip(!SERVER, 'E2E_SERVER_URL is not set');
  test.setTimeout(180_000);
  const errors: string[] = [];
  const { context, page, documents } = await newProject(browser, errors);

  // The server refuses one of them, the first time.
  let refuse = true;
  await page.route('**/api/projects/*/uploads', async (route) => {
    const body = route.request().postDataJSON() as { filename?: string };
    if (refuse && body.filename === 'S-2.pdf') return route.fulfill({ status: 400, json: { error: 'invalid_total_bytes' } });
    return route.continue();
  });

  const chooser = page.waitForEvent('filechooser');
  await documents.getByRole('button', { name: 'Add PDFs…' }).click();
  await (await chooser).setFiles([
    await file('S-10.pdf', 3),
    await file('S-2.pdf', 2),
    await file('S-1.pdf'),
    { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('not a drawing') },
  ]);
  const dialog = page.getByRole('dialog', { name: 'Add PDFs' });
  await expect(dialog.getByText('notes.txt: not a PDF')).toBeVisible();
  const first = dialog.getByRole('listitem', { name: 'S-1.pdf' });
  await expect(first.getByLabel('Document number')).toHaveValue('S-1');
  await expect(first.getByLabel('Name')).toHaveValue('S-1.pdf');
  await expect(first.getByLabel('Revision label')).toHaveValue('1');
  await first.getByLabel('Name').fill('Footing plan');
  // A number used twice in the list stops the upload until it is put right.
  await first.getByLabel('Document number').fill('S-2');
  await expect(first.getByRole('alert')).toBeVisible();
  await expect(dialog.getByRole('button', { name: /^Upload 3 files$/ })).toBeDisabled();
  await first.getByLabel('Document number').fill('S-1');
  await page.screenshot({ path: info.outputPath('documents-add-list.png') });
  await dialog.getByRole('button', { name: 'Upload 3 files' }).click();

  const adding = documents.getByRole('region', { name: 'Files being added' });
  await expect(adding.getByRole('status')).toHaveText('2 of 3 added', { timeout: 60_000 });
  await expect(adding.getByRole('listitem').filter({ hasText: 'S-2.pdf' })).toContainText('Failed:');
  await page.screenshot({ path: info.outputPath('documents-add-failed.png') });
  refuse = false;
  await adding.getByRole('button', { name: 'Retry failed' }).click();
  await expect(adding.getByRole('status')).toHaveText('3 of 3 added', { timeout: 60_000 });
  await adding.getByRole('button', { name: 'Dismiss' }).click();
  await expect.poll(() => rowNumbers(page)).toEqual(['S-1 · Footing plan', 'S-2', 'S-10']);

  // Dropped on the documents: a list even for one file, a revision suggested, and nothing opened.
  await drop(page, documents, [await file('S-10 rev 2.pdf', 3)]);
  const revision = dialog.getByRole('listitem', { name: 'S-10 rev 2.pdf' });
  await expect(revision.getByText('Looks like a new revision of S-10.')).toBeVisible();
  await expect(revision.getByLabel('Revision label')).toHaveValue('2');
  // Add as looks like a drop-down (an arrow), and the buttons above the table are as big as its rows', the size shared with the other side areas.
  await expect(revision.getByLabel('Add as')).toHaveCSS('background-image', /url\(/);
  for (const name of ['Add PDFs…', 'Import PDF with markups…']) await expect(documents.getByRole('button', { name, includeHidden: true })).toHaveCSS('height', '32px');
  await dialog.getByRole('button', { name: 'Upload 1 file' }).click();
  const row = documentRows(documents, 'S-10');
  await expect(row.getByRole('button', { name: /^Confirm sheets \(S-10, revision 2\)$/ })).toBeVisible({ timeout: 60_000 });
  await showEarlierRevisions(documents);
  await expect(row.getByRole('button', { name: 'Open', exact: true })).toHaveCount(2);
  await expect(row.getByRole('button', { name: /^Export PDF \(S-10, revision 1\)$/ })).toBeVisible();
  await expect(page.locator('.sync-status')).toHaveCount(0);

  // Choosing an entry leaves the menu ready to be opened again at once.
  await moreActions(row, '2').click();
  await page.getByRole('menuitem', { name: 'Export PDF', exact: true }).click();
  await moreActions(row, '2').click();
  await expect(page.getByRole('menu')).toBeVisible();
  // The export may still be running, its entry unavailable, and the keyboard would then start at the next one.
  await expect(page.getByRole('menuitem', { name: 'Export PDF', exact: true })).toBeEnabled({ timeout: 60_000 });
  await page.keyboard.press('Escape');
  // Focus comes back to the button a frame later: opening again before then would lose it to that.
  await expect(moreActions(row, '2')).toBeFocused();

  // The row's further actions work from the keyboard.
  await moreActions(row, '2').press('Enter');
  await expect(page.getByRole('menuitem', { name: 'Export PDF', exact: true })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('menuitem', { name: 'Add revision…' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
  await expect(moreActions(row, '2')).toBeFocused();

  // A long file name wraps: the table never grows wider than its place, which would hide the actions.
  await page.getByTestId('add-pdf-input').setInputFiles([await file('S-90 sections and connection details for the eastern wing of the depot, issued for review.pdf')]);
  await expect(documentRows(documents, 'S-90').getByRole('button', { name: 'Open', exact: true })).toBeVisible({ timeout: 60_000 });
  await expect.poll(() => documents.locator('.documents-scroll').evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);

  expect(errors, errors.join('\n')).toEqual([]);
  await context.close();
});

test('documents are sorted, ticked, exported and opened together', async ({ browser }, info) => {
  test.skip(!SERVER, 'E2E_SERVER_URL is not set');
  test.setTimeout(240_000);
  const errors: string[] = [];
  const { context, page, documents } = await newProject(browser, errors);
  // The id of A-2, from what the page itself is told.
  let second = '';
  page.on('response', async (response) => {
    if (!/\/api\/projects\/[^/]+\/documents$/.test(response.url())) return;
    const list = (await response.json().catch(() => null)) as { documents?: { id: string; number: string }[] } | null;
    second = list?.documents?.find((d) => d.number === 'A-2')?.id ?? second;
  });

  const files = [];
  for (let n = 1; n <= 11; n++) files.push(await file(`A-${n}.pdf`, n === 2 ? 4 : 1));
  await page.getByTestId('add-pdf-input').setInputFiles(files);
  await page.getByRole('dialog', { name: 'Add PDFs' }).getByRole('button', { name: 'Upload 11 files' }).click();
  const adding = documents.getByRole('region', { name: 'Files being added' });
  await expect(adding.getByRole('status')).toHaveText('11 of 11 added', { timeout: 120_000 });
  await adding.getByRole('button', { name: 'Dismiss' }).click();
  await expect(documents.getByRole('button', { name: 'Open', exact: true })).toHaveCount(11, { timeout: 60_000 });

  const ascending = Array.from({ length: 11 }, (_, i) => `A-${i + 1}`);
  await expect.poll(() => rowNumbers(page)).toEqual(ascending);
  await documents.getByRole('button', { name: 'Pages' }).click();
  await documents.getByRole('button', { name: 'Pages' }).click();
  await expect(documents.getByRole('columnheader', { name: 'Pages' })).toHaveAttribute('aria-sort', 'descending');
  // Four pages first, then the one-page ones by number.
  await expect.poll(() => rowNumbers(page)).toEqual(['A-2', ...ascending.filter((n) => n !== 'A-2')]);
  await documents.getByRole('button', { name: 'File' }).click();

  // A range with Shift, then all, then none.
  await box(page, 'A-2').click();
  await box(page, 'A-4').click({ modifiers: ['Shift'] });
  const bar = documents.getByRole('group', { name: 'Selected documents' });
  await expect(bar.getByRole('status')).toHaveText('3 documents selected');
  const all = documents.getByRole('checkbox', { name: 'Select all documents' });
  await all.click();
  await expect(bar.getByRole('status')).toHaveText('11 documents selected');
  await bar.getByRole('button', { name: 'Open selected' }).click();
  const question = page.getByRole('dialog', { name: 'Open documents' });
  await expect(question).toContainText('Open 11 documents, each in its own tab?');
  await question.getByRole('button', { name: 'Cancel' }).click();
  await bar.getByRole('button', { name: 'Clear selection' }).click();
  await expect(bar).toHaveCount(0);

  // Exported into a folder: one the server cannot give is said, and the others are saved. The folder
  // is one of the browser's own, as its picker cannot be answered by a test.
  await page.evaluate(() => {
    (window as unknown as { showDirectoryPicker: () => Promise<FileSystemDirectoryHandle> }).showDirectoryPicker = () =>
      navigator.storage.getDirectory();
  });
  for (const n of ['A-1', 'A-2', 'A-3']) await box(page, n).click();
  await page.route(`**/documents/${second}/revisions/*/file`, (route) => route.fulfill({ status: 500, json: { error: 'internal' } }));
  await page.screenshot({ path: info.outputPath('documents-selection.png') });
  await bar.getByRole('button', { name: 'Export PDFs' }).click();
  const exported = documents.getByRole('region', { name: 'Export of PDFs' });
  await expect(exported.getByRole('status')).toHaveText('2 of 3 exported', { timeout: 60_000 });
  await expect(exported.getByRole('listitem').filter({ hasText: 'A-2' })).toContainText('Failed:');
  const saved = () =>
    page.evaluate(async () => {
      const names: string[] = [];
      for await (const name of (await navigator.storage.getDirectory() as unknown as { keys(): AsyncIterable<string> }).keys()) names.push(name);
      return names.sort();
    });
  expect(await saved()).toHaveLength(2);
  await page.screenshot({ path: info.outputPath('documents-export.png') });
  // Again: nothing in the folder is written over.
  await exported.getByRole('button', { name: 'Dismiss' }).click();
  await bar.getByRole('button', { name: 'Export PDFs' }).click();
  await expect(exported.getByRole('status')).toHaveText('2 of 3 exported', { timeout: 60_000 });
  expect(await saved()).toHaveLength(4);
  await page.unroute(`**/documents/${second}/revisions/*/file`);

  // A picker that fails is said, and nothing is downloaded in its place.
  const downloads: string[] = [];
  page.on('download', (d) => downloads.push(d.suggestedFilename()));
  await exported.getByRole('button', { name: 'Dismiss' }).click();
  await page.evaluate(() => Reflect.set(window, 'showDirectoryPicker', () => Promise.reject(new DOMException('no', 'SecurityError'))));
  await bar.getByRole('button', { name: 'Export PDFs' }).click();
  await expect(documents.getByRole('alert')).toContainText('That folder could not be used, so nothing was exported.');
  await expect(exported).toHaveCount(0);

  // One that has not answered yet: that is said, and pressing again asks for no second one and saves
  // nothing. Closed or refused (AbortError), as after Cancel on a protected folder, nothing is said.
  await page.evaluate(() => {
    const asked: ((err: Error) => void)[] = [];
    Reflect.set(window, '__asked', asked);
    Reflect.set(window, 'showDirectoryPicker', () => new Promise((_, reject) => asked.push(reject)));
  });
  const waiting = documents.getByText('Waiting for you to choose a folder.', { exact: false });
  for (let press = 0; press < 2; press++) {
    await bar.getByRole('button', { name: 'Export PDFs' }).click();
    await expect(waiting).toBeVisible();
  }
  expect(await page.evaluate(() => (Reflect.get(window, '__asked') as unknown[]).length)).toBe(1);
  await expect(exported).toHaveCount(0);
  await expect(documents.getByRole('alert')).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('documents-export-waiting.png') });
  await page.evaluate(() => (Reflect.get(window, '__asked') as ((err: Error) => void)[])[0]!(new DOMException('closed', 'AbortError')));
  await expect(waiting).toHaveCount(0);
  expect(downloads).toEqual([]);

  // A browser with no folder picker downloads them.
  await page.evaluate(() => Reflect.set(window, 'showDirectoryPicker', undefined));
  await bar.getByRole('button', { name: 'Export PDFs' }).click();
  await expect(exported.getByRole('status')).toHaveText('3 of 3 sent to your downloads', { timeout: 60_000 });
  await expect(exported.getByRole('listitem').filter({ hasText: 'Sent to your downloads' })).toHaveCount(3);
  await expect.poll(() => downloads.length).toBe(3);

  // Opened together, each in its own tab, and the ticks are not needed for what opens.
  await bar.getByRole('button', { name: 'Clear selection' }).click();
  await box(page, 'A-1').click();
  await box(page, 'A-3').click();
  await bar.getByRole('button', { name: 'Open selected' }).click();
  await expect(page.getByRole('tab', { name: /A-1\b/ })).toBeVisible({ timeout: 60_000 });
  await expect(page.getByRole('tab', { name: /A-3\b/ })).toBeVisible({ timeout: 60_000 });

  expect(errors, errors.join('\n')).toEqual([]);
  await context.close();
});

test('ticked documents start a review session, named as the table names them', async ({ browser }, info) => {
  test.skip(!SERVER, 'E2E_SERVER_URL is not set');
  test.setTimeout(240_000);
  const errors: string[] = [];
  const { context, page, name, documents } = await newProject(browser, errors);
  await page.getByTestId('add-pdf-input').setInputFiles([await file('A-1.pdf'), await file('A-2.pdf'), await file('A-3.pdf')]);
  await page.getByRole('dialog', { name: 'Add PDFs' }).getByRole('button', { name: 'Upload 3 files' }).click();
  await expect(documents.getByRole('button', { name: 'Open', exact: true })).toHaveCount(3, { timeout: 120_000 });
  // A-1 has a second revision, which a new session is to name.
  await drop(page, documents, [await file('A-1 rev 2.pdf', 2)]);
  await page.getByRole('dialog', { name: 'Add PDFs' }).getByRole('button', { name: 'Upload 1 file' }).click();
  await expect(documents.getByRole('button', { name: /^Confirm sheets \(A-1, revision 2\)$/ })).toBeVisible({ timeout: 60_000 });

  await box(page, 'A-1').click();
  await box(page, 'A-2').click();
  const bar = documents.getByRole('group', { name: 'Selected documents' });
  const start = bar.getByRole('button', { name: 'Create review session…' });
  const dialog = page.getByRole('dialog', { name: 'Create review session' });
  const offered = dialog.getByRole('list', { name: 'Documents' });
  await start.click();
  await expect(offered.getByRole('checkbox', { name: /^A-1 rev 2\.pdf A-1/ })).toBeChecked();
  await expect(offered.getByRole('checkbox', { name: /^A-2\.pdf A-2/ })).toBeChecked();
  await expect(offered.getByRole('checkbox', { name: /^A-3\.pdf A-3/ })).not.toBeChecked();
  await page.screenshot({ path: info.outputPath('session-from-selection-dialog.png') });
  // Closing it makes nothing: the ticks stay, and focus goes back where it was.
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(bar.getByRole('status')).toHaveText('2 documents selected');
  await expect(start).toBeFocused();
  await page.screenshot({ path: info.outputPath('selection-bar-with-session.png') });

  await start.click();
  await dialog.getByLabel('Session name').fill('Ground floor check');
  await dialog.getByRole('list', { name: 'Reviewers' }).getByRole('checkbox', { name: /Admin/ }).check();
  await dialog.getByRole('button', { name: 'Create review session' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(bar).toHaveCount(0);
  const section = page.getByRole('region', { name: 'Review sessions', exact: true });
  await expect(section.getByRole('status').filter({ hasText: 'created' })).toHaveText('Review session "Ground floor check" created.');
  const card = section.getByRole('list', { name: `Review sessions in ${name}` }).getByRole('listitem').filter({ has: page.getByRole('heading', { name: 'Ground floor check' }) });
  await expect(card).toBeFocused();
  await expect(card.getByRole('button', { name: 'Open A-1 rev 2.pdf, A-1, A-1.pdf (Rev 2)', exact: true })).toBeVisible();
  await expect(card.getByRole('button', { name: 'Open A-2.pdf, A-2 (Rev 1)', exact: true })).toBeVisible();

  // A file arriving reads the sessions again, and Edit offers the newer revision.
  const read = page.waitForResponse((r) => r.request().method() === 'GET' && r.url().endsWith('/review-sessions'));
  await drop(page, documents, [await file('A-2 rev 2.pdf')]);
  await page.getByRole('dialog', { name: 'Add PDFs' }).getByRole('button', { name: 'Upload 1 file' }).click();
  await read;
  await expect(documents.getByRole('button', { name: /^Confirm sheets \(A-2, revision 2\)$/ })).toBeVisible({ timeout: 60_000 });
  await card.getByRole('button', { name: 'Edit Ground floor check' }).click();
  const edit = page.getByRole('dialog', { name: 'Edit review session' });
  await expect(edit.getByRole('listitem').filter({ hasText: 'A-2' }).getByText('Newer revision available')).toBeVisible();
  await edit.getByRole('button', { name: 'Cancel' }).click();

  // A server without review sessions: the action says why it cannot be used.
  await page.route('**/review-sessions', (route) => route.fulfill({ status: 404, json: {} }));
  await page.getByText('Refresh', { exact: true }).click();
  await box(page, 'A-3').click();
  await expect(start).toBeDisabled();
  await expect(bar.getByText('This server needs updating before it can manage review sessions.')).toBeVisible();

  expect(errors, errors.join('\n')).toEqual([]);
  await context.close();
});

test('Refresh says it worked only when documents and sessions came, and each list can try again', async ({ browser }) => {
  test.skip(!SERVER, 'E2E_SERVER_URL is not set');
  test.setTimeout(180_000);
  const errors: string[] = [];
  const { context, page, documents } = await newProject(browser, errors);
  const chooser = page.waitForEvent('filechooser');
  await documents.getByRole('button', { name: 'Add PDFs…' }).click();
  await (await chooser).setFiles([await file('K-1.pdf'), await file('K-2.pdf')]);
  const add = page.getByRole('dialog', { name: 'Add PDFs' });
  // The shared fields and buttons: 40px boxes, a drop-down that still has its arrow, white on the main button.
  for (const field of ['Add as', 'Document number', 'Name', 'Revision label']) {
    expect((await add.getByRole('listitem').first().getByLabel(field).boundingBox())!.height, field).toBeGreaterThanOrEqual(40);
  }
  await expect(add.getByLabel('Add as').first()).toHaveCSS('background-image', /svg/);
  await expect(add.getByRole('button', { name: 'Upload 2 files' })).toHaveCSS('color', 'rgb(255, 255, 255)');
  await add.getByRole('button', { name: 'Upload 2 files' }).click();
  await expect(box(page, 'K-1')).toBeVisible();

  const sessions = page.getByRole('region', { name: 'Review sessions' });
  await expect(sessions.getByText('No review sessions yet.')).toBeVisible();
  const create = sessions.getByRole('button', { name: 'Create review session…' });
  for (const main of [documents.getByRole('button', { name: 'Add PDFs…' }), create]) {
    await expect(main).toHaveCSS('color', 'rgb(255, 255, 255)');
  }
  await create.click();
  const dialog = page.getByRole('dialog', { name: 'Create review session' });
  expect((await dialog.getByLabel('Session name').boundingBox())!.height).toBeGreaterThanOrEqual(40);
  await dialog.getByRole('button', { name: 'Cancel' }).click();

  const refresh = page.locator('.server-view-actions').getByRole('button', { name: /Refresh/ });
  const headerFailed = page.locator('.server-view-actions .retry-failed');
  const said = page.getByTestId('said');
  for (const [pattern, list] of [
    ['**/api/projects/*/documents', documents],
    ['**/api/projects/*/review-sessions', sessions],
  ] as const) {
    const broken = (route: import('@playwright/test').Route) =>
      route.request().method() === 'GET' ? route.fulfill({ status: 500, json: { error: 'internal' } }) : route.continue();
    await page.route(pattern, broken);
    await refresh.click();
    // The server answered, with an error: nothing says it cannot be reached.
    await expect(headerFailed).toContainText('answered, but with an error');
    await expect(said).not.toHaveText(/^Refreshed from/);
    const again = list.getByRole('button', { name: /Try again|Connecting/ });
    await again.click();
    await expect(list.locator('.retry-failed')).toContainText('answered, but with an error');
    await expect(page.getByText(/can’t connect|cannot be reached/i)).toHaveCount(0);
    await page.unroute(pattern, broken);
    await again.click();
    await expect(list.getByRole('alert')).toHaveCount(0);
    await expect(again).toHaveCount(0);
    // Both lists are there, so Refresh no longer says it failed.
    await expect(headerFailed).toHaveCount(0);
    await refresh.click();
    await expect(said).toHaveText(/^Refreshed from/);
    await expect(headerFailed).toHaveCount(0);
  }

  // Back from offline, the first Refresh reads everything and says so.
  const unplugged = (route: import('@playwright/test').Route) => route.abort('internetdisconnected');
  await page.route(/\/(api|auth)\//, unplugged);
  await refresh.click();
  await expect(page.getByTestId('offline-notice')).toBeVisible();
  await expect(headerFailed).toContainText('Still can’t connect to');
  await page.unroute(/\/(api|auth)\//, unplugged);
  await refresh.click();
  await expect(said).toHaveText(/^Refreshed from/);
  await expect(headerFailed).toHaveCount(0);
  expect(errors).toEqual([]);
  await context.close();
});

test('signing out with files still waiting to be added asks first, and stops them', async ({ browser }) => {
  test.skip(!SERVER, 'E2E_SERVER_URL is not set');
  test.setTimeout(180_000);
  const errors: string[] = [];
  const { context, page, documents } = await newProject(browser, errors);
  // No upload is ever answered: two are on their way and the third waits for its turn.
  const held: import('@playwright/test').Route[] = [];
  await page.route('**/api/projects/*/uploads', (route) => void held.push(route));
  await page.getByTestId('add-pdf-input').setInputFiles([await file('Q-1.pdf'), await file('Q-2.pdf'), await file('Q-3.pdf')]);
  await page.getByRole('dialog', { name: 'Add PDFs' }).getByRole('button', { name: 'Upload 3 files' }).click();
  await expect.poll(() => held.length).toBe(2);
  // Leaving the page now would lose them, so the browser is told to ask.
  const asksToStay = () => page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
  expect(await asksToStay()).toBe(true);

  const asked: string[] = [];
  let stay = true;
  page.on('dialog', (dialog) => {
    asked.push(dialog.message());
    void (stay ? dialog.dismiss() : dialog.accept());
  });
  const signOut = page.getByRole('button', { name: 'Sign out', exact: true });
  await signOut.click();
  await expect.poll(() => asked).toEqual(['Files are still being added or exported, and signing out stops that. Sign out anyway?']);
  await expect(documents).toBeVisible();

  stay = false;
  await signOut.click();
  await expect(page.getByLabel('Password')).toBeVisible();
  expect(asked).toHaveLength(2);
  // The waiting one is never sent.
  for (const route of held) await route.abort().catch(() => {});
  // With the two that were on their way over, there is nothing left to ask about.
  await expect.poll(asksToStay, { timeout: 30_000 }).toBe(false);
  await expect.poll(() => held.length, { timeout: 3000 }).toBe(2);
  expect(errors).toEqual([]);
  await context.close();
});

test('a document’s name opens it, by pointer and by keyboard, and ticks nothing', async ({ browser }, info) => {
  test.skip(!SERVER, 'E2E_SERVER_URL is not set');
  test.setTimeout(180_000);
  const errors: string[] = [];
  const { context, page, documents } = await newProject(browser, errors);
  await page.getByTestId('add-pdf-input').setInputFiles([await file('A-1.pdf'), await file('A-2.pdf')]);
  await page.getByRole('dialog', { name: 'Add PDFs' }).getByRole('button', { name: 'Upload 2 files' }).click();
  await expect(documents.getByRole('button', { name: 'Open', exact: true })).toHaveCount(2, { timeout: 120_000 });

  const name = documents.getByRole('button', { name: 'A-1.pdf', exact: true });
  await name.hover();
  await expect(name).toHaveCSS('text-decoration-line', 'underline');
  await page.screenshot({ path: info.outputPath('name-hover.png') });
  await name.click();
  await expect(page.locator('.doc-tab.active:not(.view-tab)', { hasText: 'A-1' })).toBeVisible({ timeout: 60_000 });

  // The project's tab has an icon and a box of its own, which a drawing's has not, in front or behind.
  const projectTab = page.locator('.doc-tab.view-tab', { hasText: 'Ferry Depot' });
  const drawingTab = page.locator('.doc-tab:not(.view-tab)', { hasText: 'A-1' });
  for (const front of [false, true]) {
    if (front) await projectTab.click();
    await expect(projectTab.locator('svg')).toBeVisible();
    await expect(projectTab).toHaveCSS('border-left-width', '1px');
    await expect(projectTab).toHaveCSS('border-top-width', front ? '4px' : '2px');
    await expect(projectTab).toHaveCSS('font-weight', '600');
    for (const theme of ['light', 'navy']) {
      await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
      await page.screenshot({ path: info.outputPath(`tabs-${front ? 'front' : 'behind'}-${theme}.png`), clip: { x: 0, y: 0, width: 1440, height: 320 } });
    }
    await page.emulateMedia({ forcedColors: 'active' });
    await page.screenshot({ path: info.outputPath(`tabs-${front ? 'front' : 'behind'}-forced.png`), clip: { x: 0, y: 0, width: 1440, height: 320 } });
    await page.emulateMedia({ forcedColors: 'none' });
  }
  await expect(drawingTab).not.toHaveCSS('font-weight', '600');
  await expect(box(page, 'A-1')).not.toBeChecked();
  const other = documents.getByRole('button', { name: 'A-2.pdf', exact: true });
  await box(page, 'A-2').focus();
  await page.keyboard.press('Tab');
  await expect(other).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('.doc-tab.active:not(.view-tab)', { hasText: 'A-2' })).toBeVisible({ timeout: 60_000 });
  await page.locator('.doc-tab.view-tab', { hasText: 'Ferry Depot' }).click();
  await expect(box(page, 'A-2')).not.toBeChecked();

  // The documents have the register's width, and at a narrow window nothing is out of reach.
  await page.setViewportSize({ width: 1920, height: 900 });
  const widthOf = async () => (await page.locator('.server-view-body').boundingBox())!.width;
  const tabs = page.getByRole('tablist', { name: 'Project sections' });
  const wide = await widthOf();
  await tabs.getByRole('tab', { name: 'Register' }).click();
  await expect(page.locator('.server-register')).toBeVisible();
  expect(wide).toBe(await widthOf());
  expect(wide).toBeGreaterThan(960);
  await tabs.getByRole('tab', { name: 'Documents' }).click();
  for (const theme of ['light', 'navy']) {
    await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
    await page.screenshot({ path: info.outputPath(`documents-wide-${theme}.png`) });
  }
  await page.setViewportSize({ width: 800, height: 700 });
  // At this width the Collaborate panel lies over the view until it is put away.
  await page.locator('nav button[data-panel="projects"]').click();
  await documents.getByRole('button', { name: 'Open', exact: true }).first().scrollIntoViewIfNeeded();
  await expect(documents.getByRole('button', { name: 'Open', exact: true }).first()).toBeInViewport({ ratio: 1 });
  expect(await page.locator('.server-view').evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
  await page.screenshot({ path: info.outputPath('documents-narrow.png') });
  expect(errors).toEqual([]);
  await context.close();
});

test('a project comes back to the section left, also after a reload, with the register’s filter and place', async ({ browser }) => {
  test.skip(!SERVER, 'E2E_SERVER_URL is not set');
  test.setTimeout(180_000);
  const errors: string[] = [];
  const { context, page, name, documents } = await newProject(browser, errors);
  await page.getByTestId('add-pdf-input').setInputFiles([await file('A-1.pdf')]);
  await expect(documents.getByRole('button', { name: 'Open', exact: true })).toHaveCount(1, { timeout: 120_000 });
  const tabs = page.getByRole('tablist', { name: 'Project sections' });
  const chosen = (section: string) => expect(tabs.getByRole('tab', { name: section })).toHaveAttribute('aria-selected', 'true');
  const projectTab = page.locator('.doc-tab.view-tab', { hasText: name });
  const view = page.locator('.server-view');

  await tabs.getByRole('tab', { name: 'Register' }).click();
  const search = page.getByLabel('Search register');
  await search.fill('slab');
  // A window so short that the view scrolls.
  await page.setViewportSize({ width: 900, height: 320 });
  await view.evaluate((el) => (el.scrollTop = 90));
  await expect.poll(() => view.evaluate((el) => el.scrollTop)).toBe(90);

  // Away to the overview, and back.
  await page.getByRole('button', { name: 'All projects' }).first().click();
  await expect(tabs).toHaveCount(0);
  await projectTab.click();
  await chosen('Register');
  await expect(search).toHaveValue('slab');
  await expect.poll(() => view.evaluate((el) => el.scrollTop)).toBe(90);

  await page.setViewportSize({ width: 1440, height: 900 });
  await tabs.getByRole('tab', { name: 'Process' }).click();
  await page.reload();
  await expect(projectTab).toBeVisible();
  await chosen('Process');

  // With its tab closed and the page loaded again, it starts at Documents.
  await page.getByRole('button', { name: `Close ${name}` }).click();
  await page.reload();
  await page.locator('.project-card-open', { hasText: name }).click();
  await chosen('Documents');
  expect(errors).toEqual([]);
  await context.close();
});

test('two ticked documents open side by side, whatever is open already', async ({ browser }, info) => {
  test.skip(!SERVER, 'E2E_SERVER_URL is not set');
  test.setTimeout(240_000);
  const errors: string[] = [];
  const { context, page, name, documents } = await newProject(browser, errors);
  await page.getByTestId('add-pdf-input').setInputFiles([await file('A-1.pdf'), await file('A-2.pdf'), await file('A-3.pdf')]);
  await page.getByRole('dialog', { name: 'Add PDFs' }).getByRole('button', { name: 'Upload 3 files' }).click();
  await expect(documents.getByRole('button', { name: 'Open', exact: true })).toHaveCount(3, { timeout: 120_000 });
  const bar = documents.getByRole('group', { name: 'Selected documents' });
  const both = bar.getByRole('button', { name: 'Open side by side' });
  const projectTab = page.locator('.doc-tab.view-tab', { hasText: name });
  const tabsOf = (number: string) => page.locator('.doc-tab:not(.view-tab)', { hasText: number });
  const panes = page.locator('.panes > .pane');
  const front = (pane: number) => panes.nth(pane).locator('.doc-tab.active:not(.view-tab)');
  const beside = async (left: string, right: string) => {
    await expect(panes).toHaveCount(2);
    await expect(front(0)).toContainText(left, { timeout: 60_000 });
    await expect(front(1)).toContainText(right);
    for (const number of [left, right]) await expect(tabsOf(number)).toHaveCount(1);
  };

  await box(page, 'A-1').click();
  await expect(both).toHaveCount(0);
  await box(page, 'A-2').click();
  await both.click();
  await beside('A-1', 'A-2');
  await page.screenshot({ path: info.outputPath('side-by-side.png') });

  // Both open and the view split already, in the other order: they change sides, one tab each.
  await projectTab.click();
  await documents.getByRole('button', { name: 'File' }).click();
  await box(page, 'A-1').click();
  await box(page, 'A-2').click();
  await both.click();
  await beside('A-2', 'A-1');

  // One that the server cannot give is said, and the other still opens.
  await projectTab.click();
  await page.route('**/revisions/*/file', (route) => route.fulfill({ status: 500, json: { error: 'internal' } }));
  await box(page, 'A-1').click();
  await box(page, 'A-3').click();
  await both.click();
  await expect(page.getByText(/A-3 was not opened:/)).toBeVisible({ timeout: 60_000 });
  await expect(tabsOf('A-1')).toHaveCount(1);
  await expect(tabsOf('A-3')).toHaveCount(0);
  await page.unroute('**/revisions/*/file');

  // One with nothing read yet: said why, and not to be pressed.
  await page.route('**/api/projects/*/documents', async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { documents: { number: string; revisions: { processingStatus: string }[] }[] };
    for (const r of body.documents.find((d) => d.number === 'A-3')?.revisions ?? []) r.processingStatus = 'failed';
    await route.fulfill({ response, json: body });
  });
  await projectTab.click();
  await page.locator('.server-view-actions').getByRole('button', { name: /Refresh/ }).click();
  await expect(documents.getByRole('button', { name: 'A-3.pdf', exact: true })).toHaveCount(0);
  if (!(await box(page, 'A-1').isChecked())) await box(page, 'A-1').click();
  if (!(await box(page, 'A-3').isChecked())) await box(page, 'A-3').click();
  await expect(both).toBeDisabled();
  await expect(bar.getByText('Side by side needs a revision the server has read, for both documents.')).toBeVisible();
  expect(errors, errors.join('\n')).toEqual([]);
  await context.close();
});

test('a document another person adds appears in the open list, with what was ticked and the scroll left alone', async ({ browser }) => {
  test.skip(!SERVER, 'E2E_SERVER_URL is not set');
  test.setTimeout(180_000);
  const errors: string[] = [];
  // The page's timers are moved on by hand.
  const { context, page, documents, projectId } = await newProject(browser, errors, (opening) => opening.clock.install());
  const chooser = page.waitForEvent('filechooser');
  await documents.getByRole('button', { name: 'Add PDFs…' }).click();
  await (await chooser).setFiles([await file('S-1.pdf')]);
  await expect.poll(() => rowNumbers(page)).toEqual(['S-1']);
  // Read by the server first: the list reads itself again for as long as a file is being read.
  await expect(async () => {
    await page.clock.runFor(2_000);
    await expect(documentRows(documents, 'S-1').getByRole('button', { name: 'Open', exact: true })).toBeVisible({ timeout: 1_000 });
    await expect(documentRows(documents, 'S-1')).not.toContainText(/Reading|Processing|Waiting/, { timeout: 1_000 });
  }).toPass({ timeout: 60_000 });

  const email = `lee.${randomUUID().slice(0, 6)}@ferry.example`;
  const password = 'fictional-second-pass-24680';
  const invite = await context.request.post(`${SERVER}/api/projects/${projectId}/invites`, { data: { email, name: 'Lee Second', role: 'project_admin' } });
  expect(invite.ok()).toBe(true);
  const other = await browser.newContext();
  const accepted = await other.request.post(`${SERVER}/api/invites/${encodeURIComponent(((await invite.json()) as { token: string }).token)}/accept`, {
    data: { email, name: 'Lee Second', password },
  });
  expect(accepted.ok()).toBe(true);

  // A short window, scrolled, with a document ticked and its box still focused.
  await page.setViewportSize({ width: 1440, height: 420 });
  await box(page, 'S-1').check();
  await box(page, 'S-1').scrollIntoViewIfNeeded();
  await expect(box(page, 'S-1')).toBeFocused();
  // Where the ticked box is on screen says whether the list was moved under the reader.
  const place = async () => Math.round((await box(page, 'S-1').boundingBox())!.y);
  const before = await place();

  const bytes = await pdf('S-2');
  const created = await other.request.post(`${SERVER}/api/projects/${projectId}/uploads`, {
    data: { filename: 'S-2.pdf', totalBytes: bytes.length, expectedSha256: createHash('sha256').update(bytes).digest('hex'), documentNumber: 'S-2', documentTitle: 'S-2', revisionLabel: '1' },
  });
  expect(created.ok()).toBe(true);
  const { uploadId } = (await created.json()) as { uploadId: string };
  const chunk = await other.request.put(`${SERVER}/api/projects/${projectId}/uploads/${uploadId}/chunks`, {
    headers: { 'content-type': 'application/octet-stream', 'x-upload-offset': '0' },
    data: bytes,
  });
  expect(chunk.ok()).toBe(true);
  expect((await other.request.post(`${SERVER}/api/projects/${projectId}/uploads/${uploadId}/complete`)).ok()).toBe(true);

  // What has happened is asked for every half minute. Nothing else is done with the window.
  await expect(async () => {
    await page.clock.runFor(31_000);
    expect(await rowNumbers(page)).toEqual(['S-1', 'S-2']);
  }).toPass({ timeout: 30_000 });
  await expect(box(page, 'S-1')).toBeChecked();
  await expect(box(page, 'S-1')).toBeFocused();
  await expect(box(page, 'S-2')).not.toBeChecked();
  expect(await place()).toBe(before);
  expect(errors).toEqual([]);
  await other.close();
  await context.close();
});
