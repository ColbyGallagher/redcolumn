import { expect, test, type App } from '../support/app.ts';

// A Tool Library tool's Sequence…: each markup it places takes the next number in the document.

const texts = async (app: App) => (await app.markups()).map((m) => m.text).sort();

/** Opens PDF bytes made by the test through the app's file input. */
async function openBytes(app: App, name: string, bytes: Uint8Array) {
  await app.page.locator('input[type=file][accept*="pdf"]').first().setInputFiles({ name, mimeType: 'application/pdf', buffer: Buffer.from(bytes) });
  await expect.poll(async () => (await app.documents()).some((d) => d.active && d.name.startsWith(name.replace('.pdf', '')) && d.pageCount > 0), { timeout: 30_000 }).toBe(true);
  await app.fit();
}

test('a callout tool numbers what it places, on from the numbers in the document', async ({ app }) => {
  const { page } = app;
  await app.open('plan.pdf');

  // A callout saved to the Tool Library, then removed so the run starts empty.
  await app.tool('callout');
  await app.clicks([[200, 200]]);
  await app.clicks([[260, 150]]);
  await page.keyboard.type('note');
  await page.keyboard.press('Escape');
  await app.tool('select');
  await expect.poll(() => texts(app)).toEqual(['note']);
  const box = await app.at((await app.markups())[0]!.points[2]!);
  await page.mouse.click(box.x + 5, box.y + 5, { button: 'right' });
  await page.getByRole('menuitem', { name: 'Add to Tool Library' }).hover();
  await page.getByRole('menuitem', { name: 'New Tool Set…' }).click();
  await page.getByRole('dialog', { name: 'New Tool Set' }).getByRole('textbox').fill('Walls');
  await page.keyboard.press('Enter');
  await app.clearMarkups();

  await app.panel('Tool Library');
  const tool = page.locator('.toolset', { hasText: 'Walls' }).locator('.tool-item');
  await tool.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Sequence…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Sequence' });
  await dialog.getByLabel('Prefix').fill('FW-');
  await dialog.getByRole('button', { name: 'OK' }).click();
  await expect(dialog).toBeHidden();

  // Click to place two copies, then drag a third from the tile.
  for (const at of [[300, 300], [450, 300]] as const) {
    await tool.click();
    await app.clicks([at]);
  }
  const drop = await app.at([600, 300]);
  await tool.dragTo(page.locator('body'), { targetPosition: { x: drop.x, y: drop.y } });
  await expect.poll(() => texts(app)).toEqual(['FW-1', 'FW-2', 'FW-3']);

  // Undo frees the number for the next one.
  await app.cmd('edit.undo');
  await expect.poll(() => texts(app)).toEqual(['FW-1', 'FW-2']);
  await tool.click();
  await app.clicks([[600, 300]]);
  await expect.poll(() => texts(app)).toEqual(['FW-1', 'FW-2', 'FW-3']);

  // The numbers are read from the saved file: reopened, the run goes on, drawn as arrow then box.
  await app.tool('select');
  const before = (await app.saved()).length;
  await app.cmd('file.save');
  await expect.poll(async () => (await app.saved()).length, { timeout: 30_000 }).toBe(before + 1);
  await openBytes(app, 'numbered.pdf', (await app.saved()).at(-1)!.bytes);
  await expect.poll(() => texts(app)).toEqual(['FW-1', 'FW-2', 'FW-3']);
  await tool.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Draw with Style' }).click();
  await app.clicks([[200, 400]]);
  await app.clicks([[260, 360]]);
  await page.keyboard.press('Escape');
  await expect.poll(() => texts(app)).toEqual(['FW-1', 'FW-2', 'FW-3', 'FW-4']);
});
