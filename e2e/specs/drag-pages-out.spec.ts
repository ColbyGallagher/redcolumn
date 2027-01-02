import { existsSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { expect, test, type App } from '../support/app.ts';
import { pdfPages } from '../support/files.ts';

// Pages dragged out of the Thumbnails panel. The system's own drag needs a person holding a real
// mouse button, so the test intercepts the native drag start instead of invoking the OS modal loop.

const dragged = (app: App) => app.electron!.evaluate(() => (globalThis as unknown as { __e2eDragged: string[] }).__e2eDragged);

async function panel(app: App) {
  await app.open('plan.pdf');
  await app.cmd('document.thumbnails');
  const thumbs = app.page.locator('.thumbs .thumb');
  await expect.poll(() => thumbs.count()).toBe(3);
  return thumbs;
}

test('dragging thumbnails out of the window drags a PDF of those pages (fallback startDrag path)', async ({ app }) => {
  test.skip(app.kind !== 'desktop', 'Only the desktop app drags files out.');
  await app.electron!.evaluate(({ BrowserWindow, ipcMain }) => {
    const files: string[] = [];
    Object.assign(globalThis, { __e2eDragged: files });
    // Force fallback to prepare + startDrag so this test verifies the temp-file path on all OSes.
    ipcMain.removeHandler('dragout:start-virtual');
    ipcMain.handle('dragout:start-virtual', () => null);
    BrowserWindow.getAllWindows()[0]!.webContents.startDrag = (item) => void files.push(item.file);
  });
  const thumbs = await panel(app);
  await thumbs.nth(2).click();
  await thumbs.nth(1).click({ modifiers: ['ControlOrMeta'] });

  const box = (await thumbs.nth(1).boundingBox())!;
  await app.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await app.page.mouse.down();
  await app.page.mouse.move(box.x + box.width / 2 + 20, box.y + box.height / 2);
  await expect(app.page.locator('.thumb-drag-ghost')).toBeVisible();
  await app.page.mouse.move(-40, box.y);

  await expect.poll(async () => (await dragged(app)).length, { timeout: 20_000 }).toBe(1);
  const [file] = await dragged(app);
  // Pages 2 and 3, in page order whatever the order they were picked in.
  expect(basename(file!)).toBe('plan pages 2-3.pdf');
  const pages = await pdfPages(readFileSync(file!));
  expect(pages).toHaveLength(2);
  // The thumbnail drag is over: nothing is left following the pointer, and the document is as it was.
  await expect(app.page.locator('.thumb-drag-ghost')).toHaveCount(0);
  await app.page.mouse.up();
  await expect.poll(() => thumbs.count()).toBe(3);
  expect(existsSync(file!)).toBe(true);
  expect(app.errors).toEqual([]);
});

test('dragging thumbnails out of the window uses the async virtual-file start/finish protocol', async ({ app }) => {
  test.skip(app.kind !== 'desktop', 'Only the desktop app drags files out.');
  await app.electron!.evaluate(({ ipcMain }) => {
    const events: { started: string[]; finished: { id: string; bytes: number[] }[] } = { started: [], finished: [] };
    Object.assign(globalThis, { __e2eVirtualDrag: events });
    ipcMain.removeHandler('dragout:start-virtual');
    ipcMain.handle('dragout:start-virtual', (_event, name: string) => {
      events.started.push(name);
      return 'e2e-vd-1';
    });
    ipcMain.removeHandler('dragout:finish-virtual');
    ipcMain.handle('dragout:finish-virtual', (_event, id: string, data: Uint8Array) => {
      events.finished.push({ id, bytes: Array.from(data) });
      return true;
    });
  });

  const thumbs = await panel(app);
  await thumbs.nth(2).click();
  await thumbs.nth(1).click({ modifiers: ['ControlOrMeta'] });

  const box = (await thumbs.nth(1).boundingBox())!;
  await app.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await app.page.mouse.down();
  await app.page.mouse.move(box.x + box.width / 2 + 20, box.y + box.height / 2);
  await expect(app.page.locator('.thumb-drag-ghost')).toBeVisible();
  await app.page.mouse.move(-40, box.y);

  // Virtual drag starts immediately and delivers the extracted 2-page PDF asynchronously.
  await expect
    .poll(
      () => app.electron!.evaluate(() => (globalThis as unknown as { __e2eVirtualDrag: { finished: unknown[] } }).__e2eVirtualDrag.finished.length),
      { timeout: 20_000 },
    )
    .toBe(1);

  const rec = await app.electron!.evaluate(
    () => (globalThis as unknown as { __e2eVirtualDrag: { started: string[]; finished: { id: string; bytes: number[] }[] } }).__e2eVirtualDrag,
  );
  expect(rec.started).toEqual(['plan pages 2-3.pdf']);
  expect(rec.finished[0]!.id).toBe('e2e-vd-1');
  const pages = await pdfPages(new Uint8Array(rec.finished[0]!.bytes));
  expect(pages).toHaveLength(2);

  await expect(app.page.locator('.thumb-drag-ghost')).toHaveCount(0);
  await app.page.mouse.up();
  await expect.poll(() => thumbs.count()).toBe(3);
  expect(app.errors).toEqual([]);
});
