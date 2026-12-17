import { expect, test, type App } from '../support/app.ts';

const MODEL = '../../docs/demo-sets/kestrel-road-revA.ifc';

// Two views of one open document: Split Same Document (two panes in the app's window).

/** Page points of the rectangle drawn in these tests (inside plan.pdf's first page). */
const FROM: [number, number] = [300, 450];
const TO: [number, number] = [360, 510];

/** Client point of a page point in the second view. */
const atB = (app: App, p: [number, number]) =>
  app.page.evaluate(([x, y]) => {
    const v = window.__nb.viewerB!;
    const [cx, cy] = v.pageToClient([x, y], v.currentPageIndex);
    return { x: cx, y: cy };
  }, p);

/** Drags with the mouse in the second view. */
async function dragB(app: App, from: [number, number], to: [number, number]) {
  const a = await atB(app, from);
  const b = await atB(app, to);
  await app.page.mouse.move(a.x, a.y);
  await app.page.mouse.down();
  await app.page.mouse.move(b.x, b.y, { steps: 8 });
  await app.page.mouse.up();
}

/** How many device pixels of the second view's canvas, around the rectangle, differ from `before` (all of them when none). */
function changedPixelsB(app: App, box: { x0: number; y0: number; x1: number; y1: number }, before?: number[]) {
  return app.page.evaluate(
    ({ box, before }) => {
      const canvas = [...document.querySelectorAll<HTMLCanvasElement>('main.stage canvas')].at(-1)!;
      const r = canvas.getBoundingClientRect();
      const sx = canvas.width / r.width;
      const sy = canvas.height / r.height;
      const x = Math.floor((box.x0 - r.left) * sx) - 4;
      const y = Math.floor((box.y0 - r.top) * sy) - 4;
      const w = Math.ceil((box.x1 - box.x0) * sx) + 8;
      const h = Math.ceil((box.y1 - box.y0) * sy) + 8;
      const data = [...canvas.getContext('2d')!.getImageData(x, y, w, h).data];
      if (!before) return { changed: data.length, data };
      let changed = 0;
      for (let i = 0; i < data.length; i += 4) if (data[i] !== before[i] || data[i + 1] !== before[i + 1] || data[i + 2] !== before[i + 2]) changed++;
      return { changed, data };
    },
    { box, before },
  );
}

test.describe('two views of one document', () => {
  test('Split Same Document shows the front file in both panes, with another file open: a markup drawn in one shows in the other, each pane keeps its own selection', async ({ app }) => {
    await app.open('plan-rev1.pdf', 'plan.pdf');
    expect((await app.command('view.splitSame')).enabled).toBe(true);
    await app.cmd('view.splitSame');
    await expect(app.page.locator('main.stage canvas')).toHaveCount(2, { timeout: 15_000 });
    await expect.poll(() => app.page.evaluate(() => !!window.__nb.toolsB)).toBe(true);
    // Both panes show plan.pdf (the front file), not the other open file: one markup store.
    expect(await app.page.evaluate(() => window.__nb.toolsB!.store === (window.__nb.tools.store as unknown))).toBe(true);
    expect((await app.documents()).map((d) => d.name).sort()).toEqual(['plan-rev1.pdf', 'plan.pdf']);
    // Split Same Document is for starting a split only.
    expect((await app.command('view.splitSame')).enabled).toBe(false);

    // Draw in the left pane: the right pane draws it too.
    const a = await atB(app, FROM);
    const b = await atB(app, TO);
    const box = { x0: a.x, y0: a.y, x1: b.x, y1: b.y };
    const before = await changedPixelsB(app, box);
    await app.tool('rect');
    await app.drag(FROM, TO);
    await app.tool('select');
    const ids = await app.page.evaluate(() => window.__nb.tools.store.all().map((m) => m.id));
    expect(ids).toHaveLength(1);
    await expect.poll(async () => (await changedPixelsB(app, box, before.data)).changed).toBeGreaterThan(0);

    // Selecting it in the left pane leaves the right pane's selection alone.
    await app.page.evaluate((id) => window.__nb.tools.select([id]), ids[0]!);
    expect(await app.page.evaluate(() => [...window.__nb.tools.getState().selected])).toEqual(ids);
    expect(await app.page.evaluate(() => [...window.__nb.toolsB!.getState().selected])).toEqual([]);

    // Draw in the right pane: the store (and so the left pane) has both.
    await app.page.evaluate(() => window.__nb.toolsB!.setTool('rect'));
    await dragB(app, [100, 100], [160, 160]);
    await expect.poll(() => app.page.evaluate(() => window.__nb.tools.store.all().length)).toBe(2);

    await app.cmd('view.unsplit');
    await expect(app.page.locator('main.stage canvas')).toHaveCount(1);
    expect(await app.documents()).toHaveLength(2);
  });

  test('a mirrored pane ends when the left pane moves to a 3D model, rather than keeping the old PDF', async ({ app }) => {
    await app.open('plan.pdf');
    await app.page.locator('input[type=file][accept*="ifc"]').first().setInputFiles(app.fixture(MODEL));
    await expect(app.page.locator('.model-view')).toHaveAttribute('data-state', 'ready', { timeout: 90_000 });
    await app.page.locator('.doc-tab', { hasText: 'plan' }).click();
    await app.cmd('view.splitSame');
    await expect(app.page.locator('main.stage canvas')).toHaveCount(2, { timeout: 15_000 });
    expect((await app.command('view.unsplit')).enabled).toBe(true);

    await app.page.locator('.doc-tab', { hasText: 'kestrel-road-revA.ifc' }).first().click();
    await expect(app.page.locator('.model-view')).toHaveCount(1);
    // The right pane does not go on showing the PDF the left pane has left: the split ends.
    await expect.poll(async () => (await app.command('view.unsplit')).enabled).toBe(false);
    await expect.poll(() => app.page.evaluate(() => !!window.__nb.viewerB)).toBe(false);
    // The PDF stays open in its tab (documents() lists PDFs, not the model).
    expect((await app.documents()).map((d) => d.name)).toEqual(['plan.pdf']);
  });
});
