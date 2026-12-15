import { expect, test } from '../support/app.ts';

test.describe('edge auto-pan while dragging markups and handles', () => {
  test.beforeEach(async ({ app }) => {
    await app.open('plan.pdf');
  });

  test('dragging a markup handle to the canvas edge pans calmly and extends the markup past the initial viewport', async ({ app }) => {
    const { page } = app;
    await app.tool('rect');
    await app.drag([100, 100], [220, 180]);
    await app.tool('select');

    // Zoom in on the top-left region so plenty of the sheet lies off-screen to the right and bottom.
    const setup = await page.evaluate(() => {
      const v = window.__nb.viewer;
      v.zoomToRect({ x: 80, y: 80, w: 220, h: 160 }, 1.2);
      const view = v.getView();
      const canvas = document.querySelector('main.stage canvas')!;
      const rect = canvas.getBoundingClientRect();
      return {
        panX: view.panX,
        rect: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom },
        rightEdgePageX: (rect.width - view.panX) / view.zoom,
      };
    });

    // Click the rectangle's top border to select it, then drag its bottom-right handle to the right edge.
    const border = await app.at([160, 100]);
    await page.mouse.click(border.x, border.y);
    await expect.poll(async () => (await app.toolState()).selected.length).toBe(1);

    const handle = await app.at([220, 180]);
    await page.mouse.move(handle.x, handle.y);
    await page.mouse.down();
    await page.mouse.move(setup.rect.right - 6, handle.y, { steps: 10 });
    await expect.poll(() => page.evaluate(() => window.__nb.viewer.getView().panX)).toBeLessThan(setup.panX - 60);
    await page.mouse.up();
    await page.waitForTimeout(150);

    const after = await page.evaluate(() => window.__nb.viewer.getView());
    expect(after.panX).toBeLessThan(setup.panX - 40);

    const markups = await app.markups();
    expect(markups).toHaveLength(1);
    const maxX = Math.max(...markups[0]!.points.map((p) => p[0]));
    expect(maxX).toBeGreaterThan(setup.rightEdgePageX + 5);

    // Releasing the pointer stops auto-panning.
    await page.waitForTimeout(250);
    const settled = await page.evaluate(() => window.__nb.viewer.getView());
    expect(settled.panX).toBeCloseTo(after.panX, 1);
  });

  test('click-dragging an area measurement to the corner edge pans both axes', async ({ app }) => {
    const { page } = app;
    await app.calibrate();
    await app.tool('area');

    const setup = await page.evaluate(() => {
      const v = window.__nb.viewer;
      v.zoomToRect({ x: 80, y: 80, w: 220, h: 160 }, 1.2);
      const view = v.getView();
      const canvas = document.querySelector('main.stage canvas')!;
      const rect = canvas.getBoundingClientRect();
      return {
        panX: view.panX,
        panY: view.panY,
        rect: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom },
        rightEdgePageX: (rect.width - view.panX) / view.zoom,
        bottomEdgePageY: (rect.height - view.panY) / view.zoom,
      };
    });

    const start = await app.at([120, 120]);
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(setup.rect.right - 6, setup.rect.bottom - 6, { steps: 10 });
    await expect
      .poll(async () => {
        const v = await page.evaluate(() => window.__nb.viewer.getView());
        return v.panX < setup.panX - 60 && v.panY < setup.panY - 60;
      })
      .toBe(true);
    await page.mouse.up();
    await page.waitForTimeout(150);

    const after = await page.evaluate(() => window.__nb.viewer.getView());
    expect(after.panX).toBeLessThan(setup.panX - 40);
    expect(after.panY).toBeLessThan(setup.panY - 40);

    const markups = await app.markups();
    expect(markups).toHaveLength(1);
    expect(markups[0]!.type).toBe('area');
    const maxX = Math.max(...markups[0]!.points.map((p) => p[0]));
    const maxY = Math.max(...markups[0]!.points.map((p) => p[1]));
    expect(maxX).toBeGreaterThan(setup.rightEdgePageX + 5);
    expect(maxY).toBeGreaterThan(setup.bottomEdgePageY + 5);
  });
});
