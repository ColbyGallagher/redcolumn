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
