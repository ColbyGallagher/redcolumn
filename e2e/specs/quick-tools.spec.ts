import { expect, test } from '../support/app.ts';

// Quick Tools: a column beside the page with one slot per key (` then 1 to 9 and 0). A tool dragged to
// the slot for key 3 runs when 3 is pressed, unless the key is typed into a text field.

test.describe('quick tools', () => {
  test.use({ toolbar: 'ribbon' });

  test('a tool on key 3 arms with the key, and not while typing in a text field', async ({ app }) => {
    const { page } = app;
    await app.open('plan.pdf');

    // A rectangle, added to the Quick Tools set from its right-click menu: it takes the first free slot (key `).
    await app.tool('rect');
    await app.drag([600, 450], [650, 500]);
    await app.tool('select');
    const c = await app.at([625, 450]);
    await page.mouse.click(c.x, c.y, { button: 'right' });
    await page.getByRole('menuitem', { name: 'Add to Tool Library' }).hover();
    await page.getByRole('menuitem', { name: 'Quick Tools', exact: true }).click();

    // Drag it from that slot to the empty one for key 3.
    const column = page.getByRole('complementary', { name: 'Quick Tools' });
    const tool = column.locator('.quick-tool');
    await expect(tool).toHaveCount(1);
    await expect(tool.locator('.tool-quickkey')).toHaveText('`');
    await tool.dragTo(column.locator('.quick-slot').nth(3));
    await expect(tool.locator('.tool-quickkey')).toHaveText('3');

    // Pressing 3 arms it: the column marks it as the tool in use.
    await app.tool('select');
    await expect(tool).not.toHaveClass(/\bactive\b/);
    await page.keyboard.press('3');
    await expect(tool).toHaveClass(/\bactive\b/);
    expect((await app.toolState()).tool).toBe('rect');

    // Disarm, then type 3 into a text field: the field gets the digit and the tool stays off.
    await page.keyboard.press('Escape');
    await app.tool('select');
    await expect(tool).not.toHaveClass(/\bactive\b/);
    const field = page.getByRole('searchbox').first();
    await field.focus();
    await page.keyboard.press('3');
    await expect(field).toHaveValue('3');
    await expect(tool).not.toHaveClass(/\bactive\b/);
    expect((await app.toolState()).tool).toBe('select');
  });

  test('Customize Toolbars shows and hides the column, and Reset Ribbon brings it back', async ({ app }) => {
    const { page } = app;
    await app.open('plan.pdf');
    const column = page.getByRole('complementary', { name: 'Quick Tools' });
    await expect(column).toBeVisible();

    await app.cmd('window.customizeToolbars');
    const dialog = page.getByRole('dialog', { name: 'Customize Toolbars' });
    const box = dialog.getByRole('checkbox', { name: 'Quick Tools' });
    await box.uncheck();
    await expect(column).toBeHidden();

    // Reset Ribbon (shown with the ribbon) puts the column back.
    await dialog.getByRole('button', { name: 'Reset Ribbon' }).click();
    await expect(box).toBeChecked();
    await expect(column).toBeVisible();
  });
});
