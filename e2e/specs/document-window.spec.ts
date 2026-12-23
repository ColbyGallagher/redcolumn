import type { Page } from '@playwright/test';
import { expect, test, type App } from '../support/app.ts';
import { PLAN } from '../support/driver.ts';

const MODEL = '../../docs/demo-sets/kestrel-road-revA.ifc';

// Two views of one open document: Split Same Document (two panes in the app's window) and
// New Window for This Document (the second view in a window of its own, for a second screen).

/** Page points of the rectangle drawn in these tests (inside plan.pdf's first page). */
const FROM: [number, number] = [300, 450];
const TO: [number, number] = [360, 510];

/** Client point of a page point in the second view, in whichever window shows it. */
const atB = (app: App, p: [number, number]) =>
  app.page.evaluate(([x, y]) => {
    const v = window.__nb.viewerB!;
    const [cx, cy] = v.pageToClient([x, y], v.currentPageIndex);
    return { x: cx, y: cy };
  }, p);

/** Drags with the mouse of the window the second view is in. */
async function dragB(app: App, win: Page, from: [number, number], to: [number, number]) {
  const a = await atB(app, from);
  const b = await atB(app, to);
  await win.mouse.move(a.x, a.y);
  await win.mouse.down();
  await win.mouse.move(b.x, b.y, { steps: 8 });
  await win.mouse.up();
}

/** How many device pixels of the second view's canvas, around the rectangle, differ from `before` (all of them when none). */
function changedPixelsB(win: Page, box: { x0: number; y0: number; x1: number; y1: number }, before?: number[]) {
  return win.evaluate(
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
    const before = await changedPixelsB(app.page, box);
    await app.tool('rect');
    await app.drag(FROM, TO);
    await app.tool('select');
    const ids = await app.page.evaluate(() => window.__nb.tools.store.all().map((m) => m.id));
    expect(ids).toHaveLength(1);
    await expect.poll(async () => (await changedPixelsB(app.page, box, before.data)).changed).toBeGreaterThan(0);

    // Selecting it in the left pane leaves the right pane's selection alone.
    await app.page.evaluate((id) => window.__nb.tools.select([id]), ids[0]!);
    expect(await app.page.evaluate(() => [...window.__nb.tools.getState().selected])).toEqual(ids);
    expect(await app.page.evaluate(() => [...window.__nb.toolsB!.getState().selected])).toEqual([]);

    // Draw in the right pane: the store (and so the left pane) has both.
    await app.page.evaluate(() => window.__nb.toolsB!.setTool('rect'));
    await dragB(app, app.page, [100, 100], [160, 160]);
    await expect.poll(() => app.page.evaluate(() => window.__nb.tools.store.all().length)).toBe(2);

    await app.cmd('view.unsplit');
    await expect(app.page.locator('main.stage canvas')).toHaveCount(1);
    expect(await app.documents()).toHaveLength(2);
  });

  test('New Window for This Document: its own page and zoom, shortcuts work in it, and edits are shared live with the app', async ({ app }) => {
    test.skip(app.kind === 'desktop', 'Playwright drives Electron child windows through the app driver, not page popups');
    await app.open('plan.pdf');
    const popupOpened = app.page.context().waitForEvent('page');
    await app.cmd('view.newWindow');
    await popupOpened;
    // The window that stays open (in development React opens, closes and opens it again).
    const windows = () => app.page.context().pages().filter((p) => p !== app.page && !p.isClosed());
    await expect.poll(async () => (await Promise.all(windows().map((p) => p.locator('.document-window main.stage canvas').count()))).some(Boolean), { timeout: 15_000 }).toBe(true);
    const win = windows().at(-1)!;
    await expect.poll(() => app.page.evaluate(() => window.__nb.viewerB?.pageSize(0)?.width ?? 0)).toBeGreaterThan(0);
    expect((await app.command('view.newWindow')).checked).toBe(true);
    // The app's window keeps one pane, and Split Vertical is not the state shown.
    await expect(app.page.locator('main.stage canvas')).toHaveCount(1);
    expect((await app.command('view.split')).checked).toBe(false);

    // Keys pressed in the window work on the window's view: the next page and a zoom, with the app's view unchanged.
    const mainBefore = await app.view();
    const zoomBefore = await app.page.evaluate(() => window.__nb.viewerB!.getView().zoom);
    await win.locator('.document-window main.stage canvas').click({ position: { x: 20, y: 20 } });
    await win.keyboard.press('PageDown');
    await expect.poll(() => app.page.evaluate(() => window.__nb.viewerB!.currentPageIndex)).toBe(1);
    await win.keyboard.press('Equal');
    await expect.poll(() => app.page.evaluate(() => window.__nb.viewerB!.getView().zoom)).toBeGreaterThan(zoomBefore);
    const mainAfter = await app.view();
    expect(mainAfter.pageIndex).toBe(mainBefore.pageIndex);
    expect(mainAfter.zoom).toBeCloseTo(mainBefore.zoom, 6);

    // Draw in the window: the app's document has the markup at once. The app hears of the window's
    // page on its next frame, and First Page (Home) is enabled only once it knows it is past page 1.
    await expect.poll(async () => (await app.command('view.firstPage')).enabled).toBe(true);
    await win.keyboard.press('Home');
    await expect.poll(() => app.page.evaluate(() => window.__nb.viewerB!.currentPageIndex)).toBe(0);
    await app.page.evaluate(() => window.__nb.toolsB!.setTool('rect'));
    await dragB(app, win, FROM, TO);
    await expect.poll(() => app.page.evaluate(() => window.__nb.tools.store.all().length)).toBe(1);
    // A markup drawn in the app shows in the window.
    const a = await atB(app, [100, 100]);
    const b = await atB(app, [160, 160]);
    const box = { x0: a.x, y0: a.y, x1: b.x, y1: b.y };
    const before = await changedPixelsB(win, box);
    await app.page.evaluate(() => window.__nb.toolsB!.setTool('select'));
    await app.page.locator('main.stage canvas').first().click({ position: { x: 5, y: 5 } });
    await app.tool('rect');
    await app.drag([100, 100], [160, 160]);
    await expect.poll(() => app.page.evaluate(() => window.__nb.tools.store.all().length)).toBe(2);
    await expect.poll(async () => (await changedPixelsB(win, box, before.data)).changed).toBeGreaterThan(0);
    await app.tool('select');

    // Undo pressed in the window undoes in the shared document.
    await win.locator('.document-window main.stage canvas').click({ position: { x: 20, y: 20 } });
    await win.keyboard.press('Control+KeyZ');
    await expect.poll(() => app.page.evaluate(() => window.__nb.tools.store.all().length)).toBe(1);

    // Closing the window ends the second view; the document stays open in the app.
    await win.close();
    await expect.poll(async () => (await app.command('view.newWindow')).checked).toBe(false);
    expect((await app.command('view.unsplit')).enabled).toBe(false);
    expect(await app.documents()).toHaveLength(1);
  });

  test('Split Vertical brings the second view back from its window into the app', async ({ app }) => {
    test.skip(app.kind === 'desktop', 'Playwright drives Electron child windows through the app driver, not page popups');
    await app.open('plan.pdf');
    await app.cmd('view.newWindow');
    const windows = () => app.page.context().pages().filter((p) => p !== app.page && !p.isClosed());
    await expect.poll(async () => (await Promise.all(windows().map((p) => p.locator('.document-window main.stage canvas').count()))).some(Boolean), { timeout: 15_000 }).toBe(true);
    // Turn the window's view to page 2, then bring it back: it keeps its page.
    await app.page.evaluate(() => (window.__nb.viewerB as unknown as { goToPage(i: number): void }).goToPage(1));
    await expect.poll(() => app.page.evaluate(() => window.__nb.viewerB!.currentPageIndex)).toBe(1);
    await app.cmd('view.split');
    await expect(app.page.locator('main.stage canvas')).toHaveCount(2, { timeout: 15_000 });
    await expect.poll(() => windows().length).toBe(0);
    expect((await app.command('view.split')).checked).toBe(true);
    expect((await app.command('view.newWindow')).checked).toBe(false);
    await expect.poll(() => app.page.evaluate(() => window.__nb.viewerB?.currentPageIndex)).toBe(1);
  });

  test('a text box is typed and formatted in the second window', async ({ app }) => {
    test.skip(app.kind === 'desktop', 'Playwright drives Electron child windows through the app driver, not page popups');
    await app.open('plan.pdf');
    await app.cmd('view.newWindow');
    const windows = () => app.page.context().pages().filter((p) => p !== app.page && !p.isClosed());
    await expect.poll(async () => (await Promise.all(windows().map((p) => p.locator('.document-window main.stage canvas').count()))).some(Boolean), { timeout: 15_000 }).toBe(true);
    const win = windows().at(-1)!;
    await expect.poll(() => app.page.evaluate(() => window.__nb.viewerB?.pageSize(0)?.width ?? 0)).toBeGreaterThan(0);
    await app.page.evaluate(() => window.__nb.toolsB!.setTool('text'));
    await dragB(app, win, [100, 100], [300, 160]);
    const editor = win.locator('.document-window [contenteditable="true"]');
    await expect(editor).toBeVisible();
    await editor.selectText();
    await win.keyboard.type('abc');
    // Bold the selection: the editor has to read it from its own window.
    await editor.selectText();
    await win.keyboard.press('Control+KeyB');
    await expect(editor.locator('span[data-b="1"]')).toHaveText('abc');
    await win.keyboard.type('xyz');
    await expect(editor).toHaveText('xyz');
    await win.keyboard.press('Escape');
  });

  /** Opens a document's second window and waits until its view has a page. */
  async function secondWindow(app: App): Promise<Page> {
    await app.cmd('view.newWindow');
    const windows = () => app.page.context().pages().filter((p) => p !== app.page && !p.isClosed());
    await expect.poll(async () => (await Promise.all(windows().map((p) => p.locator('.document-window main.stage canvas').count()))).some(Boolean), { timeout: 15_000 }).toBe(true);
    await expect.poll(() => app.page.evaluate(() => window.__nb.viewerB?.pageSize(0)?.width ?? 0)).toBeGreaterThan(0);
    return windows().at(-1)!;
  }

  const closed = (app: App) => expect.poll(async () => (await app.command('view.newWindow')).checked).toBe(false);
  const stored = (app: App) => app.page.evaluate(() => window.__nb.tools.store.all() as unknown as { text?: string; table?: { cells: string[][] } }[]);

  test.describe('the second window', () => {
    test.skip(() => test.info().project.name === 'desktop', 'Playwright drives Electron child windows through the app driver, not page popups');

    test('text being typed in it is kept when it is closed', async ({ app }) => {
      await app.open('plan.pdf');
      const win = await secondWindow(app);
      await app.page.evaluate(() => window.__nb.toolsB!.setTool('text'));
      await dragB(app, win, [100, 100], [300, 160]);
      await expect(win.locator('.document-window [contenteditable="true"]')).toBeFocused();
      await win.keyboard.type('hello');
      await win.close();
      await closed(app);
      expect((await stored(app)).map((m) => m.text)).toEqual(['hello']);
      await expect(app.page.locator('[contenteditable="true"]')).toHaveCount(0);
    });

    test('a table cell being typed in it is kept when it is closed', async ({ app }) => {
      await app.open('plan.pdf');
      await app.tool('table');
      await app.drag([100, 100], [400, 220]);
      await app.page.locator('.modal').filter({ hasText: 'Rows' }).locator('button[type=submit]').click();
      await app.tool('select');
      const win = await secondWindow(app);
      const inside = await atB(app, [110, 110]);
      await win.mouse.click(inside.x, inside.y);
      await win.keyboard.type('door');
      await expect(win.locator('.document-window textarea.text-editor')).toHaveValue('door');
      await win.close();
      await closed(app);
      expect((await stored(app))[0]!.table!.cells[0]![0]).toBe('door');
    });

    test('a form field being filled in it is kept when it is closed', async ({ app }) => {
      const fields = (PLAN as unknown as { permitForm: { fields: Record<string, { x: number; y: number; w: number; h: number }> } }).permitForm.fields;
      const qty = fields.Qty!;
      await app.open('permit-form.pdf');
      await app.cmd('tools.forms');
      const win = await secondWindow(app);
      await app.page.evaluate(() => window.__nb.toolsB!.setTool('select'));
      const p = await atB(app, [qty.x + qty.w / 2, qty.y + qty.h / 2]);
      await win.mouse.click(p.x, p.y);
      await expect(win.locator('.field-editor')).toBeFocused();
      await win.keyboard.press('ControlOrMeta+a');
      await win.keyboard.type('7');
      await win.close();
      await closed(app);
      const value = app.page.locator('.forms-panel .form-fields li').filter({ has: app.page.locator('.field-name', { hasText: / Qty$/ }) }).locator('input[type=text]');
      await expect(value).toHaveValue('7');
    });

    test('a menu opens in the window it was asked for in', async ({ app }) => {
      await app.open('plan.pdf');
      const win = await secondWindow(app);
      const add = (p: Page) => p.getByRole('button', { name: 'New or open PDF' });
      const menu = (p: Page) => p.locator('.ctx-root');
      await add(win).click();
      await expect(menu(win)).toBeVisible();
      await expect(menu(app.page)).toHaveCount(0);
      await win.keyboard.press('Escape');

      // After a right-click in the window, + in the app still opens in the app.
      const p = await atB(app, [100, 100]);
      await win.mouse.click(p.x, p.y, { button: 'right' });
      await expect(menu(win)).toBeVisible();
      await win.keyboard.press('Escape');
      await add(app.page).click();
      await expect(menu(app.page)).toBeVisible();
      await expect(menu(win)).toHaveCount(0);
      await app.page.keyboard.press('Escape');

      await win.mouse.click(p.x, p.y, { button: 'right' });
      await expect(menu(win)).toBeVisible();
      await win.close();
      await closed(app);
      await expect(menu(app.page)).toHaveCount(0);
      await add(app.page).click();
      await expect(menu(app.page)).toBeVisible();
    });

    test("the text editor's colour menu opens in it", async ({ app }) => {
      await app.open('plan.pdf');
      const win = await secondWindow(app);
      await app.page.evaluate(() => window.__nb.toolsB!.setTool('text'));
      await dragB(app, win, [100, 100], [300, 160]);
      await win.getByRole('button', { name: 'Text colour', exact: true }).click();
      await expect(win.locator('.color-pop')).toBeVisible();
      await expect(app.page.locator('.color-pop')).toHaveCount(0);
      // A press elsewhere in the window closes it, as it does in the app's.
      await win.locator('.document-window .page-nav, .document-window .pane').first().click({ position: { x: 5, y: 5 } });
      await expect(win.locator('.color-pop')).toHaveCount(0);
    });

    test('a stitched view brought back with Split Vertical shows its page', async ({ app }) => {
      await app.open('stitch.pdf');
      const groups = () => app.page.evaluate(() => (window.__nb.tools.store as unknown as { stitchGroups(): unknown[] }).stitchGroups().length);
      await expect.poll(groups, { timeout: 60_000 }).toBe(1);
      const win = await secondWindow(app);
      await win.locator('.document-window main.stage canvas').click({ position: { x: 20, y: 20 } });
      await app.cmd('view.stitched');
      await expect.poll(() => app.page.evaluate(() => window.__nb.viewerB!.getView().mode)).toBe('stitch');
      await app.cmd('view.split');
      await expect(app.page.locator('main.stage canvas')).toHaveCount(2, { timeout: 15_000 });
      await expect.poll(() => app.page.evaluate(() => window.__nb.viewerB?.getView().mode)).not.toBe('stitch');
      // The middle of the page it is on is inside the pane.
      await expect
        .poll(() =>
          app.page.evaluate(() => {
            const v = window.__nb.viewerB!;
            const size = v.pageSize(v.currentPageIndex)!;
            const [x, y] = v.pageToClient([size.width / 2, size.height / 2], v.currentPageIndex);
            const r = [...document.querySelectorAll('main.stage canvas')].at(-1)!.getBoundingClientRect();
            return x > r.left && x < r.right && y > r.top && y < r.bottom;
          }),
        )
        .toBe(true);
    });

    test('coming to the front does not make keys in the app act on it', async ({ app }) => {
      await app.open('plan.pdf');
      const win = await secondWindow(app);
      await app.page.locator('main.stage canvas').click({ position: { x: 20, y: 20 } });
      await win.evaluate(() => window.dispatchEvent(new Event('focus')));
      // Alt+Tab back to the app sends the second window a bare Alt: that is not a use of it.
      await win.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Alt', altKey: true })));
      await app.page.keyboard.press('PageDown');
      await expect.poll(async () => (await app.view()).pageIndex).toBe(1);
      expect(await app.page.evaluate(() => window.__nb.viewerB!.currentPageIndex)).toBe(0);
    });

    test('copying in it writes to its own clipboard, the one the browser allows', async ({ app }) => {
      await app.open('plan.pdf');
      await app.tool('rect');
      await app.drag([100, 100], [160, 160]);
      await app.tool('select');
      const win = await secondWindow(app);
      const spy = (p: Page) =>
        p.evaluate(() => {
          const w = window as unknown as { copied: string[] };
          w.copied = [];
          navigator.clipboard.writeText = async (t: string) => void w.copied.push(t);
        });
      const copied = (p: Page) => p.evaluate(() => (window as unknown as { copied: string[] }).copied.length);
      await spy(app.page);
      await spy(win);
      const on = await atB(app, [100, 130]);
      await win.mouse.click(on.x, on.y);
      await win.keyboard.press('ControlOrMeta+c');
      await expect.poll(() => copied(win)).toBe(1);
      expect(await copied(app.page)).toBe(0);
    });

    test('Open pressed in it asks its own window for the file', async ({ app }) => {
      await app.open('plan.pdf');
      const win = await secondWindow(app);
      const spy = (p: Page) =>
        p.evaluate(() => {
          const w = window as unknown as { asked: number; showOpenFilePicker: () => Promise<never> };
          w.asked = 0;
          w.showOpenFilePicker = async () => {
            w.asked++;
            throw new DOMException('cancelled', 'AbortError');
          };
        });
      const asked = (p: Page) => p.evaluate(() => (window as unknown as { asked: number }).asked);
      await spy(app.page);
      await spy(win);
      await win.locator('.document-window main.stage canvas').click({ position: { x: 20, y: 20 } });
      await win.keyboard.press('ControlOrMeta+o');
      await expect.poll(() => asked(win)).toBe(1);
      expect(await asked(app.page)).toBe(0);
    });

    test('without the system dialog, Open pressed in it still picks a file', async ({ app }) => {
      await app.open('plan.pdf');
      const win = await secondWindow(app);
      // As in a browser with no File System Access API.
      await app.page.evaluate(() => Object.assign(window, { showOpenFilePicker: undefined }));
      await win.evaluate(() => Object.assign(window, { showOpenFilePicker: undefined }));
      await win.locator('.document-window main.stage canvas').click({ position: { x: 20, y: 20 } });
      const chooser = win.waitForEvent('filechooser', { timeout: 10_000 });
      await win.keyboard.press('ControlOrMeta+o');
      await (await chooser).setFiles(app.fixture('plan-rev1.pdf'));
      await expect.poll(async () => (await app.documents()).map((d) => d.name).sort()).toEqual(['plan-rev1.pdf', 'plan.pdf']);
    });

    test('a blocked pop-up shows the second view beside the first', async ({ app }) => {
      await app.open('plan.pdf');
      await app.page.evaluate(() => {
        window.open = () => null;
      });
      await app.cmd('view.newWindow');
      await expect(app.page.locator('main.stage canvas')).toHaveCount(2, { timeout: 15_000 });
      await expect(app.page.getByText('The browser blocked the new window')).toBeVisible();
      await expect.poll(() => app.page.evaluate(() => window.__nb.viewerB?.pageSize(0)?.width ?? 0)).toBeGreaterThan(0);
      expect((await app.command('view.newWindow')).checked).toBe(false);
      expect((await app.command('view.split')).checked).toBe(true);
    });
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
