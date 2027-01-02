// Where this computer can host, Live Sessions and Projects in shared folders are shown only to
// somebody who already has one here, as the older way of sharing. Hosting is offered by a stand-in
// for the desktop bridge (support/hostFake.ts).
import { expect, test, type App } from '../support/app.ts';
import { installFakeHost } from '../support/hostFake.ts';

test.beforeEach(({ app }) => {
  test.skip(app.kind === 'web', 'sessions and folder Projects belong to the desktop app');
});

test.afterEach(async ({ app }) => {
  expect(app.errors).toEqual([]);
});

const rail = (app: App, name: RegExp) => app.page.getByRole('navigation', { name: 'Panels' }).getByRole('button', { name });
const ids = async (app: App) => (await app.commands()).map((c) => c.id);
const note = (app: App) => app.page.locator('.panel.side').getByRole('heading', { name: 'The older way of sharing' });

test('where hosting is not offered, both are as before', async ({ app }) => {
  expect(await ids(app)).toContain('window.sessions');
  await rail(app, /^Sessions/).click();
  await app.page.getByRole('button', { name: 'New session' }).click();
  await expect(app.page.getByRole('menuitem', { name: 'Start session' })).toBeVisible();
  await expect(note(app)).toHaveCount(0);
});

test('somebody with neither is shown neither: no panel, command or way to start one', async ({ app }) => {
  await installFakeHost(app);
  expect(await ids(app)).not.toContain('window.sessions');
  await expect(rail(app, /^Sessions/)).toHaveCount(0);
  await rail(app, /^Collaborate/).click();
  await expect(app.page.getByRole('button', { name: 'Start hosting on this computer' })).toBeVisible();
  await expect(app.page.getByRole('heading', { name: 'All Projects' })).toHaveCount(0);
  await expect(app.page.getByText('Projects are made on a server.', { exact: false })).toBeVisible();
});

test('somebody who has one still sees it, named as the older way, and cannot start another', async ({ app }) => {
  await app.page.evaluate(() => {
    localStorage.setItem('nb.studio.recent', JSON.stringify([{ backend: 'folder', id: 'folder-1', name: 'Alpha review', joinedAt: 1 }]));
    localStorage.setItem('nb.projects.known', JSON.stringify([{ id: 'local-1', name: 'Bravo drawings' }]));
  });
  await installFakeHost(app);

  await rail(app, /^Sessions/).click();
  await expect(note(app)).toBeVisible();
  await app.page.getByRole('tab', { name: 'Not Joined (1)' }).click();
  await expect(app.page.getByText('Alpha review')).toBeVisible();
  await app.page.getByRole('button', { name: 'New session' }).click();
  await expect(app.page.getByRole('menuitem', { name: 'Join session…' })).toBeVisible();
  await expect(app.page.getByRole('menuitem', { name: 'Start session' })).toHaveCount(0);
  await app.page.keyboard.press('Escape');

  await rail(app, /^Collaborate/).click();
  await expect(note(app)).toBeVisible();
  await app.page.getByRole('tab', { name: /^Not Joined/ }).click();
  await expect(app.page.getByText('Bravo drawings')).toBeVisible();
  await app.page.getByRole('button', { name: 'New project' }).click();
  await expect(app.page.getByRole('menuitem', { name: 'Open a project folder on this computer…' })).toBeVisible();
  await expect(app.page.getByRole('menuitem', { name: /^New project/ })).toHaveCount(0);
});
