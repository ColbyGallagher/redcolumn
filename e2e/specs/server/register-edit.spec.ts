// Inline editing in the project comment register against a real redcolumn server with two accounts:
// live close-out visible in an open document, editing comment/subject/replies, conflict handling,
// refused edits, bulk status change, refresh while typing, and light/dark screenshots.
// Skipped unless E2E_SERVER_URL names a server; see server-documents.spec.ts for how to run it.
import { randomUUID } from 'node:crypto';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { PDFDocument, StandardFonts } from 'pdf-lib';

const SERVER = process.env.E2E_SERVER_URL?.replace(/\/$/, '');
const EMAIL = process.env.E2E_SERVER_EMAIL ?? '';
const PASSWORD = process.env.E2E_SERVER_PASSWORD ?? '';

interface MarkupSnap {
  id: string;
  status: string;
  checked?: boolean;
  subject?: string;
  comment?: string;
  replies?: { id: string; author: string; text: string }[];
}

async function drawingPdf(): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const page = pdf.addPage([842, 595]);
  page.drawText('BRIDGE ABUTMENT  S-301', { x: 60, y: 520, size: 18, font });
  return Buffer.from(await pdf.save());
}

async function newPerson(browser: Browser, errors: string[], who: string): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 1600, height: 900 }, locale: 'en-US' });
  await context.addInitScript(() => Reflect.deleteProperty(window, 'showOpenFilePicker'));
  const page = await context.newPage();
  page.on('pageerror', (err) => errors.push(`${who}: ${err.message}`));
  page.on('console', (message) => {
    if (message.type() === 'error' && !message.text().includes('status of 401') && !message.text().includes('status of 409')) {
      errors.push(`${who}: ${message.text()}`);
    }
  });
  return page;
}

const markups = (page: Page): Promise<MarkupSnap[]> =>
  page.evaluate(() => JSON.parse(JSON.stringify(window.__nb.tools.store.all())) as MarkupSnap[]);

const documentsList = (page: Page) => page.getByRole('region', { name: /^Documents in / });

async function openProjectRegister(page: Page, project: string) {
  await page.locator('.server-project-row', { hasText: project }).click();
  const view = page.locator('.server-view');
  await view.getByRole('tab', { name: 'Register' }).click();
  await expect(view.getByRole('table')).toBeVisible({ timeout: 30_000 });
  return view;
}

test('two accounts edit the register live: close-out, comment edit, conflict, refused edit, bulk status, refresh while typing', async ({ browser }, info) => {
  test.skip(!SERVER, 'E2E_SERVER_URL is not set');
  test.setTimeout(180_000);
  const errors: string[] = [];
  const project = `Canal Lock ${randomUUID().slice(0, 6)}`;
  const reviewerEmail = `ben.${randomUUID().slice(0, 8)}@example.test`;

  // 1. Admin signs in, creates project, invites reviewer Ben, uploads drawing, and draws two markups.
  const ada = await newPerson(browser, errors, 'admin');
  await ada.goto(`${SERVER}/`);
  await ada.getByLabel('Email').fill(EMAIL);
  await ada.getByLabel('Password').fill(PASSWORD);
  await ada.getByRole('button', { name: 'Sign in', exact: true }).click();
  await ada.getByRole('button', { name: 'New project' }).click();
  await ada.getByLabel('Project name').fill(project);
  await ada.getByRole('button', { name: 'Create project' }).click();
  await expect(documentsList(ada)).toBeVisible();

  await ada.getByRole('button', { name: 'Members', exact: true }).click();
  await ada.locator('.review-invite-form').getByRole('button', { name: /invite/i }).click();
  const link = ada.locator('.review-invite-link-field input');
  await expect(link).toHaveValue(/\/invite\//);
  const inviteUrl = await link.inputValue();
  await ada.getByRole('dialog', { name: 'Members' }).getByRole('button', { name: 'Close' }).click();

  await ada.getByTestId('add-pdf-input').setInputFiles({
    name: 'S-301 abutment.pdf',
    mimeType: 'application/pdf',
    buffer: await drawingPdf(),
  });
  await expect(documentsList(ada).getByRole('button', { name: 'Open' })).toBeVisible({ timeout: 30_000 });
  await documentsList(ada).getByRole('button', { name: 'Open' }).click();
  await expect(ada.locator('.sync-status[data-sync-state="synced"]')).toBeVisible({ timeout: 30_000 });
  await ada.waitForFunction(() => !!window.__nb.tools.store);

  // Ada draws markup 1.
  await ada.evaluate(() => window.__nb.tools.setTool('rect'));
  const box = (await ada.locator('.pane canvas').first().boundingBox())!;
  await ada.mouse.move(box.x + box.width * 0.25, box.y + box.height * 0.3);
  await ada.mouse.down();
  await ada.mouse.move(box.x + box.width * 0.4, box.y + box.height * 0.45, { steps: 5 });
  await ada.mouse.up();
  await expect.poll(async () => (await markups(ada)).length).toBe(1);
  const adaMarkupId = (await markups(ada))[0]!.id;
  await ada.evaluate((id) => {
    window.__nb.tools.store.update(id, { subject: 'Piling', comment: 'Ada initial comment' });
  }, adaMarkupId);
  await expect(ada.locator('.sync-status[data-sync-state="synced"]')).toBeVisible();

  // 2. Reviewer Ben joins, opens the drawing, and draws markup 2 (keeps drawing open!).
  const ben = await newPerson(browser, errors, 'reviewer');
  await ben.goto(`${SERVER}/#/invite/${inviteUrl.split('/').pop()!}`);
  await ben.getByLabel('Email').fill(reviewerEmail);
  await ben.getByLabel('Display name').fill('Ben Reviewer');
  await ben.getByLabel('Password', { exact: true }).fill('fictional-pass-135790');
  await ben.getByLabel('Confirm password').fill('fictional-pass-135790');
  await ben.getByRole('button', { name: 'Create account & accept' }).click();
  await ben.locator('.server-project-row', { hasText: project }).click();
  await expect(documentsList(ben)).toBeVisible();
  await documentsList(ben).getByRole('button', { name: 'Open' }).click();
  await expect(ben.locator('.sync-status[data-sync-state="synced"]')).toBeVisible({ timeout: 30_000 });
  await ben.waitForFunction(() => !!window.__nb.tools.store);
  await expect.poll(async () => (await markups(ben)).length).toBe(1);

  await ben.evaluate(() => window.__nb.tools.setTool('rect'));
  const benBox = (await ben.locator('.pane canvas').first().boundingBox())!;
  await ben.mouse.move(benBox.x + benBox.width * 0.55, benBox.y + benBox.height * 0.3);
  await ben.mouse.down();
  await ben.mouse.move(benBox.x + benBox.width * 0.7, benBox.y + benBox.height * 0.45, { steps: 5 });
  await ben.mouse.up();
  await expect.poll(async () => (await markups(ben)).length).toBe(2);
  const benMarkupId = (await markups(ben)).find((m) => m.id !== adaMarkupId)!.id;
  await ben.evaluate((id) => {
    window.__nb.tools.store.update(id, { subject: 'Bearing', comment: 'Ben initial comment' });
  }, benMarkupId);
  await expect(ben.locator('.sync-status[data-sync-state="synced"]')).toBeVisible();

  // Close Ada's drawing tab so Ada works purely from the register (no open drawing).
  await ada.evaluate(() => void (window.__nb.commands().get('file.close') as unknown as { run: () => void }).run());

  // 3. Ada opens the Register and closes Ben's issue directly from the register; Ben sees it live!
  const adaView = await openProjectRegister(ada, project);
  const adaTable = adaView.getByRole('table');
  await expect(adaTable.locator('tbody tr')).toHaveCount(2, { timeout: 30_000 });

  const benRowInAda = adaTable.locator('tbody tr', { hasText: 'Bearing' });
  await benRowInAda.locator('.reg-status-select').selectOption('closed');
  await expect(benRowInAda.locator('.reg-cell-status.is-saved')).toBeVisible({ timeout: 15_000 });

  // Live check in Ben's open document!
  await expect
    .poll(async () => (await markups(ben)).find((m) => m.id === benMarkupId)?.status, { timeout: 15_000 })
    .toBe('closed');

  // 4. Ada edits a comment & adds a reply in the register; Ben sees both live!
  const adaRow = adaTable.locator('tbody tr', { hasText: 'Piling' });
  await adaRow.locator('.server-register-comment .reg-editable-surface').click();
  const commentEditor = adaRow.locator('.server-register-comment textarea');
  await expect(commentEditor).toBeVisible();
  await commentEditor.fill('Ada updated from register');
  await commentEditor.press('Enter');
  await expect(adaRow.locator('.server-register-comment .reg-cell-status.is-saved')).toBeVisible({ timeout: 15_000 });

  await expect
    .poll(async () => (await markups(ben)).find((m) => m.id === adaMarkupId)?.comment, { timeout: 15_000 })
    .toBe('Ada updated from register');

  // Add a reply from the register.
  await adaRow.locator('.reg-replies-toggle').click();
  await adaRow.locator('.reg-reply-compose textarea').fill('Please verify bolt spacing');
  await adaRow.locator('.reg-reply-compose').getByRole('button', { name: 'Add reply' }).click();
  await expect(adaRow.locator('.reg-replies-list')).toContainText('Please verify bolt spacing', { timeout: 15_000 });
  await adaRow.locator('.reg-replies-toggle').click();

  // 5. Conflict: Ben edits Ben's comment in his open drawing while Ada still has the older version in the register.
  await ben.evaluate((id) => {
    window.__nb.tools.store.update(id, { comment: 'Ben changed this in drawing' });
  }, benMarkupId);
  await expect(ben.locator('.sync-status[data-sync-state="synced"]')).toBeVisible();
  // Give the server a moment to commit Ben's change before Ada sends her stale edit.
  await ada.waitForTimeout(400);

  // Ada clicks Ben's row comment (still holding 'Ben initial comment' version) and tries to overwrite it.
  await benRowInAda.locator('.server-register-comment .reg-editable-surface').click();
  const conflictInput = benRowInAda.locator('.server-register-comment textarea');
  await conflictInput.fill('Ada conflicting edit');
  await conflictInput.press('Enter');

  // Conflict UI appears: shows Ben's value AND keeps Ada's typed text!
  const conflictBox = benRowInAda.locator('.reg-conflict-box');
  await expect(conflictBox).toBeVisible({ timeout: 15_000 });
  await expect(conflictBox).toContainText('Ben changed this in drawing');
  await expect(conflictBox.locator('textarea')).toHaveValue('Ada conflicting edit');

  // Capture light-mode screenshot with #, Status, Comment conflict, and Replies visible.
  await ada.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
  await adaView.locator('.server-register-table-wrap').evaluate((el) => {
    el.scrollLeft = 0;
  });
  await ada.screenshot({ path: info.outputPath('register-edit-light.png') });
  await conflictBox.getByRole('button', { name: 'Keep theirs' }).click();
  await expect(conflictBox).toHaveCount(0);

  // Also capture a light screenshot with Replies expanded and #, Status, and Replies visible.
  await adaRow.locator('.reg-replies-toggle').click();
  await expect(adaRow.locator('.reg-replies-thread')).toBeVisible();
  await adaView.locator('.server-register-table-wrap').evaluate((el) => {
    el.scrollLeft = el.scrollWidth;
  });
  await ada.screenshot({ path: info.outputPath('register-edit-replies-light.png') });
  await adaRow.locator('.reg-replies-toggle').click();
  await adaView.locator('.server-register-table-wrap').evaluate((el) => {
    el.scrollLeft = 0;
  });

  // 6. Bulk status change: Ada selects both rows and sets status to 'answered'.
  await adaTable.getByLabel('Select all visible items').check();
  const bulkBar = adaView.getByRole('region', { name: 'Bulk register actions' });
  await expect(bulkBar).toBeVisible();
  await bulkBar.getByLabel('Bulk status').selectOption('answered');
  await bulkBar.getByRole('button', { name: 'Set status' }).click();
  await expect(adaView.locator('.reg-bulk-summary')).toContainText('2 items updated', { timeout: 15_000 });

  // 7. Refresh while typing: Ada starts editing a comment; a live refresh runs without blurring -> draft stays!
  await adaRow.locator('.server-register-comment .reg-editable-surface').click();
  const typingArea = adaRow.locator('.server-register-comment textarea');
  await typingArea.fill('Still typing during refresh');
  await adaView
    .locator('.server-register')
    .getByRole('button', { name: 'Refresh' })
    .evaluate((el) => (el as HTMLButtonElement).click());
  await ada.waitForTimeout(500);
  await expect(typingArea).toBeVisible();
  await expect(typingArea).toHaveValue('Still typing during refresh');
  await typingArea.press('Escape');

  // Capture dark-mode screenshot of the editable register with #, Status, and bulk summary in view.
  await ada.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
  await adaView.locator('.server-register-table-wrap').evaluate((el) => {
    el.scrollLeft = 0;
  });
  await ada.screenshot({ path: info.outputPath('register-edit-dark.png') });

  // A new project lets every reviewer edit and close, so Ada first keeps both to admins.
  await adaView.getByRole('tab', { name: 'Process' }).click();
  await adaView.getByRole('radio', { name: 'Only project admins' }).click();
  await adaView.getByLabel('Any admin or reviewer').uncheck();
  await adaView.getByRole('button', { name: 'Save changes' }).click();
  await expect(adaView.getByText(/Saved\./)).toBeVisible({ timeout: 15_000 });

  // 8. Refused edit: Reviewer Ben opens the register; Ada's comment is read-only with reason, and Closed is disabled.
  const benView = await openProjectRegister(ben, project);
  const benTable = benView.getByRole('table');
  const adaRowInBen = benTable.locator('tbody tr', { hasText: 'Ada updated from register' });
  await expect(adaRowInBen.locator('.server-register-comment .reg-readonly-cell')).toBeVisible();
  await expect(adaRowInBen.locator('.server-register-comment .reg-readonly-cell')).toHaveAttribute('title', /author|admin/i);
  await expect(adaRowInBen.locator('.reg-status-select option[value="closed"]')).toBeDisabled();
  await expect(adaRowInBen.locator('.reg-status-select')).toHaveAttribute(
    'title',
    'Only project admins can close comments. A project admin can change this in Process settings.',
  );

  expect(errors, errors.join('\n')).toEqual([]);
  await ada.context().close();
  await ben.context().close();
});

test('typed text stays in the register until it is saved: a failed save, replies, and leaving', async ({ browser }) => {
  test.skip(!SERVER, 'E2E_SERVER_URL is not set');
  test.setTimeout(120_000);
  const errors: string[] = [];
  const project = `Tide Gate ${randomUUID().slice(0, 6)}`;
  const ada = await newPerson(browser, errors, 'admin');
  await ada.goto(`${SERVER}/`);
  await ada.getByLabel('Email').fill(EMAIL);
  await ada.getByLabel('Password').fill(PASSWORD);
  await ada.getByRole('button', { name: 'Sign in', exact: true }).click();
  await ada.getByRole('button', { name: 'New project' }).click();
  await ada.getByLabel('Project name').fill(project);
  await ada.getByRole('button', { name: 'Create project' }).click();
  await ada.getByTestId('add-pdf-input').setInputFiles({ name: 'S-302 sill.pdf', mimeType: 'application/pdf', buffer: await drawingPdf() });
  await expect(documentsList(ada).getByRole('button', { name: 'Open' })).toBeVisible({ timeout: 30_000 });
  await documentsList(ada).getByRole('button', { name: 'Open' }).click();
  await expect(ada.locator('.sync-status[data-sync-state="synced"]')).toBeVisible({ timeout: 30_000 });
  await ada.waitForFunction(() => !!window.__nb.tools.store);
  await ada.evaluate(() => window.__nb.tools.setTool('rect'));
  const box = (await ada.locator('.pane canvas').first().boundingBox())!;
  await ada.mouse.move(box.x + box.width * 0.25, box.y + box.height * 0.3);
  await ada.mouse.down();
  await ada.mouse.move(box.x + box.width * 0.4, box.y + box.height * 0.45, { steps: 5 });
  await ada.mouse.up();
  await expect.poll(async () => (await markups(ada)).length).toBe(1);
  await ada.evaluate((id) => window.__nb.tools.store.update(id, { subject: 'Sill', comment: 'As first written' }), (await markups(ada))[0]!.id);
  await expect(ada.locator('.sync-status[data-sync-state="synced"]')).toBeVisible();
  await ada.evaluate(() => void (window.__nb.commands().get('file.close') as unknown as { run: () => void }).run());

  const view = await openProjectRegister(ada, project);
  const row = view.getByRole('table').locator('tbody tr', { hasText: 'Sill' });
  const documentsTab = view.getByRole('tab', { name: 'Documents' });
  const registerTab = view.getByRole('tab', { name: 'Register' });
  const ask = ada.getByRole('dialog').filter({ hasText: 'could not be saved' });

  // A save the server fails keeps the editor open with what was typed, and why.
  await ada.route('**/streams/*/ops', (route) => route.fulfill({ status: 500, json: { error: 'internal_error' } }));
  await row.locator('.server-register-comment .reg-editable-surface').click();
  const comment = row.locator('.server-register-comment textarea');
  await comment.fill('Typed while the server was failing');
  await comment.press('Enter');
  await expect(row.locator('.server-register-comment .reg-cell-status')).toContainText('Could not save');
  await expect(comment).toHaveValue('Typed while the server was failing');

  // Leaving tries again, and asks when that fails too. Staying keeps the text.
  await documentsTab.click();
  await ask.getByRole('button', { name: 'Stay' }).click();
  await expect(comment).toHaveValue('Typed while the server was failing');
  // Exporting asks the same, and may go on without the text, which stays where it was.
  const without = ada.waitForEvent('download');
  await view.getByRole('button', { name: 'Export PDF', exact: true }).click();
  await ask.getByRole('button', { name: 'Export without it' }).click();
  await without;
  await expect(comment).toHaveValue('Typed while the server was failing');
  await ada.unroute('**/streams/*/ops');
  await comment.press('Enter');
  await expect(row.locator('.server-register-comment .reg-cell-status.is-saved')).toBeVisible({ timeout: 15_000 });

  // A reply typed and not sent is saved by leaving.
  await row.locator('.reg-replies-toggle').click();
  await row.locator('.reg-reply-compose textarea').fill('Reply left in the box');
  await documentsTab.click();
  await expect(documentsList(ada)).toBeVisible();
  await registerTab.click();
  await row.locator('.reg-replies-toggle').click();
  await expect(row.locator('.reg-replies-list')).toContainText('Reply left in the box', { timeout: 15_000 });

  // So is a change to a reply.
  await row.locator('.reg-replies-list').getByRole('button', { name: 'Edit' }).click();
  await row.locator('.reg-replies-list textarea').fill('Reply reworded and left');
  await documentsTab.click();
  await expect(documentsList(ada)).toBeVisible();
  await registerTab.click();
  await row.locator('.reg-replies-toggle').click();
  await expect(row.locator('.reg-replies-list')).toContainText('Reply reworded and left', { timeout: 15_000 });

  // The Process tab asks too: it takes the register away like any other.
  await ada.route('**/streams/*/ops', (route) => route.fulfill({ status: 500, json: { error: 'internal_error' } }));
  await row.locator('.reg-reply-compose textarea').fill('Kept from the Process tab');
  await view.getByRole('tab', { name: 'Process' }).click();
  await ask.getByRole('button', { name: 'Stay' }).click();
  await expect(row.locator('.reg-reply-compose textarea')).toHaveValue('Kept from the Process tab');
  await row.locator('.reg-reply-compose textarea').fill('');
  await ada.unroute('**/streams/*/ops');

  // Hiding the replies keeps what is typed, and giving it up is the person's choice.
  await ada.route('**/streams/*/ops', (route) => route.fulfill({ status: 500, json: { error: 'internal_error' } }));
  await row.locator('.reg-reply-compose textarea').fill('Given up on');
  await row.locator('.reg-replies-toggle').click();
  await row.locator('.reg-replies-toggle').click();
  await expect(row.locator('.reg-reply-compose textarea')).toHaveValue('Given up on');
  await documentsTab.click();
  await ask.getByRole('button', { name: 'Discard' }).click();
  await expect(documentsList(ada)).toBeVisible();
  await ada.unroute('**/streams/*/ops');
  await registerTab.click();
  await row.locator('.reg-replies-toggle').click();
  await expect(row.locator('.reg-replies-list')).not.toContainText('Given up on');

  // A server that never answers does not hold the person there: they are asked, and may stay or go.
  const held: import('@playwright/test').Route[] = [];
  await ada.route('**/streams/*/ops', (route) => void held.push(route));
  await row.locator('.reg-reply-compose textarea').fill('Sent into silence');
  const unanswered = ada.getByRole('dialog').filter({ hasText: 'has not answered' });
  await documentsTab.click();
  await unanswered.getByRole('button', { name: 'Stay' }).click();
  await expect(row.locator('.reg-reply-compose textarea')).toHaveValue('Sent into silence');
  // An export is not held there either.
  await view.getByRole('button', { name: 'Export Excel (.xlsx)' }).click();
  await unanswered.getByRole('button', { name: 'Stay' }).click();
  const silent = ada.waitForEvent('download');
  await view.getByRole('button', { name: 'Export Excel (.xlsx)' }).click();
  await unanswered.getByRole('button', { name: 'Export without it' }).click();
  await silent;
  await documentsTab.click();
  await unanswered.getByRole('button', { name: 'Leave' }).click();
  await expect(documentsList(ada)).toBeVisible();
  // Asking again and leaving sent nothing again.
  expect(held).toHaveLength(1);
  // The one request arrives late.
  const answered = ada.waitForResponse((res) => res.url().endsWith('/ops') && res.ok());
  await ada.unroute('**/streams/*/ops');
  await answered;
  await registerTab.click();
  await row.locator('.reg-replies-toggle').click();
  await expect(row.locator('.reg-replies-list').getByText('Sent into silence')).toHaveCount(1, { timeout: 15_000 });
  expect(errors.filter((e) => !e.includes('status of 500'))).toEqual([]);
});

test('clearing the selection in either bar clears the rows chosen in both', async ({ browser }) => {
  test.skip(!SERVER, 'E2E_SERVER_URL is not set');
  test.setTimeout(120_000);
  const errors: string[] = [];
  const project = `Weir Wall ${randomUUID().slice(0, 6)}`;
  const ada = await newPerson(browser, errors, 'admin');
  await ada.goto(`${SERVER}/`);
  await ada.getByLabel('Email').fill(EMAIL);
  await ada.getByLabel('Password').fill(PASSWORD);
  await ada.getByRole('button', { name: 'Sign in', exact: true }).click();
  await ada.getByRole('button', { name: 'New project' }).click();
  await ada.getByLabel('Project name').fill(project);
  const made = ada.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/projects');
  await ada.getByRole('button', { name: 'Create project' }).click();
  const projectId = ((await (await made).json()) as { project: { id: string } }).project.id;
  await ada.getByTestId('add-pdf-input').setInputFiles({ name: 'S-410 weir.pdf', mimeType: 'application/pdf', buffer: await drawingPdf() });
  await expect(documentsList(ada).getByRole('button', { name: 'Open' })).toBeVisible({ timeout: 30_000 });
  // Two sides, so that the register has its checking bar: Ada comments on one, and a second person is the other.
  const email = `lee.${randomUUID().slice(0, 6)}@weir.example`;
  const invite = await ada.context().request.post(`${SERVER}/api/projects/${projectId}/invites`, { data: { email, name: 'Lee Firm', role: 'reviewer' } });
  const { token } = (await invite.json()) as { token: string };
  const guest = await browser.newContext();
  const accepted = await guest.request.post(`${SERVER}/api/invites/${encodeURIComponent(token)}/accept`, { data: { email, name: 'Lee Firm', password: 'fictional-second-pass-86420' } });
  expect(accepted.ok()).toBe(true);
  const { user: lee } = (await accepted.json()) as { user: { id: string } };
  await guest.close();
  await ada.evaluate(async ([id, leeId]) => {
    const url = `/api/projects/${id}/process`;
    const json = { 'content-type': 'application/json' };
    const current = (await (await fetch(url)).json()) as { version: string; settings: { lanes: { members: unknown[] }[] } };
    const two = (await (await fetch(`${url}/validate`, { method: 'POST', headers: json, body: JSON.stringify({ preset: 'two_sides' }) })).json()) as { settings: { lanes: { name: string; members: unknown[] }[]; gates: { itemKinds: string[] }[] } };
    // Both routes carry everything, so that neither side holds a comment it cannot send.
    const kinds = [...new Set(two.settings.gates.flatMap((g) => g.itemKinds))];
    for (const gate of two.settings.gates) gate.itemKinds = kinds;
    two.settings.lanes.find((l) => l.name === 'Client')!.members = current.settings.lanes[0]!.members;
    two.settings.lanes.find((l) => l.name === 'Firm')!.members = [{ kind: 'user', id: leeId }];
    const saved = await fetch(url, { method: 'PUT', headers: json, body: JSON.stringify({ settings: two.settings, baseVersion: current.version }) });
    if (!saved.ok) throw new Error(`save failed: ${saved.status} ${await saved.text()}`);
  }, [projectId, lee.id] as const);
  await documentsList(ada).getByRole('button', { name: 'Open' }).click();
  await expect(ada.locator('.sync-status[data-sync-state="synced"]')).toBeVisible({ timeout: 30_000 });
  await ada.waitForFunction(() => !!window.__nb.tools.store);
  await ada.evaluate(() => window.__nb.tools.setTool('rect'));
  const box = (await ada.locator('.pane canvas').first().boundingBox())!;
  await ada.mouse.move(box.x + box.width * 0.25, box.y + box.height * 0.3);
  await ada.mouse.down();
  await ada.mouse.move(box.x + box.width * 0.4, box.y + box.height * 0.45, { steps: 5 });
  await ada.mouse.up();
  await expect.poll(async () => (await markups(ada)).length).toBe(1);
  await ada.evaluate((id) => window.__nb.tools.store.update(id, { subject: 'Apron', comment: 'Check the apron', status: 'open' }), (await markups(ada))[0]!.id);
  await expect(ada.locator('.sync-status[data-sync-state="synced"]')).toBeVisible();
  await ada.evaluate(() => void (window.__nb.commands().get('file.close') as unknown as { run: () => void }).run());

  const view = await openProjectRegister(ada, project);
  const chosen = view.getByRole('table').locator('tbody tr', { hasText: 'Apron' }).locator('input[type=checkbox]').first();
  const checking = view.getByRole('region', { name: 'Checking and release actions' });
  const bulk = view.getByRole('region', { name: 'Bulk register actions' });
  for (const [from, other] of [[checking, bulk], [bulk, checking]] as const) {
    await chosen.check();
    await expect(from.getByRole('button', { name: 'Clear selection' })).toBeVisible();
    await from.getByRole('button', { name: 'Clear selection' }).click();
    await expect(chosen).not.toBeChecked();
    await expect(other.getByRole('button', { name: 'Clear selection' })).toHaveCount(0);
  }
  expect(errors).toEqual([]);
});
