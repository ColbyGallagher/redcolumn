import { expect, openRibbonGroup, test, type App } from '../support/app.ts';
import { PLAN, type Pt } from '../support/driver.ts';

// The Markup Format tab follows the selection: selecting markups switches the ribbon to it, clearing
// the selection goes back, and edits apply to everything selected as one undo step.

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

const select = (app: App, ids: string[]) => app.page.evaluate((ids) => window.__nb.tools.select(ids), ids);
const clear = (app: App) => select(app, []);
const fillOpacities = (app: App, ids: string[]) =>
  app.page.evaluate((ids) => {
    const store = window.__nb.tools.store as unknown as { get(id: string): { style: { fillOpacity?: number } } | undefined };
    return ids.map((id) => store.get(id)!.style.fillOpacity);
  }, ids);

async function draw(app: App, tool: string, points: readonly Pt[], finish?: 'enter' | 'dbl') {
  await app.tool(tool);
  await app.clicks(points, finish);
  await app.tool('select');
  return (await app.markups()).at(-1)!;
}

test.describe('markup format tab follows the selection', () => {
  test.use({ toolbar: 'ribbon' });

  test.beforeEach(async ({ app }) => {
    await app.open('plan.pdf');
    await setScale(app);
  });

  test('selecting a markup shows the tab, clearing returns to the tab before, a manual pick is respected', async ({ app }) => {
    const rect = await (async () => {
      await app.tool('rect');
      await app.drag([300, 450], [350, 500]);
      await app.tool('select');
      return (await app.markups()).at(-1)!;
    })();
    await clear(app);
    await ribbon(app).getByRole('tab', { name: 'View' }).click();
    await expect(ribbon(app).getByRole('tab', { name: 'View' })).toHaveAttribute('aria-selected', 'true');

    await select(app, [rect.id]);
    await expect(ribbon(app).getByRole('tab', { name: 'Markup Format' })).toHaveAttribute('aria-selected', 'true');
    await clear(app);
    await expect(ribbon(app).getByRole('tab', { name: 'View' })).toHaveAttribute('aria-selected', 'true');

    // A tab picked while the markup stays selected is kept.
    await select(app, [rect.id]);
    await expect(ribbon(app).getByRole('tab', { name: 'Markup Format' })).toHaveAttribute('aria-selected', 'true');
    await ribbon(app).getByRole('tab', { name: 'Home' }).click();
    await expect(ribbon(app).getByRole('tab', { name: 'Home' })).toHaveAttribute('aria-selected', 'true');
    await clear(app);
    await expect(ribbon(app).getByRole('tab', { name: 'Home' })).toHaveAttribute('aria-selected', 'true');
  });

  test('three areas change together in one undo step', async ({ app }) => {
    const ids: string[] = [];
    for (const dy of [0, 120, 240]) ids.push((await draw(app, 'area', roomAt(dy))).id);
    const before = await fillOpacities(app, ids);
    await select(app, ids);
    const tab = ribbon(app).getByRole('tab', { name: 'Markup Format' });
    await expect(tab).toHaveAttribute('aria-selected', 'true');

    await openRibbonGroup(app, 'Fill');
    const field = ribbon(app).getByRole('textbox', { name: 'Fill opacity', exact: true });
    await field.fill('40');
    await field.press('Enter');
    await expect.poll(() => fillOpacities(app, ids)).toEqual([0.4, 0.4, 0.4]);

    await app.cmd('edit.undo');
    await expect.poll(() => fillOpacities(app, ids)).toEqual(before);
  });

  test('the Subject field shows the name the Markups list gives a markup with no subject of its own', async ({ app }) => {
    await app.tool('rect');
    await app.drag([300, 450], [350, 500]);
    await app.tool('select');
    const rect = (await app.markups()).at(-1)!;
    await select(app, [rect.id]);
    const subject = ribbon(app).getByLabel('Subject', { exact: true });
    await expect(subject).toHaveValue('Rectangle');
    await subject.fill('Slab edge');
    await subject.press('Enter');
    await expect.poll(() => app.page.evaluate((id) => (window.__nb.tools.store as unknown as { get(id: string): { subject?: string } }).get(id)?.subject, rect.id)).toBe('Slab edge');
  });

  test('a mixed selection shows the tab with only the fields its types share', async ({ app }) => {
    const area = await draw(app, 'area', roomAt(0));
    const count = await draw(app, 'count', PLAN.symbols, 'enter');
    await select(app, [area.id, count.id]);
    await expect(ribbon(app).getByRole('tab', { name: 'Markup Format' })).toHaveAttribute('aria-selected', 'true');
    await expect(ribbon(app).getByRole('button', { name: 'Line color' })).toBeVisible();
    await expect(ribbon(app).getByRole('button', { name: 'Fill color' })).toBeVisible();
    // Neither type takes one whole opacity (WHOLE_OPACITY_TYPES), so the line's opacity has its own box.
    await expect(ribbon(app).getByRole('textbox', { name: 'Line opacity', exact: true })).toBeVisible();
    // An area hatches and dashes; a count does neither.
    await expect(ribbon(app).getByRole('button', { name: /Hatch/ })).toHaveCount(0);
    await expect(ribbon(app).getByTitle('Line style')).toHaveCount(0);
    // Their line colors differ.
    await expect(ribbon(app).getByRole('button', { name: 'Line color' })).toHaveAttribute('data-mixed', 'true');
  });

  test('selected volumes take one Depth in one undo step; Mixed left blank changes nothing', async ({ app }) => {
    const ids: string[] = [];
    for (const dy of [0, 120]) ids.push((await draw(app, 'volume', roomAt(dy))).id);
    const depths = () =>
      app.page.evaluate((ids) => {
        const store = window.__nb.tools.store as unknown as { get(id: string): { depth?: number } };
        return ids.map((id) => Math.round((store.get(id).depth ?? 0) * 1e4) / 1e4);
      }, ids);
    const field = ribbon(app).getByRole('textbox', { name: 'Depth', exact: true });

    await select(app, [ids[0]!]);
    await field.fill(`2'-0"`);
    await field.press('Enter');
    await expect.poll(depths).toEqual([0.6096, 0]);

    await select(app, ids);
    await expect(field).toHaveValue('');
    await expect(field).toHaveAttribute('placeholder', 'Mixed');
    await field.focus();
    await field.blur();
    expect(await depths()).toEqual([0.6096, 0]);

    await field.fill('3');
    await field.press('Enter');
    await expect.poll(depths).toEqual([0.9144, 0.9144]);
    await expect(field).toHaveValue(`3'-0"`);
    await app.cmd('edit.undo');
    await expect.poll(depths).toEqual([0.6096, 0]);

    // Only volumes get the field.
    const area = await draw(app, 'area', roomAt(240));
    await select(app, [ids[0]!, area.id]);
    await expect(ribbon(app).getByLabel('Subject', { exact: true })).toBeVisible();
    await expect(field).toHaveCount(0);
  });

  test('polylength Height in Markup Format sets depth while drawing and on selected polylengths', async ({ app }) => {
    const field = ribbon(app).getByRole('textbox', { name: 'Height', exact: true });
    const depths = (ids: string[]) =>
      app.page.evaluate((ids) => {
        const store = window.__nb.tools.store as unknown as { get(id: string): { depth?: number } };
        return ids.map((id) => Math.round((store.get(id).depth ?? 0) * 1e4) / 1e4);
      }, ids);

    await app.tool('polylength');
    await expect(field).toBeVisible();
    await field.fill(`9'-0"`);
    await field.press('Enter');
    await expect(field).toHaveValue(`9'-0"`);

    await app.clicks([[r.x, r.y], [r.x + 80, r.y], [r.x + 80, r.y + 40]], 'enter');
    const first = (await app.markups()).at(-1)!;
    await app.clicks([[r.x, r.y + 80], [r.x + 80, r.y + 80], [r.x + 80, r.y + 120]], 'enter');
    const second = (await app.markups()).at(-1)!;
    await app.tool('select');
    const ids = [first.id, second.id];
    await expect.poll(() => depths(ids)).toEqual([2.7432, 2.7432]);

    await select(app, [first.id]);
    await expect(field).toHaveValue(`9'-0"`);
    await field.fill(`10'-0"`);
    await field.press('Enter');
    await expect.poll(() => depths(ids)).toEqual([3.048, 2.7432]);

    await select(app, ids);
    await expect(field).toHaveValue('');
    await expect(field).toHaveAttribute('placeholder', 'Mixed');
    await field.focus();
    await field.blur();
    expect(await depths(ids)).toEqual([3.048, 2.7432]);

    await field.fill('8');
    await field.press('Enter');
    await expect.poll(() => depths(ids)).toEqual([2.4384, 2.4384]);
    await expect(field).toHaveValue(`8'-0"`);
    await app.cmd('edit.undo');
    await expect.poll(() => depths(ids)).toEqual([3.048, 2.7432]);
  });
});

// The Units group sits in the Markup Format tab while measuring: overrides units and precision for
// the selected measurement(s) only (or new measurements while a measure tool is active), without a
// Scale dropdown or changing other measurements on the page.
test.describe('markup format tab: units', () => {
  test.use({ toolbar: 'ribbon' });

  const pageScale = (app: App) =>
    app.page.evaluate(() => {
      const store = window.__nb.tools.store as unknown as { scaleFor(page: number): { unit: string; label: string; metersPerPoint: number; precision: number; feetInches: boolean } };
      const s = store.scaleFor(0);
      return { unit: s.unit, label: s.label, metersPerPoint: s.metersPerPoint, precision: s.precision, feetInches: s.feetInches };
    });

  const markupScale = (app: App, id: string) =>
    app.page.evaluate((targetId: string) => {
      const store = window.__nb.tools.store as unknown as {
        get(id: string): { measureScale?: unknown } | undefined;
        scaleOf(m: unknown): { unit: string; areaUnit?: string; volumeUnit?: string; metersPerPoint: number; precision: number; feetInches: boolean; areaPrecision?: number; volumePrecision?: number };
      };
      const m = store.get(targetId)!;
      const s = store.scaleOf(m);
      return {
        overridden: !!m.measureScale,
        unit: s.unit,
        areaUnit: s.areaUnit,
        volumeUnit: s.volumeUnit,
        metersPerPoint: s.metersPerPoint,
        precision: s.precision,
        feetInches: s.feetInches,
      };
    }, id);

  test.beforeEach(async ({ app }) => {
    await app.open('plan.pdf');
    await setScale(app);
  });

  test('a measure tool shows the Units group without a Scale dropdown, and a plain markup tool does not', async ({ app }) => {
    await app.tool('rect');
    await expect(ribbon(app).getByRole('tab', { name: 'Markup Format' })).toHaveAttribute('aria-selected', 'true');
    await expect(ribbon(app).getByRole('group', { name: 'Units' })).toHaveCount(0);
    await app.tool('length');
    const group = ribbon(app).getByRole('group', { name: 'Units' });
    await expect(group).toBeVisible();
    await expect(group.getByLabel('Scale', { exact: true })).toHaveCount(0);
    await expect(group.getByLabel('Length unit')).toHaveValue('default');
  });

  test('changing units on a selected measurement impacts only that measurement and leaves others and the page scale untouched', async ({ app }) => {
    const first = await draw(app, 'length', [[r.x, r.y], [r.x + 100, r.y]]);
    const second = await draw(app, 'length', [[r.x, r.y + 40], [r.x + 100, r.y + 40]]);
    await select(app, [first.id]);
    const group = ribbon(app).getByRole('group', { name: 'Units' });
    await expect(group).toBeVisible();
    await expect(group.getByLabel('Units', { exact: true })).toHaveValue('imperial');
    await expect(group.getByLabel('Length unit')).toHaveValue('default');

    await group.getByLabel('Units', { exact: true }).selectOption('metric');
    await expect.poll(async () => (await markupScale(app, first.id)).unit).toBe('m');
    expect((await markupScale(app, first.id)).metersPerPoint).toBeCloseTo(3.048 / 100, 6);
    expect((await markupScale(app, second.id)).unit).toBe('ft');
    expect((await pageScale(app)).unit).toBe('ft');

    await group.getByLabel('Length unit').selectOption('mm');
    await expect.poll(async () => (await markupScale(app, first.id)).unit).toBe('mm');
    expect((await markupScale(app, second.id)).unit).toBe('ft');

    // Resetting back to Page default clears the per-measurement override.
    await group.getByLabel('Length unit').selectOption('default');
    await expect.poll(async () => (await markupScale(app, first.id)).overridden).toBe(false);
    expect((await markupScale(app, first.id)).unit).toBe('ft');
  });

  test('changing precision on a selected measurement updates only that measurement', async ({ app }) => {
    const first = await draw(app, 'length', [[r.x, r.y], [r.x + 100, r.y]]);
    const second = await draw(app, 'length', [[r.x, r.y + 40], [r.x + 100, r.y + 40]]);
    await select(app, [first.id]);
    const group = ribbon(app).getByRole('group', { name: 'Units' });
    const precisionSelect = group.getByLabel('Precision', { exact: true });
    await expect(precisionSelect).toBeVisible();

    // Calibrated imperial scale starts at 1/2" (feetInches: true, precision: 2).
    await expect(precisionSelect).toHaveValue('f2');
    await precisionSelect.selectOption('d3');
    await expect.poll(async () => {
      const s = await markupScale(app, first.id);
      return { precision: s.precision, feetInches: s.feetInches };
    }).toEqual({ precision: 3, feetInches: false });
    // Second measurement and page scale remain unchanged.
    expect((await markupScale(app, second.id)).feetInches).toBe(true);
    expect((await pageScale(app)).feetInches).toBe(true);

    await precisionSelect.selectOption('f16');
    await expect.poll(async () => {
      const s = await markupScale(app, first.id);
      return { precision: s.precision, feetInches: s.feetInches };
    }).toEqual({ precision: 16, feetInches: true });

    // Switching to metric hides inch fractions and lets decimal precision be set.
    await group.getByLabel('Units', { exact: true }).selectOption('metric');
    await expect(precisionSelect.locator('option[value="f16"]')).toHaveCount(0);
    await precisionSelect.selectOption('d2');
    await expect.poll(async () => {
      const s = await markupScale(app, first.id);
      return { unit: s.unit, precision: s.precision, feetInches: s.feetInches };
    }).toEqual({ unit: 'm', precision: 2, feetInches: false });
    expect((await pageScale(app)).unit).toBe('ft');
  });

  test('areas show the Area unit in place of Length, and changing it overrides only the selected area', async ({ app }) => {
    const area1 = await draw(app, 'area', [[r.x, r.y], [r.x + 100, r.y], [r.x + 100, r.y + 100]], 'dbl');
    const area2 = await draw(app, 'area', [[r.x + 140, r.y], [r.x + 240, r.y], [r.x + 240, r.y + 100]], 'dbl');
    await select(app, [area1.id]);
    const group = ribbon(app).getByRole('group', { name: 'Units' });
    await expect(group).toBeVisible();
    await expect(group.getByLabel('Area unit')).toHaveValue('default');
    await expect(group.getByLabel('Length unit')).toHaveCount(0);

    await group.getByLabel('Units', { exact: true }).selectOption('metric');
    await group.getByLabel('Area unit').selectOption('mm');
    await expect.poll(async () => (await markupScale(app, area1.id)).areaUnit).toBe('mm');
    expect((await markupScale(app, area2.id)).overridden).toBe(false);
  });

  test('volumes show the Volume unit in place of Length, and changing it overrides only the selected volume', async ({ app }) => {
    await app.tool('volume');
    const group = ribbon(app).getByRole('group', { name: 'Units' });
    await expect(group).toBeVisible();
    await expect(group.getByLabel('Volume unit')).toHaveValue('default');
    await expect(group.getByLabel('Length unit')).toHaveCount(0);
    await expect(group.getByLabel('Area unit')).toHaveCount(0);

    await group.getByLabel('Units', { exact: true }).selectOption('metric');
    await group.getByLabel('Volume unit').selectOption('cm');
    const vol = await draw(app, 'volume', [[r.x, r.y], [r.x + 100, r.y], [r.x + 100, r.y + 100]], 'dbl');
    await expect.poll(async () => (await markupScale(app, vol.id)).volumeUnit).toBe('cm');
    expect((await pageScale(app)).unit).toBe('ft');
  });
});
