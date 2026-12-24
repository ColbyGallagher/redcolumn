import { expect, test, type App } from '../support/app.ts';
import { PLAN, type Pt } from '../support/driver.ts';

// Linking to markup values: a room's Wall Length column follows the wall measurements it is
// linked to (Properties › Custom Columns › 🔗), and loses a link when its wall is deleted.

const r = PLAN.room;
const room: Pt[] = [
  [r.x, r.y],
  [r.x + r.w, r.y],
  [r.x + r.w, r.y + r.h],
  [r.x, r.y + r.h],
  [r.x, r.y],
];

type Raw = { id: string; type: string; pageIndex: number; points: Pt[]; fields?: Record<string, string>; fieldLinks?: Record<string, { sources: { id: string; key: string }[]; value: string }> };
const raw = async (app: App) => (await app.raw()) as unknown as Raw[];
const roomOf = async (app: App) => (await raw(app)).find((m) => m.type === 'area')!;
const goTo = (app: App, page: number) => app.page.evaluate((i) => window.__nb.viewer.goToPage(i), page - 1);
/** One click on the current page, at a page point. */
const click = async (app: App, p: Pt) => {
  const c = await app.at(p);
  await app.page.mouse.click(c.x, c.y);
};

async function addWallLengthColumn(app: App) {
  await app.page.evaluate(() => {
    const store = window.__nb.tools.store as unknown as { columnSet(): { statuses: unknown[] }; setColumnSet(set: object): void };
    store.setColumnSet({ columns: [{ id: 'wl', name: 'Wall Length', type: 'number' }], statuses: store.columnSet().statuses });
  });
}

test.describe('linking to markup values', () => {
  test('a field linked to two walls shows their total, follows them, and loses a deleted wall', async ({ app }) => {
    await app.open('plan.pdf');
    await app.calibrate();
    await addWallLengthColumn(app);
    await app.tool('area');
    await app.clicks(room);
    // Two walls at the plan's 100 pt = 10 ft: 200 pt (20 ft) on page 1, and 100 pt (10 ft) on page 2.
    await app.tool('length');
    await app.clicks([[300, 450], [500, 450]], 'enter');
    await goTo(app, 2);
    await app.tool('length');
    await app.clicks([[300, 500], [400, 500]], 'enter');
    await goTo(app, 1);
    const walls = (await raw(app)).filter((m) => m.type === 'length');
    expect(walls).toHaveLength(2);
    const [long, short] = walls[0]!.pageIndex === 0 ? [walls[0]!, walls[1]!] : [walls[1]!, walls[0]!];

    // Select the room, and pick its Wall Length's walls on the drawing.
    await app.page.evaluate((id) => window.__nb.tools.select([id]), (await roomOf(app)).id);
    await app.page.getByRole('button', { name: 'Properties', exact: true }).click();
    const props = app.page.locator('.props-panel');
    await props.getByRole('button', { name: 'Link Wall Length to markups' }).click();
    const bar = app.page.getByRole('region', { name: 'Linking to markups' });
    await expect(bar.getByRole('status')).toHaveText('No markups picked');
    await click(app, [400, 450]);
    await expect(bar.getByRole('status')).toHaveText('1 markup, total 20');
    // The other wall is on page 2.
    await goTo(app, 2);
    await click(app, [350, 500]);
    await expect(bar.getByRole('status')).toHaveText('2 markups, total 30');
    // A second click takes a markup out again, and a third puts it back.
    await click(app, [350, 500]);
    await expect(bar.getByRole('status')).toHaveText('1 markup, total 20');
    await click(app, [350, 500]);
    await expect(bar.getByRole('status')).toHaveText('2 markups, total 30');
    // Clicking picks; it does not select.
    expect([...(await app.toolState()).selected]).toEqual([(await roomOf(app)).id]);
    await bar.getByRole('button', { name: 'Done' }).click();
    await expect(bar).toBeHidden();
    await goTo(app, 1);
    // 20 ft + 10 ft.
    await expect.poll(async () => (await roomOf(app)).fields?.wl).toBe('30');
    expect((await roomOf(app)).fieldLinks?.wl?.sources.map((s) => [s.id, s.key])).toEqual([[long.id, 'measurement'], [short.id, 'measurement']]);
    // Linked, the field cannot be typed into: it shows the value with its link.
    await expect(props.getByText('🔗 30')).toBeVisible();

    // The short wall stretched to 150 pt (15 ft): the field follows, 20 + 15 = 35.
    await app.page.evaluate((id) => window.__nb.tools.store.update(id, { points: [[300, 500], [450, 500]] }), short.id);
    await expect.poll(async () => (await roomOf(app)).fields?.wl).toBe('35');

    // The long wall deleted: its link goes, and the field is the short wall's 15 ft alone.
    await app.page.evaluate(() => window.__nb.tools.store.checkpoint());
    await app.page.evaluate((id) => window.__nb.tools.select([id]), long.id);
    await app.cmd('edit.delete');
    await expect.poll(async () => (await roomOf(app)).fieldLinks?.wl?.sources.map((s) => s.id)).toEqual([short.id]);
    await expect.poll(async () => (await roomOf(app)).fields?.wl).toBe('15');

    // Undo brings the wall and its link back.
    await app.cmd('edit.undo');
    await expect.poll(async () => (await roomOf(app)).fieldLinks?.wl?.sources.length).toBe(2);
    await expect.poll(async () => (await roomOf(app)).fields?.wl).toBe('35');

    // Unlink keeps the value as a plain one.
    await app.page.evaluate((id) => window.__nb.tools.select([id]), (await roomOf(app)).id);
    await props.getByRole('button', { name: 'Unlink' }).click();
    await expect.poll(async () => (await roomOf(app)).fieldLinks).toBeUndefined();
    expect((await roomOf(app)).fields?.wl).toBe('35');
  });

  test('a link that would make a field depend on itself is refused', async ({ app }) => {
    await app.open('plan.pdf');
    await app.calibrate();
    await addWallLengthColumn(app);
    await app.tool('area');
    await app.clicks(room);
    await app.tool('area');
    await app.clicks([[300, 450], [400, 450], [400, 550], [300, 550], [300, 450]]);
    const [a, b] = (await raw(app)).filter((m) => m.type === 'area');
    // B's Wall Length already follows A's; A's Wall Length is then linked to B's.
    await app.page.evaluate(([a, b]) => window.__nb.tools.store.update(b!, { fields: { wl: '0' }, fieldLinks: { wl: { sources: [{ id: a!, key: 'custom:wl' }], value: '0' } } }), [a!.id, b!.id]);
    await app.page.evaluate((id) => window.__nb.tools.select([id]), a!.id);
    await app.page.getByRole('button', { name: 'Properties', exact: true }).click();
    await app.page.locator('.props-panel').getByRole('button', { name: 'Link Wall Length to markups' }).click();
    // The list of markups, to choose a value other than the measurement.
    await app.page.getByRole('region', { name: 'Linking to markups' }).getByRole('button', { name: 'Choose Values…' }).click();
    const dialog = app.page.getByRole('form', { name: 'Link to Markups' });
    const row = dialog.getByRole('listitem');
    await expect(row).toHaveCount(1);
    await row.getByRole('checkbox').check();
    await row.getByRole('combobox').selectOption('custom:wl');
    await dialog.getByRole('button', { name: 'Link' }).click();
    await expect(dialog.getByRole('alert')).toHaveText('This link would make the field depend on itself.');
    expect((await raw(app)).find((m) => m.id === a!.id)!.fieldLinks).toBeUndefined();
  });

  test('Esc leaves the link as it was, and Edit Link starts from its markups', async ({ app }) => {
    await app.open('plan.pdf');
    await app.calibrate();
    await addWallLengthColumn(app);
    await app.tool('area');
    await app.clicks(room);
    await app.tool('length');
    await app.clicks([[300, 450], [500, 450]], 'enter');
    await app.tool('length');
    await app.clicks([[300, 500], [400, 500]], 'enter');
    const roomId = (await roomOf(app)).id;
    await app.page.evaluate((id) => window.__nb.tools.select([id]), roomId);
    await app.page.getByRole('button', { name: 'Properties', exact: true }).click();
    const props = app.page.locator('.props-panel');
    const bar = app.page.getByRole('region', { name: 'Linking to markups' });

    // Linked to the 20 ft wall.
    await props.getByRole('button', { name: 'Link Wall Length to markups' }).click();
    await click(app, [400, 450]);
    await app.page.keyboard.press('Enter');
    await expect(bar).toBeHidden();
    await expect.poll(async () => (await roomOf(app)).fields?.wl).toBe('20');

    // Edit Link starts from that wall; adding the 10 ft wall and pressing Esc changes nothing.
    await props.getByRole('button', { name: 'Edit Link…' }).click();
    await expect(bar.getByRole('status')).toHaveText('1 markup, total 20');
    await click(app, [350, 500]);
    await expect(bar.getByRole('status')).toHaveText('2 markups, total 30');
    await app.page.keyboard.press('Escape');
    await expect(bar).toBeHidden();
    expect((await roomOf(app)).fieldLinks?.wl?.sources).toHaveLength(1);
    expect((await roomOf(app)).fields?.wl).toBe('20');
    // Picking ran in the Select tool, and the room stayed selected throughout.
    expect((await app.toolState()).tool).toBe('select');
    expect([...(await app.toolState()).selected]).toEqual([roomId]);
  });
});
