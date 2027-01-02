// What the Collaborate panel shows when a project has no active admin, for a server admin, a member,
// and an older server that does not report admin status. Server refusals and locking are tested in
// services/server (projectAdminRescue.test.ts).
// Skipped unless E2E_SERVER_URL names a server; see server-documents.spec.ts for how to run it.
import { expect, test, type Page } from '@playwright/test';
import { offerSides } from '../../support/sides';

const SERVER = process.env.E2E_SERVER_URL?.replace(/\/$/, '');
const EMAIL = process.env.E2E_SERVER_EMAIL ?? '';
const PASSWORD = process.env.E2E_SERVER_PASSWORD ?? '';

const panel = (page: Page) => page.locator('.panel.side .server-projects');
const view = (page: Page) => page.locator('.server-view');

async function signIn(page: Page, change: (list: Record<string, unknown>) => Record<string, unknown>) {
  await page.route('**/api/sessions', async (route) => {
    const response = await route.fetch();
    if (!response.ok()) return route.fulfill({ response });
    await route.fulfill({ response, json: change(await response.json()) });
  });
  await page.goto(`${SERVER}/`);
  await page.getByLabel('Email').fill(EMAIL);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await panel(page).getByRole('button', { name: 'All projects' }).click();
  await expect(view(page).getByRole('heading', { level: 1, name: 'Projects' })).toBeVisible();
}

test.beforeEach(() => {
  test.skip(!SERVER, 'E2E_SERVER_URL is not set');
});
test.afterEach(({ page }) => page.unrouteAll({ behavior: 'ignoreErrors' }));

test('server admin sees no-admin notice, assigns an admin via the form, and the button disappears', async ({ page }) => {
  // The confirmation read below speaks of sides.
  await offerSides(page);
  let hasAdmin = false;
  await page.route('**/api/projects/proj-orphan/assign-admin', async (route) => {
    if (route.request().method() === 'GET') {
      await route.fulfill({
        status: 200,
        json: {
          accounts: [
            { id: 'u-ben', name: 'Ben Example', email: 'ben@northbridge.example' },
            { id: 'u-cleo', name: 'Cleo Example', email: 'cleo@northbridge.example' },
          ],
        },
      });
      return;
    }
    const body = route.request().postDataJSON() as { userId?: string };
    expect(body.userId).toBe('u-ben');
    hasAdmin = true;
    await route.fulfill({
      status: 200,
      json: { ok: true, assigned: { userId: 'u-ben', name: 'Ben Example' } },
    });
  });

  await signIn(page, () => ({
    projects: [
      {
        id: 'proj-orphan',
        name: 'Harbour Bridge',
        number: 'NB-101',
        description: null,
        role: null,
        hasActiveAdmin: hasAdmin,
        ...(hasAdmin ? {} : { canAssignAdmin: true }),
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ],
    sessions: [],
    canCreateProjects: true,
  }));

  await expect(panel(page).getByText('This project has no admin.')).toBeVisible();
  await expect(panel(page).getByRole('button', { name: 'Assign admin' })).toBeVisible();
  await panel(page).getByRole('button', { name: 'Assign admin' }).click();

  const dialog = page.getByRole('dialog', { name: 'Assign a project admin' });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Person').selectOption('u-ben');
  await expect(
    dialog.getByText(
      'Everyone active on Harbour Bridge will be notified that you made Ben Example an admin. If they are not on the project yet, they will be added as an admin. On a project with more than one side, they will still have to be added to a side in Process to see documents and comments.',
    ),
  ).toBeVisible();
  await dialog.getByRole('button', { name: 'Make admin' }).click();

  await expect(dialog).toHaveCount(0);
  await expect(panel(page).getByRole('button', { name: 'Assign admin' })).toHaveCount(0);
  await expect(view(page).getByRole('button', { name: 'Assign admin' })).toHaveCount(0);
});

test('a member of a project with no admin sees whom to ask, and no Assign admin button', async ({ page }) => {
  await signIn(page, () => ({
    projects: [
      {
        id: 'proj-orphan',
        name: 'Harbour Bridge',
        number: null,
        description: null,
        role: 'reviewer',
        hasActiveAdmin: false,
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ],
    sessions: [],
    canCreateProjects: true,
    serverAdminName: 'Sasha Example',
  }));

  const notice = 'This project has no admin. Ask Sasha Example or a server admin to assign one.';
  await expect(panel(page).getByText(notice)).toBeVisible();
  await expect(view(page).getByText(notice)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Assign admin' })).toHaveCount(0);
});

test('an older server that does not send admin flags shows neither button nor notice', async ({ page }) => {
  await signIn(page, () => ({
    projects: [
      {
        id: 'proj-legacy',
        name: 'Old Station',
        number: null,
        description: null,
        role: null,
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ],
    sessions: [],
  }));

  await expect(panel(page).getByRole('button', { name: 'Assign admin' })).toHaveCount(0);
  await expect(panel(page).getByText('This project has no admin.')).toHaveCount(0);
});

test('dialog manages focus, ignores close while submitting, and locks form after has_active_admin refusal', async ({ page }) => {
  let releaseGet!: () => void;
  let getBlocked: Promise<void> | null = new Promise<void>((resolve) => {
    releaseGet = resolve;
  });
  let releasePost!: () => void;
  const postBlocked = new Promise<void>((resolve) => {
    releasePost = resolve;
  });
  let postCount = 0;

  await page.route('**/api/projects/proj-orphan/assign-admin', async (route) => {
    if (route.request().method() === 'GET') {
      if (getBlocked) {
        const wait = getBlocked;
        getBlocked = null;
        await wait;
      }
      await route.fulfill({
        status: 200,
        json: {
          accounts: [{ id: 'u-ben', name: 'Ben Example', email: 'ben@northbridge.example' }],
        },
      });
      return;
    }
    postCount += 1;
    await postBlocked;
    await route.fulfill({ status: 409, json: { error: 'has_active_admin' } });
  });

  await signIn(page, () => ({
    projects: [
      {
        id: 'proj-orphan',
        name: 'Harbour Bridge',
        number: null,
        description: null,
        role: null,
        hasActiveAdmin: false,
        canAssignAdmin: true,
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ],
    sessions: [],
    canCreateProjects: true,
  }));

  const trigger = panel(page).getByRole('button', { name: 'Assign admin' });
  await trigger.click();

  // Focus moves into the dialog immediately while loading, then onto the select once loaded
  const dialog = page.getByRole('dialog', { name: 'Assign a project admin' });
  await expect(dialog).toBeVisible();
  await expect.poll(() => dialog.evaluate((el) => el.contains(document.activeElement))).toBe(true);
  releaseGet();
  const select = dialog.getByLabel('Person');
  await expect(select).toBeFocused();

  // Closing via Cancel returns focus to the triggering button
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();

  // Reopen, start submit, verify Escape, x button, and backdrop do nothing while request is in flight
  await trigger.click();
  await expect(select).toBeFocused();
  await select.selectOption('u-ben');
  await dialog.getByRole('button', { name: 'Make admin' }).click();

  await expect(dialog.getByRole('button', { name: 'Assigning…' })).toBeDisabled();
  await expect(dialog.getByRole('button', { name: 'Close' })).toBeDisabled();
  await page.keyboard.press('Escape');
  await page.locator('.modal-backdrop').click({ position: { x: 5, y: 5 }, force: true });
  await expect(dialog).toBeVisible();

  // Finish with 409 has_active_admin: form is locked and cannot be submitted again
  releasePost();
  await expect(dialog.getByRole('alert')).toHaveText('This project already has an active admin.');
  await expect(select).toBeDisabled();
  await expect(dialog.getByRole('button', { name: 'Make admin' })).toBeDisabled();
  expect(postCount).toBe(1);
});

test('Project Home tells a new admin without a side to add themselves in Process', async ({ page }) => {
  await signIn(page, () => ({
    projects: [
      {
        id: 'proj-multi',
        name: 'Two-Sided Tower',
        number: null,
        description: null,
        role: 'project_admin',
        hasActiveAdmin: true,
        needsSide: true,
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ],
    sessions: [],
    canCreateProjects: true,
  }));

  await panel(page).getByRole('button', { name: /Two-Sided Tower/ }).click();
  await expect(
    view(page).getByText(
      'You are not on a side in this project yet. Open Process and add yourself to a side to see its documents and comments.',
    ),
  ).toBeVisible();
  await view(page).getByRole('button', { name: 'Open Process' }).click();
  await expect(view(page).getByRole('tab', { name: 'Process' })).toHaveAttribute('aria-selected', 'true');
});
