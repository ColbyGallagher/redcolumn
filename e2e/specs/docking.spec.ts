import { expect, IMPERIAL, test, type App } from '../support/app.ts';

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

/** Right-click a panel's rail button and dock it at the bottom. */
async function dockBottom(app: App, id: string, title: string) {
  await railButton(app, id).click({ button: 'right' });
  await app.page.getByRole('menuitem', { name: `Dock ${title} at the Bottom` }).click();
  await expect(bottomTab(app, id)).toHaveCount(1);
}

const leftPanel = (app: App) => app.page.locator('aside.panel.side.left > h2');

test.describe('docked panels and the tabs shown', () => {
  test.beforeEach(async ({ app }) => {
    await app.open('plan.pdf');
  });

  test.afterEach(async ({ app }) => {
    expect(app.errors).toEqual([]);
  });

  test('a Signatures tab that comes forward by itself is checked', async ({ app }) => {
    const { page } = app;
    await dockBottom(app, 'signatures', 'Signatures');
    const savedLayout = () => page.evaluate(() => localStorage.getItem('nb.layout'));
    await expect.poll(savedLayout).toContain('"bottomTab":"signatures"');
    await bottomTab(app, 'markups').click();
    await expect.poll(savedLayout).toContain('"bottomTab":"markups"');
    // Again from the start, so the document's signatures have not been checked yet.
    await page.reload();
    await app.open('plan.pdf');
    await bottomTab(app, 'markups').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Dock Markups on the Left' }).click();
    await expect(bottomTab(app, 'signatures')).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('.bottom-dock .dock-panel')).toBeVisible();
    await expect(page.locator('.bottom-dock .dock-panel')).not.toContainText('Checking…');
  });

  test('Left Panel still opens a panel after the open one is docked at the bottom', async ({ app }) => {
    await app.cmd('window.bookmarks');
    await dockBottom(app, 'bookmarks', 'Bookmarks');
    await expect(leftPanel(app)).toHaveCount(0);
    await app.cmd('window.leftPanel');
    await expect(leftPanel(app)).toBeVisible();
    await expect(leftPanel(app)).not.toContainText('Bookmarks');
  });

  test('closing the last document turns the bottom dock to File Access', async ({ app }) => {
    await dockBottom(app, 'files', 'File Access');
    await bottomTab(app, 'markups').click();
    await app.cmd('file.close');
    await expect(bottomTab(app, 'files')).toHaveAttribute('aria-selected', 'true');
  });

  test('a panel docked at the bottom keeps the side panel styles', async ({ app }) => {
    const { page } = app;
    const panel = page.locator('.bottom-dock .dock-panel');
    await dockBottom(app, 'flags', 'Flags');
    await expect(panel.locator('.empty').first()).toHaveCSS('padding-left', '10px');
    await dockBottom(app, 'layers', 'Layers');
    await expect(panel.locator('.layers')).toHaveCSS('overflow-y', 'hidden');
  });

  test('a bottom tab dropped on the dock it is in stays in place', async ({ app }) => {
    const { page } = app;
    await dockBottom(app, 'bookmarks', 'Bookmarks');
    await dockBottom(app, 'flags', 'Flags');
    await bottomTab(app, 'bookmarks').dragTo(page.locator('.bottom-dock .dock-body'));
    await expect.poll(async () => (await savedDock(app))?.bottom[0]?.tabs).toEqual(['markups', 'bookmarks', 'flags']);
  });

  test('with other panels docked at the bottom, its controls are not named after the Markups list', async ({ app }) => {
    const { page } = app;
    await dockBottom(app, 'bookmarks', 'Bookmarks');
    const split = page.getByRole('separator', { name: 'Resize bottom panel' });
    await expect(split).toBeVisible();
    await split.click();
    await expect(page.getByRole('button', { name: 'Open the bottom panel' })).toBeVisible();
    await page.locator('.statusbar').click({ button: 'right', position: { x: 3, y: 3 } });
    await expect(page.locator('.ctx-root').getByText('Bottom Panel')).toBeVisible();
  });

  test('the menu opens from the keyboard and the Profiles dialog shows Bottom', async ({ app }) => {
    const { page } = app;
    await railButton(app, 'bookmarks').focus();
    await page.keyboard.press('Shift+F10');
    await page.getByRole('menuitem', { name: 'Dock Bookmarks at the Bottom' }).click();
    await bottomTab(app, 'bookmarks').focus();
    await page.keyboard.press('Shift+F10');
    await expect(page.getByRole('menuitem', { name: 'Dock Bookmarks on the Left' })).toBeVisible();
    await page.keyboard.press('Escape');
    await app.cmd('file.manageProfiles');
    const dialog = page.locator('.modal');
    await dialog.getByRole('tab', { name: 'Panels' }).click();
    const side = dialog.locator('.check-tile', { hasText: 'Bookmarks' }).locator('.dock-side');
    await expect(side).toHaveText('Bottom');
    await side.click();
    await expect(side).toHaveText('Left');
    await expect(bottomTab(app, 'bookmarks')).toHaveCount(0);
  });

  test('File Access docked at the bottom shows with a 3D model in front', async ({ app }) => {
    const { page } = app;
    await dockBottom(app, 'files', 'File Access');
    await page.locator('input[type=file][accept*="ifc"]').first().setInputFiles(app.fixture('../../docs/demo-sets/kestrel-road-revA.ifc'));
    await expect(page.locator('.model-view')).toHaveAttribute('data-state', 'ready', { timeout: 90_000 });
    await expect(bottomTab(app, 'files')).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('.bottom-dock .dock-panel')).not.toBeEmpty();
    await expect(bottomTab(app, 'markups')).toHaveCount(0);
  });
});

test.describe('thumbnails on open', () => {
  test.use({ settings: { ...IMPERIAL, showThumbnailsOnOpen: true } });

  test('shows Thumbnails on the left when the panel to stay on has moved to the bottom', async ({ app }) => {
    await app.open('plan.pdf');
    await app.cmd('window.search');
    await dockBottom(app, 'search', 'Search');
    await app.open('sheets.pdf');
    await expect(leftPanel(app)).toContainText('Thumbnails');
    expect(app.errors).toEqual([]);
  });
});
