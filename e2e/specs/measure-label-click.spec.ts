import { expect, test, type App } from '../support/app.ts';
import { PLAN, type Pt } from '../support/driver.ts';

// A measurement's label moved off its line is still part of it: clicking the label selects it.

test.afterEach(async ({ app }) => {
  expect(app.errors).toEqual([]);
});

const selected = (app: App) => app.page.evaluate(() => [...window.__nb.tools.getState().selected]);
async function clickAt(app: App, p: Pt) {
  const at = await app.at(p);
  await app.page.mouse.click(at.x, at.y);
  await app.page.waitForTimeout(150);
}
/** Moves a markup's label(s) by setting its style, as dragging them does. */
async function moveLabels(app: App, id: string, style: Record<string, unknown>) {
  await app.page.evaluate(
    ([id, style]) => {
      const store = window.__nb.tools.store as unknown as { get(id: string): { style: object }; update(id: string, patch: object): void };
      store.update(id, { style: { ...store.get(id).style, ...style } });
    },
    [id, style] as const,
  );
}

test('clicking a moved polylength length or a moved area total selects the measurement', async ({ app }) => {
  await app.open('plan.pdf');
  await app.calibrate();
  await app.tool('polylength');
  await app.clicks([[300, 450], [500, 450], [500, 550]], 'enter');
  const r = PLAN.room;
  await app.tool('area');
  await app.clicks([[r.x, r.y], [r.x + r.w, r.y], [r.x + r.w, r.y + r.h], [r.x, r.y + r.h], [r.x, r.y]]);
  const [run, area] = await app.markups();
  await app.tool('select');

  // The first section's length, from its middle (400, 450) to 80 above it; the area's total from its middle to 100 left of its outline.
  await moveLabels(app, run!.id, { segmentLabelShifts: [[0, -80], null] });
  await moveLabels(app, area!.id, { labelShift: [-(r.w / 2 + 100), 0] });
  const runLabel: Pt = [400, 370];
  const areaLabel: Pt = [r.x - 100, r.y + r.h / 2];

  await clickAt(app, [60, 60]);
  expect(await selected(app)).toEqual([]);
  await clickAt(app, runLabel);
  expect(await selected(app)).toEqual([run!.id]);

  await clickAt(app, [60, 60]);
  await clickAt(app, areaLabel);
  expect(await selected(app)).toEqual([area!.id]);

  // A right-click there opens the measurement's own menu, not the page's.
  const at = await app.at(runLabel);
  await app.page.mouse.click(at.x, at.y, { button: 'right' });
  await expect(app.page.getByRole('menuitem', { name: 'Flatten', exact: true })).toBeVisible();
  expect(await selected(app)).toEqual([run!.id]);
});
