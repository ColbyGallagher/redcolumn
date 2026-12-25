import { readFileSync, writeFileSync } from 'node:fs';
import { PDFDocument, PDFName, PDFRawStream } from 'pdf-lib';
import { expect, test, type App } from '../support/app.ts';
import { PLAN } from '../support/driver.ts';

// Capture: photos on a markup. picture.png (40 x 20 px) is added to a rectangle drawn round the
// plan's room, marked up with an arrow and text, and saved; the saved PDF's markups, imported into
// the plan again, bring the photo and its marks back.

type Photo = { id: string; data: string; name: string; width: number; height: number; marks?: { kind: string; from?: number[]; to?: number[]; text?: string }[] };
type Raw = { id: string; type: string; photos?: Photo[] };

const r = PLAN.room;

/** Draws a rectangle over the room and leaves it selected. */
async function rectangle(app: App): Promise<string> {
  await app.tool('rect');
  await app.drag([r.x, r.y], [r.x + r.w, r.y + r.h]);
  const m = (await app.raw()).find((x) => x.type === 'rect') as Raw | undefined;
  expect(m, 'a rectangle on the page').toBeTruthy();
  await app.page.evaluate((id) => window.__nb.tools.select([id]), m!.id);
  return m!.id;
}

async function photosOf(app: App, id: string): Promise<Photo[]> {
  return ((await app.raw()).find((x) => x.id === id) as Raw | undefined)?.photos ?? [];
}

/** Runs Add Photos… and answers its file dialog with picture.png. */
async function addPicture(app: App) {
  if (app.kind === 'desktop') {
    await app.answerOpenDialog(app.fixture('picture.png'));
    await app.cmd('capture.addPhotos');
  } else {
    const chooser = app.page.waitForEvent('filechooser');
    await app.cmd('capture.addPhotos');
    await (await chooser).setFiles(app.fixture('picture.png'));
  }
}

type Given = { name: string; type: string; base64: string };

const picture = (app: App, name: string): Given => ({ name, type: 'image/png', base64: readFileSync(app.fixture('picture.png')).toString('base64') });

/**
 * Fires a drag, a drop or a paste carrying a file at the Properties panel's Photos box. True when
 * the app took it over (so the browser would not have opened or pasted the file itself).
 */
async function hand(app: App, how: 'dragover' | 'drop' | 'paste', given: Given = picture(app, `${how}.png`)): Promise<boolean> {
  return app.page.locator('section.markup-photos').evaluate(
    (box, { given, how }) => {
      const data = new DataTransfer();
      data.items.add(new File([Uint8Array.from(atob(given.base64), (c) => c.charCodeAt(0))], given.name, { type: given.type }));
      const e = how === 'paste' ? new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }) : new DragEvent(how, { dataTransfer: data, bubbles: true, cancelable: true });
      box.dispatchEvent(e);
      return e.defaultPrevented;
    },
    { given, how },
  );
}

/**
 * Ctrl+V with a picture on the clipboard and the Photos box focused: the key, then the browser's
 * paste event. Waits past the app's own paste, which follows the key when no paste event is seen.
 */
async function pressPaste(app: App) {
  await app.page.locator('section.markup-photos').evaluate((box, base64) => {
    (box as HTMLElement).focus();
    const mac = /Mac/.test(navigator.platform);
    box.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', code: 'KeyV', ctrlKey: !mac, metaKey: mac, bubbles: true, cancelable: true }));
    const data = new DataTransfer();
    data.items.add(new File([Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))], 'keys.png', { type: 'image/png' }));
    box.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, picture(app, 'keys.png').base64);
  await app.page.waitForTimeout(300);
}

/** Drops a plain picture of this size on the Photos box. */
async function dropSized(app: App, width: number, height: number) {
  const base64 = await app.page.evaluate(([w, h]) => {
    const canvas = document.createElement('canvas');
    canvas.width = w!;
    canvas.height = h!;
    const g = canvas.getContext('2d')!;
    g.fillStyle = '#888888';
    g.fillRect(0, 0, w!, h!);
    return canvas.toDataURL('image/png').split(',')[1]!;
  }, [width, height]);
  await hand(app, 'drop', { name: 'sized.png', type: 'image/png', base64 });
}

/** How many pictures a saved PDF holds. */
async function pictures(bytes: Uint8Array): Promise<number> {
  const doc = await PDFDocument.load(bytes);
  return doc.context.enumerateIndirectObjects().filter(([, o]) => o instanceof PDFRawStream && o.dict.get(PDFName.of('Subtype')) === PDFName.of('Image')).length;
}

const viewer = (app: App) => app.page.getByRole('dialog', { name: 'Photos' });

test.describe('capture photos', () => {
  test.beforeEach(async ({ app }) => {
    await app.open('plan.pdf');
  });

  test('capture.addPhotos adds a picture as a photo, shown in Properties and the Markups list', async ({ app }) => {
    const id = await rectangle(app);
    expect((await app.command('capture.viewPhotos')).enabled, 'no photos to view yet').toBe(false);
    await addPicture(app);
    await expect.poll(async () => (await photosOf(app, id)).length).toBe(1);
    const [photo] = await photosOf(app, id);
    // Smaller than the Photo Resolution's longest side, so kept at its own 40 x 20, as a JPEG.
    expect(photo!.width).toBe(40);
    expect(photo!.height).toBe(20);
    expect(photo!.name).toBe('picture.png');
    expect(photo!.data.startsWith('data:image/jpeg;base64,')).toBe(true);

    await app.panel('Properties');
    const section = app.page.getByRole('region', { name: 'Photos' }).or(app.page.locator('section.markup-photos'));
    await expect(section.getByRole('button', { name: 'Open photo 1' })).toBeVisible();
    await app.cmd('window.markups');
    await expect(app.page.locator(`tr[data-id="${id}"] .photo-badge`)).toHaveText('📷1');
  });

  test('capture.viewPhotos marks the photo up with an arrow and text, and Undo Mark takes one off', async ({ app }) => {
    const id = await rectangle(app);
    await addPicture(app);
    await expect.poll(async () => (await photosOf(app, id)).length).toBe(1);
    await app.cmd('capture.viewPhotos');
    const v = viewer(app);
    await expect(v).toBeVisible();

    // An arrow dragged from a quarter of the way across and down to three quarters.
    const stage = v.getByTestId('photo-marks');
    const box = (await stage.boundingBox())!;
    await v.getByRole('button', { name: 'Arrow' }).click();
    await app.page.mouse.move(box.x + box.width * 0.25, box.y + box.height * 0.25);
    await app.page.mouse.down();
    await app.page.mouse.move(box.x + box.width * 0.75, box.y + box.height * 0.75, { steps: 5 });
    await app.page.mouse.up();
    await expect.poll(async () => (await photosOf(app, id))[0]!.marks?.length ?? 0).toBe(1);
    const [arrow] = (await photosOf(app, id))[0]!.marks!;
    expect(arrow!.kind).toBe('arrow');
    for (const [got, want] of [[arrow!.from!, 0.25], [arrow!.to!, 0.75]] as const) {
      expect(Math.abs(got[0]! - want)).toBeLessThan(0.05);
      expect(Math.abs(got[1]! - want)).toBeLessThan(0.05);
    }

    await v.getByRole('button', { name: 'Text' }).click();
    await app.page.mouse.click(box.x + box.width * 0.1, box.y + box.height * 0.5);
    const ask = app.page.getByRole('dialog', { name: 'Text on Photo' });
    await ask.getByRole('textbox').fill('Crack');
    await ask.getByRole('button', { name: 'Add' }).click();
    await expect.poll(async () => (await photosOf(app, id))[0]!.marks?.map((m) => m.text ?? m.kind)).toEqual(['arrow', 'Crack']);

    await v.getByRole('button', { name: 'Undo Mark' }).click();
    await expect.poll(async () => (await photosOf(app, id))[0]!.marks?.map((m) => m.kind)).toEqual(['arrow']);
    await v.getByRole('button', { name: 'Done' }).click();
    await expect(v).toBeHidden();
  });

  test('photos are saved in the PDF and come back with file.importPdfMarkups; Delete Photo removes one', async ({ app }, info) => {
    const id = await rectangle(app);
    await addPicture(app);
    await expect.poll(async () => (await photosOf(app, id)).length).toBe(1);
    await app.cmd('capture.viewPhotos');
    const v = viewer(app);
    const box = (await v.getByTestId('photo-marks').boundingBox())!;
    await v.getByRole('button', { name: 'Arrow' }).click();
    await app.page.mouse.move(box.x + box.width * 0.2, box.y + box.height * 0.2);
    await app.page.mouse.down();
    await app.page.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.6, { steps: 5 });
    await app.page.mouse.up();
    await expect.poll(async () => (await photosOf(app, id))[0]!.marks?.length ?? 0).toBe(1);
    await v.getByRole('button', { name: 'Done' }).click();
    const before = await photosOf(app, id);

    await app.cmd('file.saveAs');
    await expect.poll(async () => (await app.saved()).length, { timeout: 20_000 }).toBe(1);
    const saved = (await app.saved())[0]!;
    expect((await PDFDocument.load(saved.bytes)).getPageCount()).toBe(PLAN.pageCount);

    // The saved markups, imported into a plan with none: the photo and its marks come back as they were.
    await app.clearMarkups();
    const file = info.outputPath('saved.pdf');
    writeFileSync(file, saved.bytes);
    const chooser = app.page.waitForEvent('filechooser');
    await app.cmd('file.importPdfMarkups');
    await (await chooser).setFiles(file);
    await expect.poll(async () => (await app.raw()).filter((m) => (m as Raw).photos?.length).length, { timeout: 20_000 }).toBe(1);
    const back = (await app.raw()).find((m) => (m as Raw).photos?.length) as Raw;
    expect(back.photos).toEqual(before);

    await app.page.evaluate((id) => window.__nb.tools.select([id]), back.id);
    await app.cmd('capture.viewPhotos');
    await viewer(app).getByRole('button', { name: 'Delete Photo' }).click();
    await expect(viewer(app)).toBeHidden();
    await expect.poll(async () => (await photosOf(app, back.id)).length).toBe(0);
  });

  test('pictures dropped or pasted on the Photos box are added', async ({ app }) => {
    const id = await rectangle(app);
    await app.panel('Properties');
    await hand(app, 'drop');
    await expect.poll(async () => (await photosOf(app, id)).map((p) => p.name)).toEqual(['drop.png']);
    await hand(app, 'paste');
    await expect.poll(async () => (await photosOf(app, id)).map((p) => p.name)).toEqual(['drop.png', 'paste.png']);
  });

  test('Ctrl+V of a picture on the Photos box adds the photo and does not also paste the copied markup', async ({ app }) => {
    const id = await rectangle(app);
    await app.cmd('edit.copy');
    await app.panel('Properties');
    await pressPaste(app);
    await expect.poll(async () => (await photosOf(app, id)).map((p) => p.name)).toEqual(['keys.png']);
    expect((await app.markups()).length).toBe(1);
  });

  test('a file that is not a picture, dropped or pasted on the Photos box, is taken over and reported', async ({ app }) => {
    const id = await rectangle(app);
    await app.panel('Properties');
    const notes: Given = { name: 'notes.pdf', type: 'application/pdf', base64: Buffer.from('%PDF-1.7').toString('base64') };
    for (const how of ['drop', 'paste'] as const) {
      expect(await hand(app, how, notes), how).toBe(true);
      await expect(app.page.getByText('1 file is not a picture that could be read.')).toBeVisible();
    }
    expect(await photosOf(app, id)).toEqual([]);
    expect((await app.markups()).length).toBe(1);
  });

  test('a locked markup shows its photos, and nothing adds to them, marks them or deletes them', async ({ app }) => {
    const id = await rectangle(app);
    await addPicture(app);
    await expect.poll(async () => (await photosOf(app, id)).length).toBe(1);
    await app.cmd('edit.copy');
    await app.cmd('edit.lock');
    await app.panel('Properties');
    const section = app.page.locator('section.markup-photos');
    await expect(section.getByRole('button', { name: 'Add Photos…' })).toBeDisabled();
    await expect(section.getByRole('button', { name: 'Take Photo…' })).toBeDisabled();
    for (const how of ['dragover', 'drop', 'paste'] as const) expect(await hand(app, how), how).toBe(true);
    await pressPaste(app);
    expect((await photosOf(app, id)).length).toBe(1);
    expect((await app.markups()).length).toBe(1);

    await app.cmd('capture.viewPhotos');
    const v = viewer(app);
    for (const name of ['Pen', 'Arrow', 'Text', 'Undo Mark', 'Clear Marks', 'Delete Photo']) await expect(v.getByRole('button', { name, exact: true })).toBeDisabled();
  });

  for (const [shape, width, height] of [['tall', 20, 200], ['wide', 200, 20]] as const) {
    test(`a mark on a ${shape} photo is stored where it was drawn`, async ({ app }) => {
      const id = await rectangle(app);
      await app.panel('Properties');
      await dropSized(app, width, height);
      await expect.poll(async () => (await photosOf(app, id)).length).toBe(1);
      await app.cmd('capture.viewPhotos');
      const v = viewer(app);
      // The picture as shown keeps its shape, and the marks lie exactly over it.
      const shown = (await v.locator('.photo-stage img').boundingBox())!;
      const box = (await v.getByTestId('photo-marks').boundingBox())!;
      for (const side of ['x', 'y', 'width', 'height'] as const) expect(Math.abs(shown[side] - box[side]), side).toBeLessThan(1);
      expect(box.width / box.height / (width / height)).toBeGreaterThan(0.95);
      expect(box.width / box.height / (width / height)).toBeLessThan(1.05);

      await app.page.mouse.move(box.x + box.width * 0.25, box.y + box.height * 0.2);
      await app.page.mouse.down();
      await app.page.mouse.move(box.x + box.width * 0.75, box.y + box.height * 0.8, { steps: 5 });
      await app.page.mouse.up();
      await expect.poll(async () => (await photosOf(app, id))[0]!.marks?.length ?? 0).toBe(1);
      const [arrow] = (await photosOf(app, id))[0]!.marks!;
      for (const [got, want] of [[arrow!.from!, [0.25, 0.2]], [arrow!.to!, [0.75, 0.8]]] as const) {
        expect(Math.abs(got[0]! - want[0])).toBeLessThan(0.05);
        expect(Math.abs(got[1]! - want[1])).toBeLessThan(0.05);
      }
    });
  }

  test('the viewer keeps the keys after Text and Undo Mark, so Delete does not remove the markup', async ({ app }) => {
    const id = await rectangle(app);
    await addPicture(app);
    await expect.poll(async () => (await photosOf(app, id)).length).toBe(1);
    await app.cmd('capture.viewPhotos');
    const v = viewer(app);
    const box = (await v.getByTestId('photo-marks').boundingBox())!;
    await v.getByRole('button', { name: 'Text' }).click();
    await app.page.mouse.click(box.x + box.width * 0.1, box.y + box.height * 0.5);
    const ask = app.page.getByRole('dialog', { name: 'Text on Photo' });
    await ask.getByRole('textbox').fill('Crack');
    await ask.getByRole('button', { name: 'Add' }).click();
    await expect(v).toBeFocused();
    await app.page.keyboard.press('Delete');

    // Taking off the only mark disables Undo Mark, which had the focus.
    await v.getByRole('button', { name: 'Undo Mark' }).click();
    await expect(v).toBeFocused();
    await app.page.keyboard.press('Delete');
    expect((await app.markups()).length).toBe(1);
    await app.page.keyboard.press('Escape');
    await expect(v).toBeHidden();
  });

  test('closing Take Photo before the camera answers turns the camera off when it does', async ({ app }) => {
    await rectangle(app);
    // A camera that answers only when the test says so.
    await app.page.evaluate(() => {
      const w = window as unknown as { giveCamera?: () => void; camera?: MediaStream };
      navigator.mediaDevices.getUserMedia = () =>
        new Promise((resolve) => {
          w.giveCamera = () => {
            const canvas = document.createElement('canvas');
            canvas.getContext('2d');
            w.camera = canvas.captureStream();
            resolve(w.camera);
          };
        });
    });
    await app.cmd('capture.takePhoto');
    const dialog = app.page.locator('.camera-dialog');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toBeHidden();
    await app.page.evaluate(() => (window as unknown as { giveCamera: () => void }).giveCamera());
    await expect.poll(() => app.page.evaluate(() => (window as unknown as { camera: MediaStream }).camera.getTracks().map((t) => t.readyState))).toEqual(['ended']);
  });

  test('a PDF Markup Summary prints the photos when Include Capture Media is ticked', async ({ app }) => {
    const id = await rectangle(app);
    await addPicture(app);
    await expect.poll(async () => (await photosOf(app, id)).length).toBe(1);
    await app.cmd('file.exportSummary');
    const summary = app.page.locator('.modal').filter({ has: app.page.locator('h3', { hasText: 'Markup Summary' }) });
    await summary.getByRole('tab', { name: 'Output' }).click();
    await summary.getByLabel('Export as').selectOption({ label: 'PDF' });
    await summary.getByLabel('Include Capture Media (Photos)').check();
    const before = (await app.saved()).length;
    await summary.getByRole('button', { name: 'OK' }).click();
    await expect.poll(async () => (await app.saved()).length, { timeout: 30_000 }).toBe(before + 1);
    expect(await pictures((await app.saved()).at(-1)!.bytes)).toBe(1);
  });
});
