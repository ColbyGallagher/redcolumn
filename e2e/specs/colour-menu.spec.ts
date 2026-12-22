import { expect, ONE_ROW, test, type App } from '../support/app.ts';

// The colour menu's Recent and Saved colours (apps/web/src/components/ColorMenu.tsx), and the Text color
// button for a text markup (StyleControls in ToolBar.tsx).

/** The accessible names of a colour row's cells; empty slots have none. */
async function cells(app: App, group: 'Recent colors' | 'Saved colors') {
  return app.page
    .getByRole('dialog', { name: 'Fill color' })
    .getByRole('group', { name: group })
    .locator('.color-swatch')
    .evaluateAll((els) => els.map((el) => el.getAttribute('aria-label') ?? ''));
}

/** Closes the open Fill color menu with its button (Escape would also drop the tool). */
async function closeFill(app: App) {
  await app.page.getByRole('button', { name: 'Fill color' }).click();
  await expect(app.page.getByRole('dialog', { name: 'Fill color' })).toBeHidden();
}

/** Picks a palette colour from the Fill color menu; the menu closes. */
async function pickFill(app: App, color: string) {
  await app.page.getByRole('button', { name: 'Fill color' }).click();
  const menu = app.page.getByRole('dialog', { name: 'Fill color' });
  // Exact: the same colour in the Recent or Saved row is named 'Recent #...' or 'Saved #...'.
  await menu.getByRole('button', { name: color, exact: true }).click();
  await expect(menu).toBeHidden();
}

test.describe('colour menu: recent and saved colours', () => {
  test.beforeEach(async ({ app }) => {
    await app.open('plan.pdf');
    await app.tool('rect');
  });

  test('the Recent row keeps the newest five, newest first, with no repeats', async ({ app }) => {
    for (const c of ['#dc2626', '#16a34a', '#0284c7']) await pickFill(app, c);
    // Picking a colour that is already there moves it to the front instead of adding a second copy.
    await pickFill(app, '#dc2626');
    await app.page.getByRole('button', { name: 'Fill color' }).click();
    expect(await cells(app, 'Recent colors')).toEqual(['Recent #dc2626', 'Recent #0284c7', 'Recent #16a34a', '', '']);
    await closeFill(app);

    // Three more make six colours in all: the oldest, #16a34a, is dropped.
    for (const c of ['#9333ea', '#eab308', '#ea580c']) await pickFill(app, c);
    await app.page.getByRole('button', { name: 'Fill color' }).click();
    expect(await cells(app, 'Recent colors')).toEqual(['Recent #ea580c', 'Recent #eab308', 'Recent #9333ea', 'Recent #dc2626', 'Recent #0284c7']);
  });

  test('dragging a recent colour into a Saved slot keeps it, in that slot, after a reload', async ({ app }) => {
    for (const c of ['#dc2626', '#16a34a', '#0284c7']) await pickFill(app, c);
    await app.page.getByRole('button', { name: 'Fill color' }).click();
    const menu = app.page.getByRole('dialog', { name: 'Fill color' });
    const saved = menu.getByRole('group', { name: 'Saved colors' });
    expect(await cells(app, 'Saved colors')).toHaveLength(20);
    expect((await cells(app, 'Saved colors')).filter(Boolean)).toEqual([]);

    // The first empty slot takes #0284c7; then #dc2626 goes into the third slot (the second stays empty).
    await menu.getByRole('button', { name: 'Recent #0284c7' }).dragTo(saved.locator('.color-swatch').nth(0));
    await expect(saved.getByRole('button', { name: 'Saved #0284c7' })).toBeVisible();
    await menu.getByRole('button', { name: 'Recent #dc2626' }).dragTo(saved.locator('.color-swatch').nth(2));
    await expect(saved.getByRole('button', { name: 'Saved #dc2626' })).toBeVisible();
    expect((await cells(app, 'Saved colors')).slice(0, 4)).toEqual(['Saved #0284c7', '', 'Saved #dc2626', '']);

    // Saving copies it: the colour is still in the Recent row.
    expect(await cells(app, 'Recent colors')).toEqual(['Recent #0284c7', 'Recent #16a34a', 'Recent #dc2626', '', '']);
    await closeFill(app);

    await app.page.reload();
    await app.open('plan.pdf');
    await app.tool('rect');
    await app.page.getByRole('button', { name: 'Fill color' }).click();
    expect((await cells(app, 'Saved colors')).slice(0, 4)).toEqual(['Saved #0284c7', '', 'Saved #dc2626', '']);
    expect(await cells(app, 'Recent colors')).toEqual(['Recent #0284c7', 'Recent #16a34a', 'Recent #dc2626', '', '']);

    // A saved colour applies like any other, and Delete takes it out of its slot.
    await app.page.getByRole('dialog', { name: 'Fill color' }).getByRole('button', { name: 'Saved #dc2626' }).click();
    await app.drag([300, 450], [500, 550]);
    expect(((await app.raw())[0]!.style as { fill?: string }).fill).toBe('#dc2626');
    await app.page.getByRole('button', { name: 'Fill color' }).click();
    await app.page.getByRole('dialog', { name: 'Fill color' }).getByRole('button', { name: 'Saved #dc2626' }).press('Delete');
    expect((await cells(app, 'Saved colors')).slice(0, 4)).toEqual(['Saved #0284c7', '', '', '']);
  });

  test.afterEach(async ({ app }) => {
    expect(app.errors).toEqual([]);
  });
});

test.describe('Text color button', () => {
  // The Text color button is among the controls the one-row toolbar folds into More.
  test.use({ settings: ONE_ROW });
  test.beforeEach(async ({ app }) => {
    await app.open('plan.pdf');
  });

  test('colours the text of a text markup, and Same as line goes back to the line colour', async ({ app }) => {
    await app.tool('text');
    await app.drag([300, 450], [600, 600]);
    await expect(app.page.locator('div.text-editor')).toBeVisible();
    await app.page.keyboard.type('COLOURED');
    await app.page.keyboard.press('ControlOrMeta+Enter');
    await expect(app.page.locator('div.text-editor')).toHaveCount(0);
    const [m] = await app.markups();
    await app.page.evaluate((id) => window.__nb.tools.select([id]), m!.id);
    await app.moreTools();

    const textColor = async () => ((await app.raw())[0]!.style as { textColor?: string }).textColor;
    expect(await textColor()).toBeUndefined();

    await app.page.getByRole('button', { name: 'Text color', exact: true }).first().click();
    const menu = app.page.getByRole('dialog', { name: 'Text color' });
    await menu.getByRole('button', { name: '#16a34a', exact: true }).click();
    expect(await textColor()).toBe('#16a34a');

    // The pick joins the Recent row, and the button's bar shows it.
    await app.page.getByRole('button', { name: 'Text color', exact: true }).first().click();
    await expect(menu.getByRole('button', { name: 'Recent #16a34a' })).toBeVisible();
    await menu.getByRole('button', { name: '#0284c7', exact: true }).click();
    expect(await textColor()).toBe('#0284c7');

    // "Same as line" clears it, so the text follows the line colour again.
    await app.page.getByRole('button', { name: 'Text color', exact: true }).first().click();
    await menu.getByRole('button', { name: 'Same as line' }).click();
    expect(await textColor()).toBeUndefined();
    expect((await app.markups())[0]!.text).toBe('COLOURED');
  });

  test.afterEach(async ({ app }) => {
    expect(app.errors).toEqual([]);
  });
});
