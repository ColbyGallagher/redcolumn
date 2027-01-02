import { expect, test, type App } from '../support/app.ts';
import type { Pt } from '../support/driver.ts';
import { contentText } from '../support/files.ts';

// Erase Content with an outline removes only what lies inside the outline.
// On page 1 "DOOR 2" is set at x 420, baseline y 330, 12 pt. The triangle below has the box
// 410-480 by 315-340 as its bounds but only its upper-right half: the end of the word is in it, the start is not.
test.describe('erase content', () => {
  test.beforeEach(async ({ app }) => {
    await app.open('plan.pdf');
  });

  test('clicking the corners erases what is inside the outline, not the whole box', async ({ app }) => {
    expect(await app.search('DOOR 2')).toEqual([1, 2]);
    await app.cmd('edit.eraseContent');
    await app.clicks([[410, 315], [480, 315], [480, 340], [410, 315]]);
    await expect.poll(() => app.search('DOOR 2'), { timeout: 30_000 }).toEqual([2]);
    // What lies in the bounds but outside the outline stays.
    expect(await app.search('DOO')).toContain(1);
    expect(await app.search('DOOR 1')).toEqual([1, 2]);
    expect(await app.markups()).toEqual([]);
    // The tool stays on, for the next area.
    expect((await app.toolState()).tool).toBe('eraseContent');
  });

  test('edit.cutContent with an outline copies it and removes only what is inside', async ({ app }) => {
    await app.cmd('edit.cutContent');
    await app.clicks([[410, 315], [480, 315], [480, 340], [410, 315]]);
    await expect.poll(() => app.search('DOOR 2'), { timeout: 30_000 }).toEqual([2]);
    expect(await app.search('DOO')).toContain(1);
    await expect.poll(async () => (await app.command('edit.paste')).enabled).toBe(true);
    expect((await app.toolState()).tool).toBe('select');
  });

  // The copy is what makes a cut safe: without it the drawing must stay as it was.
  test('edit.cutContent removes nothing when the area cannot be copied', async ({ app }) => {
    await app.page.evaluate(() => {
      HTMLCanvasElement.prototype.toBlob = function (done: BlobCallback) {
        done(null);
      };
    });
    await app.cmd('edit.cutContent');
    await app.drag([410, 315], [480, 340]);
    await expect(app.errorBar()).toContainText('nothing was removed');
    expect(await app.search('DOOR 2')).toEqual([1, 2]);
  });

  /** The points of the only markup, each within half a point of what is expected. */
  const expectBox = async (app: App, from: Pt, to: Pt) => {
    await expect.poll(async () => (await app.markups()).length).toBe(1);
    const [m] = await app.markups();
    expect(m!.type).toBe('image');
    for (const [i, want] of [from, to].entries()) {
      expect(Math.abs(m!.points[i]![0] - want[0])).toBeLessThan(0.5);
      expect(Math.abs(m!.points[i]![1] - want[1])).toBeLessThan(0.5);
    }
  };

  const pasteAtPointer = async (app: App, at: Pt) => {
    // A search box still holding the focus would take the paste as text.
    await app.page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    const c = await app.at(at);
    await app.page.mouse.move(c.x, c.y);
    await app.page.keyboard.press('ControlOrMeta+v');
  };

  for (const outline of [false, true]) {
    test(`a ${outline ? 'polygon' : 'box'} cut pastes back in place, moves, resizes, and one undo each restores`, async ({ app }) => {
      // Zoomed in, so the small piece's handles leave its middle free to drag, and the outline's
      // corners are far enough apart not to close it early.
      await app.page.evaluate(() => window.__nb.viewer.zoomToRect({ x: 380, y: 290, w: 320, h: 200 }, 2));
      await app.cmd('edit.cutContent');
      if (outline) await app.clicks([[410, 315], [480, 315], [480, 340], [410, 340], [410, 315]]);
      else await app.drag([410, 315], [480, 340]);
      await expect(app.notice()).toContainText('Cut: removed');
      await expect(app.notice()).toContainText('+Shift+V');
      expect(await app.markups()).toEqual([]);

      await app.cmd('edit.pasteInPlace');
      await expectBox(app, [410, 315], [480, 340]);
      // Room below and to the right of the piece, on screen, to move and resize it in.
      await app.page.evaluate(() => window.__nb.viewer.zoomToRect({ x: 380, y: 290, w: 360, h: 260 }, 1.5));
      // Moved right and down by dragging its middle. Snapping may pull it a little, so only its
      // size is exact.
      const box = async () => {
        const [[x0, y0], [x1, y1]] = (await app.markups())[0]!.points as [[number, number], [number, number]];
        return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
      };
      await app.drag([445, 327.5], [545, 427.5]);
      await expect.poll(async () => (await box()).x).toBeGreaterThan(470);
      const moved = await box();
      expect(moved.y).toBeGreaterThan(375);
      expect(Math.abs(moved.w - 70)).toBeLessThan(0.5);
      expect(Math.abs(moved.h - 25)).toBeLessThan(0.5);
      // Resized by its lower right corner.
      await app.drag([moved.x + moved.w, moved.y + moved.h], [moved.x + 160, moved.y + 70]);
      await expect.poll(async () => (await box()).w).toBeGreaterThan(110);

      // Resize, move, paste and then the cut itself.
      for (let i = 0; i < 4; i++) await app.cmd('edit.undo');
      await expect.poll(() => app.search('DOOR 2')).toEqual([1, 2]);
      expect(await app.markups()).toEqual([]);
      // Searched only now: going to a hit turns the page, and Paste in Place pastes on the page shown.
      await app.cmd('edit.redo');
      await expect.poll(() => app.search('DOOR 2')).toEqual([2]);
    });
  }

  test('Ctrl+V places the cut piece at the pointer at the size it was cut', async ({ app }) => {
    await app.cmd('edit.cutContent');
    await app.drag([410, 315], [480, 340]);
    await expect(app.notice()).toContainText('Cut: removed');
    await pasteAtPointer(app, [600, 450]);
    // 70 x 25 pt, its top left corner at the pointer.
    await expectBox(app, [600, 450], [670, 475]);
  });

  test('on a turned sheet a cut pastes back in place and at the pointer', async ({ app }) => {
    await app.open('rotated.pdf');
    await app.cmd('view.nextPage');
    await expect.poll(async () => (await app.view()).pageIndex).toBe(1);
    await app.cmd('edit.cutContent');
    await app.drag([200, 170], [360, 210]);
    await expect(app.notice()).toContainText('Cut: removed');
    await expect.poll(() => app.search('SECTIONS')).toEqual([]);
    await app.cmd('edit.pasteInPlace');
    await expectBox(app, [200, 170], [360, 210]);
    await app.cmd('edit.undo');
    await expect.poll(async () => (await app.markups()).length).toBe(0);
    await pasteAtPointer(app, [300, 500]);
    await expectBox(app, [300, 500], [460, 540]);
  });

  test('on a sheet turned by /Rotate 90, the outline lands where it was drawn', async ({ app }) => {
    // Page 2 shows "TYPICAL CROSS SECTIONS" at x 100, baseline y 200, 20 pt. The triangle's upper-right half
    // takes the end of the line (from about x 290); the box it sits in also holds the start, which stays.
    await app.open('rotated.pdf');
    await app.cmd('view.nextPage');
    await expect.poll(async () => (await app.view()).pageIndex).toBe(1);
    expect(await app.search('SECTIONS')).toEqual([2]);
    await app.cmd('edit.eraseContent');
    await app.clicks([[200, 170], [360, 170], [360, 210], [200, 170]]);
    await expect.poll(() => app.search('SECTIONS'), { timeout: 30_000 }).toEqual([]);
    expect(await app.search('TYPICAL')).toEqual([2]);
  });

  /** The red channel of the screen pixel at a page point: 0 on black, 255 on white. */
  const shade = async (app: App, at: Pt) => {
    const c = await app.at(at);
    const png = (await app.page.screenshot({ clip: { x: c.x, y: c.y, width: 1, height: 1 } })).toString('base64');
    return app.page.evaluate(async (b64) => {
      const bytes = Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
      const g = new OffscreenCanvas(1, 1).getContext('2d')!;
      g.drawImage(await createImageBitmap(new Blob([bytes], { type: 'image/png' })), 0, 0);
      return g.getImageData(0, 0, 1, 1).data[0]!;
    }, png);
  };

  // A filled shape and an embedded drawing cannot be cut in two, so their part inside is hidden.
  for (const command of ['edit.eraseContent', 'edit.cutContent']) {
    test(`${command} hides a filled bar and an embedded drawing reaching outside the area`, async ({ app }) => {
      await app.open('crossing.pdf');
      await expect.poll(() => shade(app, [300, 200])).toBeLessThan(64);
      await app.cmd(command);
      // One area over both bars, which run from x 100 to 500.
      await app.drag([250, 150], [350, 450]);
      await expect(app.notice()).toContainText('hidden inside it');
      for (const y of [200, 400]) {
        await expect.poll(() => shade(app, [300, y])).toBeGreaterThan(192);
        expect(await shade(app, [180, y])).toBeLessThan(64);
        expect(await shade(app, [420, y])).toBeLessThan(64);
      }
      await app.cmd('edit.undo');
      await expect.poll(() => shade(app, [300, 200])).toBeLessThan(64);
    });
  }

  test('Redaction does not clip the page', async ({ app }) => {
    await app.open('crossing.pdf');
    await app.tool('redaction');
    await app.drag([250, 150], [350, 450]);
    await app.cmd('tools.applyRedactions');
    await app.modal().filter({ hasText: 'Apply Redactions' }).locator('button[type=submit]').click();
    await expect.poll(async () => (await app.markups()).length, { timeout: 30_000 }).toBe(0);
    await app.cmd('file.saveAs');
    await expect.poll(async () => (await app.saved()).length).toBe(1);
    expect(await contentText((await app.saved())[0]!.bytes)).not.toContain('W*');
  });

  test('dragging still erases the whole box', async ({ app }) => {
    await app.tool('eraseContent');
    await app.drag([410, 315], [480, 340]);
    await expect.poll(() => app.search('DOOR 2'), { timeout: 30_000 }).toEqual([2]);
    expect(await app.search('DOOR 1')).toEqual([1, 2]);
  });

  test.afterEach(async ({ app }) => {
    expect(app.errors).toEqual([]);
  });
});
