// Double-clicking a layer in the Layers panel sets it as the active layer (green tick + highlighted
// row), and every markup placed from then on automatically adopts that layer until changed or cleared.
import { expect, test } from '../support/app.ts';

test('double-clicking a layer sets it active with a green tick and highlight, and new markups adopt it', async ({ app }) => {
  const { page } = app;
  await app.open('plan.pdf');
  await app.panel('Layers');

  const addLayer = async (name: string) => {
    await page.locator('.layers-bar button[title="Add Layer"]').click();
    await page.getByRole('menuitem', { name: 'Add After…' }).click();
    const dialog = page.getByRole('dialog', { name: 'Add Layer' });
    await dialog.getByRole('textbox').fill(name);
    await dialog.getByRole('button', { name: 'Add' }).click();
  };

  await addLayer('Electrical');
  await addLayer('Plumbing');

  const row = (name: string) => page.locator('.layers-grid tbody tr', { hasText: name });
  const tick = (name: string) => row(name).getByRole('img', { name: 'Active layer' });
  const markupLayers = () =>
    page.evaluate(() => (window.__nb.tools.store as unknown as { all(): { layer?: string }[] }).all().map((m) => m.layer));

  // None active by default.
  await expect(row('Electrical')).not.toHaveClass(/\bactive\b/);
  await expect(tick('Electrical')).toHaveCount(0);

  // Double-click "Electrical" to make it active.
  await row('Electrical').locator('.layer-label').dblclick();
  await expect(row('Electrical')).toHaveClass(/\bactive\b/);
  await expect(tick('Electrical')).toBeVisible();

  // Drawing markups automatically assigns them to "Electrical".
  await app.tool('rect');
  await app.drag([120, 120], [220, 200]);
  await expect.poll(markupLayers).toEqual(['Electrical']);

  await app.tool('line');
  await app.drag([120, 240], [240, 240]);
  await expect.poll(markupLayers).toEqual(['Electrical', 'Electrical']);

  // Double-click "Plumbing" to switch the active layer.
  await row('Plumbing').locator('.layer-label').dblclick();
  await expect(row('Electrical')).not.toHaveClass(/\bactive\b/);
  await expect(tick('Electrical')).toHaveCount(0);
  await expect(row('Plumbing')).toHaveClass(/\bactive\b/);
  await expect(tick('Plumbing')).toBeVisible();

  await app.tool('rect');
  await app.drag([260, 120], [340, 200]);
  await expect.poll(markupLayers).toEqual(['Electrical', 'Electrical', 'Plumbing']);

  // Double-clicking the active layer again clears it; subsequent markups have no layer.
  await row('Plumbing').locator('.layer-label').dblclick();
  await expect(row('Plumbing')).not.toHaveClass(/\bactive\b/);
  await expect(tick('Plumbing')).toHaveCount(0);

  await app.tool('rect');
  await app.drag([260, 240], [340, 320]);
  await expect.poll(markupLayers).toEqual(['Electrical', 'Electrical', 'Plumbing', undefined]);
});
