import { expect, test } from '../support/app.ts';
import { PLAN } from '../support/driver.ts';

// Smart Fill's gap size, on doors.pdf (the plan's 200 x 100 pt room with a 30 pt door opening, its
// leaf and swing) and scan.pdf (the same room as a scanned picture), both calibrated at 100 pt =
// 10 ft. Expected areas are worked out from the fixture's geometry.
const r = PLAN.room;
const { door, swing, letter } = PLAN.rooms;
const centre = [r.x + r.w / 2, r.y + (r.h * 3) / 4] as const;
const sf = (text: string | undefined) => Number(/^([\d.]+) sf$/.exec(text ?? '')?.[1]);

test.describe('Smart Fill gap size', () => {
  test('without a gap size the door swing bites into the room; with one in real units it does not', async ({ app }) => {
    await app.open('doors.pdf');
    await app.calibrate();
    await app.tool('dynamicFill');
    const gap = app.page.getByLabel('Close gaps up to');
    await expect(gap).toHaveValue('');
    // The leaf and swing close the opening, so the room fills, but less the quarter circle
    // behind the swing: π × 30² / 4 = 706.9 pt² = 7.07 sf. The rest is the room within 2 grid
    // cells (1224 / 1600 pt) of its wall lines, as in measure.spec.
    const cell = PLAN.page.width / 1600;
    const quarter = (Math.PI * swing * swing) / 4 / 100;
    const full = (r.w * r.h) / 100;
    const inner = ((r.w - 4 * cell) * (r.h - 4 * cell)) / 100;
    await app.clicks([centre]);
    await expect.poll(async () => (await app.markups()).length).toBe(1);
    // The leaf (30 pt) and swing (π × 30 / 2 = 47 pt) lines each take up to 2 cells either side.
    const leaf = (swing * 4 * cell) / 100;
    const arc = ((Math.PI * swing) / 2) * 4 * cell / 100;
    const bitten = sf((await app.markups())[0]!.measurement);
    expect(bitten).toBeLessThanOrEqual(full - quarter);
    expect(bitten).toBeGreaterThan(inner - quarter - leaf - arc);

    // Markups count as walls, so take that fill away before filling again.
    await app.page.keyboard.press('Control+z');
    await expect.poll(async () => (await app.markups()).length).toBe(0);

    // 3'-6" is 35 pt at 10 pt per foot: wider than the 30 pt opening and the 30 pt swing.
    // The one-row toolbar folds the field behind More when it does not fit; closed again, the panel leaves the page clear.
    await app.moreTools();
    await gap.fill(`3'6"`);
    await expect(gap).not.toHaveAttribute('aria-invalid', 'true');
    await app.lessTools();
    await app.clicks([centre]);
    await expect.poll(async () => (await app.markups()).length).toBe(1);
    const m = (await app.markups())[0];
    expect(m).toMatchObject({ type: 'area', page: 1 });
    // The swing is ignored and the opening closed: the room less only the leaf's band, so the
    // quarter circle comes back (within the swing line's band).
    const area = sf(m!.measurement);
    expect(area).toBeLessThanOrEqual(full);
    expect(area).toBeGreaterThan(inner - leaf);
    expect(area - bitten).toBeGreaterThan(quarter - arc);
    const ys = m!.points.map(([, y]) => y);
    // Closed across the opening at the wall's line: nothing above it, nothing of the corridor.
    expect(Math.min(...ys)).toBeGreaterThanOrEqual(r.y - 2 * cell);
    const xsTop = m!.points.filter(([, y]) => y < r.y + 2 * cell).map(([x]) => x);
    expect(Math.min(...xsTop)).toBeLessThan(door.x0);
    expect(Math.max(...xsTop)).toBeGreaterThan(door.x1);
  });

  test('a gap size in screen pixels, and one that cannot be read', async ({ app }) => {
    await app.open('doors.pdf');
    await app.calibrate();
    await app.tool('dynamicFill');
    const gap = app.page.getByLabel('Close gaps up to');
    await app.moreTools();
    await gap.fill('wide');
    await expect(gap).toHaveAttribute('aria-invalid', 'true');
    // Screen pixels, with or without the unit, are valid; so a letter that looks like one is not.
    for (const ok of ['12', '12 px', '20px']) {
      await gap.fill(ok);
      await expect(gap).not.toHaveAttribute('aria-invalid', 'true');
    }
    for (const bad of ['d', 'ddpx']) {
      await gap.fill(bad);
      await expect(gap).toHaveAttribute('aria-invalid', 'true');
    }
    await gap.fill('wide');
    await app.lessTools();
    await app.clicks([centre]);
    await expect(app.notice()).toContainText('cannot read the gap size');
    // The opening in screen pixels at the current zoom, plus a fifth.
    const zoom = await app.page.evaluate(() => window.__nb.viewer.zoomFor(0));
    await app.moreTools();
    await gap.fill(String(Math.ceil(door.x1 - door.x0) * zoom * 1.2));
    await app.lessTools();
    await app.clicks([centre]);
    await expect.poll(async () => (await app.markups()).length).toBe(1);
    // The swing is ignored: the room within 2 cells of its walls, less the leaf's band (as above).
    const cell = PLAN.page.width / 1600;
    expect(sf((await app.markups())[0]!.measurement)).toBeGreaterThan(((r.w - 4 * cell) * (r.h - 4 * cell) - swing * 4 * cell) / 100);
  });

  test('a scanned room: uneven paper, specks and a room name under the click', async ({ app }) => {
    await app.open('scan.pdf');
    await app.calibrate();
    await app.tool('dynamicFill');
    await app.moreTools();
    await app.page.getByLabel('Close gaps up to').fill('4 ft');
    await app.lessTools();
    await app.clicks([[letter.x + letter.w / 2, letter.y + letter.h / 2]]);
    await expect.poll(async () => (await app.markups()).length, { timeout: 30_000 }).toBe(1);
    const [m] = await app.markups();
    expect(m).toMatchObject({ type: 'area', page: 1 });
    // The ink's inside edges: 200 x 100 pt, plus half the 30 x 4 pt opening (closed down its
    // middle) = 20060 pt² = 200.6 sf. The page is read at 2400 / 1224 pixels per point, so each
    // edge can be a pixel (0.51 pt) out: 600 pt of edge x 0.51 pt = 306 pt² = 3.06 sf.
    const area = sf(m!.measurement);
    const px = PLAN.page.width / 2400;
    expect(Math.abs(area - 200.6)).toBeLessThanOrEqual((2 * (r.w + r.h) * px) / 100);
  });
});

test.describe('Smart Fill options in the ribbon', () => {
  test.use({ toolbar: 'ribbon' });

  test('picking the tool shows its options on the Markup Format tab, and putting it down leaves it', async ({ app }) => {
    await app.open('doors.pdf');
    const ribbon = app.page.locator('.ribbon, .rb-tabs');
    const tab = ribbon.getByRole('tab', { name: 'Markup Format' });
    await app.tool('dynamicFill');
    await expect(tab).toHaveAttribute('aria-selected', 'true');
    const gap = ribbon.getByLabel('Close gaps up to');
    await gap.fill('12');
    await expect(gap).toHaveValue('12');
    await expect(ribbon.getByLabel('Fill as')).toBeVisible();
    await app.tool('select');
    await expect(tab).toHaveCount(0);
  });
});
