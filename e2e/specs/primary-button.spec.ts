import { expect, test } from '../support/app.ts';

// The main green button, from the one rule every screen uses: white text that can be read on its
// green, in the light theme.

test.use({ settings: { theme: 'light' } });

/** WCAG contrast of two `rgb(r, g, b)` colours. */
function contrast(a: string, b: string): number {
  const light = (colour: string) => {
    const [r, g, bl] = colour.match(/\d+/g)!.slice(0, 3).map((v) => Number(v) / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * bl!;
  };
  const [hi, lo] = [light(a), light(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

test('a primary button is white on a green dark enough to read, in every state', async ({ app }) => {
  const { page } = app;
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await page.evaluate(() => {
    for (const [id, className] of [['main', 'btn primary'], ['off', 'btn primary'], ['danger', 'btn primary danger']] as const) {
      const button = document.createElement('button');
      button.id = `probe-${id}`;
      button.className = className;
      button.textContent = id;
      button.disabled = id === 'off';
      button.style.cssText = `position:fixed;z-index:99999;top:200px;left:${id === 'main' ? 100 : id === 'off' ? 200 : 300}px`;
      document.body.append(button);
    }
  });
  const read = async (id: string) => {
    const [color, background] = await page.locator(`#probe-${id}`).evaluate((el) => [getComputedStyle(el).color, getComputedStyle(el).backgroundColor]);
    expect(color, id).toBe('rgb(255, 255, 255)');
    expect(contrast(color!, background!), `${id} on ${background}`).toBeGreaterThanOrEqual(4.5);
  };
  await read('main');
  await read('off');
  await read('danger');
  await page.locator('#probe-main').hover();
  await read('main');
  await page.mouse.down();
  await read('main');
  await page.mouse.up();
  await page.locator('#probe-main').focus();
  await read('main');
});
