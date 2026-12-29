import { expect, test, type App } from '../support/app.ts';

// Right-clicking a shape's outline opens that markup's menu, not the page's, at any zoom: a cloud's
// scallops stand out past its box, and an unfilled shape is picked by its outline alone.

/** The menu a right-click at a page point opens: the markup's (it has Flatten) or the page's (Page Labels). */
async function menuAt(app: App, p: [number, number]): Promise<'markup' | 'page'> {
  // Zoomed out past the top of the sheet, the view moves back to it a frame later.
  await app.settle();
  const at = await app.at(p);
  await app.page.mouse.click(at.x, at.y, { button: 'right' });
  const markup = app.page.getByRole('menuitem', { name: 'Flatten', exact: true });
  const page = app.page.getByRole('menuitem', { name: 'Page Labels from Region…' });
  await expect(markup.or(page).first()).toBeVisible();
  const which = (await markup.isVisible()) ? 'markup' : 'page';
  await app.page.keyboard.press('Escape');
  await expect(markup.or(page)).toHaveCount(0);
  return which;
}

test.afterEach(async ({ app }) => {
  expect(app.errors).toEqual([]);
});

test.describe('right-click on a shape outline', () => {
  test.beforeEach(async ({ app }) => {
    await app.open('plan.pdf');
  });

  test("a cloud's scallops open the cloud's menu at every zoom", async ({ app }) => {
    // A 100 x 70 pt cloud from (150, 150), with 10 pt scallops: 100 / 20 = 5 along the top, 70 / 20
    // rounds to 4 down the side, so the side ones have radius 70 / 4 / 2 = 8.75. The top's first
    // scallop peaks 10 pt above the box at x = 160; the right side's second bulges to x = 258.75 at y = 176.25.
    await app.page.evaluate(() =>
      (window.__nb.tools.store as unknown as { add(m: object): void }).add({
        id: 'e2e-cloud',
        type: 'cloud',
        pageIndex: 0,
        points: [[150, 150], [250, 220]],
        style: { stroke: '#e11d48', fill: null, width: 1.5, opacity: 1, arcRadius: 10 },
        status: 'none',
        author: 'Tester',
        createdAt: 1,
        modifiedAt: 1,
      }),
    );
    const outline: [number, number][] = [
      [160, 140],
      [258.75, 176.25],
      [150, 150],
    ];
    for (const margin of [12, 4, 1.3]) {
      await app.page.evaluate((m) => window.__nb.viewer.zoomToRect({ x: 150, y: 150, w: 100, h: 70 }, m), margin);
      const zoom = await app.page.evaluate(() => window.__nb.viewer.getView().zoom);
      for (const p of outline) expect(await menuAt(app, p), `at ${p} at zoom ${zoom.toFixed(2)}`).toBe('markup');
      // The middle of an unfilled cloud is the page.
      expect(await menuAt(app, [200, 185]), `inside at zoom ${zoom.toFixed(2)}`).toBe('page');
    }
  });
});
