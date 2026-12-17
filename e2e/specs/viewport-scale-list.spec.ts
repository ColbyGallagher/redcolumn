// A scale saved under a preset's name is listed once in a viewport's scale list.
import { expect, test } from '../support/app.ts';

test.describe('viewport scale list', () => {
  test.afterEach(async ({ app }) => {
    expect(app.errors).toEqual([]);
  });

  test('a scale saved under a preset’s name is listed once (no duplicate React keys)', async ({ app }) => {
    await app.open('plan.pdf');
    // A saved scale called 1:100, as a preset is: 1:100 is 72/25.4 mm per point x 100.
    await app.page.evaluate(() => localStorage.setItem('nb.scalePresets', JSON.stringify([{ label: '1:100', scale: { label: '1:100', metersPerPoint: (25.4 / 72 / 1000) * 100, unit: 'm' } }])));
    await app.assistant('place_viewport', { page: 1, points: [[400, 300], [100, 100]], scale: '1:100' });
    await app.cmd('window.measurements');
    const select = app.page.locator('.ms-vp-row').first().getByLabel('Viewport scale');
    await expect(select).toBeVisible();
    expect((await select.locator('option').allInnerTexts()).filter((t) => t === '1:100')).toHaveLength(1);
  });
});
