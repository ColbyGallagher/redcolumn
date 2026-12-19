import { expect, test, type App } from '../support/app.ts';
import type { Pt } from '../support/driver.ts';

// Issue 568: a pasted Snapshot comes in at 100%, and its Scale field, in the Properties panel and the
// ribbon's Markup Format tab, sizes it to a percentage of the area it was taken from.

type Picture = { id: string; points: Pt[]; snapshotSize?: { width: number; height: number } };
const picture = async (app: App) => (await app.raw()).find((m) => m.type === 'image') as unknown as Picture;
const size = (p: Picture) => [Math.abs(p.points[1]![0] - p.points[0]![0]), Math.abs(p.points[1]![1] - p.points[0]![1])];
const middle = (p: Picture) => [(p.points[0]![0] + p.points[1]![0]) / 2, (p.points[0]![1] + p.points[1]![1]) / 2];
const close = (a: number[], b: number[]) => a.forEach((v, i) => expect(v).toBeCloseTo(b[i]!, 1));

/** Takes a Snapshot of a 240 x 140 area, pastes it and selects it. */
async function pasteSnapshot(app: App): Promise<Picture> {
  await app.tool('snapshot');
  await app.drag([280, 180], [520, 320]);
  await expect.poll(async () => (await app.command('edit.paste')).enabled).toBe(true);
  await app.cmd('edit.paste');
  await expect.poll(async () => (await picture(app))?.id).toBeTruthy();
  const p = await picture(app);
  await app.tool('select');
  await app.page.evaluate((id) => window.__nb.tools.select([id]), p.id);
  return p;
}

test.describe('Snapshot scale', () => {
  test.beforeEach(async ({ app }) => {
    await app.open('plan.pdf');
  });

  test('document.copyPageSnapshot copies the whole page, which pastes at its full size', async ({ app }) => {
    await app.cmd('document.copyPageSnapshot');
    await expect.poll(async () => (await app.command('edit.paste')).enabled).toBe(true);
    await app.cmd('edit.paste');
    await expect.poll(async () => (await picture(app))?.id).toBeTruthy();
    const pasted = await picture(app);
    // plan.pdf's pages are 1224 x 792 pt, pasted at 100%.
    expect(pasted.snapshotSize?.width).toBeCloseTo(1224, 1);
    expect(pasted.snapshotSize?.height).toBeCloseTo(792, 1);
    close(size(pasted), [1224, 792]);
  });

  test('the Properties panel shows a pasted Snapshot at 100%, and 50 halves it about its middle as one undo step', async ({ app }) => {
    const pasted = await pasteSnapshot(app);
    expect(pasted.snapshotSize?.width).toBeCloseTo(240, 1);
    expect(pasted.snapshotSize?.height).toBeCloseTo(140, 1);
    close(size(pasted), [240, 140]);

    await app.page.getByRole('button', { name: 'Properties', exact: true }).click();
    const field = app.page.locator('.props-panel').getByRole('textbox', { name: 'Snapshot scale' });
    await expect(field).toHaveValue('100');

    await field.fill('50');
    await field.press('Enter');
    await expect.poll(async () => size(await picture(app))[0]).toBeCloseTo(120, 1);
    close(size(await picture(app)), [120, 70]);
    close(middle(await picture(app)), middle(pasted));
    await expect(field).toHaveValue('50');

    // Escape and a value out of range leave it as it is.
    await field.fill('25');
    await field.press('Escape');
    await expect(field).toHaveValue('50');
    await field.fill('5000');
    await field.press('Enter');
    await expect(field).toHaveValue('50');
    close(size(await picture(app)), [120, 70]);

    await app.cmd('edit.undo');
    close(size(await picture(app)), [240, 140]);
  });

  test.describe('in the ribbon', () => {
    test.use({ toolbar: 'ribbon' });

    test('the Markup Format tab has the Scale field in a Snapshot group after Fill, and 200 doubles the Snapshot', async ({ app }) => {
      const pasted = await pasteSnapshot(app);
      const group = app.page.locator('[data-ribbon-group="Snapshot"]');
      const field = group.getByRole('textbox', { name: 'Snapshot scale' });
      await expect(field).toBeVisible();
      // The group just to its left is Fill.
      await expect.poll(() => group.evaluate((g) => g.previousElementSibling?.getAttribute('data-ribbon-group'))).toBe('Fill');
      await expect(field).toHaveValue('100');
      await field.fill('200');
      await field.press('Enter');
      await expect.poll(async () => size(await picture(app))[0]).toBeCloseTo(480, 1);
      close(size(await picture(app)), [480, 280]);
      close(middle(await picture(app)), middle(pasted));
    });
  });

  test('a picture that is not a Snapshot has no Scale field', async ({ app }) => {
    const pasted = await pasteSnapshot(app);
    await app.page.evaluate((id) => {
      const store = window.__nb.tools.store as unknown as { update(id: string, patch: object): void };
      store.update(id, { snapshotSize: undefined });
    }, pasted.id);
    await app.page.getByRole('button', { name: 'Properties', exact: true }).click();
    await expect(app.page.locator('.props-panel').getByText('Comment')).toBeVisible();
    await expect(app.page.locator('.props-panel').getByRole('textbox', { name: 'Snapshot scale' })).toHaveCount(0);
  });
});
