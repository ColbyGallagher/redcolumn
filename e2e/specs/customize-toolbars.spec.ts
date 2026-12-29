import { expect, test, type App } from '../support/app.ts';

// Customize Toolbars: the Quick Access Toolbar's commands (add, remove, reorder, reset) and the
// ribbon's groups (hide, reorder) and added commands, kept in the profile across a reload.

const qatIds = (app: App) => app.page.locator('.qat [data-qat-command]').evaluateAll((els) => els.map((el) => (el as HTMLElement).dataset.qatCommand));
const groupIds = (app: App) => app.page.locator('.rb-body > .rb-group[data-ribbon-group]').evaluateAll((els) => els.map((el) => (el as HTMLElement).dataset.ribbonGroup));

test.describe('customize toolbars', () => {
  test.use({ toolbar: 'ribbon' });

  test('the Quick Access Toolbar and the ribbon are customised from the keyboard, kept after a reload, and reset', async ({ app }) => {
    const { page } = app;
    await app.open('plan.pdf');
    // A new profile starts with Save, Undo, Redo and Print.
    await expect.poll(() => qatIds(app)).toEqual(['file.save', 'edit.undo', 'edit.redo', 'file.print']);

    await app.cmd('window.customizeToolbars');
    const dialog = page.getByRole('dialog', { name: 'Customize Toolbars' });
    // The commands are picked with the real mouse: a redraw during the press once put the old choice back.
    await dialog.getByRole('tab', { name: 'Quick Access Toolbar' }).click();
    await dialog.getByLabel('Find a command').fill('Show Grid');
    const commands = dialog.getByRole('listbox', { name: 'Commands', exact: true });
    const showGrid = commands.getByRole('option', { name: 'Show Grid (View)' });
    await showGrid.click();
    await expect(showGrid).toHaveAttribute('aria-selected', 'true');
    await dialog.getByRole('button', { name: 'Add >>' }).click();
    const qatList = dialog.getByRole('listbox', { name: 'Quick Access Toolbar commands' });
    await qatList.getByRole('option', { name: 'Undo (Edit)' }).click();
    await dialog.getByRole('button', { name: '<< Remove' }).click();
    await qatList.getByRole('option', { name: 'Show Grid (View)' }).click();
    await dialog.getByRole('button', { name: 'Move Up' }).click();
    await expect.poll(() => qatIds(app)).toEqual(['file.save', 'edit.redo', 'view.grid', 'file.print']);

    // Ribbon: hide Clipboard on Home, move Select before History, and add Show Grid to My Commands.
    await dialog.getByRole('tab', { name: 'Customize Ribbon' }).click();
    const tree = dialog.getByRole('tree', { name: 'Ribbon tabs and groups' });
    const clipboard = tree.getByRole('treeitem', { name: 'Clipboard' });
    await clipboard.locator('.ct-check').click();
    await expect(clipboard).toHaveAttribute('aria-checked', 'false');
    await tree.getByRole('treeitem', { name: 'Select' }).click();
    await dialog.getByRole('button', { name: 'Move Up' }).click();
    // A tab is hidden the same way, except Home.
    await tree.getByRole('treeitem', { name: 'Takeoff' }).locator('.ct-check').click();
    await expect(page.locator('[data-ribbon-tab="takeoff"]')).toHaveCount(0);
    await tree.getByRole('treeitem', { name: 'Home' }).locator('.ct-check').click();
    await expect(page.locator('[data-ribbon-tab="home"]')).toHaveCount(1);
    await tree.getByRole('treeitem', { name: 'Home' }).click();
    await dialog.getByLabel('Find a command').fill('Show Grid');
    await showGrid.click();
    await dialog.getByRole('button', { name: 'Add >>' }).click();
    await dialog.getByRole('button', { name: 'Done' }).click();
    await expect(dialog).toHaveCount(0);

    await page.locator('[data-ribbon-tab="home"]').click();
    const expectGroups = async () => {
      const ids = await groupIds(app);
      expect(ids).not.toContain('Clipboard');
      expect(ids.indexOf('Select')).toBeLessThan(ids.indexOf('History'));
      expect(ids.at(-1)).toBe('My Commands');
    };
    await expect.poll(async () => (await groupIds(app)).includes('My Commands')).toBe(true);
    await expectGroups();

    // The Quick Access button runs its command.
    expect((await app.command('view.grid')).checked).toBeFalsy();
    await page.getByRole('button', { name: 'Show Grid (Quick Access Toolbar)' }).click();
    await expect.poll(async () => (await app.command('view.grid')).checked).toBe(true);
    await expect(page.getByRole('button', { name: 'Show Grid (Quick Access Toolbar)' })).toHaveAttribute('aria-pressed', 'true');

    await page.reload();
    await app.open('plan.pdf');
    await expect.poll(() => qatIds(app)).toEqual(['file.save', 'edit.redo', 'view.grid', 'file.print']);
    await page.locator('[data-ribbon-tab="home"]').click();
    await expect.poll(async () => (await groupIds(app)).includes('My Commands')).toBe(true);
    await expectGroups();

    // Right-click a ribbon button: put it on the Quick Access Toolbar.
    await page.locator('.rb-body [data-ribbon-command="edit.selectAll"]').first().click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Add Select All to the Quick Access Toolbar' }).click();
    await expect.poll(() => qatIds(app)).toEqual(['file.save', 'edit.redo', 'view.grid', 'file.print', 'edit.selectAll']);
    // Right-click a Quick Access button: take it off.
    await page.locator('.qat [data-qat-command="view.grid"]').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Remove Show Grid from the Quick Access Toolbar' }).click();
    await expect.poll(() => qatIds(app)).toEqual(['file.save', 'edit.redo', 'file.print', 'edit.selectAll']);

    // Reset both.
    await page.getByRole('button', { name: 'Customize Quick Access Toolbar' }).click();
    await dialog.getByRole('button', { name: 'Reset Quick Access' }).click();
    await dialog.getByRole('tab', { name: 'Customize Ribbon' }).click();
    await dialog.getByRole('button', { name: 'Reset Ribbon' }).click();
    await dialog.getByRole('button', { name: 'Done' }).click();
    await expect.poll(() => qatIds(app)).toEqual(['file.save', 'edit.undo', 'edit.redo', 'file.print']);
    await expect.poll(async () => (await groupIds(app)).slice(0, 3)).toEqual(['Clipboard', 'History', 'Select']);
  });

  test('a command is put on a shortcut and on a Quick Tools key from a right-click', async ({ app }) => {
    const { page } = app;
    await app.open('plan.pdf');
    const column = page.getByRole('complementary', { name: 'Quick Tools' });
    await column.locator('.quick-slot').nth(3).click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Set a Command to 3…' }).click();
    const dialog = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
    await dialog.getByLabel('Search shortcuts').fill('Show Grid');
    await dialog.getByRole('button', { name: 'Show Grid', exact: true }).click();
    await expect(dialog).toHaveCount(0);

    await expect(column.getByRole('button', { name: /Show Grid|3/ })).toBeVisible();
    expect((await app.command('view.grid')).checked).toBeFalsy();
    await page.keyboard.press('3');
    await expect.poll(async () => (await app.command('view.grid')).checked).toBe(true);

    await column.locator('.quick-slot').nth(3).click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Remove the Command from 3' }).click();
    await expect(column.locator('.quick-command')).toHaveCount(0);

    // On the keyboard page, a row's right-click menu records its new shortcut.
    await app.cmd('file.shortcuts');
    await dialog.getByLabel('Search shortcuts').fill('Show Grid');
    await dialog.locator('.shortcut-row', { hasText: 'Show Grid' }).click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Set a Shortcut…' }).click();
    await expect(dialog.getByRole('button', { name: 'Press keys…' })).toBeFocused();
    await page.keyboard.press('4');
    await expect(dialog.locator('.shortcut-row', { hasText: 'Show Grid' }).locator('kbd', { hasText: /^4$/ })).toBeVisible();
  });

  test('Window > Quick Access Toolbar hides and shows it', async ({ app }) => {
    await expect(app.page.getByRole('toolbar', { name: 'Quick Access Toolbar' })).toHaveCount(1);
    await app.cmd('window.quickAccess');
    await expect(app.page.getByRole('toolbar', { name: 'Quick Access Toolbar' })).toHaveCount(0);
    expect((await app.command('window.quickAccess')).checked).toBe(false);
    await app.cmd('window.quickAccess');
    await expect(app.page.getByRole('toolbar', { name: 'Quick Access Toolbar' })).toHaveCount(1);
  });

  test("a profile's own Quick Access Toolbar comes with it", async ({ app }) => {
    await app.page.evaluate(() => {
      localStorage.setItem(
        'nb.profiles',
        JSON.stringify({
          profiles: [
            { id: 'a', name: 'Estimating', state: { quickAccess: ['view.grid'] } },
            { id: 'b', name: 'Review', state: {} },
          ],
          activeId: 'a',
        }),
      );
    });
    await app.page.reload();
    await expect.poll(() => qatIds(app)).toEqual(['view.grid']);
  });
});
