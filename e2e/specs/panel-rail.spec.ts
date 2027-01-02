import { expect, test } from '../support/app.ts';

// The rail of panel buttons down the left edge, labelled on wide windows.

for (const viewport of [{ width: 1440, height: 900 }, { width: 1280, height: 720 }]) {
  test(`every panel name shows in full at ${viewport.width} × ${viewport.height}`, async ({ app }) => {
    await app.page.setViewportSize(viewport);
    await app.open('plan.pdf');
    const labels = app.page.locator('.rail.labelled .rail-label');
    await expect(labels.first()).toBeVisible();
    // A name cut to "…" is wider than the space it is given.
    expect(await labels.evaluateAll((els) => els.filter((el) => el.scrollWidth > el.clientWidth + 0.5).map((el) => el.textContent))).toEqual([]);
  });
}

test('the labelled rail grows past its old fixed width for a longer name', async ({ app }) => {
  await app.page.setViewportSize({ width: 1440, height: 900 });
  await app.open('plan.pdf');
  const rail = app.page.locator('.rail.labelled').first();
  const labels = rail.locator('.rail-label');
  await expect(labels.first()).toBeVisible();
  // A name wider than the rail used to be (a fixed 132px), whatever the machine's font: ten wide
  // capitals, with the icon, gap and padding around them, are over that and under the 200px cap.
  await labels.first().evaluate((el) => {
    el.textContent = 'WWWWWWWWWW';
  });
  const width = (await rail.boundingBox())!.width;
  expect(width).toBeGreaterThan(133);
  expect(width).toBeLessThanOrEqual(200.5);
  expect(await labels.first().evaluate((el) => el.scrollWidth > el.clientWidth + 0.5)).toBe(false);
});

test('the labelled rail is a whole number of pixels wide', async ({ app }) => {
  // A fraction of a pixel here puts the drawing beside it between pixels.
  await app.page.setViewportSize({ width: 1440, height: 900 });
  await app.open('plan.pdf');
  const rail = app.page.locator('.rail.labelled').first();
  const label = rail.locator('.rail-label').first();
  await expect(label).toBeVisible();
  for (const name of [null, 'WWWWWWWWWW', 'WWWWWWWWWi']) {
    if (name) await label.evaluate((el, text) => void (el.textContent = text), name);
    const width = (await rail.boundingBox())!.width;
    expect(width, String(name)).toBe(Math.round(width));
  }
});
