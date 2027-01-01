import { expect, test, type App } from '../support/app.ts';
import { PLAN, type Pt } from '../support/driver.ts';
import { PDFDocument, PDFName, PDFDict, PDFArray } from 'pdf-lib';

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

test('View > Show Measurement Labels hides labels on screen only, from drawing and from clicks', async ({ app }) => {
  await app.open('plan.pdf');
  await app.calibrate();
  const r = PLAN.room;
  await app.tool('perimeter');
  await app.clicks([[r.x, r.y], [r.x + r.w, r.y], [r.x + r.w, r.y + r.h], [r.x, r.y + r.h], [r.x, r.y]], 'enter');
  await app.tool('select');
  // A perimeter is not filled, so a click in its middle picks it only by the label drawn there.
  const middle: Pt = [r.x + r.w / 2, r.y + r.h / 2];
  const shot = async () => {
    await app.page.mouse.move(0, 0);
    await app.settle();
    const at = await app.at(middle);
    return app.page.screenshot({ clip: { x: at.x - 25, y: at.y - 8, width: 50, height: 16 } });
  };
  await clickAt(app, [60, 60]);
  const shown = await shot();
  const before = await app.raw();
  // Counts every change to the document's markups from here: the switch is the viewer's, not the file's.
  await app.page.evaluate(() => {
    const w = window as unknown as { changes: number };
    w.changes = 0;
    (window.__nb.tools.store as unknown as { subscribe(l: () => void): void }).subscribe(() => w.changes++);
  });

  expect((await app.command('view.measureLabels')).checked).toBe(true);
  await app.cmd('view.measureLabels');
  expect((await app.command('view.measureLabels')).checked).toBe(false);
  await expect.poll(async () => (await shot()).equals(shown)).toBe(false);
  await clickAt(app, middle);
  expect(await selected(app)).toEqual([]);

  // The Markups list, the markup itself and the saved file keep the label.
  expect((await app.markups())[0]).toMatchObject({ measurement: `60'-0"` });
  expect(await app.raw()).toEqual(before);
  expect(await app.page.evaluate(() => (window as unknown as { changes: number }).changes)).toBe(0);
  await app.cmd('file.saveAs');
  await expect.poll(async () => (await app.saved()).length).toBe(1);
  const doc = await PDFDocument.load((await app.saved())[0]!.bytes);
  const annots = doc.getPage(0).node.lookup(PDFName.of('Annots'), PDFArray);
  const saved = annots.asArray().map((ref) => doc.context.lookup(ref, PDFDict));
  expect(saved.filter((a) => String(a.get(PDFName.of('Cap'))) === 'true')).toHaveLength(1);

  await app.page.keyboard.press('Alt+Shift+M');
  await expect.poll(async () => (await app.command('view.measureLabels')).checked).toBe(true);
  await expect.poll(async () => (await shot()).equals(shown)).toBe(true);
  await clickAt(app, middle);
  expect(await selected(app)).toHaveLength(1);
});
