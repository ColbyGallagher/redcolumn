import { expect, test, type App } from '../support/app.ts';

// Docking panels: a side, the bottom dock (as tabs beside the Markups list), stacks below a side's
// panel, and a window of their own. Where each panel is docked is kept in the profile.

/** The dock tree saved in the active profile. */
const savedDock = (app: App) =>
  app.page.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem('nb.profiles') ?? 'null') as { activeId: string; profiles: { id: string; state: { dock?: { left: { tabs: string[] }[]; right: { tabs: string[] }[]; bottom: { tabs: string[] }[]; floating: string[] } } }[] } | null;
    return saved?.profiles.find((p) => p.id === saved.activeId)?.state.dock ?? null;
  });

const bottomTab = (app: App, id: string) => app.page.locator(`.bottom-dock [role="tab"][data-bottom-tab="${id}"]`);

test.describe('docking panels', () => {
  test('a panel docked at the bottom from its Move menu is a tab beside the Markups list, and stays there after a reload', async ({ app }) => {
    const { page } = app;
    await app.open('plan.pdf');
    await app.cmd('window.measurements');
    await expect(page.locator('aside.panel.side.left > h2')).toContainText('Measurements');
    // From the keyboard: the Move button opens the menu with its first choice focused.
    await page.getByRole('button', { name: 'Move Measurements' }).focus();
    await page.keyboard.press('Enter');
    await page.getByRole('menuitem', { name: 'Dock Measurements at the Bottom' }).click();
    await expect(bottomTab(app, 'measurements')).toHaveAttribute('aria-selected', 'true');
    await expect(bottomTab(app, 'markups')).toHaveAttribute('aria-selected', 'false');
    await expect(page.locator('.rail button[data-panel="measurements"]')).toHaveCount(0);
    await expect(page.locator('.bottom-dock .dock-body')).not.toBeEmpty();
    await expect.poll(async () => (await savedDock(app))?.bottom[0]?.tabs).toEqual(['markups', 'measurements']);
    // The Markups tab is still the list.
    await bottomTab(app, 'markups').click();
    await expect(page.locator('.bottom-dock .dock-body .markups, .bottom-dock .dock-body table')).not.toHaveCount(0);
    await page.reload();
    await app.open('plan.pdf');
    await expect(bottomTab(app, 'measurements')).toHaveCount(1);
    // Window > Measurements comes to its tab at the bottom.
    await app.cmd('window.measurements');
    await expect(bottomTab(app, 'measurements')).toHaveAttribute('aria-selected', 'true');
    // Reset Layout sends it back to its side.
    await app.cmd('window.resetLayout');
    await expect(bottomTab(app, 'measurements')).toHaveCount(0);
    await expect(page.locator('.rail.left button[data-panel="measurements"]')).toHaveCount(1);
  });

  test('dragging a rail button onto the bottom dock docks the panel there', async ({ app }) => {
    const { page } = app;
    await app.open('plan.pdf');
    await page.locator('.rail.left button[data-panel="bookmarks"]').dragTo(page.locator('.bottom-dock .dock-body'));
    await expect(bottomTab(app, 'bookmarks')).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('.rail.left button[data-panel="bookmarks"]')).toHaveCount(0);
  });

  test('panels stacked below the left panel show as tabs, collapse, resize from the keyboard, and are kept', async ({ app }) => {
    const { page } = app;
    await app.open('plan.pdf');
    await app.cmd('window.arrangePanels');
    const dialog = page.getByRole('dialog', { name: 'Arrange Panels' });
    await dialog.getByLabel('Where Properties goes').selectOption('belowLeft');
    await dialog.getByLabel('Where Bookmarks goes').selectOption('belowLeft');
    // Up and Down change the order among neighbours: Bookmarks goes before Properties.
    await dialog.getByRole('button', { name: 'Move Bookmarks up' }).click();
    await dialog.getByRole('button', { name: 'Done' }).click();
    await app.cmd('document.thumbnails');
    const stack = page.locator('aside.panel.side.left > section.dock-stack');
    await expect(stack).toHaveCount(1);
    const tabs = stack.getByRole('tab');
    await expect(tabs).toHaveText(['Bookmarks', 'Properties']);
    // The main panel (Thumbnails) shows above the stack.
    await expect(page.locator('aside.panel.side.left > h2')).toContainText('Thumbnails');
    await stack.getByRole('tab', { name: 'Properties' }).click();
    await expect(stack.getByRole('tab', { name: 'Properties' })).toHaveAttribute('aria-selected', 'true');
    // Resize from the keyboard: Up makes the stack 5% taller.
    const split = stack.getByRole('separator', { name: 'Resize the stacked panels' });
    await expect(split).toHaveAttribute('aria-valuenow', '40');
    await split.focus();
    await page.keyboard.press('ArrowUp');
    await expect(split).toHaveAttribute('aria-valuenow', '45');
    await stack.getByRole('button', { name: 'Collapse the stacked panels' }).click();
    await expect(stack.locator('.dock-stack-body')).toHaveCount(0);
    await expect.poll(async () => (await savedDock(app))?.left[1]).toEqual({ tabs: ['bookmarks', 'properties'], active: 'properties', collapsed: true, size: 0.45 });
    await page.reload();
    await app.open('plan.pdf');
    await app.cmd('document.thumbnails');
    await expect(stack.getByRole('tab')).toHaveText(['Bookmarks', 'Properties']);
    await stack.getByRole('button', { name: 'Expand the stacked panels' }).click();
    await expect(stack.locator('.dock-stack-body')).toHaveCount(1);
    // Window > Bookmarks brings its tab forward in the stack.
    await app.cmd('window.bookmarks');
    await expect(stack.getByRole('tab', { name: 'Bookmarks' })).toHaveAttribute('aria-selected', 'true');
  });

  test('a panel opened in its own window stays live and comes back when the window closes', async ({ app }) => {
    const { page } = app;
    await app.open('plan.pdf');
    await app.cmd('window.bookmarks');
    await page.getByRole('button', { name: 'Move Bookmarks' }).click();
    await page.getByRole('menuitem', { name: 'Open Bookmarks in Its Own Window' }).click();
    // The window that stays open (in development React opens, closes and opens it again).
    const windows = () => page.context().pages().filter((p) => p !== page && !p.isClosed());
    await expect.poll(async () => (await Promise.all(windows().map((p) => p.locator('[data-popout-panel="bookmarks"]').count()))).some(Boolean)).toBe(true);
    const popup = windows().at(-1)!;
    await expect(page.locator('aside.panel.side.left .popout-note')).toContainText('Bookmarks is open in its own window.');
    await expect.poll(async () => (await savedDock(app))?.floating).toEqual(['bookmarks']);
    // The panel in the window is the app's own: adding a bookmark in the app shows there.
    await app.cmd('document.addBookmark');
    await expect(popup.locator('[data-popout-panel="bookmarks"]')).toContainText('Page 1');
    await popup.close();
    await expect(page.locator('aside.panel.side.left .popout-note')).toHaveCount(0);
    await expect.poll(async () => (await savedDock(app))?.floating).toEqual([]);
  });
});
