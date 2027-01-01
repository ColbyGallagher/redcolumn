import { writeFileSync } from 'node:fs';
import { expect, test, type App } from '../support/app.ts';

// Make Stamp: a picture on the page becomes a stamp, its white background removed in the stamp editor,
// so that what is under the placed stamp shows through. Also Add Picture on a new text stamp.

/** A generated 80 x 40 picture: white, with a red square in the middle. */
const logo = (app: App) =>
  app.page.evaluate(async () => {
    const c = document.createElement('canvas');
    c.width = 80;
    c.height = 40;
    const g = c.getContext('2d')!;
    g.fillStyle = '#ffffff';
    g.fillRect(0, 0, 80, 40);
    g.fillStyle = '#ff0000';
    g.fillRect(30, 10, 20, 20);
    const blob = await new Promise<Blob>((res) => c.toBlob((b) => res(b!), 'image/png'));
    return btoa(String.fromCharCode(...new Uint8Array(await blob.arrayBuffer())));
  });

/** The alpha of a picture's corner and middle pixels, and its size. */
const look = (app: App, image: string) =>
  app.page.evaluate(async (src) => {
    const img = new Image();
    img.src = src;
    await img.decode();
    const c = document.createElement('canvas');
    c.width = img.naturalWidth;
    c.height = img.naturalHeight;
    const g = c.getContext('2d')!;
    g.drawImage(img, 0, 0);
    const alpha = (x: number, y: number) => g.getImageData(x, y, 1, 1).data[3]!;
    return { corner: alpha(1, 1), middle: alpha(c.width >> 1, c.height >> 1), width: c.width, height: c.height };
  }, image);

/** Selects the first markup and opens its right-click menu. */
async function rightClickMarkup(app: App) {
  const [m] = (await app.raw()) as unknown as { id: string; points: [number, number][] }[];
  await app.page.evaluate((id) => window.__nb.tools.select([id]), m!.id);
  const [[x0, y0], [x1, y1]] = m!.points as [[number, number], [number, number]];
  const c = await app.at([(x0 + x1) / 2, (y0 + y1) / 2]);
  await app.page.mouse.click(c.x, c.y, { button: 'right' });
}

type Stamp = { type: string; stamp: { art: { image: string; texts: unknown[] } } };

test.describe('make stamp', () => {
  test.beforeEach(async ({ app }) => {
    await app.open('plan.pdf');
  });

  test.afterEach(async ({ app }) => {
    expect(app.errors).toEqual([]);
  });

  test('a picture becomes a stamp with its white background removed, and is still there after a restart', async ({ app }) => {
    const png = await logo(app);
    // The logo placed on the page as a picture.
    const file = test.info().outputPath('logo.png');
    writeFileSync(file, Buffer.from(png, 'base64'));
    if (app.kind === 'desktop') {
      await app.answerOpenDialog(file);
      await app.cmd('tool.image');
    } else {
      const chooser = app.page.waitForEvent('filechooser');
      await app.cmd('tool.image');
      await (await chooser).setFiles(file);
    }
    await expect.poll(async () => (await app.toolState()).tool).toBe('image');
    await app.drag([300, 400], [460, 480]);
    await rightClickMarkup(app);
    await app.page.getByRole('menuitem', { name: 'Make Stamp…' }).click();
    const dialog = app.page.getByRole('dialog', { name: 'Stamps' });
    await expect(dialog.getByLabel('Name', { exact: true })).toHaveValue('New Stamp');
    await dialog.getByRole('slider', { name: /Remove white background/ }).fill('5');
    await expect(dialog.getByRole('button', { name: 'Save Stamp' })).toBeEnabled();
    await dialog.getByRole('button', { name: 'Save Stamp' }).click();
    await dialog.locator('.stamp-list li').filter({ hasText: 'New Stamp' }).click();
    await dialog.getByRole('button', { name: 'Place' }).click();
    await app.drag([300, 550], [460, 630]);
    const made = (await app.raw()).at(-1) as unknown as Stamp;
    expect(made).toMatchObject({ type: 'stamp', subject: 'New Stamp' });
    expect(await look(app, made.stamp.art.image)).toMatchObject({ corner: 0, middle: 255 });

    await app.page.reload();
    await app.open('plan.pdf');
    await app.cmd('tools.stamps');
    await expect(dialog.locator('.stamp-list li .name').filter({ hasText: /^New Stamp$/ })).toHaveCount(1);
    await dialog.getByRole('button', { name: 'Close' }).click();
  });

  test('a selected group is drawn to one picture', async ({ app }) => {
    await app.cmd('tool.rect');
    await app.drag([200, 300], [260, 340]);
    await app.cmd('tool.rect');
    await app.drag([320, 300], [380, 340]);
    await app.page.evaluate(() => window.__nb.tools.select(window.__nb.tools.store.all().map((m) => m.id)));
    await app.cmd('edit.group');
    // A point on the first rectangle's left side.
    const c = await app.at([200, 320]);
    await app.page.mouse.click(c.x, c.y, { button: 'right' });
    await app.page.getByRole('menuitem', { name: 'Make Stamp…' }).click();
    const dialog = app.page.getByRole('dialog', { name: 'Stamps' });
    await dialog.getByRole('button', { name: 'Save Stamp' }).click();
    await dialog.getByRole('button', { name: 'Place' }).click();
    await app.drag([300, 550], [480, 590]);
    const made = (await app.raw()).at(-1) as unknown as Stamp;
    // See-through between the rectangles: both are in one picture, about 180 by 40 points of it.
    const seen = await look(app, made.stamp.art.image);
    expect(seen).toMatchObject({ corner: 255, middle: 0 });
    expect(seen.width / seen.height).toBeGreaterThan(3.5);
  });

  test('Add Picture turns a new stamp into a picture stamp that keeps its wording', async ({ app }) => {
    const png = await logo(app);
    await app.cmd('tools.stamps');
    const dialog = app.page.getByRole('dialog', { name: 'Stamps' });
    await dialog.getByRole('button', { name: 'New…' }).click();
    const chooser = app.page.waitForEvent('filechooser');
    await dialog.getByRole('button', { name: 'Add Picture…' }).click();
    await (await chooser).setFiles({ name: 'Logo.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') });
    await expect(dialog.getByRole('textbox', { name: 'Text 1', exact: true })).toHaveValue('CHECKED');

    // Change Colours: the white becomes see-through, and the Stamps window stays open.
    await dialog.getByRole('button', { name: 'Change Colours…' }).click();
    const colours = app.page.locator('.picture-colours');
    await colours.locator('.change-colour-row').filter({ has: app.page.locator('[title="#ffffff"]') }).getByLabel('See-through').check();
    await colours.getByRole('button', { name: 'Change' }).click();
    await expect(colours).toBeHidden();
    await dialog.getByRole('button', { name: 'Save Stamp' }).click();
    await dialog.locator('.stamp-list li').filter({ hasText: 'New Stamp' }).click();
    await dialog.getByRole('button', { name: 'Place' }).click();
    await app.drag([300, 450], [460, 530]);
    const m = (await app.raw())[0] as unknown as Stamp;
    expect(m.stamp.art.texts).toHaveLength(2);
    expect(await look(app, m.stamp.art.image)).toMatchObject({ corner: 0, middle: 255, width: 80, height: 40 });
  });
});
