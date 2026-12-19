import { expect, test } from '../support/app.ts';
import { PLAN, type Pt } from '../support/driver.ts';

// Split a count: from the item under the pointer, or by the items picked (PLAN.symbols has 5).
test.describe('split a count', () => {
  type App = Parameters<Parameters<typeof test>[2]>[0]['app'];

  test.beforeEach(async ({ app }) => {
    await app.open('plan.pdf');
    await app.calibrate();
    await app.tool('count');
    await app.clicks(PLAN.symbols, 'enter');
    await app.tool('select');
  });

  const click = async (app: App, at: Pt, modifier?: 'ControlOrMeta') => {
    const c = await app.at(at);
    if (modifier) await app.page.keyboard.down(modifier);
    await app.page.mouse.click(c.x, c.y);
    if (modifier) await app.page.keyboard.up(modifier);
  };
  const rightClick = async (app: App, at: Pt) => {
    const c = await app.at(at);
    await app.page.mouse.click(c.x, c.y, { button: 'right' });
  };
  // Clicks land to within a fraction of a point.
  const rounded = (pts: Pt[]) => pts.map(([x, y]): Pt => [Math.round(x), Math.round(y)]);
  const sizes = async (app: App) => (await app.markups()).filter((m) => m.type === 'count').map((m) => m.points.length);

  test('Split Count from Here leaves items 1 and 2 and moves 3 to 5 to a new count', async ({ app }) => {
    await click(app, PLAN.symbols[0]!);
    await rightClick(app, PLAN.symbols[2]!);
    await app.page.getByText('Split Count from Here', { exact: true }).click();
    const counts = (await app.markups()).filter((m) => m.type === 'count');
    expect(counts.map((m) => m.points.length)).toEqual([2, 3]);
    expect(rounded(counts[0]!.points)).toEqual(PLAN.symbols.slice(0, 2));
    expect(rounded(counts[1]!.points)).toEqual(PLAN.symbols.slice(2));
    // One undo puts the single count back.
    await app.cmd('edit.undo');
    expect(await sizes(app)).toEqual([5]);
  });

  test('Split Count from Here is off on the first item', async ({ app }) => {
    await click(app, PLAN.symbols[0]!);
    await rightClick(app, PLAN.symbols[0]!);
    await expect(app.page.getByText('Split Count from Here', { exact: true })).toBeDisabled();
  });

  test('Split Count by Selected moves items 2 and 4 to a new count', async ({ app }) => {
    await click(app, PLAN.symbols[0]!);
    await click(app, PLAN.symbols[1]!);
    await click(app, PLAN.symbols[3]!, 'ControlOrMeta');
    await rightClick(app, PLAN.symbols[3]!);
    await app.page.getByText('Split Count by Selected', { exact: true }).click();
    const counts = (await app.markups()).filter((m) => m.type === 'count');
    expect(counts.map((m) => m.points.length)).toEqual([3, 2]);
    expect(rounded(counts[1]!.points)).toEqual([PLAN.symbols[1], PLAN.symbols[3]]);
    expect(rounded(counts[0]!.points)).toEqual([PLAN.symbols[0], PLAN.symbols[2], PLAN.symbols[4]]);
  });

  test('Split Count by Selected is off when every item is picked', async ({ app }) => {
    // The first click selects the count, the second picks item 1, Ctrl-clicks add the rest.
    await click(app, PLAN.symbols[0]!);
    await click(app, PLAN.symbols[0]!);
    for (const at of PLAN.symbols.slice(1)) await click(app, at, 'ControlOrMeta');
    await rightClick(app, PLAN.symbols[4]!);
    await expect(app.page.getByText('Split Count by Selected', { exact: true })).toBeDisabled();
  });
});
