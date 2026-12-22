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
    await dialog.getByLabel('Find a command').fill('Show Grid');
    await dialog.getByRole('listbox', { name: 'Commands', exact: true }).selectOption('view.grid');
    await dialog.getByRole('button', { name: 'Add to Quick Access' }).click();
    const qatList = dialog.getByRole('listbox', { name: 'Quick Access Toolbar commands' });
    await qatList.selectOption('edit.undo');
    await dialog.getByRole('button', { name: 'Remove' }).first().click();
    await qatList.selectOption('view.grid');
    await dialog.getByRole('button', { name: 'Move Up' }).first().click();
    await expect.poll(() => qatIds(app)).toEqual(['file.save', 'edit.redo', 'view.grid', 'file.print']);

    // Ribbon: hide Clipboard on Home, move Select before History, and add Show Grid to My Commands.
    await dialog.getByRole('combobox', { name: 'Tab', exact: true }).selectOption('home');
    const groupsList = dialog.getByRole('listbox', { name: 'Groups on this tab' });
    await groupsList.selectOption('Clipboard');
    await dialog.getByRole('button', { name: 'Hide Group' }).click();
    await groupsList.selectOption('Select');
    await dialog.getByRole('button', { name: 'Move the group left' }).click();
    await dialog.getByRole('button', { name: 'Add to My Commands' }).click();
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
    await dialog.getByRole('button', { name: 'Reset Ribbon' }).click();
    await dialog.getByRole('button', { name: 'Done' }).click();
    await expect.poll(() => qatIds(app)).toEqual(['file.save', 'edit.undo', 'edit.redo', 'file.print']);
    await expect.poll(async () => (await groupIds(app)).slice(0, 3)).toEqual(['Clipboard', 'History', 'Select']);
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
