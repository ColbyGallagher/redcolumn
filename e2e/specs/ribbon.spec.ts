import { expect, ONE_ROW, openRibbonGroup, test, type App } from '../support/app.ts';

// The top toolbar as a ribbon, which is how the app starts (Window › Toolbar Display): its tabs,
// the Modify tab's buttons following the selection, collapsing to the tabs, and over to the
// simplified toolbar.

const select = (app: App, ids: string[]) => app.page.evaluate((ids) => window.__nb.tools.select(ids), ids);
// The ribbon's commands, and its tabs, which sit in the menu bar's row.
const ribbon = (app: App) => app.page.locator('.ribbon, .rb-tabs');
// Selecting markups switches the ribbon to the Markup Format tab; these specs want Modify, so pick it back.
async function selectOnModify(app: App, ids: string[]) {
  await select(app, ids);
  await ribbon(app).getByRole('tab', { name: 'Modify', exact: true }).click();
}
const button = (app: App, id: string) => ribbon(app).locator(`[data-ribbon-command="${id}"]`);

const ensureGroupOpen = openRibbonGroup;

async function display(app: App, option: RegExp) {
  await app.page.getByRole('button', { name: /^Toolbar display options/ }).first().click();
  await app.page.getByRole('menuitemradio', { name: option }).click();
}

test.describe('ribbon', () => {
  // The app starts with the ribbon; other specs start with the one-row toolbar (support/app.ts).
  test.use({ toolbar: 'ribbon' });

  test.beforeEach(async ({ app }) => {
    await app.open('plan.pdf');
  });

  test('the selected tool can be read in the light theme, and the dark themes keep white', async ({ app }) => {
    await app.cmd('tool.select');
    const active = app.page.locator('.ribbon .btn.tool.active').first();
    await expect(active).toBeVisible();
    // The label against the button's tint laid over the darker end of the ribbon.
    const contrast = () =>
      active.evaluate((button) => {
        const rgba = (css: string) => css.match(/[\d.]+/g)!.map(Number);
        const lum = (c: number[]) => {
          const [r, g, b] = c.slice(0, 3).map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
          return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
        };
        const tint = rgba(getComputedStyle(button).backgroundColor);
        const ribbon = getComputedStyle(button.closest('.ribbon')!).backgroundImage.match(/rgb\([^)]*\)/g)!.map(rgba);
        const alpha = tint[3] ?? 1;
        return Math.min(
          ...ribbon.map((under) => {
            const behind = under.map((v, i) => tint[i]! * alpha + v * (1 - alpha));
            const [hi, lo] = [lum(rgba(getComputedStyle(button).color)), lum(behind)].sort((x, y) => y - x);
            return (hi! + 0.05) / (lo! + 0.05);
          }),
        );
      });
    const theme = (id: string) => app.page.evaluate((to) => void (document.documentElement.dataset.theme = to), id);
    await theme('light');
    await app.page.mouse.move(0, 0);
    await expect.poll(contrast).toBeGreaterThanOrEqual(4.5);
    await active.hover();
    await expect.poll(contrast).toBeGreaterThanOrEqual(4.5);
    for (const dark of ['navy', 'graphite']) {
      await theme(dark);
      await expect(active).toHaveCSS('color', 'rgb(255, 255, 255)');
    }
  });

  test('a tool brings the Markup Format tab forward, and the previous tab returns when it is put down', async ({ app }) => {
    const tabs = ribbon(app).getByRole('tab');
    await tabs.filter({ hasText: 'View' }).click();
    await app.cmd('tool.rect');
    await expect(tabs.filter({ hasText: 'Markup Format' })).toHaveAttribute('aria-selected', 'true');
    await app.cmd('tool.select');
    await expect(tabs.filter({ hasText: 'View' })).toHaveAttribute('aria-selected', 'true');

    // A tab picked while the tool is active is the user's own: putting the tool down leaves it be.
    await app.cmd('tool.rect');
    await tabs.filter({ hasText: 'Home' }).click();
    await app.cmd('tool.select');
    await expect(tabs.filter({ hasText: 'Home' })).toHaveAttribute('aria-selected', 'true');
  });

  test('starts as a ribbon, and switches to its tabs only and the simplified toolbar', async ({ app }) => {
    await expect(app.page.locator('.ribbon')).toBeVisible();
    await expect(app.page.locator('.toolbar.tools')).toHaveCount(0);
    expect((await app.command('window.ribbon')).checked).toBe(true);

    await display(app, /Show Tabs and Commands/);
    await expect(app.page.locator('.ribbon')).toBeVisible();
    await expect(app.page.locator('.toolbar.tools')).toHaveCount(0);
    expect((await app.command('window.ribbon')).checked).toBe(true);
    await expect(ribbon(app).getByRole('tab')).toHaveText(['Home', 'Markup', 'Measure', 'Takeoff', 'Diagram', 'Modify', 'Document', 'Bulk', 'View', 'Help']);

    // Every bulk job has a button on the Bulk tab; Modify has the PDF content tools.
    await ribbon(app).getByRole('tab', { name: 'Bulk' }).click();
    const jobs = (await app.page.evaluate(() => [...window.__nb.commands().keys()])).filter((id) => id.startsWith('batch.'));
    expect(jobs.length).toBeGreaterThan(10);
    const bulkGroupFor = (id: string) =>
      id === 'batch.summary' || id === 'batch.print' ? 'Output' : id === 'batch.sign' ? 'Sign' : ['batch.sequences', 'batch.script', 'batch.download'].includes(id) ? 'Automate' : id.startsWith('batch.crop') || id.startsWith('batch.page') || id === 'batch.split' ? 'Pages' : null;
    for (const id of jobs) {
      const g = bulkGroupFor(id);
      if (g) await ensureGroupOpen(app, g);
      await expect(button(app, id)).toBeEnabled();
    }
    await ribbon(app).getByRole('tab', { name: 'Modify', exact: true }).click();
    await ensureGroupOpen(app, 'PDF Content');
    for (const id of ['edit.selectText', 'edit.eraseContent', 'edit.cutContent', 'edit.editText']) await expect(button(app, id)).toBeVisible();
    await button(app, 'edit.eraseContent').click();
    expect((await app.command('edit.eraseContent')).checked).toBe(true);

    // A tool picked from the Markup tab.
    await ribbon(app).getByRole('tab', { name: 'Markup' }).click();
    await ribbon(app).locator('[data-toolbar-tool="rect"]').click();
    expect((await app.command('tool.rect')).checked).toBe(true);

    // Ctrl+F1 folds the ribbon to its tabs; a tab drops its commands down until one is used.
    await app.page.keyboard.press('Control+F1');
    expect((await app.command('window.ribbonTabs')).checked).toBe(true);
    expect((await app.command('window.collapseRibbon')).checked).toBe(true);
    await expect(ribbon(app).locator('.rb-body')).toHaveCount(0);
    await ribbon(app).getByRole('tab', { name: 'View' }).click();
    await expect(button(app, 'view.fitWidth')).toBeVisible();
    await button(app, 'view.fitWidth').click();
    await expect(ribbon(app).locator('.rb-body')).toHaveCount(0);

    await app.cmd('window.ribbon');
    await expect(ribbon(app).locator('.rb-body')).toBeVisible();

    await display(app, /Simplified Toolbar/);
    await expect(app.page.locator('.ribbon')).toHaveCount(0);
    await expect(app.page.locator('.toolbar.tools')).toBeVisible();
    expect((await app.command('window.simplifiedToolbar')).checked).toBe(true);
  });

  test('the Modify tab disables what the selection cannot take', async ({ app }) => {
    await ribbon(app).getByRole('tab', { name: 'Modify', exact: true }).click();

    await app.tool('line');
    await app.drag([300, 450], [500, 450]);
    await app.tool('rect');
    await app.drag([300, 500], [400, 560]);
    await app.tool('select');
    const [line, rect] = await app.markups();

    // Nothing selected: the tools that pick by clicking are on; those that need a selection are off.
    await select(app, []);
    await expect(button(app, 'edit.trim')).toBeEnabled();
    await ensureGroupOpen(app, 'Convert');
    await expect(button(app, 'edit.explode')).toBeDisabled();

    // A rectangle explodes into lines, but is not a line to trim, join or fillet.
    await selectOnModify(app, [rect!.id]);
    await expect(button(app, 'edit.trim')).toBeDisabled();
    await expect(button(app, 'edit.fillet')).toBeDisabled();
    await expect(button(app, 'edit.move')).toBeEnabled();
    await ensureGroupOpen(app, 'Convert');
    await expect(button(app, 'edit.explode')).toBeEnabled();
    await expect(button(app, 'edit.join')).toBeDisabled();
    await expect(button(app, 'edit.autoSize')).toBeDisabled();
    await app.page.screenshot({ path: test.info().outputPath('ribbon-modify-rect.png') });

    // A line trims and fillets but has nothing to explode.
    await selectOnModify(app, [line!.id]);
    await expect(button(app, 'edit.trim')).toBeEnabled();
    await expect(button(app, 'edit.fillet')).toBeEnabled();
    await ensureGroupOpen(app, 'Convert');
    await expect(button(app, 'edit.explode')).toBeDisabled();

    // Explode from the ribbon splits the rectangle into four lines.
    await selectOnModify(app, [rect!.id]);
    await ensureGroupOpen(app, 'Convert');
    await button(app, 'edit.explode').click();
    await expect.poll(async () => (await app.markups()).filter((m) => m.type === 'line').length).toBe(5);
  });

  // The tabs narrow before a name is cut only with Preferences › Keep the Toolbar on One Row.
  test.describe('one-row tabs', () => {
    test.use({ settings: ONE_ROW });

    test('with both contextual tabs on a laptop-sized window, every tab name shows in full', async ({ app }) => {
      await app.page.setViewportSize({ width: 1280, height: 720 });
      await app.cmd('tool.rect');
      await app.drag([300, 420], [420, 500]);
      await app.tool('select');
      const [rect] = await app.markups();
      await select(app, [rect!.id]);
      const tabs = ribbon(app).getByRole('tab');
      await expect(tabs.filter({ hasText: 'Markup Modify' })).toHaveCount(1);
      // A name cut to "…" is wider than its tab.
      await expect
        .poll(() => tabs.evaluateAll((els) => els.filter((el) => el.scrollWidth > el.clientWidth + 0.5).map((el) => el.textContent)))
        .toEqual([]);
    });
  });

  test('contextual Markup Modify tab appears for selected markups and never overflows', async ({ app }) => {
    const tabs = ribbon(app).getByRole('tab');
    // Not shown with nothing selected or with only a drawing tool active.
    await expect(tabs.filter({ hasText: 'Markup Modify' })).toHaveCount(0);
    await app.cmd('tool.rect');
    await expect(tabs.filter({ hasText: 'Markup Format' })).toHaveCount(1);
    await expect(tabs.filter({ hasText: 'Markup Modify' })).toHaveCount(0);

    // Draw and select a rectangle: both Markup Format and Markup Modify appear.
    await app.drag([300, 420], [420, 500]);
    await app.tool('select');
    const [rect] = await app.markups();
    await select(app, [rect!.id]);

    const modifyTab = tabs.filter({ hasText: 'Markup Modify' });
    await expect(modifyTab).toBeVisible();
    await modifyTab.click();
    await expect(modifyTab).toHaveAttribute('aria-selected', 'true');
    await expect(button(app, 'edit.move')).toBeVisible();

    // Narrow viewport: groups collapse so the ribbon body never needs horizontal scrolling.
    await app.page.setViewportSize({ width: 900, height: 700 });
    await expect.poll(async () => app.page.locator('.rb-body').evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);

    // Opening a collapsed group's flyout lets you run a command inside it and closes the flyout.
    const collapsedGroup = app.page.locator('.rb-group[data-ribbon-collapsed="true"]').first();
    if ((await collapsedGroup.count()) > 0) {
      await collapsedGroup.locator('.rb-group-toggle').click();
      await expect(app.page.locator('.rb-group-flyout')).toBeVisible();
      await app.page.keyboard.press('Escape');
      await expect(app.page.locator('.rb-group-flyout')).toHaveCount(0);
    }

    // Clearing selection hides Markup Modify again.
    await select(app, []);
    await expect(modifyTab).toHaveCount(0);
  });

  test('responsive group collapse prevents horizontal scrolling across all ribbon tabs', async ({ app }) => {
    await app.page.setViewportSize({ width: 960, height: 700 });
    const tabs = await ribbon(app).getByRole('tab').allTextContents();
    for (const name of tabs) {
      await ribbon(app).getByRole('tab', { name, exact: true }).click();
      await expect(ribbon(app).getByRole('tab', { name, exact: true })).toHaveAttribute('aria-selected', 'true');
      await expect.poll(
        async () => app.page.locator('.rb-body').evaluate((el) => el.scrollWidth - el.clientWidth),
        { message: `tab ${name} should not horizontally scroll at 960px` },
      ).toBeLessThanOrEqual(1);
    }
  });

  test('Modify sidebar panel lists all Modify commands and greys out non-applicable actions', async ({ app }) => {
    await app.cmd('window.modify');
    const panel = app.page.locator('.modify-panel');
    await expect(panel).toBeVisible();

    const panelBtn = (id: string) => panel.locator(`[data-modify-command="${id}"]`);
    await expect(panelBtn('edit.move')).toBeVisible();
    // Labels must not be clipped to the 32px icon-only .btn.tool width.
    const moveBox = await panelBtn('edit.move').boundingBox();
    expect(moveBox?.width ?? 0).toBeGreaterThan(80);
    await expect(panelBtn('edit.offset')).toBeVisible();
    await expect(panelBtn('edit.alignLeft')).toBeVisible();
    await expect(panelBtn('edit.editText')).toBeVisible();

    // Draw a line and a rectangle.
    await app.tool('line');
    await app.drag([300, 450], [500, 450]);
    await app.tool('rect');
    await app.drag([300, 500], [400, 560]);
    await app.tool('select');
    const [line, rect] = await app.markups();

    // Rectangle selected: Move and Explode are enabled; Trim, Fillet, Adjust Image and Auto-size are disabled.
    await select(app, [rect!.id]);
    await expect(panelBtn('edit.move')).toBeEnabled();
    await expect(panelBtn('edit.explode')).toBeEnabled();
    await expect(panelBtn('edit.trim')).toBeDisabled();
    await expect(panelBtn('edit.fillet')).toBeDisabled();
    await expect(panelBtn('edit.adjustImage')).toBeDisabled();
    await expect(panelBtn('edit.autoSize')).toBeDisabled();

    // Line selected: Trim and Fillet are enabled; Explode is disabled.
    await select(app, [line!.id]);
    await expect(panelBtn('edit.trim')).toBeEnabled();
    await expect(panelBtn('edit.fillet')).toBeEnabled();
    await expect(panelBtn('edit.explode')).toBeDisabled();

    // Running Explode from the Modify panel splits the rectangle into four lines.
    await select(app, [rect!.id]);
    await panelBtn('edit.explode').click();
    await expect.poll(async () => (await app.markups()).filter((m) => m.type === 'line').length).toBe(5);
  });
});
