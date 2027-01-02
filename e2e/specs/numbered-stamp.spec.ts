import { expect, test, type App } from '../support/app.ts';

// A numbered stamp: each copy placed takes the next number in the document, and filling its fields
// in again leaves it alone.

type Placed = { type: string; stamp?: { number?: string; lines: string[] } };
const placed = async (app: App) => ((await app.raw()) as unknown as Placed[]).filter((m) => m.type === 'stamp');
const numbers = async (app: App) => (await placed(app)).map((m) => m.stamp?.number);

/** Opens PDF bytes made by the test through the app's file input. */
async function openBytes(app: App, name: string, bytes: Uint8Array) {
  await app.page.locator('input[type=file][accept*="pdf"]').first().setInputFiles({ name, mimeType: 'application/pdf', buffer: Buffer.from(bytes) });
  await expect.poll(async () => (await app.documents()).some((d) => d.active && d.name.startsWith(name.replace('.pdf', '')) && d.pageCount > 0), { timeout: 30_000 }).toBe(true);
  await app.fit();
}

test('a numbered stamp takes the next number each time it is placed, and keeps it', async ({ app }) => {
  const { page } = app;
  await app.open('plan.pdf');
  await app.cmd('tools.stamps');
  const dialog = page.getByRole('dialog', { name: 'Stamps' });
  await dialog.getByRole('button', { name: 'New…' }).click();
  await dialog.getByLabel('Name', { exact: true }).fill('Instruction');
  await dialog.getByLabel('Wording').fill('INSTRUCTION ');
  await dialog.getByRole('button', { name: 'Number', exact: true }).click();
  await expect(dialog.getByRole('checkbox', { name: 'Number each copy' })).toBeChecked();
  await dialog.getByLabel('Prefix').fill('SI-');
  await dialog.getByLabel('Digits').fill('3');
  // A number box that cannot be used holds Save back.
  await dialog.getByLabel('Increment').fill('0');
  await expect(dialog.getByRole('button', { name: 'Save Stamp' })).toBeDisabled();
  await dialog.getByLabel('Increment').fill('1');
  await dialog.getByRole('button', { name: 'Add Text Field' }).click();
  await dialog.screenshot({ path: test.info().outputPath('numbered-stamp-editor.png') });
  await dialog.getByRole('button', { name: 'Save Stamp' }).click();

  /** Places the stamp from the library with its field filled in, at `at`. */
  const place = async (at: [number, number]) => {
    await app.cmd('tools.stamps');
    await dialog.locator('.stamp-list li').filter({ has: page.locator('.name', { hasText: /^Instruction$/ }) }).click();
    await dialog.getByRole('button', { name: 'Place' }).click();
    await page.getByRole('dialog', { name: 'Instruction' }).getByRole('button', { name: 'Place' }).click();
    await app.clicks([at]);
  };
  await dialog.getByRole('button', { name: 'Close' }).click();
  await place([200, 200]);
  await place([400, 200]);
  await expect.poll(() => numbers(app)).toEqual(['SI-001', 'SI-002']);
  expect((await placed(app))[1]!.stamp!.lines).toContain('INSTRUCTION SI-002');

  // Undo frees the number.
  await app.cmd('edit.undo');
  await expect.poll(() => numbers(app)).toEqual(['SI-001']);
  await place([400, 200]);
  await expect.poll(() => numbers(app)).toEqual(['SI-001', 'SI-002']);

  // Filling in the first one's field again does not renumber it.
  await app.tool('select');
  const first = await app.at([200, 200]);
  await page.mouse.dblclick(first.x, first.y);
  const fill = page.getByRole('dialog', { name: 'Instruction' });
  await fill.getByRole('textbox').fill('done');
  await fill.getByRole('button', { name: 'Update' }).click();
  await expect.poll(async () => (await placed(app))[0]!.stamp!.lines.some((l) => l.includes('done'))).toBe(true);
  expect(await numbers(app)).toEqual(['SI-001', 'SI-002']);

  // The numbers are read from the saved file: reopened, the run goes on.
  const before = (await app.saved()).length;
  await app.cmd('file.save');
  await expect.poll(async () => (await app.saved()).length, { timeout: 30_000 }).toBe(before + 1);
  await openBytes(app, 'instructions.pdf', (await app.saved()).at(-1)!.bytes);
  await expect.poll(() => numbers(app)).toEqual(['SI-001', 'SI-002']);
  await place([300, 400]);
  await expect.poll(() => numbers(app)).toEqual(['SI-001', 'SI-002', 'SI-003']);
  await page.screenshot({ path: test.info().outputPath('numbered-stamps.png') });
  expect(app.errors).toEqual([]);
});
