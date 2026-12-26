// What the Projects panel shows when a project has no active admin, for a server admin, a member,
// and an older server that does not report admin status. Server refusals and locking are tested in
// services/server (projectAdminRescue.test.ts).
// Skipped unless E2E_SERVER_URL names a server; see server-documents.spec.ts for how to run it.
import { expect, test, type Page } from '@playwright/test';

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
      'Everyone active on Harbour Bridge will be notified that you made Ben Example an admin. If they are not on the project yet, they will be added as an admin.',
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
