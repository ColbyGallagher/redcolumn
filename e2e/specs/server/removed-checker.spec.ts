// Removing somebody who is named to check what leaves a side: the confirmation says which checks
// they are named on and which would have nobody, and the process settings say so afterwards, with a
// way to name somebody else.
// Skipped unless E2E_SERVER_URL names a server; see server-documents.spec.ts for how to run it.
import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext } from '@playwright/test';

const SERVER = process.env.E2E_SERVER_URL?.replace(/\/$/, '');
const EMAIL = process.env.E2E_SERVER_EMAIL ?? '';
const PASSWORD = process.env.E2E_SERVER_PASSWORD ?? '';

/** A request to the server's API as the signed-in page or a new person would send it. */
async function send(request: APIRequestContext, method: 'get' | 'post' | 'put', path: string, data?: unknown) {
  const res = await request[method](`${SERVER}${path}`, { headers: { origin: SERVER! }, ...(data === undefined ? {} : { data }) });
  expect(res.ok(), `${method} ${path}: ${res.status()} ${await res.text()}`).toBe(true);
  return res.json();
}

test('warns before a named checker is removed, and shows the check with nobody afterwards', async ({ browser, page }) => {
  test.skip(!SERVER, 'E2E_SERVER_URL is not set');
  const project = `Tram Depot ${randomUUID().slice(0, 6)}`;

  await page.goto(`${SERVER}/`);
  await page.getByLabel('Email').fill(EMAIL);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('button', { name: 'New project' })).toBeVisible();

  // Two sides, set up through the API: a designer and a checker on one, the admin on the other.
  const made = await send(page.request, 'post', '/api/projects', { name: project });
  const projectPath = `/api/projects/${made.project.id}`;
  const ids: string[] = [];
  for (const name of ['Cy Checker', 'Dee Author']) {
    const { token } = await send(page.request, 'post', `${projectPath}/invites`, { role: 'reviewer' });
    const context = await browser.newContext();
    const email = `${name.split(' ')[0]!.toLowerCase()}.${randomUUID().slice(0, 8)}@example.test`;
    const { user } = await send(context.request, 'post', `/api/invites/${token}/accept`, { email, name, password: 'walkthrough-pass-1' });
    ids.push(user.id);
    await context.close();
  }
  const [cy, dee] = ids;
  const view = await send(page.request, 'get', `${projectPath}/process`);
  const team = view.settings.lanes[0];
  const designers = team.members.filter((m: { id: string }) => m.id === cy || m.id === dee);
  team.members = team.members.filter((m: { id: string }) => m.id !== cy && m.id !== dee);
  view.settings.lanes.push({ id: 'new-side-1', name: 'Design', members: designers });
  view.settings.gates = [
    { id: 'new-route-1', name: 'Design to Team', fromLaneId: 'new-side-1', toLaneIds: [team.id], itemKinds: ['comment', 'response'], requiresCheck: true, checkers: [{ kind: 'user', id: cy }] },
    { id: 'new-route-2', name: 'Team to Design', fromLaneId: team.id, toLaneIds: ['new-side-1'], itemKinds: ['comment', 'response'], requiresCheck: false },
  ];
  await send(page.request, 'put', `${projectPath}/process`, { settings: view.settings, baseVersion: view.version });

  await page.reload();
  await page.locator('.server-project-row', { hasText: project }).click();
  await page.getByRole('button', { name: 'Members', exact: true }).click();
  const members = page.getByRole('dialog', { name: 'Members' });
  await members.locator('li', { hasText: 'Cy Checker' }).getByRole('button', { name: 'Remove' }).click();

  const confirm = page.getByRole('dialog', { name: 'Confirm access changes' });
  await expect(confirm.getByRole('region', { name: 'They are a named checker on' })).toContainText('Design to Team (General review)');
  await expect(confirm.getByRole('region', { name: 'Steps left with no checker' })).toContainText('Design to Team (General review)');
  await confirm.getByRole('button', { name: 'Confirm changes' }).click();
  await expect(confirm).toBeHidden();
  await expect(members.locator('li', { hasText: 'Cy Checker' })).toHaveCount(0);
  await members.getByRole('button', { name: 'Close' }).click();

  await page.getByRole('tab', { name: 'Process' }).click();
  const problem = page.getByRole('alert').filter({ hasText: 'needs a check, but nobody can do it' });
  await expect(problem).toContainText('Design to Team');
  await page.locator('summary', { hasText: 'Advanced' }).click();
  await page.getByRole('group', { name: /^Who checks Design/ }).getByLabel('Dee Author').check();
  await expect(problem).toHaveCount(0);
  await page.getByRole('button', { name: 'Save changes' }).click();
  // The save goes straight through, or asks to be confirmed first.
  const saving = page.getByRole('dialog', { name: 'Confirm access changes' });
  await expect.poll(async () => {
    if (await saving.isVisible()) await saving.getByRole('button', { name: 'Confirm changes' }).click();
    const { settings } = await send(page.request, 'get', `${projectPath}/process`);
    return settings.gates.find((g: { name: string }) => g.name === 'Design to Team').checkers;
  }).toEqual([{ kind: 'user', id: dee }]);
});
