import { expect, test, type App } from '../support/app.ts';

// Copy File Path in a document tab's right-click menu (issue #733). Only the desktop app knows paths.
const openTabMenu = (app: App) => app.page.locator('.doc-tab').first().click({ button: 'right' });

test('the web app offers Copy File Name but not a path it cannot know', async ({ app }) => {
  test.skip(app.kind !== 'web', 'the desktop app has the path');
  await app.open('plan.pdf');
  await openTabMenu(app);
  await expect(app.page.getByRole('menuitem', { name: 'Copy File Name' })).toBeVisible();
  await expect(app.page.getByRole('menuitem', { name: 'Copy File Path' })).toHaveCount(0);
});

test('the desktop app copies the full path of the file the tab was opened from', async ({ app }) => {
  test.skip(app.kind !== 'desktop', 'the browser never gives the app a path');
  const file = app.fixture('plan.pdf');
  await app.answerOpenDialog(file);
  await app.cmd('file.open');
  await expect.poll(async () => (await app.documents()).length).toBe(1);

  await openTabMenu(app);
  await app.page.getByRole('menuitem', { name: 'Copy File Path' }).click();
  await expect.poll(() => app.page.evaluate(() => navigator.clipboard.readText())).toBe(file);
  expect(app.errors).toEqual([]);
});
