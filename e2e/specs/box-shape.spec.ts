import { expect, test, type App } from '../support/app.ts';

interface Shaped {
  type: string;
  text?: string;
  points: [number, number][];
  style: { boxShape?: string };
}

const raw = async (app: App) => (await app.raw()) as unknown as Shaped[];
const picker = (app: App) => app.page.getByRole('combobox', { name: 'Box shape' }).first();

test('a hexagon callout keeps its shape through Save and reopening', async ({ app }) => {
  await app.open('plan.pdf');
  await app.tool('callout');
  await picker(app).selectOption('hexagon');
  await app.drag([300, 450], [600, 600]);
  const editor = app.page.locator('div.text-editor');
  await expect(editor).toBeVisible();
  await app.page.keyboard.type('HEX NOTE');
  await app.page.keyboard.press('ControlOrMeta+Enter');
  await expect(editor).toHaveCount(0);
  const [made] = await raw(app);
  expect([made!.type, made!.style.boxShape, made!.text]).toEqual(['callout', 'hexagon', 'HEX NOTE']);
  // A new hexagon is bigger than a rectangle callout (140 x 36), so its text has the same room: 0.6 x 0.8 of it.
  const [, , a, b] = made!.points;
  expect(b![0] - a![0]).toBeCloseTo(140 / 0.6, 3);
  expect(b![1] - a![1]).toBeCloseTo(36 / 0.8, 3);

  await app.cmd('file.saveAs');
  await expect.poll(async () => (await app.saved()).length, { timeout: 30_000 }).toBeGreaterThan(0);
  const saved = (await app.saved()).at(-1)!;
  await app.page.locator('input[type=file][accept*="pdf"]').first().setInputFiles({ name: 'hexagon-reopened.pdf', mimeType: 'application/pdf', buffer: saved.bytes });
  await expect.poll(async () => (await app.documents()).some((d) => d.active && d.name.startsWith('hexagon-reopened')), { timeout: 30_000 }).toBe(true);
  await expect.poll(async () => (await raw(app)).length, { timeout: 30_000 }).toBe(1);
  const [back] = await raw(app);
  expect([back!.type, back!.style.boxShape, back!.text]).toEqual(['callout', 'hexagon', 'HEX NOTE']);
  expect(back!.points).toEqual(made!.points);
  expect(app.errors).toEqual([]);
});

test('the shape of a selected text box is changed and put back', async ({ app }) => {
  await app.open('plan.pdf');
  await app.tool('text');
  await app.drag([300, 450], [600, 600]);
  const editor = app.page.locator('div.text-editor');
  await expect(editor).toBeVisible();
  const whole = (await editor.boundingBox())!;
  await app.page.keyboard.type('ROUND');
  await app.page.keyboard.press('ControlOrMeta+Enter');
  await app.tool('select');
  const id = (await app.markups())[0]!.id;
  await app.page.evaluate((i) => window.__nb.tools.select([i]), id);
  await picker(app).selectOption('triangle');
  expect((await raw(app))[0]!.style.boxShape).toBe('triangle');
  // Typing happens where the text is drawn: the lower middle of the triangle, half its size each way.
  const centre = await app.at([450, 562]);
  await app.page.mouse.dblclick(centre.x, centre.y);
  await expect(editor).toBeVisible();
  const inside = (await editor.boundingBox())!;
  expect(inside.width).toBeCloseTo(whole.width / 2, 0);
  await app.page.keyboard.press('ControlOrMeta+Enter');
  await app.page.evaluate((i) => window.__nb.tools.select([i]), id);
  await picker(app).selectOption('rectangle');
  expect((await raw(app))[0]!.style).not.toHaveProperty('boxShape');
  expect(app.errors).toEqual([]);
});
