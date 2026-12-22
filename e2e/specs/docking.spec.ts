import { expect, test, type App } from '../support/app.ts';

// Docking panels at the bottom: as tabs beside the Markups list. Where each panel is docked is kept
// in the profile.

/** The dock tree saved in the active profile. */
const savedDock = (app: App) =>
  app.page.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem('nb.profiles') ?? 'null') as { activeId: string; profiles: { id: string; state: { dock?: { bottom: { tabs: string[] }[] } } }[] } | null;
    return saved?.profiles.find((p) => p.id === saved.activeId)?.state.dock ?? null;
  });

const bottomTab = (app: App, id: string) => app.page.locator(`.bottom-dock [role="tab"][data-bottom-tab="${id}"]`);
const railButton = (app: App, id: string) => app.page.locator(`.rail button[data-panel="${id}"]`);

test.describe('docking panels', () => {
  test.beforeEach(async ({ app }) => {
    await app.open('plan.pdf');
  });

  test.afterEach(async ({ app }) => {
    expect(app.errors).toEqual([]);
  });

  test('a panel docked at the bottom is a tab beside the Markups list, stays there after a reload, and Reset Layout sends it back', async ({ app }) => {
    const { page } = app;
    await app.cmd('window.measurements');
    await railButton(app, 'measurements').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Dock Measurements at the Bottom' }).click();
    await expect(bottomTab(app, 'measurements')).toHaveAttribute('aria-selected', 'true');
    await expect(bottomTab(app, 'markups')).toHaveAttribute('aria-selected', 'false');
    await expect(railButton(app, 'measurements')).toHaveCount(0);
    await expect(page.locator('.bottom-dock .dock-panel')).not.toBeEmpty();
    await expect.poll(async () => (await savedDock(app))?.bottom[0]?.tabs).toEqual(['markups', 'measurements']);
    await expect.poll(async () => (await app.command('window.measurements')).checked).toBe(true);
    await bottomTab(app, 'markups').click();
    await expect(page.locator('.bottom-dock .dock-panel')).toHaveCount(0);
    await page.reload();
    await app.open('plan.pdf');
    await expect(bottomTab(app, 'measurements')).toHaveCount(1);
    // Window > Measurements comes to its tab at the bottom.
    await app.cmd('window.measurements');
    await expect(bottomTab(app, 'measurements')).toHaveAttribute('aria-selected', 'true');
    await app.cmd('window.resetLayout');
    await expect(bottomTab(app, 'measurements')).toHaveCount(0);
    await expect(page.locator('.rail.left button[data-panel="measurements"]')).toHaveCount(1);
  });

  test('a rail button dragged onto the bottom dock docks the panel there, and its tab moves it back', async ({ app }) => {
    const { page } = app;
    await page.locator('.rail.left button[data-panel="bookmarks"]').dragTo(page.locator('.bottom-dock .dock-body'));
    await expect(bottomTab(app, 'bookmarks')).toHaveAttribute('aria-selected', 'true');
    await expect(railButton(app, 'bookmarks')).toHaveCount(0);
    await bottomTab(app, 'bookmarks').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Dock Bookmarks on the Right' }).click();
    await expect(page.locator('aside.panel.side.right > h2')).toContainText('Bookmarks');
    await expect(bottomTab(app, 'bookmarks')).toHaveCount(0);
  });

  test('the Markups list docked on a side goes back to the bottom as a tab', async ({ app }) => {
    const { page } = app;
    await bottomTab(app, 'markups').dragTo(page.locator('.rail.left'));
    await expect(page.locator('aside.panel.side.left > h2')).toContainText('Markups');
    await expect(page.locator('.bottom-dock')).toHaveCount(0);
    await railButton(app, 'markups').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Dock Markups at the Bottom' }).click();
    await expect(bottomTab(app, 'markups')).toHaveAttribute('aria-selected', 'true');
    await expect(railButton(app, 'markups')).toHaveCount(0);
  });
});
