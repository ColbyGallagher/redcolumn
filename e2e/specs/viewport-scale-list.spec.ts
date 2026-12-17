// A scale saved under a preset's name: listed once when it is the preset's own ratio, and a separate choice when it is not.
import { expect, test } from '../support/app.ts';

// 1:100 is 25.4 / 72 mm per point x 100; the saved scales below reuse the preset's name.
const ratio100 = (25.4 / 72 / 1000) * 100;
const viewportScale = (app: { page: import('@playwright/test').Page }) =>
  app.page.evaluate(() => (window.__nb.tools.store as unknown as { allViewports(): { scale: { metersPerPoint: number } }[] }).allViewports()[0]!.scale.metersPerPoint);

test.describe('viewport scale list', () => {
  test.afterEach(async ({ app }) => {
    expect(app.errors).toEqual([]);
  });

  test('a scale saved under a preset’s name and ratio is listed once (no duplicate React keys)', async ({ app }) => {
    await app.open('plan.pdf');
    await app.page.evaluate((m) => localStorage.setItem('nb.scalePresets', JSON.stringify([{ label: '1:100', scale: { label: '1:100', metersPerPoint: m, unit: 'm' } }])), ratio100);
    await app.assistant('place_viewport', { page: 1, points: [[400, 300], [100, 100]], scale: '1:100' });
    await app.cmd('window.measurements');
    const select = app.page.locator('.ms-vp-row').first().getByLabel('Viewport scale');
    await expect(select).toBeVisible();
    expect((await select.locator('option').allInnerTexts()).filter((t) => t === '1:100')).toHaveLength(1);
  });

  test('a saved scale named like a preset but with another ratio is its own choice', async ({ app }) => {
    await app.open('plan.pdf');
    // An architectural preset, which is listed in the default (imperial) system.
    const name = `1/4" = 1'-0"`;
    const savedRatio = ratio100 * 3;
    await app.page.evaluate(([n, m]) => localStorage.setItem('nb.scalePresets', JSON.stringify([{ label: n, scale: { label: n, metersPerPoint: m, unit: 'ft' } }])), [name, savedRatio] as [string, number]);
    await app.assistant('place_viewport', { page: 1, points: [[400, 300], [100, 100]], scale: '1:50' });
    await app.cmd('window.measurements');
    const select = app.page.locator('.ms-vp-row').first().getByLabel('Viewport scale');
    await expect(select).toBeVisible();
    // Both the saved scale and the built-in preset are listed.
    expect((await select.locator('option').allInnerTexts()).filter((t) => t === name)).toHaveLength(2);
    await select.selectOption(`saved:${name}`);
    await expect.poll(() => viewportScale(app)).toBeCloseTo(savedRatio, 9);
    await expect(select).toHaveValue(`saved:${name}`);
    // The built-in preset of that name can still be picked, and is then the selected one.
    await select.selectOption({ value: name });
    await expect.poll(() => viewportScale(app)).not.toBeCloseTo(savedRatio, 9);
    await expect(select).toHaveValue(name);
  });
});
