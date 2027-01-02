import { expect, ONE_ROW, test } from '../support/app.ts';
import { PLAN, type Pt } from '../support/driver.ts';
import { escapeRegExp } from '../../scripts/lib/safe-node.mjs';

// Each measuring tool on plan.pdf calibrated at 100 pt = 10 ft. Every expected value is worked out
// from the geometry by hand, not copied from the app's output.
const r = PLAN.room;
const room: Pt[] = [
  [r.x, r.y],
  [r.x + r.w, r.y],
  [r.x + r.w, r.y + r.h],
  [r.x, r.y + r.h],
];
const closed = [...room, room[0]!];

const CASES: { tool: string; points: readonly Pt[]; finish?: 'enter' | 'dbl'; expected: string; why: string }[] = [
  { tool: 'length', points: [[300, 450], [500, 450]], expected: `20'-0"`, why: '200 pt' },
  { tool: 'polylength', points: [[300, 450], [500, 450], [500, 550]], finish: 'enter', expected: `30'-0"`, why: '200 + 100 pt' },
  { tool: 'area', points: closed, expected: '200.00 sf', why: '20 ft x 10 ft room' },
  { tool: 'perimeter', points: closed, finish: 'enter', expected: `60'-0"`, why: '2 x (20 + 10) ft' },
  { tool: 'diameter', points: [[300, 450], [400, 450]], expected: `10'-0"`, why: '100 pt across' },
  { tool: 'radius', points: [[300, 450], [350, 450]], expected: `5'-0"`, why: '50 pt from the centre' },
  { tool: 'angle', points: [[300, 450], [400, 450], [300, 350]], expected: '45.0°', why: 'vertex at the middle point' },
  { tool: 'arcLength', points: [[300, 450], [400, 350], [500, 450]], expected: `31'-5"`, why: 'half circle, radius 10 ft: 31.42 ft' },
  { tool: 'count', points: PLAN.symbols, finish: 'enter', expected: '5 ea', why: 'five symbols' },
  { tool: 'volume', points: closed, expected: '0.00 cf', why: 'no depth set yet' },
];

test.describe('measure tools', () => {
  // The specs below reach controls the one-row toolbar folds into More (app.moreTools()), so it is on.
  test.use({ settings: ONE_ROW });
  test.beforeEach(async ({ app }) => {
    await app.open('plan.pdf');
    await app.calibrate();
  });

  for (const c of CASES) {
    test(`${c.tool}: ${c.expected} (${c.why})`, async ({ app }) => {
      await app.tool(c.tool);
      await app.clicks(c.points, c.finish);
      const markups = await app.markups();
      expect(markups).toHaveLength(1);
      expect(markups[0]).toMatchObject({ type: c.tool, page: 1, measurement: c.expected });
      expect(markups[0]!.points).toHaveLength(c.tool === 'area' || c.tool === 'perimeter' || c.tool === 'volume' ? 4 : c.points.length);
      // The value shows in the Measurements panel too.
      await app.panel('Measurements');
      await expect(app.page.locator('.panel', { hasText: c.expected }).first()).toBeVisible();
    });
  }

  test('measurements follow a change of scale', async ({ app }) => {
    await app.tool('length');
    await app.clicks([
      [300, 450],
      [500, 450],
    ]);
    expect((await app.markups())[0]!.measurement).toBe(`20'-0"`);
    await app.scaleSelect().selectOption({ label: `1/4" = 1'-0"` });
    // 200 pt at 18 pt per foot: 11.11 ft, 1.33" to the nearest 1/16".
    expect((await app.markups())[0]!.measurement).toBe(`11'-1 5/16"`);
  });

  test('Escape keeps a measurement in progress and ends the command', async ({ app }) => {
    await app.tool('polylength');
    await app.clicks([
      [300, 450],
      [500, 450],
    ]);
    await app.page.keyboard.press('Escape');
    const markups = await app.markups();
    expect(markups).toHaveLength(1);
    expect(markups[0]!.type).toBe('polylength');
    expect(markups[0]!.points).toHaveLength(2);
    expect((await app.toolState()).tool).toBe('select');
  });

  test('undo removes the last measurement', async ({ app }) => {
    await app.tool('length');
    await app.clicks([
      [300, 450],
      [500, 450],
    ]);
    expect(await app.markups()).toHaveLength(1);
    await app.cmd('edit.undo');
    expect(await app.markups()).toEqual([]);
  });

  test('the select tool picks a measurement', async ({ app }) => {
    await app.tool('length');
    await app.clicks([
      [300, 450],
      [500, 450],
    ]);
    const [m] = await app.markups();
    await app.tool('select');
    await app.clicks([[400, 450]]);
    expect((await app.toolState()).selected).toEqual([m!.id]);
  });

  test('a 6/12 pitch set in Properties gives a line its sloped length', async ({ app }) => {
    await app.tool('length');
    await app.clicks([
      [300, 450],
      [500, 450],
    ]);
    const [m] = await app.markups();
    expect(m!.measurement).toBe(`20'-0"`);
    await app.page.evaluate((id) => window.__nb.tools.select([id]), m!.id);
    await app.page.getByRole('button', { name: 'Properties', exact: true }).click();
    const props = app.page.locator('.props-panel');
    await props.getByLabel('Slope kind').selectOption('pitch');
    await props.getByLabel('Slope', { exact: true }).fill('6');
    await props.getByLabel('Slope', { exact: true }).press('Enter');
    expect((await app.raw())[0]!.slope).toEqual({ kind: 'pitch', value: 6 });
    // 20 ft on plan x sqrt(1 + (6/12)²) = 22.3607 ft: 22 ft 4.33 in, 4 5/16" to the nearest 1/16".
    await expect.poll(async () => (await app.markups())[0]!.measurement).toBe(`22'-4 5/16"`);
  });

  test('editing Length in Properties resizes the measurement on blur and undo restores it', async ({ app }) => {
    await app.tool('length');
    await app.clicks([
      [300, 450],
      [500, 450],
    ]);
    const [m] = await app.markups();
    expect(m!.measurement).toBe(`20'-0"`);
    await app.tool('select');
    await app.page.evaluate((id) => window.__nb.tools.select([id]), m!.id);
    await app.page.getByRole('button', { name: 'Properties', exact: true }).click();
    const lengthInput = app.page.locator('.props-panel').getByLabel('Length', { exact: true });
    await expect(lengthInput).toHaveValue(`20'-0"`);
    await lengthInput.fill(`35'`);
    // Click outside the properties pane to commit on blur.
    await app.clicks([[100, 100]]);
    await expect.poll(async () => (await app.markups())[0]!.measurement).toBe(`35'-0"`);
    const resized = (await app.markups())[0]!.points;
    expect(Math.round(resized[0]![0])).toBe(300);
    expect(Math.round(resized[1]![0])).toBe(650);
    await app.cmd('edit.undo');
    await expect.poll(async () => (await app.markups())[0]!.measurement).toBe(`20'-0"`);
  });

  test('a selected line on a scaled page shows dimensions that edit its length and angle', async ({ app }) => {
    // The scale is the file's own: 200 pt reads 20 ft, as the measurements above.
    await app.tool('line');
    await app.drag([300, 450], [500, 450]);
    const [m] = await app.markups();
    await app.tool('select');
    await app.page.evaluate((id) => window.__nb.tools.select([id]), m!.id);
    const input = app.page.locator('input.shape-dimension-editor');
    // The length's dimension line stands 28 px above the line.
    const length = await app.at([400, 450]);
    await app.page.mouse.dblclick(length.x, length.y - 28);
    await expect(input).toHaveValue(`20'-0"`);
    // The typed text must show against the field's white, in every theme.
    await expect(input).toHaveCSS('color', 'rgb(220, 38, 38)');
    await input.fill(`35'`);
    await input.press('Enter');
    await expect(input).toBeHidden();
    await expect.poll(async () => Math.round((await app.markups())[0]!.points[1]![0])).toBe(650);
    // A level line's angle reads below and right of its start: 30° down, clear of the 26 px arc.
    const angle = await app.at([300, 450]);
    await app.page.mouse.dblclick(angle.x + 36, angle.y + 21);
    await expect(input).toHaveValue('0');
    await input.fill('90');
    await input.press('Enter');
    await expect.poll(async () => (await app.markups())[0]!.points[1]!.map(Math.round)).toEqual([300, 100]);
  });

  test('double-clicking a length measurement edits its length in place', async ({ app }) => {
    await app.tool('length');
    await app.clicks([
      [300, 450],
      [500, 450],
    ]);
    const [m] = await app.markups();
    expect(m!.measurement).toBe(`20'-0"`);
    await app.tool('select');
    const at = await app.at([400, 450]);
    await app.page.mouse.dblclick(at.x, at.y);
    const input = app.page.locator('input.measure-length-editor');
    await expect(input).toBeVisible();
    await expect(input).toBeFocused();
    await expect(input).toHaveValue(`20'-0"`);
    // Invalid input on Enter keeps the editor open and marks it invalid.
    await input.fill('not a length');
    await input.press('Enter');
    await expect(input).toBeVisible();
    await expect(input).toHaveAttribute('aria-invalid', 'true');
    // Valid length commits in place and resizes from the start point.
    await input.fill(`12'-6"`);
    await input.press('Enter');
    await expect(input).toBeHidden();
    await expect.poll(async () => (await app.markups())[0]!.measurement).toBe(`12'-6"`);
    const resized = (await app.markups())[0]!.points;
    expect(Math.round(resized[0]![0])).toBe(300);
    expect(Math.round(resized[1]![0])).toBe(425);
    // Escape cancels without changing the measurement.
    const at2 = await app.at([360, 450]);
    await app.page.mouse.dblclick(at2.x, at2.y);
    await expect(input).toBeVisible();
    await input.fill(`99'`);
    await input.press('Escape');
    await expect(input).toBeHidden();
    expect((await app.markups())[0]!.measurement).toBe(`12'-6"`);
  });

  test('double-clicking a polylength segment label edits that segment length in place', async ({ app }) => {
    await app.tool('polylength');
    await app.clicks([[300, 450], [500, 450], [500, 550]], 'enter');
    expect((await app.markups())[0]!.measurement).toBe(`30'-0"`);
    await app.tool('select');
    // Double-click the first segment's label at (400, 450): 20'-0" -> 25'-0".
    const seg1 = await app.at([400, 450]);
    await app.page.mouse.dblclick(seg1.x, seg1.y);
    const input = app.page.locator('input.measure-length-editor');
    await expect(input).toBeVisible();
    await expect(input).toHaveValue(`20'-0"`);
    await input.fill(`25'`);
    await input.press('Enter');
    await expect(input).toBeHidden();
    await expect.poll(async () => (await app.markups())[0]!.measurement).toBe(`35'-0"`);
    const pts = (await app.markups())[0]!.points;
    expect(Math.round(pts[1]![0])).toBe(550);
    expect(Math.round(pts[2]![0])).toBe(550);
    expect(Math.round(pts[2]![1])).toBe(550);
  });

  test('perimeter toggles Segment lengths and Total length, and edge labels edit in place', async ({ app }) => {
    await app.tool('perimeter');
    await app.clicks(closed, 'enter');
    const [m] = await app.markups();
    expect(m!.measurement).toBe(`60'-0"`);
    await app.tool('select');
    await app.page.evaluate((id) => window.__nb.tools.select([id]), m!.id);
    await app.page.getByRole('button', { name: 'Properties', exact: true }).click();
    const props = app.page.locator('.props-panel');
    const segToggle = props.getByText('Segment lengths', { exact: true }).locator('..').locator('input[type="checkbox"]');
    const totalToggle = props.getByText('Total length', { exact: true }).locator('..').locator('input[type="checkbox"]');
    await expect(segToggle).not.toBeChecked();
    await expect(totalToggle).toBeChecked();
    await segToggle.check();
    await totalToggle.uncheck();
    await expect.poll(async () => (await app.raw())[0]!.style).toMatchObject({ showSegmentLabels: true, showTotalLabel: false });

    // Double-click the top edge label (room.x + room.w / 2, room.y): 20'-0" -> 25'-0" (total becomes 65'-0").
    const topEdge = await app.at([r.x + r.w / 2, r.y]);
    await app.page.mouse.dblclick(topEdge.x, topEdge.y);
    const input = app.page.locator('input.measure-length-editor');
    await expect(input).toBeVisible();
    await expect(input).toHaveValue(`20'-0"`);
    await input.fill(`25'`);
    await input.press('Enter');
    await expect(input).toBeHidden();
    await expect.poll(async () => (await app.markups())[0]!.points[1]![0]).toBeCloseTo(r.x + r.w + 50, 0);
  });

  test('angle measurements edit both in place and from Properties', async ({ app }) => {
    await app.tool('angle');
    await app.clicks([[300, 450], [400, 450], [300, 350]]);
    const [m] = await app.markups();
    expect(m!.measurement).toBe('45.0°');
    await app.tool('select');
    const vertex = await app.at([400, 450]);
    await app.page.mouse.dblclick(vertex.x, vertex.y);
    const inlineInput = app.page.locator('input.measure-length-editor');
    await expect(inlineInput).toBeVisible();
    await expect(inlineInput).toHaveValue('45.0°');
    await inlineInput.fill('90°');
    await inlineInput.press('Enter');
    await expect(inlineInput).toBeHidden();
    await expect.poll(async () => (await app.markups())[0]!.measurement).toBe('90.0°');

    await app.page.evaluate((id) => window.__nb.tools.select([id]), m!.id);
    await app.page.getByRole('button', { name: 'Properties', exact: true }).click();
    const angleInput = app.page.locator('.props-panel').getByLabel('Angle', { exact: true });
    await expect(angleInput).toHaveValue('90.0°');
    await angleInput.fill('60');
    await angleInput.press('Enter');
    await expect.poll(async () => (await app.markups())[0]!.measurement).toBe('60.0°');
  });

  test('Smart Fill measures the room around a click', async ({ app }) => {
    await app.tool('dynamicFill');
    expect((await app.command('tool.dynamicFill')).checked).toBe(true);
    await app.clicks([[r.x + r.w / 2, r.y + r.h / 2]]);
    await expect.poll(async () => (await app.markups()).length).toBe(1);
    const [m] = await app.markups();
    expect(m).toMatchObject({ type: 'area', page: 1 });
    // The fill stops at the inside faces of the 2 pt walls: within 2 grid cells (1224 / 1600 pt
    // each, 1.53 pt in all) inside the walls' centre lines.
    const xs = m!.points.map(([x]) => x);
    const ys = m!.points.map(([, y]) => y);
    const inside = 2 * (PLAN.page.width / 1600);
    for (const [v, edge, dir] of [
      [Math.min(...xs), r.x, 1],
      [Math.max(...xs), r.x + r.w, -1],
      [Math.min(...ys), r.y, 1],
      [Math.max(...ys), r.y + r.h, -1],
    ] as const) {
      expect((v - edge) * dir).toBeGreaterThan(0);
      expect((v - edge) * dir).toBeLessThanOrEqual(inside);
    }
    // So its area is under 20 x 10 ft, by at most that band: (200 - 3.06) x (100 - 3.06) pt.
    const sf = Number(/^([\d.]+) sf$/.exec(m!.measurement ?? '')?.[1]);
    expect(sf).toBeLessThan(200);
    expect(sf).toBeGreaterThan(((r.w - 2 * inside) * (r.h - 2 * inside)) / 100);
  });

  test('Pick Line highlights a vector wall and Tab cycles to the connected room chain', async ({ app }) => {
    await app.tool('pickLine');
    expect((await app.command('tool.pickLine')).checked).toBe(true);
    // Hover and click the top wall of the 200 x 100 pt room: creates a single line markup.
    const wall = await app.at([r.x + r.w / 2, r.y]);
    await app.page.mouse.move(wall.x, wall.y);
    await app.page.mouse.click(wall.x, wall.y);
    await expect.poll(async () => (await app.markups()).length).toBe(1);
    const [first] = await app.markups();
    expect(first).toMatchObject({ type: 'line', page: 1 });
    expect(first!.points).toHaveLength(2);
    expect(Math.hypot(first!.points[1]![0] - first!.points[0]![0], first!.points[1]![1] - first!.points[0]![1])).toBeCloseTo(r.w, 0);

    // Switch Pick Line to Length, hover the top wall, press Tab to select the connected room chain,
    // and click: promotes Length -> Polylength measuring the full 60'-0" room perimeter.
    await app.tool('pickLine');
    // The one-row toolbar folds Pick Line's options behind More when they do not fit (folded, they are
    // hidden from the accessibility tree too).
    await app.moreTools();
    await app.page.getByRole('combobox', { name: 'Create as' }).selectOption('length');
    await app.lessTools();
    // Re-read client coordinates after selecting Length (its Arrows/Text controls can wrap the toolbar).
    const wall2 = await app.at([r.x + r.w / 2, r.y]);
    await app.page.mouse.move(wall2.x, wall2.y);
    await app.page.keyboard.press('Tab');
    await app.moreTools();
    await expect(app.page.getByRole('combobox', { name: 'Select' })).toHaveValue('chain');
    await app.lessTools();
    await app.page.mouse.move(wall2.x, wall2.y);
    await app.page.mouse.click(wall2.x, wall2.y);
    await expect.poll(async () => (await app.markups()).length).toBe(2);
    const second = (await app.markups())[1]!;
    expect(second).toMatchObject({ type: 'polylength', page: 1, measurement: `60'-0"` });
  });

  test('Symbol Search finds every copy of a boxed symbol', async ({ app }) => {
    await app.tool('visualSearch');
    expect((await app.command('tool.visualSearch')).checked).toBe(true);
    const [x, y] = PLAN.symbols[0]!;
    const k = PLAN.symbolRadius + 4;
    await app.drag([x - k, y - k], [x + k, y + k]);
    const panel = app.page.locator('.visual-search').filter({ hasText: 'Symbol Search' });
    await expect(panel.locator('.vs-result')).toHaveText(/^5 found/, { timeout: 30_000 });
    // Mark them all as one count: five points, one on each symbol.
    await panel.getByRole('button', { name: 'Count' }).click();
    await expect.poll(async () => (await app.markups()).map((m) => [m.type, m.measurement])).toEqual([['count', '5 ea']]);
    const points = (await app.markups())[0]!.points;
    for (const [sx, sy] of PLAN.symbols) expect(points.some(([px, py]) => Math.hypot(px - sx, py - sy) < 2), `a point on the symbol at ${sx}, ${sy}`).toBe(true);
  });

  test('an elevation datum set on a drawn line gives the height of a point above it', async ({ app }) => {
    await app.tool('calibrateElevation');
    await app.page.getByRole('button', { name: 'Draw Line' }).click();
    await app.clicks([
      [300, 450],
      [500, 450],
    ]);
    await app.page.getByLabel('Reference elevation').fill('5');
    await app.page.getByRole('button', { name: 'Set reference level' }).click();
    // Setting the datum arms the Elevation tool. 100 pt (10 ft) above a line at +5 ft is +15 ft.
    await expect.poll(async () => (await app.toolState()).tool).toBe('elevation');
    await app.clicks([[400, 350]]);
    await expect.poll(async () => (await app.markups()).map((m) => [m.type, m.measurement])).toEqual([['elevation', `+15'-0"`]]);
  });

  test('tools.nextMeasure steps through the measure tools in toolbar order', async ({ app }) => {
    // The Measure toolbar (MEASURE_GROUPS in apps/web/src/components/ToolBar.tsx), then round again.
    const order = ['calibrate', 'length', 'polylength', 'perimeter', 'arcLength', 'diameter', 'radius', 'angle', 'area', 'volume', 'dynamicFill', 'pickLine', 'calibrateElevation', 'count', 'visualSearch', 'calibrate'];
    const seen: string[] = [];
    for (let i = 0; i < order.length; i++) {
      await app.cmd('tools.nextMeasure');
      seen.push((await app.toolState()).tool);
    }
    expect(seen).toEqual(order);
  });

  test.afterEach(async ({ app }) => {
    expect(app.errors).toEqual([]);
  });
});

// Draw to Scale on plan.pdf calibrated at 100 pt = 10 ft: typed sizes become exact page lengths.
test.describe('draw to scale', () => {
  test.beforeEach(async ({ app }) => {
    await app.open('plan.pdf');
    await app.calibrate();
  });

  test('tools.sketchToScale toggles, and lines take a typed length and angle', async ({ app }) => {
    expect((await app.command('tools.sketchToScale')).checked).toBe(false);
    await app.cmd('tools.sketchToScale');
    expect((await app.command('tools.sketchToScale')).checked).toBe(true);
    await app.tool('line');
    await app.clicks([[300, 450]]);
    const bar = app.page.locator('form.sketch-bar');
    await expect(bar).toBeVisible();
    // 15 ft is 150 pt; 90° is straight up the page (counterclockwise from east, as on paper).
    await bar.getByLabel('Length').fill(`15'`);
    await bar.getByLabel('Angle').fill('90');
    await bar.getByRole('button', { name: 'Place' }).click();
    await expect.poll(async () => (await app.markups()).map((m) => [m.type, m.points.map(([x, y]) => [Math.round(x), Math.round(y)])])).toEqual([
      [
        'line',
        [
          [300, 450],
          [300, 300],
        ],
      ],
    ]);
  });

  test('rectangles take a typed width and height', async ({ app }) => {
    await app.cmd('tools.sketchToScale');
    await app.tool('rect');
    await app.clicks([[300, 450]]);
    const bar = app.page.locator('form.sketch-bar');
    // 20 x 10 ft is 200 x 100 pt, right and down from the corner clicked.
    await bar.getByLabel('Width').fill(`20'`);
    await bar.getByLabel('Height').fill(`10'`);
    await bar.getByRole('button', { name: 'Place' }).click();
    await expect.poll(async () => {
      const [m] = await app.markups();
      if (!m) return null;
      const xs = m.points.map(([x]) => Math.round(x));
      const ys = m.points.map(([, y]) => Math.round(y));
      return [m.type, Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
    }).toEqual(['rect', 300, 450, 500, 550]);
    await app.cmd('tools.sketchToScale');
    expect((await app.command('tools.sketchToScale')).checked).toBe(false);
  });

  test.afterEach(async ({ app }) => {
    expect(app.errors).toEqual([]);
  });
});

test.describe('assemblies', () => {
  test.beforeEach(async ({ app }) => {
    await app.open('plan.pdf');
    await app.calibrate();
  });

  test('tools.takeoffReview: an AI proposal waits for a person, who edits and approves it; undo makes it wait again', async ({ app }) => {
    const { page } = app;
    // A wall assembly and a 21 ft run (as an AI client would find them through the assistant). Not 20 ft:
    // 20 / 2 + 1 is exactly 11, so a click a hair off the point rounds up to 12 or not.
    await page.evaluate(() => {
      const store = (window.__nb.tools as unknown as { store: { setAssemblies(a: unknown[]): void } }).store;
      store.setAssemblies([{ id: 'wall', name: 'Stud wall', variables: [{ name: 'Spacing', value: 2 }], items: [{ id: 'studs', name: 'Studs', unit: 'ea', formula: '[Length] / [Spacing] + 1', roundUp: true }] }]);
    });
    await app.tool('length');
    await app.clicks([
      [300, 450],
      [510, 450],
    ]);
    const [run] = await app.raw();
    expect(run!.assemblyId).toBeUndefined();
    // 210 pt is 21 ft: the quantities below depend on it.
    const [[x1, y1], [x2, y2]] = (run as unknown as { points: [[number, number], [number, number]] }).points;
    expect(Math.hypot(x2 - x1, y2 - y1)).toBeCloseTo(210, 1);
    const made = await app.assistant<{ proposed: number }>('propose_takeoff', { source: 'Claude', proposals: [{ id: run!.id, assembly: 'Stud wall', reasoning: 'A partition run.', expected: [{ item: 'Studs', quantity: 11 }] }] });
    expect(made.proposed).toBe(1);
    // The review opens by itself; the drawing is unchanged until a person approves.
    const review = page.getByRole('complementary', { name: 'Review AI takeoff' });
    await expect(review).toBeVisible();
    const proposal = review.locator('.takeoff-proposal');
    await expect(proposal).toHaveCount(1);
    // No confidence given: flagged to look at first. Opening it shows the details.
    await expect(proposal.locator('.ar-conf')).toHaveText('⚑ ?');
    await proposal.locator('.tp-measure').click();
    await expect(proposal).toContainText('A partition run.');
    // 21 ft at 2 ft spacing: 11.5, rounded up to 12 studs, where the AI expected 11 (flagged).
    await expect(proposal.locator('td.num').nth(1)).toHaveText('12.00');
    await expect(proposal.locator('td.num').nth(2)).toHaveText('11.00 ⚠');
    expect((await app.raw())[0]!.assemblyId).toBeUndefined();
    // Set the stud count by hand, then approve.
    await proposal.getByLabel('Studs quantity').fill('14');
    await proposal.getByRole('button', { name: 'Approve', exact: true }).click();
    await expect.poll(async () => (await app.raw())[0]!.assemblyId).toBe('wall');
    const approved = (await app.raw())[0] as unknown as { assemblyOverrides: Record<string, number>; takeoffApproval: { proposalId: string; source: string; edited: boolean } };
    expect(approved.assemblyOverrides).toEqual({ studs: 14 });
    expect(approved.takeoffApproval).toMatchObject({ source: 'Claude', edited: true });
    await expect(review.locator('.takeoff-proposal')).toHaveCount(0);
    // The hand-set quantity is marked where quantities show: the totals and the Measurements panel.
    await review.getByRole('button', { name: 'Close takeoff review' }).click();
    await app.cmd('tools.quantities');
    const totals = page.getByRole('dialog', { name: 'Takeoff quantities' });
    await expect(totals.locator('tbody tr', { hasText: 'Studs' }).locator('.set-by-hand')).toContainText('set by hand');
    await totals.getByRole('button', { name: 'Close', exact: true }).click();
    await app.panel('Measurements');
    await page.evaluate((id) => window.__nb.tools.select([id]), run!.id as string);
    await expect(page.getByRole('list', { name: 'Assembly quantities' }).locator('li', { hasText: 'Studs' }).locator('.set-by-hand')).toBeVisible();
    await app.cmd('tools.takeoffReview');
    // Undo takes the approval back: the proposal is waiting again.
    await app.cmd('edit.undo');
    await expect.poll(async () => (await app.raw())[0]!.assemblyId).toBeUndefined();
    await expect(review.locator('.takeoff-proposal')).toHaveCount(1);
    // Rejecting keeps it out of the takeoff (R, with the row open).
    await review.locator('.takeoff-proposal .tp-measure').click();
    await review.locator('.takeoff-proposal .tp-measure').press('r');
    await expect(review.locator('.takeoff-proposal')).toHaveCount(0);
    const states = await app.assistant<{ proposals: { state: string }[] }>('list_takeoff_proposals');
    expect(states.proposals.map((p) => p.state)).toEqual(['rejected']);
    expect((await app.raw())[0]!.assemblyId).toBeUndefined();
  });

  test('tools.assemblies and tools.quantities: a wall taken off as studs and board', async ({ app }) => {
    const { page } = app;
    await app.cmd('tools.assemblies');
    const dialog = page.getByRole('dialog', { name: 'Assemblies' });
    await dialog.getByRole('button', { name: 'Examples ▾' }).click();
    // The page is in feet, so the examples are too: studs at 16" (1.333 ft), 9 ft walls, 4 x 8 sheets.
    await dialog.getByRole('menuitem', { name: 'Interior partition, studs and board both sides' }).click();
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(dialog).toBeHidden();

    // With nothing selected, the assembly applies to the next measurement.
    await app.panel('Measurements');
    await page.getByLabel('Assembly', { exact: true }).selectOption({ label: 'Interior partition, studs and board both sides' });
    await app.tool('length');
    await app.clicks([
      [300, 450],
      [500, 450],
    ]);
    const [wall] = await app.raw();
    expect(wall).toMatchObject({ type: 'length', subject: 'Interior partition, studs and board both sides' });
    expect(wall!.assemblyId).toBeTruthy();

    await app.cmd('tools.quantities');
    const totals = page.getByRole('dialog', { name: 'Takeoff quantities' });
    const row = (item: string) => totals.locator('tbody tr', { has: page.locator('td', { hasText: new RegExp(`^${escapeRegExp(item)}`) }) });
    // 20 ft / 1.333 + 1 = 16 studs, +10% = 17.6: 18.
    await expect(row('Studs').locator('td').nth(5)).toHaveText('18');
    // 20 ft x 9 ft x 2 sides / 32 sf = 11.25 sheets, +10% = 12.375: 13.
    await expect(row('Gypsum board').locator('td').nth(5)).toHaveText('13');
    // 2 x 20 ft of track, +5% = 42 lf (not rounded). The dialog prints an exact whole total without decimals
    // ('42') and any other as '42.00'; whether the measured length is exactly 200 pt or a hair off depends on
    // the zoom, which follows the window's layout, so either rendering is the same value.
    await expect(row('Track, top and bottom').locator('td').nth(5)).toHaveText(/^42(\.00)?$/);
  });

  test.afterEach(async ({ app }) => {
    expect(app.errors).toEqual([]);
  });
});
