import { expect, ONE_ROW, test, type App } from '../support/app.ts';
import type { Pt } from '../support/driver.ts';

// Every markup tool on the toolbar (MARKUP_GROUPS in apps/web/src/components/ToolBar.tsx): draw it
// at known page points, then check the markup the store holds: its type, page and points.
const A: Pt = [300, 450];
const B: Pt = [500, 550];
const C: Pt = [500, 450];

/** Points match the clicks to within a hundredth of a point (screen-to-page rounding). */
function expectPoints(actual: [number, number][], expected: readonly Pt[]) {
  expect(actual).toHaveLength(expected.length);
  actual.forEach(([x, y], i) => {
    expect(x, `point ${i} x`).toBeCloseTo(expected[i]![0], 1);
    expect(y, `point ${i} y`).toBeCloseTo(expected[i]![1], 1);
  });
}

async function typeAndCommit(app: App, text: string) {
  await expect(app.page.locator('div.text-editor')).toBeVisible();
  await app.page.keyboard.type(text);
  await app.page.keyboard.press('ControlOrMeta+Enter');
  await expect(app.page.locator('div.text-editor')).toHaveCount(0);
}

/** Runs a command that opens the file picker and answers it with a fixture. */
async function pickFile(app: App, command: string, fixture: string) {
  if (app.kind === 'desktop') {
    // The desktop app uses its native dialog, which starts where the last one ended.
    await app.answerOpenDialog(app.fixture(fixture));
    await app.cmd(command);
    return;
  }
  const chooser = app.page.waitForEvent('filechooser');
  await app.cmd(command);
  await (await chooser).setFiles(app.fixture(fixture));
}

const DRAG: { tool: string; points: readonly Pt[] }[] = [
  { tool: 'line', points: [A, B] },
  { tool: 'arrow', points: [A, B] },
  { tool: 'ellipticalArc', points: [A, B] },
  { tool: 'rect', points: [A, B] },
  { tool: 'ellipse', points: [A, B] },
  { tool: 'cloud', points: [A, B] },
  { tool: 'redaction', points: [A, B] },
];

const CLICK: { tool: string; clicks: readonly Pt[]; finish?: 'enter'; points: readonly Pt[] }[] = [
  { tool: 'polyline', clicks: [A, C, B], finish: 'enter', points: [A, C, B] },
  { tool: 'arc', clicks: [A, [400, 400], C], points: [A, [400, 400], C] },
  // Clicking the first point again closes the shape; the closing point is not stored twice.
  { tool: 'polygon', clicks: [A, C, B, A], points: [A, C, B] },
  { tool: 'polygonCloud', clicks: [A, C, B, A], points: [A, C, B] },
];

test.describe('markup tools', () => {
  // The specs below reach controls the one-row toolbar folds into More (app.moreTools()), so it is on.
  test.use({ settings: ONE_ROW });
  test.beforeEach(async ({ app }) => {
    await app.open('plan.pdf');
  });

  for (const { tool, points } of DRAG) {
    test(`${tool}: drag`, async ({ app }) => {
      await app.tool(tool);
      await app.drag(points[0]!, points[1]!);
      const [m, ...rest] = await app.markups();
      expect(rest).toEqual([]);
      expect(m).toMatchObject({ type: tool, page: 1, author: 'E2E Tester' });
      expectPoints(m!.points, points);
    });
  }

  for (const { tool, clicks, finish, points } of CLICK) {
    test(`${tool}: clicks`, async ({ app }) => {
      await app.tool(tool);
      await app.clicks(clicks, finish);
      const [m, ...rest] = await app.markups();
      expect(rest).toEqual([]);
      expect(m).toMatchObject({ type: tool, page: 1 });
      expectPoints(m!.points, points);
    });
  }

  test('dimension: asks for its text', async ({ app }) => {
    await app.tool('dimension');
    await app.drag(A, C);
    const ask = app.page.locator('.modal').filter({ hasText: 'Dimension Text' });
    await expect(ask).toBeVisible();
    await app.page.keyboard.type(`20'-0"`);
    await app.page.keyboard.press('Enter');
    await expect(ask).toBeHidden();
    const [m] = await app.markups();
    expect(m).toMatchObject({ type: 'dimension', text: `20'-0"` });
    expectPoints(m!.points, [A, C]);
  });

  test('dimension and length: arrow type and size are on the toolbar', async ({ app }) => {
    const type = app.page.getByRole('combobox', { name: 'Arrowheads' });
    const size = app.page.locator('input[aria-label="Arrow size"]');
    await app.tool('length');
    // On the one-row toolbar the arrow controls are past the bar's end, in More.
    await app.moreTools();
    await expect(type).toBeVisible();
    await expect(size).toBeVisible();

    await app.tool('dimension');
    await type.click();
    await app.page.getByRole('option', { name: 'Open arrow' }).click();
    await size.fill('200');
    await size.press('Enter');
    await app.drag(A, C);
    await app.page.keyboard.type('x');
    await app.page.keyboard.press('Enter');
    await expect.poll(async () => (await app.raw())[0]?.style).toMatchObject({ startCap: 'openArrow', endCap: 'openArrow', capScale: 2 });
  });

  test('pen: keeps every point of the stroke', async ({ app }) => {
    await app.tool('pen');
    const path: Pt[] = Array.from({ length: 11 }, (_, i) => [300 + i * 20, 450 + (i % 2) * 10] as Pt);
    const start = await app.at(path[0]!);
    await app.page.mouse.move(start.x, start.y);
    await app.page.mouse.down();
    for (const p of path.slice(1)) {
      const c = await app.at(p);
      await app.page.mouse.move(c.x, c.y);
    }
    await app.page.mouse.up();
    const [m] = await app.markups();
    expect(m!.type).toBe('pen');
    expectPoints([m!.points[0]!, m!.points.at(-1)!], [path[0]!, path.at(-1)!]);
    expect(m!.points.length).toBeGreaterThanOrEqual(path.length);
  });

  test('highlighter: a freehand stroke', async ({ app }) => {
    await app.tool('highlighter');
    await app.drag(A, C);
    const [m] = await app.markups();
    expect(m!.type).toBe('highlighter');
    expectPoints([m!.points[0]!, m!.points.at(-1)!], [A, C]);
  });

  test('eraser: rubbing across a pen stroke splits it', async ({ app }) => {
    await app.tool('pen');
    await app.drag([300, 450], [500, 450], 20);
    expect(await app.markups()).toHaveLength(1);
    await app.tool('eraser');
    await app.drag([400, 420], [400, 480]);
    const pieces = await app.markups();
    expect(pieces.length).toBe(2);
    for (const m of pieces) expect(m.type).toBe('pen');
    // Nothing is left where the eraser went.
    const xs = pieces.flatMap((m) => m.points.map(([x]) => x));
    expect(xs.some((x) => Math.abs(x - 400) < 2)).toBe(false);
  });

  test('eraser: whole-markup mode deletes the stroke', async ({ app }) => {
    await app.tool('pen');
    await app.drag([300, 450], [500, 450], 20);
    await app.cmd('tools.eraserWhole');
    expect((await app.command('tools.eraserWhole')).checked).toBe(true);
    await app.tool('eraser');
    await app.drag([400, 420], [400, 480]);
    expect(await app.markups()).toEqual([]);
  });

  test('eraser sizes are exclusive', async ({ app }) => {
    for (const id of ['tools.eraserSmall', 'tools.eraserMedium', 'tools.eraserLarge']) {
      await app.cmd(id);
      expect((await app.command(id)).checked, id).toBe(true);
    }
    expect((await app.command('tools.eraserSmall')).checked).toBe(false);
  });

  for (const tool of ['text', 'callout', 'flagLabel'] as const) {
    test(`${tool}: drag, then type`, async ({ app }) => {
      await app.tool(tool);
      await app.drag(A, B);
      await typeAndCommit(app, `${tool.toUpperCase()} CHECK`);
      const [m] = await app.markups();
      expect(m).toMatchObject({ type: tool, page: 1, text: `${tool.toUpperCase()} CHECK` });
      // A callout stores its leader too: 4 points.
      expect(m!.points).toHaveLength(tool === 'callout' ? 4 : 2);
    });
  }

  test('typewriter: click, then type', async ({ app }) => {
    await app.tool('typewriter');
    await app.clicks([A]);
    await typeAndCommit(app, 'EXISTING SLAB');
    const [m] = await app.markups();
    expect(m).toMatchObject({ type: 'typewriter', text: 'EXISTING SLAB' });
    expectPoints([m!.points[0]!], [A]);
  });

  test('note: the comment goes on the markup', async ({ app }) => {
    await app.tool('note');
    await app.clicks([A]);
    const dialog = app.page.locator('.modal').filter({ hasText: 'Note comment' });
    await dialog.locator('textarea').fill('Check the fan position.');
    await dialog.getByRole('button', { name: 'OK' }).click();
    const [m] = await app.markups();
    expect(m).toMatchObject({ type: 'note', comment: 'Check the fan position.' });
  });

  test('cloudPlus: a cloud and its callout', async ({ app }) => {
    await app.tool('cloudPlus');
    await app.drag(A, B);
    await app.clicks([[540, 430]]);
    await typeAndCommit(app, 'CONFIRM LENGTH');
    const ms = await app.markups();
    expect(ms.map((m) => m.type).sort()).toEqual(['callout', 'cloud']);
    expect(ms.find((m) => m.type === 'callout')!.text).toBe('CONFIRM LENGTH');
    expectPoints(ms.find((m) => m.type === 'cloud')!.points, [A, B]);
  });

  test('image: picks a picture, then places it', async ({ app }) => {
    await pickFile(app, 'tool.image', 'picture.png');
    await expect.poll(async () => (await app.toolState()).tool).toBe('image');
    await app.drag(A, B);
    const [m] = await app.raw();
    expect(m).toMatchObject({ type: 'image', pageIndex: 0 });
    expect(String(m!.image)).toMatch(/^data:image\/png;base64,/);
  });

  test('attachment: picks a file, then pins it', async ({ app }) => {
    await pickFile(app, 'tool.attachment', 'notes.txt');
    await app.clicks([A]);
    const [m] = await app.raw();
    expect(m).toMatchObject({ type: 'attachment', attachment: { name: 'notes.txt', size: 34 } });
  });

  test('stamp: places the default stamp', async ({ app }) => {
    await app.tool('stamp');
    await app.drag(A, B);
    const [m] = await app.raw();
    expect(m).toMatchObject({ type: 'stamp', subject: 'Approved' });
    expect((m!.stamp as { lines: string[] }).lines[0]).toBe('APPROVED');
    expect((m!.stamp as { lines: string[] }).lines[1]).toContain('E2E Tester');
  });

  test('hyperlink: links to a page', async ({ app }) => {
    await app.tool('hyperlink');
    await app.drag(A, B);
    const dialog = app.page.locator('.modal.hyperlink-dialog');
    await dialog.locator('select[aria-label=Page]').selectOption({ label: 'Page 3' });
    await dialog.locator('button[type=submit]').click();
    const [m] = await app.raw();
    expect(m).toMatchObject({ type: 'hyperlink', link: { kind: 'page', pageIndex: 2 } });
  });

  test('space: named after drawing', async ({ app }) => {
    await app.tool('space');
    await app.clicks([A, C, B, A]);
    const dialog = app.page.locator('.modal').filter({ hasText: 'Name the Space' });
    await dialog.locator('input').first().fill('Kitchen');
    await dialog.locator('button[type=submit]').click();
    const [m] = await app.markups();
    expect(m).toMatchObject({ type: 'space', subject: 'Kitchen' });
    expectPoints(m!.points, [A, C, B]);
  });

  test('table: sized in its dialog', async ({ app }) => {
    await app.tool('table');
    await app.drag(A, B);
    const dialog = app.page.locator('.modal').filter({ hasText: 'Rows' });
    await expect(dialog).toBeVisible();
    await dialog.locator('button[type=submit]').click();
    await expect(dialog).toBeHidden();
    const [m] = await app.raw();
    expect(m).toMatchObject({ type: 'table', pageIndex: 0 });
  });

  test('legend: lists the markups on the page', async ({ app }) => {
    await app.tool('rect');
    await app.drag([600, 450], [650, 500]);
    await app.tool('cloud');
    await app.drag([700, 450], [750, 500]);
    await app.tool('legend');
    await app.drag(A, B);
    expect((await app.markups()).map((m) => m.type).sort()).toEqual(['cloud', 'legend', 'rect']);
  });

  test('lasso: selects what it encloses', async ({ app }) => {
    for (const x of [300, 400, 800]) {
      await app.tool('rect');
      await app.drag([x, 450], [x + 50, 500]);
    }
    const [r1, r2] = await app.markups();
    await app.tool('lasso');
    const loop: Pt[] = [
      [280, 430],
      [470, 430],
      [470, 520],
      [280, 520],
      [280, 430],
    ];
    const start = await app.at(loop[0]!);
    await app.page.mouse.move(start.x, start.y);
    await app.page.mouse.down();
    for (const p of loop) {
      const c = await app.at(p);
      await app.page.mouse.move(c.x, c.y, { steps: 5 });
    }
    await app.page.mouse.up();
    expect((await app.toolState()).selected.sort()).toEqual([r1!.id, r2!.id].sort());
  });

  test('snapshot: copies an area, adds no markup', async ({ app }) => {
    await app.tool('snapshot');
    await app.drag(A, B);
    expect(await app.markups()).toEqual([]);
    // The snapshot is on the markup clipboard, ready to paste.
    await expect.poll(async () => (await app.command('edit.paste')).enabled).toBe(true);
  });

  test('snapshot: a rectangle stays vector, and its lines snap where it is pasted', async ({ app }) => {
    // The room on plan.pdf is a box from (300, 200) to (500, 300); copy it with some space round it.
    await app.tool('snapshot');
    await app.drag([280, 180], [520, 320]);
    await expect.poll(async () => (await app.command('edit.paste')).enabled).toBe(true);
    await app.cmd('edit.paste');
    const picture = (await app.raw()).find((m) => m.type === 'image')!;
    const vector = picture.vector as { pdf: string; width: number; height: number } | undefined;
    expect(vector).toBeTruthy();
    expect(vector!.width).toBeCloseTo(240, 1);
    expect(vector!.height).toBeCloseTo(140, 1);
    expect(Buffer.from(vector!.pdf, 'base64').subarray(0, 5).toString()).toBe('%PDF-');
    // Move it clear of the drawing: the room's top-left corner is then at (620, 470).
    await app.page.evaluate((id) => {
      const store = window.__nb.tools.store as unknown as { update(id: string, patch: object): void };
      store.update(id, { points: [[600, 450], [840, 590]] });
    }, picture.id as string);
    await app.tool('line');
    // Its first point lands on the corner of the copied room, which only the Snapshot has there.
    await expect
      .poll(async () => {
        // Only lines from earlier tries go; the picture stays.
        await app.page.evaluate(() => window.__nb.tools.store.remove(window.__nb.tools.store.all().filter((m) => m.type === 'line').map((m) => m.id)));
        await app.drag([621.5, 471.5], [700, 640]);
        const line = (await app.markups()).find((m) => m.type === 'line');
        return line?.points[0]?.map((v) => Math.round(v * 100) / 100);
      })
      .toEqual([620, 470]);
  });

  test('snapshot: clicking the corners copies an outlined area, adds no markup', async ({ app }) => {
    await app.tool('snapshot');
    await app.clicks([A, C, B, A]);
    expect(await app.markups()).toEqual([]);
    await expect.poll(async () => (await app.command('edit.paste')).enabled).toBe(true);
  });

  test('snapshot: a polygon picture is see-through outside the outline', async ({ app }) => {
    // A solid box to copy from; the outline A, C, B is the upper-right half of it.
    await app.tool('rect');
    await app.drag(A, B);
    await app.page.evaluate(() => {
      const store = window.__nb.tools.store as unknown as { all(): { id: string; style: object }[]; update(id: string, patch: object): void };
      const [m] = store.all();
      store.update(m!.id, { style: { ...m!.style, fill: '#000000', opacity: 1 } });
    });
    await app.tool('snapshot');
    await app.clicks([A, C, B, A]);
    await expect.poll(async () => (await app.command('edit.paste')).enabled).toBe(true);
    await app.cmd('edit.paste');
    const picture = (await app.raw()).find((m) => m.type === 'image');
    expect(picture).toBeTruthy();
    const alphas = await app.page.evaluate(async (src) => {
      const img = new Image();
      img.src = src;
      await img.decode();
      const canvas = document.createElement('canvas');
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      const g = canvas.getContext('2d')!;
      g.drawImage(img, 0, 0);
      const alphaAt = (fx: number, fy: number) => g.getImageData(Math.floor(fx * (canvas.width - 1)), Math.floor(fy * (canvas.height - 1)), 1, 1).data[3]!;
      return { inside: alphaAt(0.85, 0.15), outside: alphaAt(0.15, 0.85) };
    }, picture!.image as string);
    expect(alphas.inside).toBeGreaterThan(200);
    expect(alphas.outside).toBe(0);
  });

  test('change picture colours: lists the colours of the picture and swaps one', async ({ app }) => {
    // A solid red box, copied as a picture and pasted back over it.
    await app.tool('rect');
    await app.drag(A, B);
    await app.page.evaluate(() => {
      const store = window.__nb.tools.store as unknown as { all(): { id: string; style: object }[]; update(id: string, patch: object): void };
      const [m] = store.all();
      store.update(m!.id, { style: { ...m!.style, stroke: '#ff0000', fill: '#ff0000', opacity: 1 } });
    });
    await app.tool('snapshot');
    await app.drag([A[0] + 20, A[1] + 20], [B[0] - 20, B[1] - 20]);
    await expect.poll(async () => (await app.command('edit.paste')).enabled).toBe(true);
    await app.clearMarkups();
    await app.cmd('edit.paste');
    const picture = (await app.raw()).find((m) => m.type === 'image')!;
    const [p0, p1] = picture.points as [number, number][];
    await app.page.evaluate((id) => window.__nb.tools.select([id]), picture.id as string);
    const c = await app.at([(p0![0] + p1![0]) / 2, (p0![1] + p1![1]) / 2]);
    await app.page.mouse.click(c.x, c.y, { button: 'right' });
    await app.page.getByText('Change Colours…', { exact: true }).click();
    const dialog = app.page.locator('.modal').filter({ hasText: 'Each colour the picture mostly uses' });
    await expect(dialog.getByLabel('New colour for #ff0000')).toBeVisible();
    // The swatch opens the colour menu; a typed hex applies like any other colour.
    await dialog.getByLabel('New colour for #ff0000').click();
    const menu = app.page.getByRole('dialog', { name: 'New colour for #ff0000' });
    await menu.getByLabel('New colour for #ff0000: hex').fill('#0000ff');
    await menu.getByLabel('New colour for #ff0000: hex').press('Enter');
    // The preview shows the new colour while the current picture keeps the old one.
    const centre = (label: string) =>
      dialog.getByLabel(label).evaluate((el) => {
        const canvas = el as HTMLCanvasElement;
        return [...canvas.getContext('2d')!.getImageData(Math.floor(canvas.width / 2), Math.floor(canvas.height / 2), 1, 1).data];
      });
    expect(await centre('The picture now')).toEqual([255, 0, 0, 255]);
    expect(await centre('The picture with the new colours')).toEqual([0, 0, 255, 255]);
    await dialog.getByRole('button', { name: 'Change', exact: true }).click();
    await expect(dialog).toBeHidden();
    const after = (await app.raw()).find((m) => m.id === picture.id)!;
    expect(after.image).not.toBe(picture.image);
    const pixel = await app.page.evaluate(async (src) => {
      const img = new Image();
      img.src = src;
      await img.decode();
      const canvas = document.createElement('canvas');
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      const g = canvas.getContext('2d')!;
      g.drawImage(img, 0, 0);
      return [...g.getImageData(Math.floor(canvas.width / 2), Math.floor(canvas.height / 2), 1, 1).data];
    }, after.image as string);
    expect(pixel).toEqual([0, 0, 255, 255]);
  });

  test.describe('text markups on the PDF text', () => {
    // Page 2: "DOOR 1   HOLLOW CORE", 12 pt Helvetica with its baseline at y 100.
    test.beforeEach(async ({ app }) => {
      await app.cmd('view.nextPage');
      await app.fit();
    });

    for (const tool of ['textHighlight', 'underline', 'strikeout', 'squiggly']) {
      test(`${tool}: snaps to the words`, async ({ app }) => {
        await app.tool(tool);
        await app.drag([58, 95], [200, 95]);
        const [m] = await app.markups();
        expect(m).toMatchObject({ type: tool, page: 2 });
        const [x0, y0] = m!.points[0]!;
        const [x1, y1] = m!.points[1]!;
        // Its box covers the line of text, around the 12 pt line ending at the baseline. It starts
        // at the "D" itself, just right of x 60 (Helvetica's D has a 0.95 pt side bearing at 12 pt).
        expect(x0).toBeGreaterThanOrEqual(60);
        expect(x0).toBeLessThan(62);
        expect(y0).toBeLessThan(92);
        expect(y1).toBeGreaterThan(99);
        expect(x1).toBeGreaterThan(150);
      });
    }

    test('replaceText: asks for the new words', async ({ app }) => {
      await app.tool('replaceText');
      await app.drag([58, 95], [100, 95]);
      const dialog = app.page.locator('.modal').filter({ hasText: 'Replace Text' });
      await expect(dialog).toContainText('Replacing "DOOR" with:');
      await app.page.keyboard.type('WINDOW');
      await app.page.keyboard.press('Enter');
      const [m] = await app.markups();
      expect(m).toMatchObject({ type: 'replaceText', page: 2, text: 'WINDOW' });
    });
  });

  test('tools.lineStyles: a line style made in the editor draws a line', async ({ app }) => {
    await app.cmd('tools.lineStyles');
    const dialog = app.page.getByRole('dialog', { name: 'Line styles' });
    await expect(dialog).toBeVisible();
    // Built-in styles are copied to change them; a new one goes into a set of the user's own.
    await dialog.getByRole('button', { name: 'New…' }).click();
    const editor = app.page.getByRole('dialog', { name: 'Edit line style' });
    await editor.locator('#ls-name').fill('E2E Gas');
    await editor.getByLabel('Component type to add').selectOption('text');
    await editor.getByRole('button', { name: 'Add component' }).click();
    await editor.getByLabel('Text', { exact: true }).fill('G');
    await editor.getByRole('button', { name: 'Save' }).click();
    await expect(dialog.getByRole('option', { name: /My Line Styles/ })).toHaveAttribute('aria-selected', 'true');
    await expect(dialog.locator('.ls-styles li.picked .name')).toHaveText('E2E Gas');
    await dialog.getByRole('button', { name: 'Done' }).click();
    await expect(dialog).toBeHidden();

    // The pickers offer it, and open the manager from their last entry.
    await app.tool('line');
    await app.moreTools();
    const picker = app.page.getByRole('combobox', { name: 'Line style' }).first();
    await picker.click();
    const list = app.page.getByRole('listbox', { name: 'Line styles' });
    // Every style is listed with its name and a drawn swatch (the manager entry has none).
    const options = list.getByRole('option');
    expect(await options.count()).toBeGreaterThan(6);
    expect(await list.locator('canvas.ls-swatch').count()).toBe((await options.count()) - 1);
    await expect(list.getByRole('option', { name: 'Dashed', exact: true }).locator('canvas.ls-swatch')).toBeVisible();
    // The keyboard picks too: type the name, Enter.
    await app.page.keyboard.type('E2E');
    await expect(list.getByRole('option', { name: 'E2E Gas' })).toHaveClass(/active/);
    await app.page.keyboard.press('Enter');
    await expect(list).toBeHidden();
    await expect(picker).toContainText('E2E Gas');
    await app.drag(A, B);
    const [m] = await app.raw();
    expect(m).toMatchObject({ style: { lineStyle: { name: 'E2E Gas', spec: [true, [0, 6, -3, ['G', 'Helvetica', 6, false, false, true]]] } } });
    // Escape closes without picking; the last entry opens the manager and leaves the pick as it was.
    // (Drawing closed the More panel the picker is in.)
    await app.moreTools();
    await picker.press('ArrowDown');
    await expect(list).toBeVisible();
    await app.page.keyboard.press('Escape');
    await expect(list).toBeHidden();
    await picker.click();
    await list.getByRole('option', { name: 'Manage line styles…' }).click();
    await expect(dialog).toBeVisible();
    await expect(picker).toContainText('E2E Gas');
  });

  test('hatch color: picked from the swatch menu, then back to the line color', async ({ app }) => {
    await app.tool('rect');
    await app.drag(A, B);
    // Select the rectangle by its edge; the color menu is the same swatch grid Line and Fill use.
    await app.tool('select');
    const edge = await app.at([400, A[1]]);
    await app.page.mouse.click(edge.x, edge.y);
    await app.moreTools();
    // The pattern menu is a list box: a combobox with options.
    await app.page.getByRole('combobox', { name: 'Hatch pattern', exact: true }).first().click();
    await app.page.getByRole('option', { name: 'Horizontal' }).first().click();
    await app.page.getByRole('button', { name: 'Hatch color' }).click();
    const menu = app.page.getByRole('dialog', { name: 'Hatch color' });
    await menu.getByRole('button', { name: '#dc2626' }).click();
    let [m] = await app.raw();
    expect(m).toMatchObject({ style: { hatchColor: '#dc2626' } });

    // A typed hex joins the Custom row and applies.
    await app.page.getByRole('button', { name: 'Hatch color' }).click();
    await menu.getByLabel('Hatch color: hex').fill('#123456');
    await menu.getByRole('button', { name: 'Add' }).click();
    [m] = await app.raw();
    expect(m).toMatchObject({ style: { hatchColor: '#123456' } });
    await app.page.getByRole('button', { name: 'Hatch color' }).click();
    await expect(menu.getByRole('button', { name: 'Recent #123456' })).toBeVisible();

    // "Same as line" clears it.
    await menu.getByRole('button', { name: 'Same as line' }).click();
    [m] = await app.raw();
    expect(m!.style).not.toHaveProperty('hatchColor');
  });

  test('highlight: the checkbox multiplies a shape with the page, and unchecking returns it to normal', async ({ app }) => {
    await app.tool('rect');
    await app.drag(A, B);
    await app.tool('select');
    const edge = await app.at([400, A[1]]);
    await app.page.mouse.click(edge.x, edge.y);
    await app.page.getByRole('button', { name: 'Properties', exact: true }).click();
    const panel = app.page.locator('.props-panel');
    const highlight = panel.getByRole('checkbox', { name: 'Highlight', exact: true });
    await expect(highlight).not.toBeChecked();
    await highlight.check();
    let [m] = await app.raw();
    expect(m).toMatchObject({ type: 'rect', style: { blendMode: 'multiply' } });
    // It is the Multiply blend mode, so the Blend mode list follows it.
    await expect(panel.locator('.prop-row', { hasText: 'Blend mode' }).locator('select')).toHaveValue('multiply');
    await highlight.uncheck();
    [m] = await app.raw();
    expect(m!.style).not.toHaveProperty('blendMode');
  });

  test('highlight: the ribbon Fill group has it too, for lines as well as shapes, and shows a mixed selection', async ({ app }) => {
    await app.tool('rect');
    await app.drag(A, B);
    await app.tool('line');
    await app.drag(A, C);
    const [rect, line] = (await app.raw()) as { id: string; type: string }[];
    expect([rect!.type, line!.type]).toEqual(['rect', 'line']);
    await app.tool('select');
    const select = (ids: string[]) => app.page.evaluate((all) => window.__nb.tools.select(all), ids);
    // The Properties panel is closed, so the only Highlight checkbox is the ribbon's.
    const highlight = app.page.getByRole('checkbox', { name: 'Highlight', exact: true });

    await select([line!.id]);
    await app.moreTools();
    await expect(highlight).not.toBeChecked();
    await highlight.check();
    let ms = await app.raw();
    expect(ms.find((m) => m.id === line!.id)).toMatchObject({ style: { blendMode: 'multiply' } });
    expect(ms.find((m) => m.id === rect!.id)!.style).not.toHaveProperty('blendMode');

    // One highlighted and one not: neither ticked nor clear; ticking it highlights both.
    await select([rect!.id, line!.id]);
    await expect(highlight).not.toBeChecked();
    expect(await highlight.evaluate((el: HTMLInputElement) => el.indeterminate)).toBe(true);
    await highlight.check();
    ms = await app.raw();
    expect(ms.map((m) => (m.style as { blendMode?: string }).blendMode)).toEqual(['multiply', 'multiply']);
    expect(await highlight.evaluate((el: HTMLInputElement) => el.indeterminate)).toBe(false);
    await highlight.uncheck();
    ms = await app.raw();
    for (const m of ms) expect(m.style).not.toHaveProperty('blendMode');
  });

  test('cloudPlus: Blend mode and Highlight in Properties and the ribbon apply to the cloud', async ({ app }) => {
    await app.tool('cloudPlus');
    await app.drag(A, B);
    await app.clicks([[540, 430]]);
    await typeAndCommit(app, 'NOTE 1');
    const first = (await app.raw()) as { id: string; type: string; style: { blendMode?: string } }[];
    const cloud1 = first.find((m) => m.type === 'cloud')!;
    const callout1 = first.find((m) => m.type === 'callout')!;
    const select = (ids: string[]) => app.page.evaluate((all) => window.__nb.tools.select(all), ids);

    // Ribbon Blend mode and Highlight with Properties closed.
    await app.tool('select');
    await select([cloud1.id, callout1.id]);
    await app.moreTools();
    const ribbonBlend = app.page.getByRole('combobox', { name: 'Blend mode', exact: true });
    const ribbonHighlight = app.page.getByRole('checkbox', { name: 'Highlight', exact: true });
    await expect(ribbonBlend).toHaveValue('normal');
    await expect(ribbonHighlight).not.toBeChecked();
    await ribbonHighlight.check();
    await expect(ribbonBlend).toHaveValue('multiply');
    let ms = (await app.raw()) as { id: string; type: string; style: { blendMode?: string } }[];
    expect(ms.find((m) => m.id === cloud1.id)).toMatchObject({ style: { blendMode: 'multiply' } });
    expect(ms.find((m) => m.id === callout1.id)!.style).not.toHaveProperty('blendMode');
    await ribbonBlend.selectOption('overlay');
    await expect(ribbonHighlight).not.toBeChecked();
    ms = (await app.raw()) as { id: string; type: string; style: { blendMode?: string } }[];
    expect(ms.find((m) => m.id === cloud1.id)).toMatchObject({ style: { blendMode: 'overlay' } });
    expect(ms.find((m) => m.id === callout1.id)!.style).not.toHaveProperty('blendMode');
    await ribbonHighlight.check();

    // Properties panel: Blend mode select and Highlight checkbox stay in sync on the cloud.
    await app.page.getByRole('button', { name: 'Properties', exact: true }).click();
    const panel = app.page.locator('.props-panel');
    const blendSelect = panel.locator('.prop-row', { hasText: 'Blend mode' }).locator('select');
    const panelHighlight = panel.getByRole('checkbox', { name: 'Highlight', exact: true });
    await expect(blendSelect).toHaveValue('multiply');
    await expect(panelHighlight).toBeChecked();

    await blendSelect.selectOption('screen');
    ms = (await app.raw()) as { id: string; type: string; style: { blendMode?: string } }[];
    expect(ms.find((m) => m.id === cloud1.id)).toMatchObject({ style: { blendMode: 'screen' } });
    expect(ms.find((m) => m.id === callout1.id)!.style).not.toHaveProperty('blendMode');
    await expect(panelHighlight).not.toBeChecked();

    await panelHighlight.check();
    await expect(blendSelect).toHaveValue('multiply');
    await panelHighlight.uncheck();
    await expect(blendSelect).toHaveValue('normal');
    ms = (await app.raw()) as { id: string; type: string; style: { blendMode?: string } }[];
    expect(ms.find((m) => m.id === cloud1.id)!.style).not.toHaveProperty('blendMode');
  });

  test('custom colors: dragging the native picker adds one recent color, and it survives a reload', async ({ app }) => {
    await app.tool('rect');
    await app.moreTools();
    const fill = app.page.getByRole('button', { name: 'Fill color' });
    await fill.click();
    const menu = app.page.getByRole('dialog', { name: 'Fill color' });
    // The picker fires `input` all through a drag and `change` once when it is committed.
    await menu.getByLabel('Fill color: more colors').evaluate((el: HTMLInputElement) => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      for (const v of ['#111111', '#222222', '#334455']) {
        set.call(el, v);
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }
      el.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await expect(menu.getByRole('button', { name: /^Recent #/ })).toHaveCount(1);
    await expect(menu.getByRole('button', { name: 'Recent #334455' })).toBeVisible();

    await app.page.reload();
    await app.open('plan.pdf');
    await app.tool('rect');
    await app.moreTools();
    await app.page.getByRole('button', { name: 'Fill color' }).click();
    await expect(app.page.getByRole('dialog', { name: 'Fill color' }).getByRole('button', { name: 'Recent #334455' })).toBeVisible();
  });

  test('Create Similar: the right-click menu arms the tool with the markup\'s style, label, comment and layer', async ({ app }) => {
    await app.tool('rect');
    await app.drag(A, B);
    // Give it a look, label, comment and layer that no new rectangle starts with.
    await app.page.evaluate(() => {
      const store = window.__nb.tools.store as unknown as { all(): { id: string; style: object }[]; update(id: string, patch: object): void };
      const [m] = store.all();
      store.update(m!.id, { style: { ...m!.style, stroke: '#00aa55', width: 4 }, label: 'Tile 1', comment: 'Check the grout', layer: 'Floor finishes' });
    });
    await app.tool('select');

    // Right-click on the rectangle's top edge, midway between the two drag points.
    const edge = await app.at([(A[0] + B[0]) / 2, A[1]]);
    await app.page.mouse.click(edge.x, edge.y, { button: 'right' });
    await app.page.locator('.ctx-menu').getByRole('menuitem', { name: 'Create Similar' }).click();

    // The tool is armed, not placed yet: draw again, away from the first rectangle.
    await expect.poll(async () => (await app.toolState()).tool).toBe('rect');
    await app.drag([600, 300], [800, 380]);
    const rects = (await app.raw()).filter((m) => m.type === 'rect');
    expect(rects).toHaveLength(2);
    const [orig, copy] = rects as { id: string; style: { stroke: string; width: number }; label?: string; comment?: string; layer?: string; points: [number, number][] }[];
    expect(copy!.id).not.toBe(orig!.id);
    expectPoints(copy!.points, [[600, 300], [800, 380]]);
    expect(copy!.style).toMatchObject({ stroke: '#00aa55', width: 4 });
    expect(copy).toMatchObject({ label: 'Tile 1', comment: 'Check the grout', layer: 'Floor finishes' });
  });

  test.afterEach(async ({ app }) => {
    expect(app.errors).toEqual([]);
  });
});
