// Review sessions end-to-end against a real redcolumn server:
// - create with 2 documents, 2 reviewers, due date, viewer disabled, past date refused
// - reviewer receives notice, opens project at session, opens single doc & all docs, marks finished
// - concurrent edit version conflict from a second person (no silent overwrite)
// - close & reopen with focus return
// - viewer sees sessions with no create/edit/close; non-creator reviewer cannot edit/close
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { PDFDocument, StandardFonts } from 'pdf-lib';

const SERVER = process.env.E2E_SERVER_URL?.replace(/\/$/, '');
const EMAIL = process.env.E2E_SERVER_EMAIL ?? '';
const PASSWORD = process.env.E2E_SERVER_PASSWORD ?? '';
const SCREENSHOT_DIR = process.env.E2E_SCREENSHOT_DIR?.trim() || '';

async function sheetPdf(label: string): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const page = pdf.addPage([842, 595]);
  page.drawText(label, { x: 60, y: 520, size: 18, font });
  return Buffer.from(await pdf.save());
}

/**
 * A calendar date so many days from the page's today. Asked of the page: it counts days by its own
 * clock and time zone, which need not be those of the computer running the test.
 */
function localOffsetYmd(page: Page, daysFromToday: number): Promise<string> {
  return page.evaluate((days) => {
    const d = new Date();
    d.setDate(d.getDate() + days);
    const y = String(d.getFullYear()).padStart(4, '0');
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }, daysFromToday);
}

async function setTheme(page: Page, theme: 'light' | 'navy'): Promise<void> {
  await page.evaluate((t) => {
    document.documentElement.setAttribute('data-theme', t);
  }, theme);
}

async function saveShot(page: Page, outputPath: string, name: string): Promise<void> {
  const buf = await page.screenshot({ path: outputPath });
  if (SCREENSHOT_DIR) {
    await mkdir(SCREENSHOT_DIR, { recursive: true });
    await writeFile(join(SCREENSHOT_DIR, name), buf);
  }
}

test('review sessions lifecycle, permissions, conflict handling, and close/reopen', async ({ browser }, info) => {
  test.skip(!SERVER, 'E2E_SERVER_URL is not set');
  test.setTimeout(150_000);

  const errors: string[] = [];
  const tag = randomUUID().slice(0, 6);
  const projectName = `Kestrel Bridge ${tag}`;
  const sessionName = `50% Structural Check ${tag}`;
  const rev1Email = `owen.${tag}@kestrel.example`;
  const rev2Email = `priya.${tag}@kestrel.example`;
  const viewerEmail = `quinn.${tag}@kestrel.example`;
  const memberPassword = 'fictional-reviewer-pass-24680';

  const adminCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'en-US' });
  const adminPage = await adminCtx.newPage();
  adminPage.on('pageerror', (err) => errors.push(`admin: ${err.message}`));

  await adminPage.goto(`${SERVER}/`);
  await adminPage.getByLabel('Email').fill(EMAIL);
  await adminPage.getByLabel('Password').fill(PASSWORD);
  await adminPage.getByRole('button', { name: 'Sign in', exact: true }).click();

  await adminPage.getByRole('button', { name: 'New project' }).click();
  await adminPage.getByLabel('Project name').fill(projectName);
  const createRespPromise = adminPage.waitForResponse(
    (res) => res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/projects',
  );
  await adminPage.getByRole('button', { name: 'Create project' }).click();
  const createdProj = (await (await createRespPromise).json()) as { project: { id: string } };
  const projectId = createdProj.project.id;

  await adminPage.locator('.server-project-row', { hasText: projectName }).click();
  await expect(adminPage.getByRole('heading', { level: 1, name: projectName })).toBeVisible();

  const inviteAndAccept = async (email: string, name: string, role: 'reviewer' | 'viewer') => {
    const inviteRes = await adminCtx.request.post(`${SERVER}/api/projects/${projectId}/invites`, {
      data: { email, name, role },
    });
    expect(inviteRes.ok()).toBe(true);
    const { token } = (await inviteRes.json()) as { token: string };
    const guestCtx = await browser.newContext();
    const acceptRes = await guestCtx.request.post(`${SERVER}/api/invites/${encodeURIComponent(token)}/accept`, {
      data: { email, name, password: memberPassword },
    });
    expect(acceptRes.ok()).toBe(true);
    await guestCtx.close();
  };

  await inviteAndAccept(rev1Email, 'Owen Reviewer', 'reviewer');
  await inviteAndAccept(rev2Email, 'Priya Reviewer', 'reviewer');
  await inviteAndAccept(viewerEmail, 'Quinn Viewer', 'viewer');

  // Upload 2 PDFs
  const documentsRegion = adminPage.getByRole('region', { name: /^Documents in / });
  await adminPage.getByTestId('add-pdf-input').setInputFiles({
    name: 'A-101 Floor Plan.pdf',
    mimeType: 'application/pdf',
    buffer: await sheetPdf('A-101 FLOOR PLAN'),
  });
  await expect(documentsRegion.getByRole('button', { name: 'Open', exact: true })).toHaveCount(1, { timeout: 30_000 });

  await adminPage.getByTestId('add-pdf-input').setInputFiles({
    name: 'S-201 Roof Plan.pdf',
    mimeType: 'application/pdf',
    buffer: await sheetPdf('S-201 ROOF PLAN'),
  });
  await expect(documentsRegion.getByRole('button', { name: 'Open', exact: true })).toHaveCount(2, { timeout: 30_000 });

  // Open Create review session dialog
  await adminPage.getByRole('button', { name: 'Create review session…' }).click();
  const dialog = adminPage.getByRole('dialog', { name: 'Create review session' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText(/Everyone on this project still sees the same documents and comments/)).toBeVisible();

  // Viewer is disabled with explanation
  await expect(dialog.getByText('Quinn Viewer')).toBeVisible();
  await expect(dialog.getByText('Viewers cannot comment or be assigned as reviewers.')).toBeVisible();
  await expect(dialog.locator('li', { hasText: 'Quinn Viewer' }).locator('input[type="checkbox"]')).toBeDisabled();

  // Past due date is refused
  await dialog.getByLabel('Session name').fill(sessionName);
  await dialog.getByLabel('Note (optional)').fill('Check structural grid and slab penetrations.');
  await dialog.getByLabel('Due date (optional)').fill(await localOffsetYmd(adminPage, -2));
  await dialog.getByRole('button', { name: 'Select all' }).click();
  await dialog.locator('li', { hasText: 'Owen Reviewer' }).locator('input[type="checkbox"]').check();
  await dialog.locator('li', { hasText: 'Priya Reviewer' }).locator('input[type="checkbox"]').check();
  await dialog.getByRole('button', { name: 'Create review session' }).click();
  await expect(dialog.getByText('Due date cannot be in the past.')).toBeVisible();

  // Set valid future due date (5 days from today) and capture light/dark dialog screenshots
  const futureDue = await localOffsetYmd(adminPage, 5);
  await dialog.getByLabel('Due date (optional)').fill(futureDue);
  await setTheme(adminPage, 'light');
  await saveShot(adminPage, info.outputPath('review-session-dialog-light.png'), 'review-session-dialog-light.png');
  await setTheme(adminPage, 'navy');
  await saveShot(adminPage, info.outputPath('review-session-dialog-dark.png'), 'review-session-dialog-dark.png');
  await setTheme(adminPage, 'light');

  const createSessionPromise = adminPage.waitForResponse(
    (res) => res.request().method() === 'POST' && new URL(res.url()).pathname.endsWith('/review-sessions'),
  );
  await dialog.getByRole('button', { name: 'Create review session' }).click();
  await expect(dialog).toHaveCount(0);
  const createdSession = (await (await createSessionPromise).json()) as {
    session: { id: string; version: number; documents: { documentId: string; revisionId: string }[]; reviewers: { userId: string }[] };
  };
  const sessionId = createdSession.session.id;

  const section = adminPage.locator('.rs-section');
  const card = section.locator('.rs-card', { hasText: sessionName });
  await expect(card).toBeVisible();
  await expect(card).toContainText('Due in 5 days');
  await expect(card).toContainText('Owen Reviewer');
  await expect(card).toContainText('Priya Reviewer');
  await expect(card).toContainText('2 documents');
  await card.scrollIntoViewIfNeeded();

  await setTheme(adminPage, 'light');
  await saveShot(adminPage, info.outputPath('review-sessions-section-light.png'), 'review-sessions-section-light.png');
  await setTheme(adminPage, 'navy');
  await saveShot(adminPage, info.outputPath('review-sessions-section-dark.png'), 'review-sessions-section-dark.png');
  await setTheme(adminPage, 'light');

  // --- Reviewer 1 (Owen): notification, open single doc, open all docs, mark finished, cannot edit ---
  const revCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'en-US' });
  const revPage = await revCtx.newPage();
  revPage.on('pageerror', (err) => errors.push(`reviewer1: ${err.message}`));

  await revPage.goto(`${SERVER}/`);
  await revPage.getByLabel('Email').fill(rev1Email);
  await revPage.getByLabel('Password').fill(memberPassword);
  await revPage.getByRole('button', { name: 'Sign in', exact: true }).click();
  // Left on the register: opening a session from a notification still goes to Documents.
  await revPage.locator('.server-project-row', { hasText: projectName }).click();
  const sectionTabs = revPage.getByRole('tablist', { name: 'Project sections' });
  await sectionTabs.getByRole('tab', { name: 'Register' }).click();
  await revPage.getByRole('button', { name: 'All projects' }).first().click();

  const notifBtn = revPage.getByRole('button', { name: /Notifications/ });
  await expect(notifBtn).toBeVisible({ timeout: 15_000 });
  await expect(notifBtn).toContainText(/[1-9]/);
  await notifBtn.click();
  const notifPanel = revPage.getByRole('region', { name: 'Notifications' });
  await expect(notifPanel).toContainText(sessionName);
  await expect(notifPanel).toContainText(futureDue);
  await notifPanel.getByRole('button', { name: 'Open session' }).click();

  await expect(revPage.getByRole('heading', { level: 1, name: projectName })).toBeVisible();
  const revCard = revPage.locator('.rs-card', { hasText: sessionName });
  await expect(revCard).toBeVisible();
  await expect(revCard).toContainText('You are reviewing');
  await expect(sectionTabs.getByRole('tab', { name: 'Documents' })).toHaveAttribute('aria-selected', 'true');
  // Non-creator reviewer cannot edit or close admin's session
  await expect(revCard.getByRole('button', { name: `Edit ${sessionName}` })).toHaveCount(0);
  await expect(revCard.getByRole('button', { name: `Close ${sessionName}` })).toHaveCount(0);

  // Clicking a single document button opens it on its own
  await revCard.getByRole('button', { name: /Open A-101.*Rev 1/ }).click();
  await expect(revPage.locator('.tab-bar .tab, [role="tab"]', { hasText: /A-101/ })).toHaveCount(1, { timeout: 30_000 });

  // Return to project home, open all documents, then mark finished
  await revPage.locator('.server-project-row', { hasText: projectName }).click();
  await expect(revCard).toBeVisible();
  await revCard.getByRole('button', { name: `Open documents in ${sessionName}` }).click();
  await expect(revPage.locator('.tab-bar .tab, [role="tab"]', { hasText: /A-101|S-201/ })).toHaveCount(2, { timeout: 30_000 });

  await revPage.locator('.server-project-row', { hasText: projectName }).click();
  await expect(revCard).toBeVisible();
  await revCard.getByRole('button', { name: `Mark my review as finished for ${sessionName}` }).click();
  await expect(revCard.getByRole('button', { name: `Mark my review not finished for ${sessionName}` })).toBeVisible();
  await expect(revCard.locator('.rs-reviewer-chip.is-finished', { hasText: 'Owen Reviewer' })).toBeVisible();
  // The tick is said in words to whoever cannot see it.
  await expect(revCard.locator('.rs-reviewer-chip.is-finished .documents-sr')).toHaveText('Finished');
  await expect(revCard.locator('.rs-reviewer-chip.is-finished .rs-tick')).toHaveAttribute('aria-hidden', 'true');
  await revCtx.close();

  // --- Concurrent edit version conflict: admin opens Edit dialog while a second update lands on server ---
  await adminPage.getByRole('button', { name: `Edit ${sessionName}` }).click();
  const editDialog = adminPage.getByRole('dialog', { name: 'Edit review session' });
  await expect(editDialog).toBeVisible();

  // Simulate another person updating the session concurrently via API (bumps version 1 -> 2)
  const concurrentRes = await adminCtx.request.patch(`${SERVER}/api/projects/${projectId}/review-sessions/${sessionId}`, {
    data: {
      version: createdSession.session.version,
      name: `${sessionName} (concurrent)`,
      note: 'Updated by another person',
      dueDate: futureDue,
      documents: createdSession.session.documents.map((d) => ({ documentId: d.documentId, revisionId: d.revisionId })),
      reviewerIds: createdSession.session.reviewers.map((r) => r.userId),
    },
  });
  expect(concurrentRes.ok()).toBe(true);

  await editDialog.getByLabel('Note (optional)').fill('Stale edit should conflict');
  await editDialog.getByRole('button', { name: 'Save changes' }).click();
  await expect(editDialog.getByText(/Someone else updated this review session while you were editing/)).toBeVisible();
  await editDialog.getByRole('button', { name: 'Reload latest' }).click();
  await expect(editDialog).toHaveCount(0);

  const updatedName = `${sessionName} (concurrent)`;
  const updatedCard = section.locator('.rs-card', { hasText: updatedName });
  await expect(updatedCard).toBeVisible();

  // --- Close & Reopen (and verify focus moves sensibly to Reopen/Close button) ---
  // A frame can come before the button can be used again: here each one comes at once.
  await adminPage.evaluate(() => {
    window.requestAnimationFrame = (frame) => (queueMicrotask(() => frame(performance.now())), 0);
  });
  await updatedCard.getByRole('button', { name: `Close ${updatedName}` }).click();
  const reopenBtn = updatedCard.getByRole('button', { name: `Reopen ${updatedName}` });
  await expect(reopenBtn).toBeVisible();
  await expect(updatedCard).toContainText('Closed');
  await expect(reopenBtn).toBeFocused();

  await reopenBtn.click();
  const closeBtn = updatedCard.getByRole('button', { name: `Close ${updatedName}` });
  await expect(closeBtn).toBeVisible();
  await expect(updatedCard).toContainText('Open');
  await expect(closeBtn).toBeFocused();

  // --- Reviewers who have since left, or become viewers, are taken off the edit, and named ---
  const members = (await (await adminCtx.request.get(`${SERVER}/api/projects/${projectId}/members`)).json()) as { members: { userId: string; email: string }[] };
  const memberUrl = (email: string) => `${SERVER}/api/projects/${projectId}/members/${members.members.find((m) => m.email === email)!.userId}`;
  expect((await adminCtx.request.delete(memberUrl(rev1Email))).ok()).toBe(true);
  expect((await adminCtx.request.patch(memberUrl(rev2Email), { data: { role: 'viewer' } })).ok()).toBe(true);
  await updatedCard.getByRole('button', { name: `Edit ${updatedName}` }).click();
  await expect(editDialog.getByText('Owen Reviewer was taken off the reviewers: they are no longer on this project.')).toBeVisible();
  await expect(editDialog.getByText('Priya Reviewer was taken off the reviewers: they are now a viewer.')).toBeVisible();
  await expect(editDialog.getByText('Reviewers (0 selected)')).toBeVisible();
  await editDialog.getByRole('list', { name: 'Reviewers' }).getByRole('checkbox', { name: /Admin/ }).check();
  await editDialog.getByRole('button', { name: 'Save changes' }).click();
  await expect(editDialog).toHaveCount(0);
  await expect(updatedCard).toContainText('1 reviewer');

  // --- Viewer (Quinn): sees sessions, sees NO Create / Edit / Close ---
  const viewerCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'en-US' });
  const viewerPage = await viewerCtx.newPage();
  viewerPage.on('pageerror', (err) => errors.push(`viewer: ${err.message}`));

  await viewerPage.goto(`${SERVER}/`);
  await viewerPage.getByLabel('Email').fill(viewerEmail);
  await viewerPage.getByLabel('Password').fill(memberPassword);
  await viewerPage.getByRole('button', { name: 'Sign in', exact: true }).click();
  await viewerPage.locator('.server-project-row', { hasText: projectName }).click();
  await expect(viewerPage.getByRole('heading', { level: 1, name: projectName })).toBeVisible();

  const viewerCard = viewerPage.locator('.rs-card', { hasText: updatedName });
  await expect(viewerCard).toBeVisible();
  await expect(viewerPage.getByRole('button', { name: 'Create review session…' })).toHaveCount(0);
  // Nor from ticked documents.
  await viewerPage.getByRole('checkbox', { name: 'Select all documents' }).click();
  await expect(viewerPage.getByRole('button', { name: 'Open selected' })).toBeVisible();
  await expect(viewerPage.getByRole('button', { name: 'Create review session…' })).toHaveCount(0);
  await expect(viewerCard.getByRole('button', { name: `Edit ${updatedName}` })).toHaveCount(0);
  await expect(viewerCard.getByRole('button', { name: `Close ${updatedName}` })).toHaveCount(0);

  expect(errors, errors.join('\n')).toEqual([]);
  await viewerCtx.close();
  await adminCtx.close();
});
