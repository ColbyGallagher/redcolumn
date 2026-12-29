// What the app offers on a server where only server admins may create projects, and on an older
// server that does not say. The server's answers are changed on the way to the page: the refusals
// themselves are tested in services/server (projectCreation.test.ts).
// Skipped unless E2E_SERVER_URL names a server; see server-documents.spec.ts for how to run it.
import { expect, test, type Page } from '@playwright/test';

const SERVER = process.env.E2E_SERVER_URL?.replace(/\/$/, '');
const EMAIL = process.env.E2E_SERVER_EMAIL ?? '';
const PASSWORD = process.env.E2E_SERVER_PASSWORD ?? '';

const panel = (page: Page) => page.locator('.panel.side .server-projects');
const view = (page: Page) => page.locator('.server-view');

/** Signs in with the project list's answer changed by `change`, and opens the overview. */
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
// A list still being asked for when a test ends is nothing to fail it for.
test.afterEach(({ page }) => page.unrouteAll({ behavior: 'ignoreErrors' }));

test('without the right to create projects, none is offered and the empty list says whom to ask', async ({ page }) => {
  await signIn(page, () => ({ projects: [], sessions: [], canCreateProjects: false, serverAdminName: 'Ada Example' }));
  const ask = "Ask a project's Admin to invite you, or ask Ada Example or a server admin to create a project.";
  await expect(view(page).getByText(ask)).toBeVisible();
  await expect(panel(page).getByText(ask)).toBeVisible();
  await expect(page.getByRole('button', { name: 'New project' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Create project' })).toHaveCount(0);
});

test('a server that names no admin still says whom to ask', async ({ page }) => {
  await signIn(page, () => ({ projects: [], sessions: [], canCreateProjects: false }));
  await expect(view(page).getByText("Ask a project's Admin to invite you, or ask a server admin to create a project.")).toBeVisible();
});

test('an older server, which does not say, offers projects to everyone', async ({ page }) => {
  await signIn(page, ({ canCreateProjects: _said, ...list }) => list);
  await expect(panel(page).getByRole('button', { name: 'New project' })).toBeVisible();
  await expect(view(page).getByRole('button', { name: 'New project' })).toBeVisible();
});

test('a refusal takes the form and the offer away once the list is read again', async ({ page }) => {
  let allowed = true;
  await page.route('**/api/projects', async (route) => {
    // The setting was changed after this page read its list.
    allowed = false;
    await route.fulfill({ status: 403, json: { error: 'project_creation_forbidden' } });
  });
  await signIn(page, (list) => ({ ...list, canCreateProjects: allowed }));
  await view(page).getByRole('button', { name: 'New project' }).click();
  await view(page).getByLabel('Project name').fill('Harbour Library');
  await view(page).getByRole('button', { name: 'Create project' }).click();
  // The refusal reads the list again, which takes the form away and says whom to ask.
  await expect(view(page).getByText(/^Ask a project's Admin to invite you/)).toBeVisible();
  await expect(view(page).getByRole('button', { name: 'Create project' })).toHaveCount(0);
  await expect(panel(page).getByRole('button', { name: 'New project' })).toHaveCount(0);
  await expect(view(page).getByRole('button', { name: 'New project' })).toHaveCount(0);
});

test('an open form goes when Refresh finds that projects may no longer be created', async ({ page }) => {
  let allowed = true;
  // One project, so that the reason is not the empty list's.
  const project = { id: 'p-harbour', name: 'Harbour Library', number: null, role: null, createdAt: '2030-01-01T00:00:00.000Z' };
  await signIn(page, () => ({ projects: [project], sessions: [], canCreateProjects: allowed, serverAdminName: 'Ada Example' }));
  await panel(page).getByRole('button', { name: 'New project' }).click();
  await view(page).getByRole('button', { name: 'New project' }).click();
  await expect(page.getByRole('button', { name: 'Create project' })).toHaveCount(2);
  allowed = false;
  await view(page).getByRole('button', { name: 'Refresh' }).click();
  await expect(page.getByRole('button', { name: 'Create project' })).toHaveCount(0);
  const ask = "Ask a project's Admin to invite you, or ask Ada Example or a server admin to create a project.";
  await expect(view(page).getByRole('status').filter({ hasText: ask })).toBeVisible();
  await expect(panel(page).getByRole('status').filter({ hasText: ask })).toBeVisible();
});
