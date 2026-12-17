import { expect, test, type App } from '../support/app.ts';
import { PLAN, type Pt } from '../support/driver.ts';

// Subject, Label and Layer in the Markup Format tab: they edit the selection (one undo step per edit,
// "Mixed" where the markups differ) and the running drawing tool (the next markups take them and the
// command carries on), and a Tool Chest tool can be saved back with them.

const r = PLAN.room;
const roomAt = (dy: number): Pt[] => {
  const pts: Pt[] = [[r.x, r.y + dy], [r.x + r.w, r.y + dy], [r.x + r.w, r.y + r.h + dy], [r.x, r.y + r.h + dy]];
  return [...pts, pts[0]!];
};

// The ribbon's commands, and its tabs, which sit in the menu bar's row.
const ribbon = (app: App) => app.page.locator('.ribbon, .rb-tabs');
/** A 10'-0" per 100 pt scale on page 1, set directly: the calibrate clicks can land outside the canvas in the
 * smaller desktop window under the full ribbon, and these tests only need a scale, not the calibrate flow. */
const setScale = (app: App) =>
  app.page.evaluate(() =>
    (window.__nb.tools.store as unknown as { setScale(pages: number[], s: object): void }).setScale([0], { metersPerPoint: 3.048 / 100, unit: 'ft', feetInches: true, precision: 2, label: 'Calibrated' }),
  );

type Row = { id: string; type: string; subject?: string; label?: string; text?: string; layer?: string };
const rows = (app: App) =>
  app.page.evaluate(() => (window.__nb.tools.store as unknown as { all(): Row[] }).all().map((m) => ({ id: m.id, type: m.type, subject: m.subject, label: m.label, text: m.text, layer: m.layer })));
const select = (app: App, ids: string[]) => app.page.evaluate((ids) => window.__nb.tools.select(ids), ids);

async function drawRooms(app: App, n: number) {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    await app.tool('area');
    await app.clicks(roomAt(i * 120));
    await app.tool('select');
    ids.push((await app.markups()).at(-1)!.id);
  }
  return ids;
}

async function commit(app: App, name: string, value: string) {
  const f = ribbon(app).getByRole(name === 'Subject' ? 'combobox' : 'textbox', { name, exact: true });
  await f.fill(value);
  await f.press('Enter');
}

test.describe('subject, label and layer in the Markup Format tab', () => {
  test.use({ toolbar: 'ribbon' });

  test.beforeEach(async ({ app }) => {
    await app.open('plan.pdf');
    await setScale(app);
  });

  test('a selection changes subject and layer together, one undo step each, with mixed values shown', async ({ app }) => {
    const ids = await drawRooms(app, 3);
    await app.page.evaluate((id) => (window.__nb.tools.store as unknown as { update(id: string, p: object): void }).update(id, { subject: 'Other' }), ids[0]!);
    await select(app, ids);
    await expect(ribbon(app).getByRole('combobox', { name: 'Subject', exact: true })).toHaveAttribute('placeholder', 'Mixed');

    await commit(app, 'Subject', 'Downlight Type A');
    await expect.poll(async () => (await rows(app)).map((m) => m.subject)).toEqual(Array(3).fill('Downlight Type A'));

    await ribbon(app).getByRole('combobox', { name: 'Layer' }).selectOption({ label: 'New layer…' });
    await app.page.getByRole('dialog', { name: 'New Markup Layer' }).getByRole('textbox').fill('Electrical');
    await app.page.keyboard.press('Enter');
    await expect.poll(async () => (await rows(app)).map((m) => m.layer)).toEqual(Array(3).fill('Electrical'));

    // The layer is one undo step; the subject stays.
    await app.cmd('edit.undo');
    await expect.poll(async () => (await rows(app)).map((m) => m.layer)).toEqual(Array(3).fill(undefined));
    expect((await rows(app)).map((m) => m.subject)).toEqual(Array(3).fill('Downlight Type A'));
    await app.cmd('edit.undo');
    expect((await rows(app)).map((m) => m.subject)).toEqual(['Other', undefined, undefined]);
  });

  test('editing the subject mid-command changes the next markups and the tool keeps running', async ({ app }) => {
    await app.page.evaluate(() => {
      const tools = window.__nb.tools as unknown as { setTool(t: string, p: object): void };
      tools.setTool('area', { id: 'chest-area', subject: 'Original' });
    });
    await app.clicks(roomAt(0));
    await expect.poll(async () => (await rows(app)).map((m) => m.subject)).toEqual(['Original']);

    // Nothing is selected and a drawing tool runs: the tab is there with its fields.
    await ribbon(app).getByRole('tab', { name: 'Markup Format' }).click();
    await commit(app, 'Subject', 'Floor Finish');
    await commit(app, 'Label', 'Level 1');
    expect(await app.toolState()).toMatchObject({ tool: 'area' });
    await app.clicks(roomAt(120));
    await expect.poll(async () => (await rows(app)).map((m) => m.subject)).toEqual(['Original', 'Floor Finish']);
    expect((await rows(app)).at(-1)!.text).toBe('Level 1');
    expect(await app.toolState()).toMatchObject({ tool: 'area' });
  });

  for (const how of ['list', 'page'] as const) {
    test(`the subject goes to the callout picked from the ${how}, not to the cloud drawn before it`, async ({ app }) => {
      await app.tool('cloud');
      await app.drag([150, 150], [250, 220]);
      await app.tool('callout');
      await app.drag([400, 400], [500, 440]);
      await expect(app.page.locator('div.text-editor')).toBeVisible();
      await app.page.keyboard.type('CHECK');
      await app.page.keyboard.press('Control+Enter');
      await expect(app.page.locator('div.text-editor')).toHaveCount(0);
      await app.tool('select');
      const all = await rows(app);
      const cloud = all.find((m) => m.type === 'cloud')!;
      const callout = all.find((m) => m.type === 'callout')!;
      // The cloud was selected before; now the callout is.
      await select(app, [cloud.id]);
      if (how === 'list') {
        if (!(await app.page.locator('.markups-scroll').isVisible())) await app.cmd('window.markups');
        await app.page.locator(`.markups tbody tr[data-id="${callout.id}"]`).click();
      } else {
        await select(app, []);
        const box = await app.at([450, 420]);
        await app.page.mouse.click(box.x, box.y);
      }
      await ribbon(app).getByRole('tab', { name: 'Markup Format' }).click();
      await commit(app, 'Subject', 'Door note');
      await expect.poll(async () => (await rows(app)).find((m) => m.id === callout.id)?.subject).toBe('Door note');
      expect((await rows(app)).find((m) => m.id === cloud.id)?.subject).toBeUndefined();
    });
  }

  for (const [name, role] of [['Subject', 'combobox'], ['Label', 'textbox']] as const) {
    test(`a ${name.toLowerCase()} typed for the callout stays with it when the cloud is clicked before Enter`, async ({ app }) => {
      await app.tool('cloud');
      await app.drag([150, 150], [250, 220]);
      await app.tool('callout');
      await app.drag([400, 400], [500, 440]);
      await expect(app.page.locator('div.text-editor')).toBeVisible();
      await app.page.keyboard.type('CHECK');
      await app.page.keyboard.press('Control+Enter');
      await expect(app.page.locator('div.text-editor')).toHaveCount(0);
      await app.tool('select');
      const all = await rows(app);
      const cloud = all.find((m) => m.type === 'cloud')!;
      const callout = all.find((m) => m.type === 'callout')!;
      await select(app, [callout.id]);
      await ribbon(app).getByRole('tab', { name: 'Markup Format' }).click();
      const field = ribbon(app).getByRole(role, { name, exact: true });
      if (name === 'Subject') await expect(field).toHaveValue('Callout');
      await field.fill('Door note');
      // Without Enter, the next click picks the cloud's outline on the page.
      const edge = await app.at([200, 150]);
      await app.page.mouse.click(edge.x, edge.y);
      await expect.poll(async () => (await app.toolState()).selected).toEqual([cloud.id]);
      const key = name === 'Subject' ? 'subject' : 'label';
      await expect.poll(async () => (await rows(app)).find((m) => m.id === callout.id)?.[key]).toBe('Door note');
      expect((await rows(app)).find((m) => m.id === cloud.id)?.[key]).toBeUndefined();
    });
  }

  test('Escape drops a half-typed subject instead of committing it', async ({ app }) => {
    const [id] = await drawRooms(app, 1);
    await select(app, [id!]);
    await ribbon(app).getByRole('tab', { name: 'Markup Format' }).click();
    const field = ribbon(app).getByRole('combobox', { name: 'Subject', exact: true });
    const before = await field.inputValue();
    await field.fill('Never saved');
    await field.press('Escape');
    await expect(field).toHaveValue(before);
    await app.page.mouse.click(10, 10);
    expect((await rows(app)).find((m) => m.id === id)?.subject).toBeUndefined();
  });

  test('a subject typed for one drawing tool does not move to the tool picked next', async ({ app }) => {
    await app.tool('area');
    await ribbon(app).getByRole('tab', { name: 'Markup Format' }).click();
    await ribbon(app).getByRole('combobox', { name: 'Subject', exact: true }).fill('Floor Finish');
    // Switching tools before Enter: the half-typed edit must not land on the cloud tool.
    await app.tool('cloud');
    const fields = await app.page.evaluate(() => (window.__nb.tools.getState() as unknown as { tool: string; toolFields?: Record<string, unknown> }));
    expect(fields.tool).toBe('cloud');
    expect(fields.toolFields?.subject).toBeUndefined();
  });

  test('a Tool Chest tool is saved back with its edited subject', async ({ app }) => {
    const [id] = await drawRooms(app, 1);
    await select(app, [id!]);
    const c = await app.at([r.x + r.w / 2, r.y + r.h / 2]);
    await app.page.mouse.click(c.x, c.y, { button: 'right' });
    await app.page.getByRole('menuitem', { name: 'Add to Tool Library' }).hover();
    await app.page.getByRole('menuitem', { name: 'New Tool Set…' }).click();
    await app.page.getByRole('dialog', { name: 'New Tool Set' }).getByRole('textbox').fill('Mine');
    await app.page.keyboard.press('Enter');
    await app.panel('Tool Library');
    await app.page.locator('.tool-item').first().click();

    await ribbon(app).getByRole('tab', { name: 'Markup Format' }).click();
    await commit(app, 'Subject', 'Saved Subject');
    await ribbon(app).getByRole('button', { name: 'Save to Tool Chest' }).click();
    await expect
      .poll(() => app.page.evaluate(() => (localStorage.getItem('nb.profiles') ?? '').includes('Saved Subject')))
      .toBe(true);
  });
});
