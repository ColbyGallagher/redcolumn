import { expect, openRibbonGroup, test, type App } from '../support/app.ts';
import { PLAN } from '../support/driver.ts';
import { boxInSetup, openSetup, setupStep, startStandard } from '../support/setup.ts';
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFString } from 'pdf-lib';
import { escapeRegExp } from '../../scripts/lib/safe-node.mjs';
import { pdfInfo, pdfPages, unzip } from '../support/files.ts';

// Document menu commands on fixtures/plan.pdf: three 1224 x 792 pt sheets (17 x 11 in, landscape).
//   page 1  LEVEL 1 PLAN (DOOR 1, DOOR 2)
//   page 2  DOOR SCHEDULE
//   page 3  GENERAL NOTES
// plan-rev1.pdf is the same three sheets with REVISION 1 written on the first.
const W = PLAN.page.width;
const H = PLAN.page.height;

const pageCount = async (app: App) => (await app.documents()).find((d) => d.active)?.pageCount;
const size = async (app: App, page: number) => {
  const p = await app.pageInfo(page);
  return [Math.round(p.width), Math.round(p.height)];
};
const sizes = async (app: App) => {
  const n = (await pageCount(app)) ?? 0;
  const out: number[][] = [];
  for (let i = 1; i <= n; i++) out.push(await size(app, i));
  return out;
};
/** Edited PDFs swap in asynchronously: wait for the page count, then for the sizes. */
const expectPages = async (app: App, expected: number[][]) => {
  await expect.poll(() => pageCount(app), { timeout: 20_000 }).toBe(expected.length);
  await expect.poll(() => sizes(app), { timeout: 20_000 }).toEqual(expected);
};
const goTo = (app: App, page: number) => app.page.evaluate((i) => window.__nb.viewer.goToPage(i), page - 1);

/** The PDF Save As writes, read back. */
async function saveAs(app: App) {
  const before = (await app.saved()).length;
  await app.cmd('file.saveAs');
  await expect.poll(async () => (await app.saved()).length, { timeout: 20_000 }).toBe(before + 1);
  return (await app.saved()).at(-1)!;
}

const modal = (app: App, title: string) => app.page.locator('.modal').filter({ has: app.page.locator('h3', { hasText: title }) });

/** Picks Pages › range in a page-choice fieldset (PageToolsDialog's usePageChoice). */
async function range(app: App, dialog: ReturnType<typeof modal>, pages: string) {
  await dialog.getByLabel('Page range').fill(pages);
}

const bookmarks = (app: App) =>
  app.page.evaluate(() =>
    (window.__nb.tools.store as unknown as { bookmarks(): { title: string; pageIndex: number }[] }).bookmarks().map((b) => ({ title: b.title, pageIndex: b.pageIndex })),
  );
const sheetNumbers = (app: App, count: number) =>
  app.page.evaluate((n) => {
    const sheets = (window.__nb.tools.store as unknown as { allSheets(): Record<number, { number?: string }> }).allSheets();
    return Array.from({ length: n }, (_, i) => sheets[i]?.number ?? null);
  }, count);

test.describe('document pages', () => {
  test.beforeEach(async ({ app }) => {
    await app.open('plan.pdf');
  });

  test('document.rotatePages and document.rotateCounterclockwise turn the current page', async ({ app }) => {
    await app.cmd('document.rotatePages');
    // A quarter turn swaps the page's width and height; only page 1 turns.
    await expectPages(app, [[H, W], [W, H], [W, H]]);
    const turned = await saveAs(app);
    expect((await pdfPages(turned.bytes)).map((p) => p.rotation)).toEqual([90, 0, 0]);
    await app.cmd('document.rotateCounterclockwise');
    await expectPages(app, [[W, H], [W, H], [W, H]]);
    await app.cmd('document.rotateCounterclockwise');
    await expectPages(app, [[H, W], [W, H], [W, H]]);
    expect((await pdfPages((await saveAs(app)).bytes)).map((p) => p.rotation)).toEqual([270, 0, 0]);
  });

  test('document.rotatePages turns every selected thumbnail, not just the first', async ({ app }) => {
    await app.cmd('document.thumbnails');
    const thumbs = app.page.locator('.thumbs .thumb');
    await expect.poll(() => thumbs.count()).toBe(3);
    await thumbs.nth(0).click();
    await thumbs.nth(2).click({ modifiers: ['ControlOrMeta'] });
    await app.cmd('document.rotatePages');
    await expectPages(app, [[H, W], [W, H], [H, W]]);
    expect((await pdfPages((await saveAs(app)).bytes)).map((p) => p.rotation)).toEqual([90, 0, 90]);
  });

  test('document.deletePages deletes the current page', async ({ app }) => {
    await goTo(app, 2);
    await app.cmd('document.deletePages');
    await expectPages(app, [[W, H], [W, H]]);
    await expect.poll(() => app.search('DOOR SCHEDULE')).toEqual([]);
    expect(await app.search('GENERAL NOTES')).toEqual([2]);
  });

  test('deleting the page in view goes to the one before it', async ({ app }) => {
    await goTo(app, 3);
    await app.cmd('document.deletePages');
    await expectPages(app, [[W, H], [W, H]]);
    // The old page 2, now the last one.
    await expect.poll(() => app.page.evaluate(() => window.__nb.viewer.currentPageIndex)).toBe(1);
  });

  test('document.deletePages needs two pages or more', async ({ app }) => {
    await app.cmd('document.deletePages');
    await expectPages(app, [[W, H], [W, H]]);
    // Page operations are off while one runs.
    await expect.poll(async () => (await app.command('document.deletePages')).enabled).toBe(true);
    await app.cmd('document.deletePages');
    await expectPages(app, [[W, H]]);
    expect((await app.command('document.deletePages')).enabled).toBe(false);
  });

  test('document.insertPages puts another PDF after the current page', async ({ app }) => {
    const chooser = app.page.waitForEvent('filechooser');
    await app.cmd('document.insertPages');
    await (await chooser).setFiles(app.fixture('plan-rev1.pdf'));
    // 3 + 3 pages; rev 1's sheets are pages 2 to 4.
    await expectPages(app, Array.from({ length: 6 }, () => [W, H]));
    await expect.poll(() => app.search('REVISION 1')).toEqual([2]);
    expect(await app.search('DOOR SCHEDULE')).toEqual([3, 5]);
  });

  test('document.bulkInsertPages puts several PDFs after the current page', async ({ app }) => {
    const chooser = app.page.waitForEvent('filechooser');
    await app.cmd('document.bulkInsertPages');
    await (await chooser).setFiles([app.fixture('plan-rev1.pdf'), app.fixture('plan-rev1.pdf')]);
    const dialog = modal(app, 'Bulk Insert PDFs');
    await dialog.locator('button[type=submit]').click();
    // 3 + 3 + 3 pages.
    await expectPages(app, Array.from({ length: 9 }, () => [W, H]));
  });

  test('document.bulkInsertPages inserts the files in the order they are dragged into', async ({ app }) => {
    // One page each, told apart by size.
    const sheet = async (name: string, side: number) => {
      const pdf = await PDFDocument.create();
      pdf.addPage([side, side]);
      return { name, mimeType: 'application/pdf', buffer: Buffer.from(await pdf.save()) };
    };
    const chooser = app.page.waitForEvent('filechooser');
    await app.cmd('document.bulkInsertPages');
    await (await chooser).setFiles([await sheet('small.pdf', 300), await sheet('large.pdf', 500)]);
    const dialog = modal(app, 'Bulk Insert PDFs');
    const rows = dialog.getByRole('listbox').getByRole('option');
    const from = (await rows.nth(1).boundingBox())!;
    const to = (await rows.nth(0).boundingBox())!;
    await app.page.mouse.move(from.x + 120, from.y + from.height / 2);
    await app.page.mouse.down();
    await app.page.mouse.move(to.x + 120, to.y + to.height / 2, { steps: 8 });
    await expect(rows).toHaveText(['large.pdf', 'small.pdf']);
    await app.page.mouse.up();
    await dialog.locator('button[type=submit]').click();
    await expectPages(app, [[W, H], [500, 500], [300, 300], [W, H], [W, H]]);
  });

  /** Drops files from outside the app on `selector`, as dragging them from the file manager does. */
  const dropFiles = async (app: App, selector: string, index: number, files: { name: string; buffer: Buffer }[]) => {
    await app.page.evaluate(
      ({ selector, index, files }) => {
        const target = document.querySelectorAll(selector)[index]!;
        const dt = new DataTransfer();
        for (const f of files) dt.items.add(new File([new Uint8Array(f.bytes)], f.name, { type: 'application/pdf' }));
        const r = target.getBoundingClientRect();
        // High in the target: the first half of a thumbnail, which drops before it.
        const at = { clientX: r.x + r.width / 2, clientY: r.y + 4, dataTransfer: dt, bubbles: true, cancelable: true };
        target.dispatchEvent(new DragEvent('dragenter', at));
        target.dispatchEvent(new DragEvent('dragover', at));
        target.dispatchEvent(new DragEvent('drop', at));
      },
      { selector, index, files: files.map((f) => ({ name: f.name, bytes: [...f.buffer] })) },
    );
  };
  /** A one-page PDF, side × side points, told apart from the plan's sheets by its size. */
  const square = async (name: string, side: number) => {
    const pdf = await PDFDocument.create();
    pdf.addPage([side, side]);
    return { name, buffer: Buffer.from(await pdf.save()) };
  };

  test('PDFs dropped on a thumbnail go in before that page, in the order dropped', async ({ app }) => {
    await app.cmd('document.thumbnails');
    await expect.poll(() => app.page.locator('.thumbs .thumb').count()).toBe(3);
    await dropFiles(app, '.thumbs .thumb', 1, [await square('small.pdf', 300), await square('large.pdf', 500)]);
    // Before page 2: page 1, small, large, then the old pages 2 and 3.
    await expectPages(app, [[W, H], [300, 300], [500, 500], [W, H], [W, H]]);
    expect(await app.search('DOOR SCHEDULE')).toEqual([4]);
  });

  test('a PDF dropped below the last thumbnail is appended', async ({ app }) => {
    await app.cmd('document.thumbnails');
    await expect.poll(() => app.page.locator('.thumbs .thumb').count()).toBe(3);
    await dropFiles(app, '.thumbs', 0, [await square('small.pdf', 300)]);
    await expectPages(app, [[W, H], [W, H], [W, H], [300, 300]]);
  });

  // fixtures/plan.pdf's sheets by their titles: [LEVEL 1 PLAN, DOOR SCHEDULE, GENERAL NOTES] → their page numbers.
  const sheetOrder = async (app: App) => [(await app.search('LEVEL 1 PLAN'))[0], (await app.search('DOOR SCHEDULE'))[0], (await app.search('GENERAL NOTES'))[0]];
  /**
   * Drags thumbnail `from` onto thumbnail `to`, `fraction` of the way across and down it: near its
   * start (0.2) or its end (0.8) whether the thumbnails stack in one column or sit side by side.
   */
  const dragThumb = async (app: App, from: number, to: number, fraction: number) => {
    await app.cmd('document.thumbnails');
    const thumbs = app.page.locator('.thumbs .thumb');
    await expect.poll(() => thumbs.count()).toBe(3);
    const box = (await thumbs.nth(to).boundingBox())!;
    await thumbs.nth(from).dragTo(thumbs.nth(to), { targetPosition: { x: box.width * fraction, y: box.height * fraction } });
  };

  test('a page dropped on the second half of a thumbnail goes after that page', async ({ app }) => {
    // Page 1 onto the end of page 2: the plan becomes page 2 and the schedule page 1.
    await dragThumb(app, 0, 1, 0.8);
    await expect.poll(() => sheetOrder(app), { timeout: 20_000 }).toEqual([2, 1, 3]);
  });

  test('a page dropped on the first half of a thumbnail goes before that page', async ({ app }) => {
    // Page 3 onto the start of page 1: the notes become page 1, the others move down one.
    await dragThumb(app, 2, 0, 0.2);
    await expect.poll(() => sheetOrder(app), { timeout: 20_000 }).toEqual([2, 3, 1]);
  });

  test('dragging a page near the bottom of the thumbnails scrolls them, and it drops out of the first view', async ({ app }) => {
    // 3 + 12 pages: more than the panel shows at once.
    await app.cmd('document.thumbnails');
    const thumbs = app.page.locator('.thumbs .thumb');
    await expect.poll(() => thumbs.count()).toBe(3);
    const pdf = await PDFDocument.create();
    for (let k = 0; k < 12; k++) pdf.addPage([300, 300]);
    const chooser = app.page.waitForEvent('filechooser');
    await app.cmd('document.insertPages');
    await (await chooser).setFiles({ name: 'many.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await pdf.save()) });
    await expect.poll(() => thumbs.count(), { timeout: 20_000 }).toBe(15);
    // The list that scrolls: the nearest scrolling element around the panel.
    const list = () =>
      app.page.evaluate(() => {
        for (let p: HTMLElement | null = document.querySelector('.pages-panel'); p; p = p.parentElement) {
          const o = getComputedStyle(p).overflowY;
          if ((o === 'auto' || o === 'scroll') && p.scrollHeight > p.clientHeight) {
            const r = p.getBoundingClientRect();
            return { top: r.top, bottom: r.bottom, x: r.left + r.width / 2, scrollTop: p.scrollTop };
          }
        }
        return null;
      });
    const before = (await list())!;
    expect(before.scrollTop).toBe(0);
    // Page 13 starts out of view, below the list's visible bottom.
    expect((await thumbs.nth(12).boundingBox())!.y).toBeGreaterThan(before.bottom);
    // Pick up page 1 and hold it 30 px inside the bottom edge, nudging it so the drag keeps reporting.
    // Chromium scrolls a list by itself only within 20 px of its edge (its autoscroll belt), which
    // is hard to hit, so this is past that and inside the panel's own 48 px band.
    const first = (await thumbs.nth(0).boundingBox())!;
    await app.page.mouse.move(first.x + first.width / 2, first.y + first.height / 2);
    await app.page.mouse.down();
    await app.page.mouse.move(first.x + first.width / 2, first.y + first.height / 2 + 20, { steps: 4 });
    for (let k = 0; k < 30; k++) {
      await app.page.mouse.move(before.x + (k % 2), before.bottom - 30);
      await app.page.waitForTimeout(50);
    }
    const after = (await list())!;
    expect(after.scrollTop).toBeGreaterThan(0);
    // Drop it on a page that was out of view, now scrolled into it.
    const target = (await thumbs.nth(12).boundingBox())!;
    expect(target.y).toBeGreaterThan(after.top);
    expect(target.y + target.height).toBeLessThan(after.bottom);
    await app.page.mouse.move(target.x + target.width * 0.2, target.y + target.height * 0.2, { steps: 4 });
    await app.page.mouse.up();
    // Page 1 goes before page 13: everything up to it moves up one, so it becomes page 12.
    await expect.poll(async () => (await app.search('LEVEL 1 PLAN'))[0], { timeout: 20_000 }).toBe(12);
  });

  test('dragging the last sheet to the first position scrolls up in a single drag, stops outside the edge zone, and keeps scroll on reorder or cancel', async ({ app }) => {
    // 3 + 12 pages: more than the panel shows at once.
    await app.cmd('document.thumbnails');
    const thumbs = app.page.locator('.thumbs .thumb');
    await expect.poll(() => thumbs.count()).toBe(3);
    const pdf = await PDFDocument.create();
    for (let k = 0; k < 12; k++) pdf.addPage([300, 300]);
    const chooser = app.page.waitForEvent('filechooser');
    await app.cmd('document.insertPages');
    await (await chooser).setFiles({ name: 'many.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await pdf.save()) });
    await expect.poll(() => thumbs.count(), { timeout: 20_000 }).toBe(15);

    const scroller = () =>
      app.page.evaluate(() => {
        for (let p: HTMLElement | null = document.querySelector('.pages-panel'); p; p = p.parentElement) {
          const o = getComputedStyle(p).overflowY;
          if ((o === 'auto' || o === 'scroll') && p.scrollHeight > p.clientHeight) {
            const r = p.getBoundingClientRect();
            const head = p.querySelector('.pages-head')?.getBoundingClientRect();
            const zoom = p.querySelector('.thumb-zoom')?.getBoundingClientRect();
            const visibleTop = head ? Math.max(r.top, head.bottom) : r.top;
            const visibleBottom = zoom ? Math.min(r.bottom, zoom.top) : r.bottom;
            return { top: visibleTop, bottom: visibleBottom, x: r.left + r.width / 2, scrollTop: p.scrollTop, maxScroll: p.scrollHeight - p.clientHeight };
          }
        }
        return null;
      });
    const setScroll = (top: number) =>
      app.page.evaluate((t) => {
        for (let p: HTMLElement | null = document.querySelector('.pages-panel'); p; p = p.parentElement) {
          const o = getComputedStyle(p).overflowY;
          if ((o === 'auto' || o === 'scroll') && p.scrollHeight > p.clientHeight) {
            p.scrollTop = t;
            return;
          }
        }
      }, top);

    // 1. Reordering partway down the list keeps the scroll position instead of jumping to the top.
    const info = (await scroller())!;
    const mid = Math.round(info.maxScroll / 2);
    await setScroll(mid);
    expect((await scroller())!.scrollTop).toBeGreaterThan(100);
    const midVisible = await app.page.evaluate(() => {
      const panel = document.querySelector('.pages-panel')!;
      const head = panel.querySelector('.pages-head')?.getBoundingClientRect().bottom ?? panel.getBoundingClientRect().top;
      const zoom = panel.querySelector('.thumb-zoom')?.getBoundingClientRect().top ?? panel.getBoundingClientRect().bottom;
      return [...panel.querySelectorAll('.thumbs .thumb')]
        .map((el, i) => ({ i, r: el.getBoundingClientRect() }))
        .filter(({ r }) => r.top >= head && r.bottom <= zoom)
        .map(({ i }) => i);
    });
    expect(midVisible.length).toBeGreaterThanOrEqual(2);
    const fromMid = midVisible[1]!;
    const toMid = midVisible[0]!;
    const toMidBox = (await thumbs.nth(toMid).boundingBox())!;
    await thumbs.nth(fromMid).dragTo(thumbs.nth(toMid), { targetPosition: { x: toMidBox.width * 0.2, y: toMidBox.height * 0.2 } });
    // Wait a couple of frames after the reload so any stale scrollIntoView would have fired.
    await app.page.waitForTimeout(500);
    expect(Math.abs((await scroller())!.scrollTop - mid)).toBeLessThan(20);

    // 2. Cancelling a drag does not reset the scroll position either.
    const fromCancelBox = (await thumbs.nth(toMid).boundingBox())!;
    await app.page.mouse.move(fromCancelBox.x + fromCancelBox.width / 2, fromCancelBox.y + fromCancelBox.height / 2);
    await app.page.mouse.down();
    await app.page.mouse.move(fromCancelBox.x + fromCancelBox.width / 2, fromCancelBox.y + fromCancelBox.height / 2 + 20, { steps: 4 });
    await app.page.keyboard.press('Escape');
    await app.page.mouse.up();
    await app.page.waitForTimeout(200);
    expect(Math.abs((await scroller())!.scrollTop - mid)).toBeLessThan(20);

    // 3. Dragging the last sheet (index 14) up to the first position (index 0) in a single drag:
    //    auto-scrolls upward when near the top of the visible thumbnail area (just below .pages-head),
    //    stops when moved out of the edge zone into the middle, and completes the drop at position 0.
    // Give the last page a label so we can verify it landed at index 0.
    await setScroll(info.maxScroll);
    const last = thumbs.nth(14);
    await last.locator('span').first().dblclick();
    await app.page.locator('.thumb-label-edit').fill('LAST-SHEET');
    await app.page.keyboard.press('Enter');
    await expect(last.locator('span').first()).toContainText('LAST-SHEET');

    const atBottom = (await scroller())!;
    expect(atBottom.scrollTop).toBeGreaterThan(100);
    const lastBox = (await last.boundingBox())!;
    await app.page.mouse.move(lastBox.x + lastBox.width / 2, lastBox.y + lastBox.height / 2);
    await app.page.mouse.down();
    await app.page.mouse.move(lastBox.x + lastBox.width / 2, lastBox.y + lastBox.height / 2 - 20, { steps: 4 });

    // Hold 20 px inside the top edge of the visible thumbnail area (right below .pages-head) -> scrolls up.
    await app.page.mouse.move(atBottom.x, atBottom.top + 20, { steps: 4 });
    await expect.poll(async () => (await scroller())!.scrollTop, { timeout: 5000 }).toBeLessThan(atBottom.scrollTop - 50);

    // Move out of the edge zone into the middle -> auto-scroll stops.
    const midY = (atBottom.top + atBottom.bottom) / 2;
    await app.page.mouse.move(atBottom.x, midY, { steps: 2 });
    await app.page.waitForTimeout(100);
    const paused = (await scroller())!.scrollTop;
    await app.page.waitForTimeout(250);
    expect((await scroller())!.scrollTop).toBe(paused);

    // Move back into the top edge zone and hold until the list reaches the very top (scrollTop === 0).
    await app.page.mouse.move(atBottom.x, atBottom.top + 10, { steps: 2 });
    await expect.poll(async () => (await scroller())!.scrollTop, { timeout: 10_000 }).toBe(0);

    // Drop on the first half of the first thumbnail -> last sheet becomes page 1.
    const firstBox = (await thumbs.nth(0).boundingBox())!;
    await app.page.mouse.move(firstBox.x + firstBox.width * 0.2, firstBox.y + firstBox.height * 0.2, { steps: 4 });
    await app.page.mouse.up();
    await expect.poll(async () => thumbs.nth(0).locator('span').first().textContent(), { timeout: 20_000 }).toContain('LAST-SHEET');
    // Wait for step 3's background page op to finish: the DOM updated optimistically via pendingMove,
    // while PagesPanel ignores new drags until busyPages clears and the reordered document swaps in.
    await expect.poll(async () => (await sheetNumbers(app, 15))[0], { timeout: 20_000 }).toBe('LAST-SHEET');
    await expect.poll(async () => (await app.command('document.rotatePages')).enabled, { timeout: 20_000 }).toBe(true);
    expect((await scroller())!.scrollTop).toBe(0);

    // 4. Scrollwheel works while a thumbnail is grabbed, and dropping moves it to the scrolled-to
    //    position without triggering a text-reading loading bar.
    const topBox = (await thumbs.nth(0).boundingBox())!;
    await app.page.mouse.move(topBox.x + topBox.width / 2, topBox.y + topBox.height / 2);
    await app.page.mouse.down();
    await app.page.mouse.move(topBox.x + topBox.width / 2, topBox.y + topBox.height / 2 + 12, { steps: 3 });
    await expect(app.page.locator('.thumb-drag-ghost')).toBeVisible();
    // Keep the pointer in the middle of the panel (outside the edge-scroll zones) and wheel down.
    await app.page.mouse.move(atBottom.x, midY, { steps: 2 });
    await app.page.mouse.wheel(0, 600);
    await expect.poll(async () => (await scroller())!.scrollTop, { timeout: 5000 }).toBeGreaterThan(100);
    // Wait for Chromium's smooth wheel-scroll animation to settle before capturing wheelScroll and dropping.
    await app.page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          let el: HTMLElement | null = document.querySelector('.pages-panel');
          while (el) {
            const o = getComputedStyle(el).overflowY;
            if ((o === 'auto' || o === 'scroll') && el.scrollHeight > el.clientHeight) break;
            el = el.parentElement;
          }
          if (!el) return resolve();
          let last = el.scrollTop;
          let stable = 0;
          const step = () => {
            if (el!.scrollTop === last) {
              if (++stable >= 3) return resolve();
            } else {
              last = el!.scrollTop;
              stable = 0;
            }
            requestAnimationFrame(step);
          };
          requestAnimationFrame(step);
        }),
    );
    const wheelScroll = (await scroller())!.scrollTop;
    // Drop onto whichever thumbnail is now under the cursor, and verify LAST-SHEET moved out of
    // position 0 immediately while scroll stayed put and no "Reading text" job bar appeared.
    await app.page.mouse.up();
    await expect(thumbs.nth(0).locator('span').first()).not.toContainText('LAST-SHEET');
    await app.page.waitForTimeout(300);
    expect(Math.abs((await scroller())!.scrollTop - wheelScroll)).toBeLessThan(20);
    await expect(app.page.getByText('Reading text')).toHaveCount(0);
  });

  test('Ctrl+A in the thumbnails selects every page', async ({ app }) => {
    await app.cmd('document.thumbnails');
    const thumbs = app.page.locator('.thumbs .thumb');
    await expect.poll(() => thumbs.count()).toBe(3);
    await thumbs.nth(1).click();
    await app.page.keyboard.press('Control+a');
    await expect(app.page.locator('.thumbs .thumb.selected')).toHaveCount(3);
    // Rotate acts on the selection: every page turns.
    await app.cmd('document.rotatePages');
    await expectPages(app, [[H, W], [H, W], [H, W]]);
  });

  test('document.insertBlank adds pages the size of the current one', async ({ app }) => {
    await app.cmd('document.insertBlank');
    const dialog = modal(app, 'Insert Blank Pages');
    await dialog.locator('#np-count').fill('2');
    await dialog.locator('button[type=submit]').click();
    await expectPages(app, Array.from({ length: 5 }, () => [W, H]));
    // After page 1: the schedule moves from page 2 to page 4.
    await expect.poll(() => app.search('DOOR SCHEDULE')).toEqual([4]);
  });

  test('document.insertBlank: a Letter page at the end', async ({ app }) => {
    await app.cmd('document.insertBlank');
    const dialog = modal(app, 'Insert Blank Pages');
    await dialog.locator('#np-size').selectOption('letter');
    await dialog.locator('#np-where').selectOption('end');
    await dialog.locator('button[type=submit]').click();
    // Letter portrait: 8.5 x 11 in.
    await expectPages(app, [[W, H], [W, H], [W, H], [612, 792]]);
  });

  test('document.extractPages saves the chosen pages as a new PDF', async ({ app }) => {
    await app.cmd('document.extractPages');
    const dialog = modal(app, 'Extract Pages');
    await range(app, dialog, '2-3');
    await dialog.locator('button[type=submit]').click();
    await expect.poll(async () => (await app.saved()).length, { timeout: 20_000 }).toBe(1);
    const [file] = await app.saved();
    expect(file!.name).toBe('plan (2 pages).pdf');
    expect(await pdfPages(file!.bytes)).toEqual([
      { width: W, height: H, rotation: 0 },
      { width: W, height: H, rotation: 0 },
    ]);
    // The document keeps its pages.
    expect(await pageCount(app)).toBe(3);
  });

  test('document.extractPages: one file per page, then delete them', async ({ app }) => {
    await app.cmd('document.extractPages');
    const dialog = modal(app, 'Extract Pages');
    await range(app, dialog, '1, 3');
    await dialog.getByLabel('One file per page (downloaded as a zip)').check();
    await dialog.getByLabel('Delete the pages from this document afterwards').check();
    await dialog.locator('button[type=submit]').click();
    await expect.poll(async () => (await app.saved()).length, { timeout: 20_000 }).toBe(1);
    const [zip] = await app.saved();
    expect(zip!.name).toBe('plan (pages).zip');
    const entries = unzip(zip!.bytes);
    expect(entries.map((e) => e.name)).toEqual(['plan p1.pdf', 'plan p3.pdf']);
    for (const e of entries) expect((await pdfPages(e.data)).length).toBe(1);
    // Only the schedule is left.
    await expectPages(app, [[W, H]]);
    await expect.poll(() => app.search('DOOR SCHEDULE')).toEqual([1]);
  });

  test('document.splitDocument: one file per page by default', async ({ app }) => {
    await app.cmd('document.splitDocument');
    await modal(app, 'Split Document').locator('button[type=submit]').click();
    await expect.poll(async () => (await app.saved()).length, { timeout: 20_000 }).toBe(1);
    const [zip] = await app.saved();
    expect(zip!.name).toBe('plan (split).zip');
    const entries = unzip(zip!.bytes);
    expect(entries.map((e) => e.name)).toEqual(['plan Part-1.pdf', 'plan Part-2.pdf', 'plan Part-3.pdf']);
    for (const e of entries) expect((await pdfPages(e.data)).length).toBe(1);
    expect(await pageCount(app)).toBe(3);
  });

  test('document.replacePages puts another PDF\'s page in place of the current one', async ({ app }) => {
    await app.cmd('document.replacePages');
    const dialog = modal(app, 'Replace Pages');
    await dialog.locator('input[type=file]').setInputFiles(app.fixture('plan-rev1.pdf'));
    // Its pages default to 1-1 (as many as are being replaced).
    await expect(dialog.getByLabel('Pages of the new PDF')).toHaveValue('1-1');
    await dialog.locator('button[type=submit]').click();
    await expectPages(app, [[W, H], [W, H], [W, H]]);
    await expect.poll(() => app.search('REVISION 1')).toEqual([1]);
  });

  test('document.cropPages crops margins off the current page', async ({ app }) => {
    await app.cmd('document.cropPages');
    const dialog = modal(app, 'Crop Pages');
    for (const side of ['Top', 'Right', 'Bottom', 'Left']) await dialog.getByLabel(side, { exact: true }).fill('1');
    await dialog.locator('button[type=submit]').click();
    // 1 in (72 pt) off each side of page 1: 1224 - 144 by 792 - 144.
    await expectPages(app, [[1080, 648], [W, H], [W, H]]);
  });

  test('document.pageSetup resizes every page to Arch D landscape', async ({ app }) => {
    await app.cmd('document.pageSetup');
    const dialog = modal(app, 'Page Setup');
    // The defaults: all pages, Arch D (24 x 36 in), landscape, content scaled to fit.
    await expect(dialog.getByLabel('Paper size')).toHaveValue('arch-d');
    await dialog.locator('button[type=submit]').click();
    await expectPages(app, [[2592, 1728], [2592, 1728], [2592, 1728]]);
  });

  test('document.headerFooter writes text on every page, and removes it again', async ({ app }) => {
    await app.cmd('document.headerFooter');
    const dialog = modal(app, 'Headers & Footers');
    await dialog.getByLabel('Footer right').fill('SHEET <<page>> OF <<pages>>');
    await dialog.getByLabel('Header left').fill('E2E HEADER');
    await dialog.locator('button[type=submit]').click();
    await expect(dialog).toBeHidden({ timeout: 20_000 });
    await expect.poll(() => app.search('E2E HEADER')).toEqual([1, 2, 3]);
    expect(await app.search('SHEET 2 OF 3')).toEqual([2]);
    await app.cmd('document.headerFooter');
    await modal(app, 'Headers & Footers').getByRole('button', { name: 'Remove existing' }).click();
    await expect(modal(app, 'Headers & Footers')).toBeHidden({ timeout: 20_000 });
    await expect.poll(() => app.search('E2E HEADER')).toEqual([]);
  });

  test('document.numberPages numbers the pages from a chosen start', async ({ app }) => {
    await app.cmd('document.numberPages');
    const dialog = modal(app, 'Number Pages');
    await expect(dialog.getByLabel('Footer right')).toHaveValue('Page <<page>> of <<pages>>');
    await dialog.getByLabel('First page no.').fill('5');
    await dialog.locator('button[type=submit]').click();
    await expect(dialog).toBeHidden({ timeout: 20_000 });
    // Numbered 5, 6, 7.
    await expect.poll(() => app.search('Page 7 of')).toEqual([3]);
    expect(await app.search('Page 5 of')).toEqual([1]);
  });

  test('document.addBookmark bookmarks the page in view; window.bookmarks shows them', async ({ app }) => {
    await app.cmd('document.addBookmark');
    await goTo(app, 3);
    await app.cmd('document.addBookmark');
    // Pages without a sheet number are titled by page.
    await expect.poll(() => bookmarks(app)).toEqual([
      { title: 'Page 1', pageIndex: 0 },
      { title: 'Page 3', pageIndex: 2 },
    ]);
    await app.cmd('window.files');
    expect((await app.command('window.bookmarks')).checked).toBe(false);
    await app.cmd('window.bookmarks');
    expect((await app.command('window.bookmarks')).checked).toBe(true);
    await expect(app.page.getByText('Page 3', { exact: true }).first()).toBeVisible();
  });

  test('Bookmarks panel: a bookmark gets a text colour, bold and italic, shown in the panel and saved in the outline', async ({ app }) => {
    await app.cmd('document.addBookmark');
    await app.cmd('window.bookmarks');
    const panel = app.page.locator('.bookmarks-panel');
    const name = panel.locator('.bookmark .name', { hasText: 'Page 1' });
    await name.click();
    await panel.getByRole('button', { name: 'Bookmark text color' }).click();
    await app.page.getByRole('dialog', { name: 'Bookmark text color' }).getByRole('button', { name: '#dc2626' }).click();
    await panel.getByRole('button', { name: 'Bold' }).click();
    await panel.getByRole('button', { name: 'Italic' }).click();
    await expect(panel.getByRole('button', { name: 'Bold' })).toHaveAttribute('aria-pressed', 'true');
    // #dc2626 is rgb(220, 38, 38).
    await expect(name).toHaveCSS('color', 'rgb(220, 38, 38)');
    await expect(name).toHaveCSS('font-weight', '700');
    await expect(name).toHaveCSS('font-style', 'italic');

    const out = await PDFDocument.load((await saveAs(app)).bytes);
    const item = out.catalog.lookup(PDFName.of('Outlines'), PDFDict).lookup(PDFName.of('First'), PDFDict);
    expect(item.lookup(PDFName.of('C'), PDFArray).asArray().map((n) => Math.round((n as PDFNumber).asNumber() * 255))).toEqual([220, 38, 38]);
    // Italic is bit 1 and bold bit 2 of /F.
    expect(item.lookup(PDFName.of('F'), PDFNumber).asNumber()).toBe(3);

    // Default color takes the colour off again.
    await panel.getByRole('button', { name: 'Bookmark text color' }).click();
    await app.page.getByRole('dialog', { name: 'Bookmark text color' }).getByRole('button', { name: 'Default color' }).click();
    await expect.poll(() => app.page.evaluate(() => (window.__nb.tools.store as unknown as { bookmarks(): { color?: string }[] }).bookmarks()[0]!.color)).toBeUndefined();
  });

  test('document.flatten burns markups into the page; document.unflatten brings them back', async ({ app }) => {
    await app.tool('text');
    await app.drag([300, 450], [600, 520]);
    await app.page.keyboard.type('FLATTENED WORDS');
    await app.page.keyboard.press('Control+Enter');
    await expect.poll(async () => (await app.markups()).map((m) => m.text)).toEqual(['FLATTENED WORDS']);
    // A markup is not page text.
    expect(await app.search('FLATTENED')).toEqual([]);

    await app.cmd('document.flatten');
    const dialog = modal(app, 'Flatten');
    await expect(dialog).toContainText('Burns 1 markup into the page content');
    await dialog.locator('button[type=submit]').click();
    await expect(app.notice()).toHaveText(/^Flattened 1 markup; Document › Unflatten brings them back\./, { timeout: 20_000 });
    expect(await app.markups()).toEqual([]);
    await expect.poll(() => app.search('FLATTENED')).toEqual([1]);

    await app.cmd('document.unflatten');
    await expect(app.notice()).toHaveText('Recovered 1 markup.', { timeout: 20_000 });
    await expect.poll(async () => (await app.markups()).map((m) => m.text)).toEqual(['FLATTENED WORDS']);
    await expect.poll(() => app.search('FLATTENED')).toEqual([]);
  });

  test("right-click › Flatten asks in the app's own dialog, never the browser's", async ({ app }) => {
    const browserDialogs: string[] = [];
    app.page.on('dialog', (d) => browserDialogs.push(d.message()));
    await app.tool('rect');
    await app.drag([300, 450], [400, 520]);
    await app.tool('select');
    const [m] = await app.markups();
    await app.page.evaluate((id) => window.__nb.tools.select([id]), m!.id);
    const flatten = async () => {
      // Where the edge is now: selecting the markup can change the toolbar, and with it the fitted view.
      const settled = async () => {
        const before = await app.at([300, 480]);
        await app.page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
        const after = await app.at([300, 480]);
        return before.x === after.x && before.y === after.y;
      };
      await expect.poll(settled).toBe(true);
      const edge = await app.at([300, 480]);
      await app.page.mouse.click(edge.x, edge.y, { button: 'right' });
      await app.page.getByRole('menuitem', { name: 'Flatten', exact: true }).click();
      const dialog = app.page.getByRole('dialog', { name: 'Flatten' });
      await expect(dialog).toContainText('Flatten 1 markup into the page?');
      return dialog;
    };
    // Cancel leaves the markup as it was.
    await (await flatten()).getByRole('button', { name: 'Cancel' }).click();
    expect((await app.markups()).map((x) => x.id)).toEqual([m!.id]);
    await (await flatten()).getByRole('button', { name: 'Flatten' }).click();
    await expect.poll(async () => (await app.markups()).length, { timeout: 20_000 }).toBe(0);
    expect(browserDialogs).toEqual([]);
  });

  test('document.reduceSize repacks the file and keeps its pages', async ({ app }) => {
    await app.cmd('document.reduceSize');
    await modal(app, 'Reduce File Size').locator('button[type=submit]').click();
    // plan.pdf is written without object streams, so packing it again makes it smaller.
    await expect(app.notice()).toHaveText(/^Reduced from [\d.]+ MB to [\d.]+ MB\./, { timeout: 20_000 });
    await expectPages(app, [[W, H], [W, H], [W, H]]);
    await expect.poll(() => app.search('DOOR SCHEDULE')).toEqual([2]);
  });

  test('document.repair writes a clean copy', async ({ app }) => {
    await app.cmd('document.repair');
    await expect(app.notice()).toHaveText(/^Repaired: the file was read and written again as a clean copy\./, { timeout: 20_000 });
    await expectPages(app, [[W, H], [W, H], [W, H]]);
    await expect.poll(() => app.search('GENERAL NOTES')).toEqual([3]);
  });

  test('document.properties shows the file and saves a new title', async ({ app }) => {
    await app.cmd('document.properties');
    const dialog = modal(app, 'Document Properties');
    await expect(dialog.getByLabel('Title')).toHaveValue('E2E plan');
    await expect(dialog.locator('dl.facts')).toContainText('Pages3');
    await expect(dialog.locator('dl.facts')).toContainText('17.00 × 11.00 in');
    await expect(dialog.locator('dl.facts')).toContainText('redcolumn e2e fixtures');
    await expect(async () => {
      await dialog.getByLabel('Title').fill('Renamed plan');
      await dialog.getByLabel('Author').fill('E2E Author');
      await expect(dialog.getByRole('button', { name: 'Save' })).toBeVisible({ timeout: 1000 });
    }).toPass({ timeout: 10_000 });
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(dialog).toBeHidden();
    await expect
      .poll(async () => {
        const info = await pdfInfo((await saveAs(app)).bytes);
        return [info.title, info.author];
      }, { timeout: 30_000 })
      .toEqual(['Renamed plan', 'E2E Author']);
    await app.cmd('document.properties');
    await expect(modal(app, 'Document Properties').getByLabel('Title')).toHaveValue('Renamed plan');
  });

  test('document.thumbnails opens the page thumbnails', async ({ app }) => {
    await app.cmd('window.files');
    expect((await app.command('window.pages')).checked).toBe(false);
    await app.cmd('document.thumbnails');
    expect((await app.command('window.pages')).checked).toBe(true);
  });

  test('Ctrl+C then Ctrl+V on a thumbnail duplicates the page with its markups', async ({ app }) => {
    await app.tool('rect');
    await app.drag([300, 450], [350, 500]);
    await expect.poll(async () => (await app.markups(1)).length).toBe(1);
    await app.cmd('document.thumbnails');
    await app.page.locator('.thumbs .thumb').first().click();
    await app.page.keyboard.press('Control+c');
    await expect(app.page.getByText(/^Page copied/)).toBeVisible();
    await app.page.keyboard.press('Control+v');
    // The copy goes in after the page, and its markup with it; the markup was not pasted as a markup.
    await expectPages(app, [[W, H], [W, H], [W, H], [W, H]]);
    expect(await app.search('LEVEL 1 PLAN')).toEqual([1, 2]);
    await expect.poll(async () => (await app.markups()).map((m) => m.page)).toEqual([1, 2]);
    const [a, b] = await app.markups();
    expect(b!.points).toEqual(a!.points);
    // One undo takes the page and its markup away again.
    await app.cmd('edit.undo');
    await expectPages(app, [[W, H], [W, H], [W, H]]);
    await expect.poll(async () => (await app.markups()).length).toBe(1);
  });

  test('Ctrl+V on the thumbnails with no pages copied pastes markups as usual', async ({ app }) => {
    await app.tool('rect');
    await app.drag([300, 450], [350, 500]);
    await expect.poll(async () => (await app.markups(1)).length).toBe(1);
    await app.page.evaluate(() => {
      const tools = window.__nb.tools as unknown as { store: { all(): { id: string }[] }; select(ids: string[]): void };
      tools.select([tools.store.all()[0]!.id]);
    });
    await app.cmd('edit.copy');
    await app.cmd('document.thumbnails');
    await app.page.locator('.thumbs .thumb').nth(1).click();
    await app.page.keyboard.press('Control+v');
    await expect.poll(async () => (await app.markups()).length).toBe(2);
    expect(await pageCount(app)).toBe(3);
  });

  test('a pasted copy of a page with PDF annotations saves them once more, with their own ids', async ({ app }) => {
    // A PDF of our own with a markup and a reply on page 1, opened again so they come from the file.
    await app.tool('rect');
    await app.drag([300, 450], [350, 500]);
    await expect.poll(async () => (await app.markups(1)).length).toBe(1);
    await app.page.evaluate(() => {
      const store = window.__nb.tools.store as unknown as { all(): { id: string }[]; update(id: string, patch: object): void };
      store.update(store.all()[0]!.id, { replies: [{ id: 'reply-1', author: 'E2E', text: 'Checked', createdAt: 1 }] });
    });
    const annotated = await saveAs(app);
    await app.page.locator('input[type=file][accept*="pdf"]').first().setInputFiles({ name: 'annotated.pdf', mimeType: 'application/pdf', buffer: annotated.bytes });
    await expect.poll(async () => (await app.documents()).find((d) => d.active)?.name, { timeout: 30_000 }).toMatch(/^annotated/);
    await expect.poll(async () => (await app.markups()).map((m) => m.page)).toEqual([1]);

    await app.cmd('document.thumbnails');
    await app.page.locator('.thumbs .thumb').first().click();
    await app.page.keyboard.press('Control+c');
    await expect(app.page.getByText(/^Page copied/)).toBeVisible();
    await app.page.keyboard.press('Control+v');
    await expectPages(app, [[W, H], [W, H], [W, H], [W, H]]);
    await expect.poll(async () => (await app.markups()).map((m) => m.page)).toEqual([1, 2]);
    // The copy's PDF annotations are hidden behind its markups, as the original page's are.
    const imported = await app.page.evaluate(() => (window.__nb.tools.store as unknown as { importedAnnotations(): Record<number, number[]> }).importedAnnotations());
    expect(imported[1]).toEqual(imported[0]);

    // Saved: each page has the same annotations, and no /NM is used twice.
    const saved = await PDFDocument.load((await saveAs(app)).bytes);
    const names = saved.getPages().map((p) => {
      const annots = p.node.Annots();
      return Array.from({ length: annots?.size() ?? 0 }, (_, i) => (annots!.lookup(i, PDFDict).lookup(PDFName.of('NM')) as PDFString | PDFHexString | undefined)?.decodeText() ?? '');
    });
    expect(names[0]!.length).toBeGreaterThan(1);
    expect(names[1]!.length).toBe(names[0]!.length);
    const all = names.flat().filter(Boolean);
    expect(new Set(all).size).toBe(all.length);
  });

  test('a smaller thumbnail size stacks the thumbnails in more columns', async ({ app }) => {
    await app.cmd('document.thumbnails');
    const thumbs = app.page.locator('.thumbs .thumb');
    await expect.poll(() => thumbs.count()).toBeGreaterThan(1);
    const columns = async () => new Set(await thumbs.evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().left)))).size;
    await app.page.getByLabel('Thumbnail size').fill('360');
    await expect.poll(columns).toBe(1);
    await app.page.getByLabel('Thumbnail size').fill('64');
    await expect.poll(columns).toBeGreaterThan(1);
  });

  test('picking a same-size page from the thumbnails keeps the zoom and the part of the sheet in view', async ({ app }) => {
    await app.cmd('document.thumbnails');
    const thumbs = app.page.locator('.thumbs .thumb');
    await expect.poll(() => thumbs.count()).toBeGreaterThan(1);
    const sizes = await app.page.evaluate(() => [0, 1].map((i) => window.__nb.viewer.pageSize(i)));
    test.skip(!sizes[0] || !sizes[1] || Math.abs(sizes[0].width - sizes[1].width) > 1 || Math.abs(sizes[0].height - sizes[1].height) > 1, 'needs two pages the same size');
    await app.page.evaluate(() => window.__nb.viewer.zoomBy(3, 100, 100));
    // The same spot on each sheet lands in the same place on screen (a continuous view stacks the sheets, so compare on-screen).
    const spot = (page: number) => app.page.evaluate((page) => ({ zoom: window.__nb.viewer.getView().zoom, at: window.__nb.viewer.pageToClient([100, 100], page) }), page);
    const before = await spot(0);
    await thumbs.nth(1).click();
    await expect.poll(() => app.page.evaluate(() => window.__nb.viewer.currentPageIndex)).toBe(1);
    const after = await spot(1);
    expect(after.zoom).toBeCloseTo(before.zoom, 5);
    expect(after.at[0]).toBeCloseTo(before.at[0], 0);
    expect(after.at[1]).toBeCloseTo(before.at[1], 0);
  });

  test('right-click between thumbnails offers only what needs no page', async ({ app }) => {
    await app.cmd('document.thumbnails');
    const thumbs = app.page.locator('.thumbs');
    const box = (await thumbs.boundingBox())!;
    await thumbs.click({ button: 'right', position: { x: 4, y: box.height - 4 } });
    const menu = app.page.locator('.ctx-menu').first();
    const item = (label: string) => menu.locator('.menu-item').filter({ has: app.page.locator('.label', { hasText: new RegExp(`^${escapeRegExp(label)}$`) }) });
    for (const label of ['Cut Pages', 'Copy Pages', 'Delete Pages…', 'Rotate Pages', 'Rename Page Label', 'Extract Pages…']) await expect(item(label)).toBeDisabled();
    for (const label of ['Insert Blank Page…', 'Insert Pages…', 'Number Pages…']) await expect(item(label)).toBeEnabled();
    await app.page.keyboard.press('Escape');
    // On a thumbnail, the page items are there.
    await app.page.locator('.thumbs .thumb').nth(1).click({ button: 'right' });
    for (const label of ['Copy Pages', 'Delete Pages…', 'Rename Page Label']) await expect(item(label)).toBeEnabled();
  });

  test.afterEach(async ({ app }) => {
    expect(app.errors).toEqual([]);
  });
});

// fixtures/sheets.pdf: each sheet has a room name and a scale note in the same boxes of its title block.
test.describe('page labels and scales from regions', () => {
  const S = PLAN.sheets;
  test.beforeEach(async ({ app }) => {
    await app.open('sheets.pdf');
  });

  /** Draws a region box; the tool stays armed after the first, else + Draw box arms it. */
  const drawBox = async (app: App, box: { x: number; y: number; w: number; h: number }) => {
    const arm = app.page.locator('.label-regions').getByRole('button', { name: '+ Draw box' });
    if (await arm.isVisible()) await arm.click();
    await app.drag([box.x, box.y], [box.x + box.w, box.y + box.h]);
  };

  test('document.labelRegions labels every page from the text in a box', async ({ app }) => {
    expect(await sheetNumbers(app, 3)).toEqual([null, null, null]);
    await app.cmd('document.labelRegions');
    const panel = app.page.locator('.label-regions');
    await expect(panel).toBeVisible();
    await drawBox(app, S.labelBox);
    await expect(panel.locator('.lr-text').first()).toHaveText(S.labels[0]!);
    await panel.getByRole('button', { name: 'Apply to 3 pages' }).click();
    await expect.poll(() => sheetNumbers(app, 3)).toEqual(S.labels);
  });

  test('document.setUpDrawingStandard opens the setup in its own window, asks for one box at a time and checks it on every sheet', async ({ app }) => {
    await app.cmd('document.setUpDrawingStandard');
    // The window that stays open (in development React opens, closes and opens it again).
    const windows = () => app.page.context().pages().filter((p) => p !== app.page && !p.isClosed());
    await expect.poll(async () => (await Promise.all(windows().map((p) => p.locator('.standards-wizard').count()))).some(Boolean)).toBe(true);
    const win = windows().at(-1)!;
    const wizard = win.locator('.standards-wizard');
    await wizard.getByLabel('Standard name').fill('Room sheets');
    await wizard.getByRole('button', { name: 'Start', exact: true }).click();
    // The drawing number first, and it cannot be skipped.
    await expect(wizard.locator('.sw-question h2')).toHaveText('Drawing number');
    await expect(wizard.getByRole('button', { name: 'Next', exact: true })).toBeDisabled();
    await expect(wizard.getByRole('button', { name: 'Skip', exact: true })).toHaveCount(0);
    await wizard.locator('.sw-checklist').getByRole('button', { name: 'Title' }).click();
    await expect(wizard.locator('.sw-question h2')).toHaveText('Title');
    // The sheet fills its pane (fitted, whole page): page points map straight onto its picture.
    const canvas = wizard.locator('.sheet-view-canvas');
    await expect(canvas).toBeVisible();
    const r = (await canvas.boundingBox())!;
    const at = (x: number, y: number) => [r.x + (x / W) * r.width, r.y + (y / H) * r.height] as const;
    const b = S.labelBox;
    await win.mouse.move(...at(b.x - 4, b.y - 4));
    await win.mouse.down();
    await win.mouse.move(...at(b.x + b.w + 4, b.y + b.h + 4), { steps: 8 });
    await win.mouse.up();
    await expect(wizard.locator('.sw-read')).toHaveText(`Reads: ${S.labels[0]}`);
    await expect(wizard.locator('.sw-verdict')).toContainText('Read on 3 of 3 sheets');
    await expect(wizard.locator('.sw-samples td').filter({ hasText: S.labels[2]! })).toHaveCount(1);
    // Saved as it goes: the standard is in the profile with its title box.
    await expect.poll(() => app.page.evaluate(() => JSON.stringify(localStorage).includes('Room sheets'))).toBe(true);
    await Promise.all([win.waitForEvent('close'), wizard.getByRole('button', { name: 'Close the setup' }).click()]);
  });

  test("document.drawingStandards opens the setup's review: the boxes read every sheet, its own fields too, and None goes back to the text", async ({ app }) => {
    const { win, wizard } = await openSetup(app);
    await startStandard(wizard, 'Rooms client');
    const page = { width: W, height: H };
    const b = S.labelBox;
    await boxInSetup(win, wizard, page, { x: b.x - 4, y: b.y - 4, w: b.w + 8, h: b.h + 8 });
    // "ROOM 101" is no drawing-number shape until the template says this client numbers sheets so.
    await expect(wizard.locator('.sw-verdict')).toContainText('Read on 0 of 3 sheets');
    await wizard.locator('.sw-checklist').getByRole('button', { name: 'Drawing numbers' }).click();
    await wizard.getByLabel('Drawing number template').fill('ROOM###');
    await wizard.locator('.sw-checklist').getByRole('button', { name: 'Drawing number', exact: false }).first().click();
    await expect(wizard.locator('.sw-read')).toHaveText(`Reads: ${S.labels[0]!.replace(' ', '')}`);
    await expect(wizard.locator('.sw-verdict')).toContainText('Read on 3 of 3 sheets');
    // A field of the client's own: named, then boxed; read on every sheet without the name printed in front (SCALE:).
    await wizard.locator('.sw-checklist').getByRole('button', { name: 'Your own fields' }).click();
    await wizard.getByLabel('Field name').fill('Scale');
    await wizard.getByRole('button', { name: 'Draw its box' }).click();
    const s = S.scaleBox;
    await boxInSetup(win, wizard, page, { x: s.x - 4, y: s.y - 4, w: s.w + 8, h: s.h + 8 });
    await setupStep(wizard, 'Review');
    await wizard.getByRole('button', { name: 'Read this document with it' }).click();
    await expect.poll(() => sheetNumbers(app, 3)).toEqual(S.labels.map((l) => l.replace(' ', '')));
    const fields = await app.page.evaluate(() => Object.values((window.__nb.tools as unknown as { store: { allSheets(): Record<number, { fields?: Record<string, string> }> } }).store.allSheets()).map((s) => s.fields));
    expect(fields).toEqual(S.scales.map((scale) => ({ Scale: scale })));
    await expect(app.notice()).toHaveText(/with Rooms client: 3 of 3 sheet numbers/);
    await Promise.all([win.waitForEvent('close'), wizard.getByRole('button', { name: 'Close the setup' }).click()]);

    // Document › Drawing Standards opens the setup at its review, on the standard the document is read with.
    const again = await openSetup(app, 'document.drawingStandards');
    await expect(again.wizard.locator('.sw-question h2').first()).toHaveText('Review');
    const choice = again.wizard.getByLabel('Drawing standard for this document');
    await expect(choice).toHaveValue(/.+/);
    await choice.selectOption('');
    await expect.poll(() => sheetNumbers(app, 3)).toEqual([null, null, null]);
    // The standard stays in the profile for the next set.
    await expect(choice.locator('option')).toContainText(['None (read from the text)', 'Rooms client']);
    await Promise.all([again.win.waitForEvent('close'), again.wizard.getByRole('button', { name: 'Close the setup' }).click()]);
  });

  test('a saved drawing standard is offered when a set it fits comes to the front', async ({ app }) => {
    const { win, wizard } = await openSetup(app);
    await startStandard(wizard, 'Rooms client');
    const b = S.labelBox;
    await boxInSetup(win, wizard, { width: W, height: H }, { x: b.x - 4, y: b.y - 4, w: b.w + 8, h: b.h + 8 });
    await expect(wizard.locator('.sw-verdict')).toContainText('Read on 0 of 3 sheets');
    await wizard.locator('.sw-checklist').getByRole('button', { name: 'Drawing numbers' }).click();
    await wizard.getByLabel('Drawing number template').fill('ROOM###');
    // Saved as it goes, and closed: this document is not read with it yet.
    await Promise.all([win.waitForEvent('close'), wizard.getByRole('button', { name: 'Close the setup' }).click()]);
    await app.open('plan.pdf');
    await app.open('sheets.pdf');
    const offer = app.page.locator('.standard-suggestion');
    await expect(offer).toContainText('This looks like a Rooms client set: 100% of the sheets checked fit');
    await offer.getByRole('button', { name: 'Use Rooms client' }).click();
    await expect(offer).toHaveCount(0);
    await expect.poll(() => sheetNumbers(app, 3)).toEqual(S.labels.map((l) => l.replace(' ', '')));
    // Back to the text alone: the standard is not offered for this set again.
    const again = await openSetup(app, 'document.drawingStandards');
    await again.wizard.getByLabel('Drawing standard for this document').selectOption('');
    await expect.poll(() => sheetNumbers(app, 3)).toEqual([null, null, null]);
    await expect.poll(() => app.page.evaluate(() => (window.__nb.tools.store as unknown as { declinedStandards(): string[] }).declinedStandards().length)).toBe(1);
    await Promise.all([again.win.waitForEvent('close'), again.wizard.getByRole('button', { name: 'Close the setup' }).click()]);
    await app.open('plan.pdf');
    await app.open('sheets.pdf');
    await expect(offer).toHaveCount(0);
  });

  test('document.labelRegions: typed labels, numbered on', async ({ app }) => {
    await app.cmd('document.labelRegions');
    const panel = app.page.locator('.label-regions');
    await panel.getByLabel('Type it').check();
    await panel.getByRole('textbox', { name: 'Page label' }).fill('E-201');
    await expect(panel.locator('.lr-preview')).toHaveText('Pages 1-3: E-201, E-202, E-203');
    await panel.getByRole('textbox', { name: 'Page label' }).press('Enter');
    await expect.poll(() => sheetNumbers(app, 3)).toEqual(['E-201', 'E-202', 'E-203']);
  });

  test('document.scaleRegions reads each page\'s scale note', async ({ app }) => {
    for (const p of [1, 2, 3]) expect((await app.pageInfo(p)).scale).toBeUndefined();
    await app.cmd('document.scaleRegions');
    const panel = app.page.locator('.label-regions');
    await expect(panel).toBeVisible();
    await drawBox(app, S.scaleBox);
    await expect(panel.locator('.lr-text').first()).toHaveText(`SCALE: ${S.scales[0]}`);
    await panel.getByRole('button', { name: 'Apply to 3 pages' }).click();
    // The equations as the scale control writes them: feet without the 0".
    await expect.poll(async () => [(await app.pageInfo(1)).scale, (await app.pageInfo(2)).scale, (await app.pageInfo(3)).scale]).toEqual([`1/4" = 1'`, `1/8" = 1'`, `1" = 20'`]);
  });

  test('document.labelRegions joins the text of two boxes', async ({ app }) => {
    await app.cmd('document.labelRegions');
    await drawBox(app, S.labelBox);
    await drawBox(app, S.scaleBox);
    const panel = app.page.locator('.label-regions');
    await expect(panel.locator('.lr-text')).toHaveText([S.labels[0]!, `SCALE: ${S.scales[0]}`]);
    await panel.locator('select').selectOption(' - ');
    await panel.getByRole('button', { name: 'Apply to 3 pages' }).click();
    await expect.poll(() => sheetNumbers(app, 3)).toEqual(S.labels.map((l, i) => `${l} - SCALE: ${S.scales[i]}`));
  });

  test('Bookmarks panel: From regions names a bookmark for every page from two boxes, and renames them in place the second time', async ({ app }) => {
    await app.cmd('window.bookmarks');
    await app.page.locator('.bookmarks-panel').getByRole('button', { name: 'From regions…' }).click();
    const panel = app.page.locator('.label-regions');
    await expect(panel.getByRole('radio', { name: 'Bookmark' })).toBeChecked();
    await drawBox(app, S.labelBox);
    await drawBox(app, S.scaleBox);
    await panel.locator('select').selectOption(' - ');
    await panel.getByRole('button', { name: 'Apply to 3 pages' }).click();
    await expect.poll(() => bookmarks(app)).toEqual(S.labels.map((l, i) => ({ title: `${l} - SCALE: ${S.scales[i]}`, pageIndex: i })));
    // Page labels are left alone.
    expect(await sheetNumbers(app, 3)).toEqual([null, null, null]);
    // Again with one box: the same three bookmarks, renamed.
    await app.page.locator('.bookmarks-panel').getByRole('button', { name: 'From regions…' }).click();
    await drawBox(app, S.labelBox);
    await panel.getByRole('button', { name: 'Apply to 3 pages' }).click();
    await expect.poll(() => bookmarks(app)).toEqual(S.labels.map((title, pageIndex) => ({ title, pageIndex })));
  });

  // Each sheet repeats "SHEET n OF 3" at the top and its room name and scale note at the bottom.
  test('tools.bulkRedact finds the repeated header and removes it from every page', async ({ app }) => {
    expect(await app.search('SHEET')).toEqual([1, 2, 3]);
    await app.cmd('tools.bulkRedact');
    const panel = app.page.locator('.label-regions');
    await expect(panel.locator('.lr-text')).toHaveText(['Header: SHEET 1 OF 3', `Footer 1: ${S.labels[0]}`, `Footer 2: SCALE: ${S.scales[0]}`]);
    await expect(panel.locator('.lr-count')).toHaveText(['3/3', '3/3', '3/3']);
    // Keep the header only.
    await panel.getByRole('button', { name: 'Remove box' }).nth(2).click();
    await panel.getByRole('button', { name: 'Remove box' }).nth(1).click();
    await panel.getByRole('button', { name: 'Redact 3 pages' }).click();
    await expect(app.notice()).toHaveText(/^Redacted: removed .* on 3 pages\. Checked: no text is left/, { timeout: 30_000 });
    expect(await app.search('SHEET')).toEqual([]);
    expect(await app.search(S.labels[1]!)).toEqual([2]);
  });

  test('tools.bulkRedact removes a drawn box on even pages only', async ({ app }) => {
    await app.cmd('tools.bulkRedact');
    const panel = app.page.locator('.label-regions');
    await expect(panel.locator('.lr-count')).toHaveCount(3);
    for (let i = 0; i < 3; i++) await panel.getByRole('button', { name: 'Remove box' }).first().click();
    await drawBox(app, S.labelBox);
    await expect(panel.locator('.lr-text')).toHaveText([S.labels[0]!]);
    await panel.getByLabel('Even').check();
    await panel.getByRole('button', { name: 'Redact 1 page' }).click();
    await expect(app.notice()).toHaveText(/^Redacted: removed .* on 1 page\./, { timeout: 30_000 });
    expect(await app.search('ROOM')).toEqual([1, 3]);
  });

  test.describe('from the ribbon', () => {
    test.use({ toolbar: 'ribbon' });

    test('tools.bulkRedact on the Bulk tab covers the boxes', async ({ app }) => {
      const ribbon = app.page.locator('.ribbon, .rb-tabs');
      await ribbon.getByRole('tab', { name: 'Bulk' }).click();
      await openRibbonGroup(app, 'Redact');
      await ribbon.locator('[data-ribbon-command="tools.bulkRedact"]').click();
      const panel = app.page.locator('.label-regions');
      await expect(panel.locator('.lr-count')).toHaveCount(3);
      await panel.getByLabel('Cover with').check();
      await panel.getByRole('button', { name: 'Redact 3 pages' }).click();
      await expect(app.notice()).toHaveText(/^Redacted: removed .* on 3 pages\./, { timeout: 30_000 });
      expect(await app.search('ROOM')).toEqual([]);
      expect(await app.search('SCALE')).toEqual([]);
    });
  });

  test.afterEach(async ({ app }) => {
    expect(app.errors).toEqual([]);
  });
});
