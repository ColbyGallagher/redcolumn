import { PDFDocument } from 'pdf-lib';
import { expect, test, type App } from '../support/app.ts';

// Change Colours and Adjust Image on a vector Snapshot: its lines change where its PDF writes
// their colour, so it stays sharp and snapped to, on screen and through a save.

type Snapshot = { id: string; image: string; vector?: { pdf: string; width: number; height: number } };

/** The room of plan.pdf (a black box from (300, 200) to (500, 300)) copied, and pasted clear of the drawing. */
async function pastedRoom(app: App): Promise<Snapshot> {
  await app.tool('snapshot');
  await app.drag([280, 180], [520, 320]);
  await expect.poll(async () => (await app.command('edit.paste')).enabled).toBe(true);
  await app.cmd('edit.paste');
  const id = (await app.raw()).find((m) => m.type === 'image')!.id as string;
  // 240 x 140 pt at (600, 450): the room's top-left corner is then at (620, 470).
  await app.page.evaluate((id) => {
    const store = window.__nb.tools.store as unknown as { update(id: string, patch: object): void };
    store.update(id, { points: [[600, 450], [840, 590]] });
    window.__nb.tools.select([id]);
  }, id);
  return snapshot(app);
}

const snapshot = async (app: App) => (await app.raw()).find((m) => m.type === 'image') as unknown as Snapshot;

/** Red pixels on screen over the pasted room's top-left corner, zoomed in on it. */
async function redPixels(app: App): Promise<number> {
  const from = await app.at([610, 460]);
  const to = await app.at([650, 500]);
  const png = await app.page.screenshot({ clip: { x: from.x, y: from.y, width: to.x - from.x, height: to.y - from.y } });
  return app.page.evaluate(async (data) => {
    const img = new Image();
    img.src = `data:image/png;base64,${data}`;
    await img.decode();
    const c = document.createElement('canvas');
    c.width = img.width;
    c.height = img.height;
    const g = c.getContext('2d')!;
    g.drawImage(img, 0, 0);
    const d = g.getImageData(0, 0, c.width, c.height).data;
    let n = 0;
    for (let i = 0; i < d.length; i += 4) if (d[i]! > 180 && d[i + 1]! < 90 && d[i + 2]! < 90) n++;
    return n;
  }, png.toString('base64'));
}

/** A line begun near the pasted corner starts on it: only the Snapshot's line work is there. */
async function expectSnaps(app: App) {
  await app.tool('line');
  await expect
    .poll(async () => {
      await app.page.evaluate(() => window.__nb.tools.store.remove(window.__nb.tools.store.all().filter((m) => m.type === 'line').map((m) => m.id)));
      await app.drag([621.5, 471.5], [700, 640]);
      const line = (await app.markups()).find((m) => m.type === 'line');
      return line?.points[0]?.map((v) => Math.round(v * 100) / 100);
    })
    .toEqual([620, 470]);
  await app.page.evaluate(() => window.__nb.tools.store.remove(window.__nb.tools.store.all().filter((m) => m.type === 'line').map((m) => m.id)));
}

/** Change Colours: every near-black colour of the picture becomes red. */
async function blackToRed(app: App) {
  await app.cmd('edit.pictureColours');
  const dialog = app.page.locator('form.picture-colours');
  await dialog.getByLabel('New colour for #000000').first().click();
  await app.page.getByRole('button', { name: '#dc2626' }).first().click();
  await dialog.getByRole('button', { name: 'Change', exact: true }).click();
  await expect(dialog).toBeHidden();
}

test.describe('colours of a vector Snapshot', () => {
  test.use({ toolbar: 'ribbon' });

  test.beforeEach(async ({ app }) => {
    await app.open('plan.pdf');
  });

  test('Change Colours keeps it vector, sharp and snapped to, through Save and reopening', async ({ app }) => {
    const before = await pastedRoom(app);
    expect(before.vector, 'a box snapshot is vector').toBeTruthy();
    expect(await redPixels(app)).toBe(0);

    await blackToRed(app);
    const after = await snapshot(app);
    expect(after.vector, 'still vector').toBeTruthy();
    expect(after.vector!.pdf).not.toBe(before.vector!.pdf);
    await expect.poll(() => redPixels(app), { message: 'red on screen' }).toBeGreaterThan(20);
    await expectSnaps(app);

    await app.cmd('file.saveAs');
    await expect.poll(async () => (await app.saved()).length, { timeout: 30_000 }).toBeGreaterThan(0);
    const saved = (await app.saved()).at(-1)!;
    await app.page.locator('input[type=file][accept*="pdf"]').first().setInputFiles({ name: 'recoloured-reopened.pdf', mimeType: 'application/pdf', buffer: saved.bytes });
    await expect.poll(async () => (await app.documents()).some((d) => d.active && d.name.startsWith('recoloured-reopened')), { timeout: 30_000 }).toBe(true);
    await expect.poll(async () => (await app.raw()).some((m) => m.type === 'image'), { timeout: 30_000 }).toBe(true);
    expect((await snapshot(app)).vector?.pdf).toBe(after.vector!.pdf);
    await expect.poll(() => redPixels(app)).toBeGreaterThan(20);
    await expectSnaps(app);
    expect(app.errors).toEqual([]);
  });

  test('a drawing that cannot be recoloured says so, and becomes a plain picture', async ({ app }) => {
    const before = await pastedRoom(app);
    // The same snapshot with a gradient in its drawing, which has no colour operator to rewrite.
    const doc = await PDFDocument.create();
    const page = doc.addPage([240, 140]);
    page.node.addContentStream(doc.context.register(doc.context.stream('/Sh1 sh')));
    const pdf = Buffer.from(await doc.save()).toString('base64');
    await app.page.evaluate(
      ([id, vector]) => {
        const store = window.__nb.tools.store as unknown as { update(id: string, patch: object): void };
        store.update(id as string, { vector });
        window.__nb.tools.select([id as string]);
      },
      [before.id, { ...before.vector!, pdf }] as const,
    );
    await app.cmd('edit.pictureColours');
    const dialog = app.page.locator('form.picture-colours');
    await dialog.getByRole('checkbox', { name: 'See-through' }).first().check();
    await expect(dialog.getByRole('status')).toContainText('plain picture');
    await dialog.getByRole('button', { name: 'Change', exact: true }).click();
    await expect(dialog).toBeHidden();
    const after = await snapshot(app);
    expect(after.vector).toBeUndefined();
    expect(after.image).not.toBe(before.image);
    expect(app.errors).toEqual([]);
  });

  test('Adjust Image shows on a vector Snapshot', async ({ app }) => {
    const before = await pastedRoom(app);
    await app.cmd('edit.adjustImage');
    const dialog = app.page.locator('form.adjust-image');
    await dialog.getByLabel('Invert').check();
    await dialog.getByRole('button', { name: 'Apply' }).click();
    await expect(dialog).toBeHidden();
    const after = await snapshot(app);
    expect(after.image).not.toBe(before.image);
    // The drawn PDF changed too: left as it was, it would cover the inverted picture.
    expect(after.vector, 'still vector').toBeTruthy();
    expect(after.vector!.pdf).not.toBe(before.vector!.pdf);
    expect(app.errors).toEqual([]);
  });
});
