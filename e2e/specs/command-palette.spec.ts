import { expect, test } from '../support/app.ts';

// Help › Find Tools + Commands: type to find a command and run it, by its name or by another
// word people use for it (apps/web/src/commands/searchKeywords.ts).

test.describe('find tools and commands', () => {
  test.beforeEach(async ({ app }) => {
    await app.open('plan.pdf');
    await app.cmd('help.commands');
  });

  test('"scale" finds Calibrate as well as the commands named Scale', async ({ app }) => {
    const palette = app.page.getByRole('dialog', { name: 'Find tools and commands' });
    await palette.getByRole('textbox').fill('scale');
    const names = palette.getByRole('option').locator('.name');
    await expect(names).toContainText(['Scale', 'Calibrate']);
  });

  test('"settings" finds Preferences, and Enter opens it', async ({ app }) => {
    const palette = app.page.getByRole('dialog', { name: 'Find tools and commands' });
    await palette.getByRole('textbox').fill('settings');
    await expect(palette.getByRole('option').first()).toContainText('Preferences');
    await palette.getByRole('textbox').press('Enter');
    await expect(palette).toHaveCount(0);
    await expect(app.modal()).toContainText('Preferences');
  });
});
