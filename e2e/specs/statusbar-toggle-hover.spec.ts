import { expect, test } from '../support/app.ts';

// Issue #749: a status-bar toggle that is on kept its teal only while the pointer was elsewhere;
// the hover tint replaced it, so a click under the pointer looked like nothing happened.
const TEAL = '20, 163, 154';

test('an on status-bar toggle stays teal, and a bit deeper, under the pointer', async ({ app }) => {
  // Reuse is never disabled, so it works without a document.
  const reuse = app.page.getByRole('button', { name: 'Reuse', exact: true });
  const background = () => reuse.evaluate((el) => getComputedStyle(el).backgroundColor);
  const alpha = (rgba: string) => Number(rgba.match(/,\s*([\d.]+)\)$/)?.[1] ?? 1);

  // Turn it on and move the pointer away.
  if ((await reuse.getAttribute('aria-pressed')) !== 'true') await reuse.click();
  await app.page.mouse.move(0, 300);
  await expect(reuse).toHaveAttribute('aria-pressed', 'true');
  const resting = await background();
  expect(resting).toContain(TEAL);

  // Hovering keeps the teal and deepens it.
  await reuse.hover();
  await expect.poll(async () => alpha(await background())).toBeGreaterThan(alpha(resting));
  expect(await background()).toContain(TEAL);

  // Clicking under the pointer turns it off and the colour changes at once: neutral, not teal.
  await reuse.click();
  await expect(reuse).toHaveAttribute('aria-pressed', 'false');
  await expect.poll(background).not.toContain(TEAL);
  expect(await background()).not.toBe('rgba(0, 0, 0, 0)');
});
