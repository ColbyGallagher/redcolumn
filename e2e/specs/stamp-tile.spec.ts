// Tool Library tiles of stamps and pictures imported from a Revu tool set draw what placing them draws
// (issue 1013): Revu gives these tools a red /C that nothing on the page paints, so no red box.
import { writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import type { Locator } from '@playwright/test';
import { expect, test } from '../support/app.ts';

const packed = (bytes: string | Buffer) => deflateSync(Buffer.from(bytes)).toString('hex').toUpperCase();
const stream = (dict: string, bytes: Buffer) => Buffer.concat([Buffer.from(`<<${dict}/Length ${bytes.length}>>\nstream\n`), bytes, Buffer.from('\nendstream')]);
const resource = (id: string, body: Buffer) => `<Resources><ID>${packed(id)}</ID><Data>${packed(body)}</Data></Resources>`;
const tool = (name: string, type: string, dict: string, resources: string) =>
  `<ToolChestItem Version="1"><Name>${name}</Name><Type>Bluebeam.PDF.Annotations.${type}</Type><Raw>${packed(dict)}</Raw>${resources}<Mode>drawing</Mode></ToolChestItem>`;

const form = (content: string, extra = '') => stream(`/Type/XObject/Subtype/Form/BBox[0 0 80 40]${extra}`, Buffer.from(content));
/** One green pixel. */
const pixel = stream('/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceRGB/BitsPerComponent 8', Buffer.from([0, 255, 0]));
const stamp = (subject: string, extra = '') => `<</Subtype/Stamp${extra}/Subj(${subject})/Rect[0 0 80 40]/C[1 0 0]/AP<</N/BBObjPtr_AP>>>>`;

const TOOL_SET = `<?xml version="1.0" encoding="utf-8"?>
<BluebeamRevuToolSet Version="1"><Title>Stamps</Title>
${tool('Drawn stamp', 'AnnotationStamp', stamp('Drawn stamp'), resource('AP', form('0 0 1 rg 10 5 60 30 re f')))}
${tool('Text stamp', 'AnnotationStamp', stamp('Text stamp'), resource('AP', form('0 0 1 rg BT (CHECKED) Tj ET')))}
${tool('Snapshot', 'AnnotationStamp', stamp('Snapshot', '/IT/StampSnapshot'), resource('AP', form('q 60 0 0 30 10 5 cm /Im Do Q', '/Resources<</XObject<</Im/BBObjPtr_IMG>>>>')) + resource('IMG', pixel))}
${tool('Picture', 'AnnotationBBImage', '<</Subtype/Square/Subj(Picture)/Image/BBObjPtr_IMG/Rect[0 0 80 40]/C[1 0 0]/BS<</W 0>>>>', resource('IMG', pixel))}
</BluebeamRevuToolSet>`;

/** How many of a tile's pixels are plainly red, green or blue. */
const colours = (tile: Locator) =>
  tile.evaluate((canvas: HTMLCanvasElement) => {
    const { data } = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height);
    const count = { red: 0, green: 0, blue: 0 };
    for (let i = 0; i < data.length; i += 4) {
      const [r, g, b, a] = [data[i]!, data[i + 1]!, data[i + 2]!, data[i + 3]!];
      if (a < 60) continue;
      if (r > 180 && g < 90 && b < 90) count.red++;
      if (g > 180 && r < 90 && b < 90) count.green++;
      if (b > 180 && r < 90 && g < 90) count.blue++;
    }
    return count;
  });

test('imported Revu stamp and picture tiles have no red box, and show their own drawing', async ({ app }, info) => {
  const { page } = app;
  const file = info.outputPath('stamps.btx');
  writeFileSync(file, TOOL_SET);
  await app.open('plan.pdf');
  await app.cmd('window.toolchest');
  await page.locator('.toolchest input[type=file]').setInputFiles(file);

  const tiles = page.locator('.toolset', { hasText: 'Stamps' }).locator('.tool-item');
  await expect(tiles).toHaveCount(4);
  await tiles.first().screenshot({ path: info.outputPath('drawn-stamp-tile.png') });
  await page.locator('.toolset', { hasText: 'Stamps' }).screenshot({ path: info.outputPath('tiles.png') });
  const canvas = (i: number) => tiles.nth(i).locator('canvas.tool-preview');
  // Pictures and vector drawings paint once loaded.
  await expect.soft.poll(async () => (await colours(canvas(0))).blue).toBeGreaterThan(50);
  await expect.soft.poll(async () => (await colours(canvas(2))).green).toBeGreaterThan(50);
  await expect.soft.poll(async () => (await colours(canvas(3))).green).toBeGreaterThan(50);
  for (const i of [0, 1, 2, 3]) expect.soft((await colours(canvas(i))).red, `red pixels in tile ${i}`).toBe(0);
  await page.locator('.toolset', { hasText: 'Stamps' }).screenshot({ path: info.outputPath('tiles.png') });

  // Placed, the drawn stamp is its drawing, not its name in a frame.
  await tiles.first().click();
  const at = await app.at([400, 400]);
  await page.mouse.click(at.x, at.y);
  await expect.poll(async () => (await app.markups()).map((m) => m.type)).toEqual(['image']);
});
