import { expect, test, type App } from '../support/app.ts';

import { escapeRegExp } from '../../scripts/lib/safe-node.mjs';

// The Window menu: each panel command brings its panel up (with its title) and is ticked while it
// shows; the side, bottom and toolbar commands show and hide their part of the window.

/** Side panels by command, with the title their panel shows (MenuBar.tsx leftTitles). */
const SIDE_PANELS: [string, string][] = [
  ['window.files', 'File Access'],
  ['window.pages', 'Thumbnails'],
  ['window.properties', 'Properties'],
  ['window.measurements', 'Measurements'],
  ['window.spaces', 'Spaces'],
  ['window.signatures', 'Signatures'],
  ['window.search', 'Search'],
  ['window.forms', 'Forms'],
  ['window.sets', 'Sets'],
];

const sideTitles = (app: App) => app.page.locator('aside.panel.side > h2');
const checked = async (app: App, id: string) => (await app.command(id)).checked;

test.describe('window menu', () => {
  test.beforeEach(async ({ app }) => {
    await app.open('plan.pdf');
  });

  test.afterEach(async ({ app }) => {
    expect(app.errors).toEqual([]);
  });

  for (const [id, title] of SIDE_PANELS) {
    test(`${id} shows the ${title} panel`, async ({ app }) => {
      await app.cmd(id);
      await expect(sideTitles(app).filter({ hasText: new RegExp(`^${escapeRegExp(title)}`) })).toBeVisible();
      await expect.poll(() => checked(app, id)).toBe(true);
    });
  }

  test('window.projects shows the Collaborate panel, and searching “projects” finds it', async ({ app }) => {
    await app.cmd('window.projects');
    await expect.poll(() => checked(app, 'window.projects')).toBe(true);
    const rail = app.page.locator('.rail').getByRole('button', { name: /^Collaborate/ });
    await expect(rail).toBeVisible();
    await app.cmd('help.commands');
    const palette = app.page.getByRole('dialog');
    await palette.locator('input').first().fill('projects');
    await expect(palette.getByRole('option', { name: /Collaborate/ })).toBeVisible();
    await app.page.keyboard.press('Escape');
  });

  test('window.sessions shows the Sessions panel', async ({ app }) => {
    // It draws its own header in the app's colours (the panel's title row is hidden).
    await app.cmd('window.sessions');
    await expect.poll(() => checked(app, 'window.sessions')).toBe(true);
    await expect(app.page.locator('aside.panel.side.rc-chrome').filter({ has: app.page.locator('h2', { hasText: /^Sessions/ }) })).toBeVisible();
  });

  test('window.layers shows the Layers panel', async ({ app }) => {
    // Its title row is hidden: the panel has its own header.
    await app.cmd('window.layers');
    await expect.poll(() => checked(app, 'window.layers')).toBe(true);
    await expect(app.page.locator('aside.panel.side').filter({ has: app.page.locator('h2', { hasText: /^Layers/ }) })).toBeVisible();
  });

  test('window.markups and window.links pick the bottom panel’s tab', async ({ app }) => {
    await app.cmd('window.markups');
    await expect.poll(() => checked(app, 'window.markups')).toBe(true);
    expect(await checked(app, 'window.links')).toBe(false);
    await expect(app.page.locator('.bottom-dock [role="tab"][aria-selected="true"]')).toHaveText(/Markups/);
    await app.cmd('window.links');
    await expect.poll(() => checked(app, 'window.links')).toBe(true);
    expect(await checked(app, 'window.markups')).toBe(false);
    expect(await checked(app, 'window.bottomPanel')).toBe(true);
    await expect(app.page.locator('.bottom-dock [role="tab"][aria-selected="true"]')).toHaveText(/Links/);
  });

  test('window.leftPanel, window.rightPanel and window.bottomPanel show and hide their side', async ({ app }) => {
    await app.cmd('window.files');
    const left = app.page.locator('aside.panel.side.left');
    await expect(left).toBeVisible();
    await app.cmd('window.leftPanel');
    await expect(left).toHaveCount(0);
    expect(await checked(app, 'window.leftPanel')).toBe(false);
    await app.cmd('window.leftPanel');
    await expect(left).toBeVisible();
    expect(await checked(app, 'window.leftPanel')).toBe(true);

    // The right side has no panels until one is docked there (the rail's right-click menu).
    expect((await app.command('window.rightPanel')).enabled).toBe(false);
    await app.page.locator('nav.rail [data-panel="search"]').click({ button: 'right' });
    await app.page.getByRole('menuitem', { name: 'Dock Search on the Right' }).click();
    const right = app.page.locator('aside.panel.side.right');
    await expect(right.locator('h2', { hasText: /^Search/ })).toBeVisible();
    expect(await checked(app, 'window.rightPanel')).toBe(true);
    await app.cmd('window.rightPanel');
    await expect(right).toHaveCount(0);
    expect(await checked(app, 'window.rightPanel')).toBe(false);
    await app.cmd('window.rightPanel');
    await expect(right.locator('h2', { hasText: /^Search/ })).toBeVisible();

    const bottom = await checked(app, 'window.bottomPanel');
    const dock = app.page.locator('.bottom-dock');
    await expect(dock).toHaveCount(bottom ? 1 : 0);
    await app.cmd('window.bottomPanel');
    await expect.poll(() => checked(app, 'window.bottomPanel')).toBe(!bottom);
    await expect(dock).toHaveCount(bottom ? 0 : 1);
    await app.cmd('window.bottomPanel');
    await expect.poll(() => checked(app, 'window.bottomPanel')).toBe(bottom);
    await expect(dock).toHaveCount(bottom ? 1 : 0);
  });

  test('window.panels hides every panel, then shows them again', async ({ app }) => {
    await app.cmd('window.files');
    await expect(app.page.locator('aside.panel.side.left')).toBeVisible();
    await app.cmd('window.panels');
    await expect(app.page.locator('aside.panel.side')).toHaveCount(0);
    await expect.poll(() => checked(app, 'window.leftPanel')).toBe(false);
    expect(await checked(app, 'window.rightPanel')).toBe(false);
    expect(await checked(app, 'window.bottomPanel')).toBe(false);
    await app.cmd('window.panels');
    await expect(app.page.locator('aside.panel.side.left')).toBeVisible();
    await expect.poll(() => checked(app, 'window.leftPanel')).toBe(true);
    expect(await checked(app, 'window.bottomPanel')).toBe(true);
  });

  test('window.toolbar hides and shows the tools toolbar', async ({ app }) => {
    const shapes = app.page.getByRole('group', { name: 'Shapes' });
    await expect(shapes).toBeVisible();
    expect(await checked(app, 'window.toolbar')).toBe(true);
    await app.cmd('window.toolbar');
    await expect(shapes).toBeHidden();
    expect(await checked(app, 'window.toolbar')).toBe(false);
    await app.cmd('window.toolbar');
    await expect(shapes).toBeVisible();
  });
});
